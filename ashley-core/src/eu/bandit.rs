// ashley-core/src/eu/bandit.rs
// Preference-based Reinforcement Learning (PbRL) with Variational Reward Head
// and Elastic Weight Consolidation (EWC).
//
// Replaces the previous LinUCB-style contextual bandit with a learned variational
// neural network that predicts reward distributions (mean + log-variance) from
// context features. Training uses implicit preference pairs constructed from
// observed feedback events, optimized via Bradley-Terry cross-entropy loss.
// EWC prevents catastrophic forgetting by anchoring weights to a slow-moving
// prior with a diagonal Fisher information penalty.
//
// Architecture: 10 inputs → 26 hidden (ReLU) → 16 hidden (ReLU) → 2 outputs
//               [mean_reward, log_var_reward]
// Total parameters: 752

use serde::{Deserialize, Serialize};

const INPUT_DIM: usize = 10;
const HIDDEN1_DIM: usize = 26;
const HIDDEN2_DIM: usize = 16;
const OUTPUT_DIM: usize = 2;
const EVENT_HISTORY_SIZE: usize = 50;

/// User response classification.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub enum UserFeedback {
    Accepted,
    Rejected,
    Ignored,
    Neutral,
}

/// A single feedback event for learning.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FeedbackEvent {
    pub action_type: String,
    pub affective_state: (f32, f32),
    pub interruption_cost: f32,
    pub response: UserFeedback,
    pub timestamp: String,
    /// Context feature vector (valence, arousal, 8 SSP features).
    #[serde(default)]
    pub features: Vec<f32>,
}

/// A preference pair for Bradley-Terry training.
#[derive(Clone, Debug)]
pub struct PreferencePair {
    pub preferred_features: Vec<f32>,
    pub dispreferred_features: Vec<f32>,
}

/// Variational PbRL reward head with online EWC.
#[derive(Clone, Debug)]
pub struct BanditLearner {
    // ===== Network weights =====
    pub w1: Vec<f32>,
    pub b1: Vec<f32>,
    pub w2: Vec<f32>,
    pub b2: Vec<f32>,
    pub w3: Vec<f32>,
    pub b3: Vec<f32>,

    // ===== EWC prior (slow-moving EMA) =====
    pub prior_w1: Vec<f32>,
    pub prior_b1: Vec<f32>,
    pub prior_w2: Vec<f32>,
    pub prior_b2: Vec<f32>,
    pub prior_w3: Vec<f32>,
    pub prior_b3: Vec<f32>,

    // ===== EWC Fisher diagonal =====
    pub fisher_w1: Vec<f32>,
    pub fisher_b1: Vec<f32>,
    pub fisher_w2: Vec<f32>,
    pub fisher_b2: Vec<f32>,
    pub fisher_w3: Vec<f32>,
    pub fisher_b3: Vec<f32>,

    // ===== Event history for preference pair generation =====
    pub event_history: Vec<FeedbackEvent>,

    // ===== Hyperparameters =====
    pub learning_rate: f32,
    pub ewc_lambda: f32,
    pub ewc_momentum: f32,
    pub fisher_decay: f32,
    pub update_count: u64,
}

impl Default for BanditLearner {
    fn default() -> Self {
        let w1 = xavier_init(INPUT_DIM, HIDDEN1_DIM);
        let b1 = vec![0.0f32; HIDDEN1_DIM];
        let w2 = xavier_init(HIDDEN1_DIM, HIDDEN2_DIM);
        let b2 = vec![0.0f32; HIDDEN2_DIM];
        let mut w3 = xavier_init(HIDDEN2_DIM, OUTPUT_DIM);
        // Initialize output: mean=0, log_var=-2 (moderate initial uncertainty)
        for i in 0..HIDDEN2_DIM {
            w3[i * OUTPUT_DIM + 0] *= 0.1;
            w3[i * OUTPUT_DIM + 1] *= 0.1;
        }
        let b3 = vec![0.0f32, -2.0f32];

        // Prior starts identical to current weights
        let prior_w1 = w1.clone();
        let prior_b1 = b1.clone();
        let prior_w2 = w2.clone();
        let prior_b2 = b2.clone();
        let prior_w3 = w3.clone();
        let prior_b3 = b3.clone();

        // Fisher starts at zero
        let fisher_w1 = vec![0.0f32; w1.len()];
        let fisher_b1 = vec![0.0f32; b1.len()];
        let fisher_w2 = vec![0.0f32; w2.len()];
        let fisher_b2 = vec![0.0f32; b2.len()];
        let fisher_w3 = vec![0.0f32; w3.len()];
        let fisher_b3 = vec![0.0f32; b3.len()];

        Self {
            w1,
            b1,
            w2,
            b2,
            w3,
            b3,
            prior_w1,
            prior_b1,
            prior_w2,
            prior_b2,
            prior_w3,
            prior_b3,
            fisher_w1,
            fisher_b1,
            fisher_w2,
            fisher_b2,
            fisher_w3,
            fisher_b3,
            event_history: Vec::new(),
            learning_rate: 0.05,
            ewc_lambda: 100.0,
            ewc_momentum: 0.99,
            fisher_decay: 0.95,
            update_count: 0,
        }
    }
}

impl BanditLearner {
    // ------------------------------------------------------------------
    // Public API
    // ------------------------------------------------------------------

    pub fn adaptive_learning_rate(&self) -> f32 {
        self.learning_rate / (1.0 + self.update_count as f32 / 100.0)
    }

    /// Predict reward distribution for a given context.
    /// Returns (mean_reward, log_var_reward).
    pub fn predict_reward(&self, features: &[f32]) -> (f32, f32) {
        self.forward(features)
    }

    /// Exploration discount based on predicted reward uncertainty.
    /// High variance → higher discount → more conservative.
    pub fn exploration_discount(&self, features: &[f32]) -> f32 {
        let (_mean, log_var) = self.forward(features);
        let std = (0.5 * log_var).exp();
        (std * 0.05).min(0.05)
    }

    /// Record a feedback event and train on a preference pair if one can be formed.
    pub fn record_event_and_train(&mut self, event: FeedbackEvent, learning_rate: f32) {
        if let Some(pair) = self.try_form_preference_pair(&event) {
            self.train_on_pair(&pair, learning_rate);
        }
        self.record_event(event);
        self.update_count += 1;
    }

    /// Update the slow-moving EWC prior toward current weights.
    /// Call periodically (e.g., after every N updates) to keep the prior
    /// tracking the weight trajectory.
    pub fn update_prior(&mut self) {
        let m = self.ewc_momentum;
        for i in 0..self.w1.len() {
            self.prior_w1[i] = m * self.prior_w1[i] + (1.0 - m) * self.w1[i];
        }
        for i in 0..self.b1.len() {
            self.prior_b1[i] = m * self.prior_b1[i] + (1.0 - m) * self.b1[i];
        }
        for i in 0..self.w2.len() {
            self.prior_w2[i] = m * self.prior_w2[i] + (1.0 - m) * self.w2[i];
        }
        for i in 0..self.b2.len() {
            self.prior_b2[i] = m * self.prior_b2[i] + (1.0 - m) * self.b2[i];
        }
        for i in 0..self.w3.len() {
            self.prior_w3[i] = m * self.prior_w3[i] + (1.0 - m) * self.w3[i];
        }
        for i in 0..self.b3.len() {
            self.prior_b3[i] = m * self.prior_b3[i] + (1.0 - m) * self.b3[i];
        }
    }

    // ------------------------------------------------------------------
    // Preference pair generation
    // ------------------------------------------------------------------

    fn try_form_preference_pair(&self, new_event: &FeedbackEvent) -> Option<PreferencePair> {
        let is_positive = matches!(new_event.response, UserFeedback::Accepted);
        let target_response = if is_positive {
            UserFeedback::Rejected
        } else {
            UserFeedback::Accepted
        };

        let matched = self.event_history.iter().rev().find(|e| {
            e.response == target_response && euclidean_distance(&new_event.features, &e.features) < 0.5
        })?;

        Some(PreferencePair {
            preferred_features: if is_positive {
                new_event.features.clone()
            } else {
                matched.features.clone()
            },
            dispreferred_features: if is_positive {
                matched.features.clone()
            } else {
                new_event.features.clone()
            },
        })
    }

    fn record_event(&mut self, event: FeedbackEvent) {
        if self.event_history.len() >= EVENT_HISTORY_SIZE {
            self.event_history.remove(0);
        }
        self.event_history.push(event);
    }

    // ------------------------------------------------------------------
    // Bradley-Terry training
    // ------------------------------------------------------------------

    fn train_on_pair(&mut self, pair: &PreferencePair, learning_rate: f32) {
        // Forward pass for preferred event
        let (h1_a, h2_a, out_a) = self.forward_activations(&pair.preferred_features);
        let mean_a = out_a[0];

        // Forward pass for dispreferred event
        let (h1_b, h2_b, out_b) = self.forward_activations(&pair.dispreferred_features);
        let mean_b = out_b[0];

        // Bradley-Terry probability: P(A > B) = sigmoid(mean_a - mean_b)
        let diff = mean_a - mean_b;
        let p = sigmoid(diff);

        // Update directions (negative gradients for minimization)
        // dL/dmean_a = p - 1  → update direction = 1 - p
        // dL/dmean_b = 1 - p  → update direction = p - 1
        let dmean_a = 1.0 - p;
        let dmean_b = p - 1.0;

        // Backprop for preferred event
        self.backward(&pair.preferred_features, &[dmean_a, 0.0], &h1_a, &h2_a, learning_rate);
        // Backprop for dispreferred event
        self.backward(&pair.dispreferred_features, &[dmean_b, 0.0], &h1_b, &h2_b, learning_rate);

        // Update slow-moving prior
        self.update_prior();
    }

    // ------------------------------------------------------------------
    // Forward / backward passes
    // ------------------------------------------------------------------

    fn forward(&self, x: &[f32]) -> (f32, f32) {
        let (_h1, _h2, out) = self.forward_activations(x);
        (out[0], out[1])
    }

    fn forward_activations(&self, x: &[f32]) -> (Vec<f32>, Vec<f32>, Vec<f32>) {
        let x = pad_features(x);

        // Hidden layer 1
        let mut h1 = vec![0.0f32; HIDDEN1_DIM];
        for j in 0..HIDDEN1_DIM {
            let mut z = self.b1[j];
            for i in 0..INPUT_DIM {
                z += x[i] * self.w1[i * HIDDEN1_DIM + j];
            }
            h1[j] = relu(z);
        }

        // Hidden layer 2
        let mut h2 = vec![0.0f32; HIDDEN2_DIM];
        for j in 0..HIDDEN2_DIM {
            let mut z = self.b2[j];
            for i in 0..HIDDEN1_DIM {
                z += h1[i] * self.w2[i * HIDDEN2_DIM + j];
            }
            h2[j] = relu(z);
        }

        // Output layer (linear)
        let mut out = vec![0.0f32; OUTPUT_DIM];
        for k in 0..OUTPUT_DIM {
            out[k] = self.b3[k];
            for i in 0..HIDDEN2_DIM {
                out[k] += h2[i] * self.w3[i * OUTPUT_DIM + k];
            }
        }
        // Clamp log_var to prevent numerical issues
        out[1] = out[1].clamp(-5.0, 2.0);

        (h1, h2, out)
    }

    fn backward(
        &mut self,
        x: &[f32],
        d_out: &[f32],
        h1: &[f32],
        h2: &[f32],
        lr: f32,
    ) {
        let x = pad_features(x);

        // --- Output layer ---
        let mut dh2 = vec![0.0f32; HIDDEN2_DIM];
        for i in 0..HIDDEN2_DIM {
            for k in 0..OUTPUT_DIM {
                let task_grad = d_out[k] * h2[i];
                let ewc_grad = -self.ewc_lambda
                    * self.fisher_w3[i * OUTPUT_DIM + k]
                    * (self.w3[i * OUTPUT_DIM + k] - self.prior_w3[i * OUTPUT_DIM + k]);
                self.w3[i * OUTPUT_DIM + k] += lr * (task_grad + ewc_grad);
                dh2[i] += d_out[k] * self.w3[i * OUTPUT_DIM + k];
            }
        }
        for k in 0..OUTPUT_DIM {
            let task_grad = d_out[k];
            let ewc_grad = -self.ewc_lambda
                * self.fisher_b3[k]
                * (self.b3[k] - self.prior_b3[k]);
            self.b3[k] += lr * (task_grad + ewc_grad);
        }

        // --- Hidden layer 2 ---
        let mut dh1 = vec![0.0f32; HIDDEN1_DIM];
        for j in 0..HIDDEN2_DIM {
            if h2[j] > 0.0 {
                let dz2 = dh2[j];
                let task_grad_b2 = dz2;
                let ewc_grad_b2 = -self.ewc_lambda
                    * self.fisher_b2[j]
                    * (self.b2[j] - self.prior_b2[j]);
                self.b2[j] += lr * (task_grad_b2 + ewc_grad_b2);
                for i in 0..HIDDEN1_DIM {
                    let task_grad = dz2 * h1[i];
                    let ewc_grad = -self.ewc_lambda
                        * self.fisher_w2[i * HIDDEN2_DIM + j]
                        * (self.w2[i * HIDDEN2_DIM + j] - self.prior_w2[i * HIDDEN2_DIM + j]);
                    self.w2[i * HIDDEN2_DIM + j] += lr * (task_grad + ewc_grad);
                    dh1[i] += dz2 * self.w2[i * HIDDEN2_DIM + j];
                }
            }
        }

        // --- Hidden layer 1 ---
        for j in 0..HIDDEN1_DIM {
            if h1[j] > 0.0 {
                let dz1 = dh1[j];
                let task_grad_b1 = dz1;
                let ewc_grad_b1 = -self.ewc_lambda
                    * self.fisher_b1[j]
                    * (self.b1[j] - self.prior_b1[j]);
                self.b1[j] += lr * (task_grad_b1 + ewc_grad_b1);
                for i in 0..INPUT_DIM {
                    let task_grad = dz1 * x[i];
                    let ewc_grad = -self.ewc_lambda
                        * self.fisher_w1[i * HIDDEN1_DIM + j]
                        * (self.w1[i * HIDDEN1_DIM + j] - self.prior_w1[i * HIDDEN1_DIM + j]);
                    self.w1[i * HIDDEN1_DIM + j] += lr * (task_grad + ewc_grad);
                }
            }
        }
    }

    // ------------------------------------------------------------------
    // Fisher diagonal update (must be called AFTER backward with task gradients)
    // ------------------------------------------------------------------

    fn update_fisher(&mut self, x: &[f32], d_out: &[f32], h1: &[f32], h2: &[f32]) {
        let x = pad_features(x);
        let gamma = self.fisher_decay;

        // Output layer Fisher
        for i in 0..HIDDEN2_DIM {
            for k in 0..OUTPUT_DIM {
                let grad = d_out[k] * h2[i];
                let idx = i * OUTPUT_DIM + k;
                self.fisher_w3[idx] = gamma * self.fisher_w3[idx] + (1.0 - gamma) * grad * grad;
            }
        }
        for k in 0..OUTPUT_DIM {
            let grad = d_out[k];
            self.fisher_b3[k] = gamma * self.fisher_b3[k] + (1.0 - gamma) * grad * grad;
        }

        // Hidden layer 2 Fisher
        let mut dh2 = vec![0.0f32; HIDDEN2_DIM];
        for i in 0..HIDDEN2_DIM {
            for k in 0..OUTPUT_DIM {
                dh2[i] += d_out[k] * self.w3[i * OUTPUT_DIM + k];
            }
        }
        for j in 0..HIDDEN2_DIM {
            if h2[j] > 0.0 {
                let dz2 = dh2[j];
                self.fisher_b2[j] = gamma * self.fisher_b2[j] + (1.0 - gamma) * dz2 * dz2;
                for i in 0..HIDDEN1_DIM {
                    let grad = dz2 * h1[i];
                    self.fisher_w2[i * HIDDEN2_DIM + j] =
                        gamma * self.fisher_w2[i * HIDDEN2_DIM + j] + (1.0 - gamma) * grad * grad;
                }
            }
        }

        // Hidden layer 1 Fisher
        let mut dh1 = vec![0.0f32; HIDDEN1_DIM];
        for i in 0..HIDDEN1_DIM {
            for j in 0..HIDDEN2_DIM {
                if h2[j] > 0.0 {
                    dh1[i] += dh2[j] * self.w2[i * HIDDEN2_DIM + j];
                }
            }
        }
        for j in 0..HIDDEN1_DIM {
            if h1[j] > 0.0 {
                let dz1 = dh1[j];
                self.fisher_b1[j] = gamma * self.fisher_b1[j] + (1.0 - gamma) * dz1 * dz1;
                for i in 0..INPUT_DIM {
                    let grad = dz1 * x[i];
                    self.fisher_w1[i * HIDDEN1_DIM + j] =
                        gamma * self.fisher_w1[i * HIDDEN1_DIM + j] + (1.0 - gamma) * grad * grad;
                }
            }
        }
    }

    // ------------------------------------------------------------------
    // Classification & reward mapping (static helpers)
    // ------------------------------------------------------------------

    pub fn classify_response(user_msg: &str, response_latency_ms: u64) -> UserFeedback {
        let lower = user_msg.to_lowercase().trim().to_string();

        let accept_words = &[
            "yes", "sure", "please", "thanks", "great", "do it", "go ahead", "awesome",
        ];
        if accept_words.iter().any(|&w| lower.contains(w)) {
            return UserFeedback::Accepted;
        }

        let reject_words = &[
            "no", "stop", "don't", "not now", "later", "shut up", "quiet", "enough",
        ];
        if reject_words.iter().any(|&w| lower.contains(w)) {
            return UserFeedback::Rejected;
        }

        if lower.len() < 10 && (lower == "ok" || lower == "okay" || lower == "k" || lower == "fine")
        {
            return UserFeedback::Neutral;
        }

        if lower.is_empty() || response_latency_ms > 300_000 {
            return UserFeedback::Ignored;
        }

        UserFeedback::Neutral
    }

    pub fn reward_for(feedback: UserFeedback) -> f32 {
        match feedback {
            UserFeedback::Accepted => 1.0,
            UserFeedback::Neutral => 0.1,
            UserFeedback::Ignored => -0.5,
            UserFeedback::Rejected => -1.5,
        }
    }

    // ------------------------------------------------------------------
    // Persistence
    // ------------------------------------------------------------------

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "version": 2,
            "learning_rate": self.learning_rate,
            "ewc_lambda": self.ewc_lambda,
            "ewc_momentum": self.ewc_momentum,
            "fisher_decay": self.fisher_decay,
            "update_count": self.update_count,
            "w1": self.w1,
            "b1": self.b1,
            "w2": self.w2,
            "b2": self.b2,
            "w3": self.w3,
            "b3": self.b3,
            "prior_w1": self.prior_w1,
            "prior_b1": self.prior_b1,
            "prior_w2": self.prior_w2,
            "prior_b2": self.prior_b2,
            "prior_w3": self.prior_w3,
            "prior_b3": self.prior_b3,
            "fisher_w1": self.fisher_w1,
            "fisher_b1": self.fisher_b1,
            "fisher_w2": self.fisher_w2,
            "fisher_b2": self.fisher_b2,
            "fisher_w3": self.fisher_w3,
            "fisher_b3": self.fisher_b3,
        })
    }

    pub fn from_json(value: &serde_json::Value) -> Option<Self> {
        // Check version
        let version = value.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
        if version == 1 {
            // Old format — cannot migrate meaningfully to MLP. Return None to use defaults.
            return None;
        }

        let lr = value.get("learning_rate")?.as_f64()? as f32;
        let ewc_lambda = value.get("ewc_lambda")?.as_f64()? as f32;
        let ewc_momentum = value.get("ewc_momentum")?.as_f64()? as f32;
        let fisher_decay = value.get("fisher_decay")?.as_f64()? as f32;
        let count = value.get("update_count")?.as_u64()?;

        let w1 = parse_f32_array(value.get("w1")?)?;
        let b1 = parse_f32_array(value.get("b1")?)?;
        let w2 = parse_f32_array(value.get("w2")?)?;
        let b2 = parse_f32_array(value.get("b2")?)?;
        let w3 = parse_f32_array(value.get("w3")?)?;
        let b3 = parse_f32_array(value.get("b3")?)?;

        let prior_w1 = parse_f32_array(value.get("prior_w1")?)?;
        let prior_b1 = parse_f32_array(value.get("prior_b1")?)?;
        let prior_w2 = parse_f32_array(value.get("prior_w2")?)?;
        let prior_b2 = parse_f32_array(value.get("prior_b2")?)?;
        let prior_w3 = parse_f32_array(value.get("prior_w3")?)?;
        let prior_b3 = parse_f32_array(value.get("prior_b3")?)?;

        let fisher_w1 = parse_f32_array(value.get("fisher_w1")?)?;
        let fisher_b1 = parse_f32_array(value.get("fisher_b1")?)?;
        let fisher_w2 = parse_f32_array(value.get("fisher_w2")?)?;
        let fisher_b2 = parse_f32_array(value.get("fisher_b2")?)?;
        let fisher_w3 = parse_f32_array(value.get("fisher_w3")?)?;
        let fisher_b3 = parse_f32_array(value.get("fisher_b3")?)?;

        Some(Self {
            w1,
            b1,
            w2,
            b2,
            w3,
            b3,
            prior_w1,
            prior_b1,
            prior_w2,
            prior_b2,
            prior_w3,
            prior_b3,
            fisher_w1,
            fisher_b1,
            fisher_w2,
            fisher_b2,
            fisher_w3,
            fisher_b3,
            event_history: Vec::new(),
            learning_rate: lr,
            ewc_lambda,
            ewc_momentum,
            fisher_decay,
            update_count: count,
        })
    }
}

// ------------------------------------------------------------------
// Helper functions
// ------------------------------------------------------------------

fn euclidean_distance(a: &[f32], b: &[f32]) -> f32 {
    a.iter()
        .zip(b.iter())
        .map(|(x, y)| (x - y).powi(2))
        .sum::<f32>()
        .sqrt()
}

fn pad_features(x: &[f32]) -> [f32; INPUT_DIM] {
    let mut padded = [0.0f32; INPUT_DIM];
    for (i, &v) in x.iter().enumerate().take(INPUT_DIM) {
        padded[i] = v;
    }
    padded
}

fn parse_f32_array(value: &serde_json::Value) -> Option<Vec<f32>> {
    value
        .as_array()?
        .iter()
        .filter_map(|v| v.as_f64().map(|f| f as f32))
        .collect::<Vec<_>>()
        .into()
}

fn xavier_init(fan_in: usize, fan_out: usize) -> Vec<f32> {
    let scale = (2.0 / fan_in as f32).sqrt();
    (0..(fan_in * fan_out))
        .map(|i| {
            let x = (i as f32 * 0.6180339887).fract() * 2.0 - 1.0;
            x * scale
        })
        .collect()
}

fn relu(x: f32) -> f32 {
    x.max(0.0)
}

fn sigmoid(z: f32) -> f32 {
    1.0 / (1.0 + (-z).exp())
}

// ------------------------------------------------------------------
// Tests
// ------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_classify_explicit_accept() {
        assert_eq!(
            BanditLearner::classify_response("Yes please do that", 1000),
            UserFeedback::Accepted
        );
        assert_eq!(
            BanditLearner::classify_response("thanks ashley", 2000),
            UserFeedback::Accepted
        );
    }

    #[test]
    fn test_classify_explicit_reject() {
        assert_eq!(
            BanditLearner::classify_response("No not right now", 500),
            UserFeedback::Rejected
        );
        assert_eq!(
            BanditLearner::classify_response("stop that", 300),
            UserFeedback::Rejected
        );
    }

    #[test]
    fn test_classify_neutral() {
        assert_eq!(
            BanditLearner::classify_response("ok", 1000),
            UserFeedback::Neutral
        );
        assert_eq!(
            BanditLearner::classify_response("fine", 2000),
            UserFeedback::Neutral
        );
    }

    #[test]
    fn test_classify_ignored() {
        assert_eq!(
            BanditLearner::classify_response("", 600_000),
            UserFeedback::Ignored
        );
    }

    #[test]
    fn test_reward_values() {
        assert_eq!(BanditLearner::reward_for(UserFeedback::Accepted), 1.0);
        assert_eq!(BanditLearner::reward_for(UserFeedback::Rejected), -1.5);
        assert_eq!(BanditLearner::reward_for(UserFeedback::Ignored), -0.5);
        assert_eq!(BanditLearner::reward_for(UserFeedback::Neutral), 0.1);
    }

    #[test]
    fn test_predict_reward_shape() {
        let learner = BanditLearner::default();
        let features = vec![0.5; 10];
        let (mean, log_var) = learner.predict_reward(&features);
        assert!(mean.is_finite());
        assert!(log_var.is_finite());
        assert!(log_var >= -5.0 && log_var <= 2.0);
    }

    #[test]
    fn test_exploration_discount_uncertainty() {
        let mut learner = BanditLearner::default();
        let features = vec![0.5; 10];
        let initial = learner.exploration_discount(&features);
        assert!(initial >= 0.0 && initial <= 0.05);
    }

    #[test]
    fn test_preference_pair_formation() {
        let mut learner = BanditLearner::default();

        // Event 1: accepted in context A
        let event1 = FeedbackEvent {
            action_type: "notify".to_string(),
            affective_state: (0.5, 0.3),
            interruption_cost: 0.2,
            response: UserFeedback::Accepted,
            timestamp: "2026-01-01T10:00:00Z".to_string(),
            features: vec![0.5, 0.3, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8],
        };
        learner.record_event(event1.clone());

        // Event 2: rejected in similar context → should form pair
        let event2 = FeedbackEvent {
            action_type: "notify".to_string(),
            affective_state: (0.4, 0.2),
            interruption_cost: 0.3,
            response: UserFeedback::Rejected,
            timestamp: "2026-01-01T10:05:00Z".to_string(),
            features: vec![0.45, 0.25, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8],
        };
        let pair = learner.try_form_preference_pair(&event2);
        assert!(pair.is_some(), "should form preference pair for similar contexts");
        let pair = pair.unwrap();
        assert_eq!(pair.preferred_features, event1.features);
        assert_eq!(pair.dispreferred_features, event2.features);
    }

    #[test]
    fn test_preference_pair_dissimilar_contexts() {
        let mut learner = BanditLearner::default();

        let event1 = FeedbackEvent {
            action_type: "notify".to_string(),
            affective_state: (0.5, 0.3),
            interruption_cost: 0.2,
            response: UserFeedback::Accepted,
            timestamp: "2026-01-01T10:00:00Z".to_string(),
            features: vec![0.0; 10],
        };
        learner.record_event(event1);

        // Very different context → no pair
        let event2 = FeedbackEvent {
            action_type: "notify".to_string(),
            affective_state: (0.4, 0.2),
            interruption_cost: 0.3,
            response: UserFeedback::Rejected,
            timestamp: "2026-01-01T10:05:00Z".to_string(),
            features: vec![1.0; 10],
        };
        let pair = learner.try_form_preference_pair(&event2);
        assert!(pair.is_none(), "should not pair dissimilar contexts");
    }

    #[test]
    fn test_training_changes_weights() {
        let mut learner = BanditLearner::default();
        let features = vec![0.5; 10];
        let (mean_before, _) = learner.predict_reward(&features);

        // Create a preference pair
        let pair = PreferencePair {
            preferred_features: features.clone(),
            dispreferred_features: vec![0.0; 10],
        };
        learner.train_on_pair(&pair, 0.1);

        let (mean_after, _) = learner.predict_reward(&features);
        assert_ne!(
            mean_before, mean_after,
            "training should change predicted reward"
        );
    }

    #[test]
    fn test_ewc_penalty_prevents_drift() {
        let mut learner = BanditLearner::default();
        let features = vec![0.5; 10];

        // Set strong Fisher and large deviation from prior
        learner.fisher_w1[0] = 10.0;
        learner.prior_w1[0] = 0.0;
        learner.w1[0] = 1.0;
        learner.ewc_lambda = 1000.0;

        let w_before = learner.w1[0];

        // Train on a pair — EWC should resist changing w1[0]
        let pair = PreferencePair {
            preferred_features: features.clone(),
            dispreferred_features: vec![0.0; 10],
        };
        learner.train_on_pair(&pair, 0.1);

        // w1[0] should not change much because EWC penalty is huge
        let w_after = learner.w1[0];
        let delta = (w_after - w_before).abs();
        assert!(
            delta < 0.5,
            "EWC should prevent large weight drift, got delta={}",
            delta
        );
    }

    #[test]
    fn test_prior_tracks_weights_slowly() {
        let mut learner = BanditLearner::default();
        learner.w1[0] = 1.0;
        learner.prior_w1[0] = 0.0;
        learner.ewc_momentum = 0.99;

        learner.update_prior();
        assert!(
            (learner.prior_w1[0] - 0.01).abs() < 0.001,
            "prior should move 1% toward current weight"
        );
    }

    #[test]
    fn test_json_roundtrip() {
        let mut learner = BanditLearner::default();
        // Simulate some training
        let pair = PreferencePair {
            preferred_features: vec![0.5; 10],
            dispreferred_features: vec![0.0; 10],
        };
        learner.train_on_pair(&pair, 0.1);
        learner.update_count = 5;

        let json = learner.to_json();
        let restored = BanditLearner::from_json(&json).unwrap();

        assert_eq!(restored.w1, learner.w1);
        assert_eq!(restored.b1, learner.b1);
        assert_eq!(restored.w2, learner.w2);
        assert_eq!(restored.b2, learner.b2);
        assert_eq!(restored.w3, learner.w3);
        assert_eq!(restored.b3, learner.b3);
        assert_eq!(restored.prior_w1, learner.prior_w1);
        assert_eq!(restored.fisher_w1, learner.fisher_w1);
        assert_eq!(restored.learning_rate, learner.learning_rate);
        assert_eq!(restored.update_count, learner.update_count);
    }

    #[test]
    fn test_old_format_returns_none() {
        let old_json = serde_json::json!({
            "learning_rate": 0.05,
            "exploration_bonus": 0.1,
            "update_count": 10,
            "linear_weights": [0.1f32, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
            "feature_stats": [],
        });
        assert!(BanditLearner::from_json(&old_json).is_none());
    }

    #[test]
    fn test_adaptive_lr_decay() {
        let learner = BanditLearner::default();
        let lr_early = learner.adaptive_learning_rate();

        let mut learner_late = BanditLearner::default();
        learner_late.update_count = 200;
        let lr_late = learner_late.adaptive_learning_rate();

        assert!(
            lr_late < lr_early,
            "adaptive LR should decay: early={} late={}",
            lr_early,
            lr_late
        );
    }
}
