// ashley-core/src/eu/bandit.rs
// Contextual Bandit feedback loop for perceptron weight learning.
//
// When Ashley takes a proactive action, the user's response is classified
// as a reward signal. The bandit updates the perceptron weights so that
// future interruption decisions better match the user's actual preferences.
//
// Uses a simplified LinUCB (Linear Upper Confidence Bound) approach:
//   - Maintains a ridge regression model per feature
//   - Updates weights via online gradient descent
//   - Encourages exploration via confidence bonuses

use serde::{Deserialize, Serialize};

const DEFAULT_FEATURE_COUNT: usize = 10;

/// User response classification.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub enum UserFeedback {
    /// Explicitly accepted ("yes", "thanks", "do it")
    Accepted,
    /// Explicitly rejected ("no", "stop", "not now")
    Rejected,
    /// Ignored (no response within cooldown window)
    Ignored,
    /// Ambiguous/neutral (short responses like "ok", "maybe")
    Neutral,
}

/// A single feedback event for learning.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FeedbackEvent {
    pub action_type: String,
    pub affective_state: (f32, f32), // (valence, arousal)
    pub interruption_cost: f32,
    pub response: UserFeedback,
    pub timestamp: String,
}

/// Contextual Bandit learner for the EU perceptron.
#[derive(Clone, Debug)]
pub struct BanditLearner {
    /// Learning rate for weight updates.
    pub learning_rate: f32,
    /// Confidence bonus for exploration (higher = more exploration).
    pub exploration_bonus: f32,
    /// Running statistics per feature for adaptive normalization.
    feature_stats: Vec<RunningStat>,
    /// Lightweight linear preference model used alongside the MLP gatekeeper.
    pub linear_weights: Vec<f32>,
    /// Total updates applied.
    pub update_count: u64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
struct RunningStat {
    mean: f32,
    var: f32,
    count: u32,
}

impl RunningStat {
    fn new() -> Self {
        Self {
            mean: 0.0,
            var: 1.0,
            count: 0,
        }
    }

    fn update(&mut self, value: f32) {
        self.count += 1;
        let delta = value - self.mean;
        self.mean += delta / self.count as f32;
        let delta2 = value - self.mean;
        self.var =
            (self.var * (self.count as f32 - 1.0) + delta * delta2).max(0.01) / self.count as f32;
    }
}

impl Default for BanditLearner {
    fn default() -> Self {
        Self {
            learning_rate: 0.05,
            exploration_bonus: 0.1,
            feature_stats: vec![RunningStat::new(); DEFAULT_FEATURE_COUNT],
            linear_weights: vec![0.0; DEFAULT_FEATURE_COUNT],
            update_count: 0,
        }
    }
}

impl BanditLearner {
    pub fn adaptive_learning_rate(&self) -> f32 {
        self.learning_rate / (1.0 + self.update_count as f32 / 100.0)
    }

    pub fn record_update(&mut self, features: &[f32]) {
        for (i, feature) in features.iter().enumerate() {
            if i < self.feature_stats.len() {
                self.feature_stats[i].update(*feature);
            }
        }

        self.update_count += 1;
    }

    /// Update a caller-provided linear weight vector and record feature stats.
    pub fn update_weights(&mut self, weights: &mut [f32], features: &[f32], reward: f32) {
        let adaptive_lr = self.adaptive_learning_rate();
        for (w, x) in weights.iter_mut().zip(features.iter()) {
            if x.abs() > 0.01 {
                *w += adaptive_lr * reward * x;
            }
        }
        self.record_update(features);
    }

    /// Update the learner's persisted linear model for the observed context.
    pub fn update_linear_model(&mut self, features: &[f32], reward: f32) {
        if self.linear_weights.len() < features.len() {
            self.linear_weights.resize(features.len(), 0.0);
        }

        let mut weights = std::mem::take(&mut self.linear_weights);
        self.update_weights(&mut weights, features, reward);
        self.linear_weights = weights;
    }

    /// Classify a raw user response text into a feedback category.
    ///
    /// This is the "reward extractor" — it turns natural language into
    /// a numerical signal without requiring explicit thumbs-up/down UI.
    pub fn classify_response(user_msg: &str, response_latency_ms: u64) -> UserFeedback {
        let lower = user_msg.to_lowercase().trim().to_string();

        // Explicit acceptance signals
        let accept_words = &[
            "yes", "sure", "please", "thanks", "great", "do it", "go ahead", "awesome",
        ];
        if accept_words.iter().any(|&w| lower.contains(w)) {
            return UserFeedback::Accepted;
        }

        // Explicit rejection signals
        let reject_words = &[
            "no", "stop", "don't", "not now", "later", "shut up", "quiet", "enough",
        ];
        if reject_words.iter().any(|&w| lower.contains(w)) {
            return UserFeedback::Rejected;
        }

        // Ambiguous / neutral
        if lower.len() < 10 && (lower == "ok" || lower == "okay" || lower == "k" || lower == "fine")
        {
            return UserFeedback::Neutral;
        }

        // Ignored: no substantive response within cooldown
        if lower.is_empty() || response_latency_ms > 300_000 {
            // 5 min
            return UserFeedback::Ignored;
        }

        UserFeedback::Neutral
    }

    /// Compute the reward signal from a feedback classification.
    ///
    /// Returns a scalar in roughly [-1.5, +1.0]:
    ///   Accepted  → +1.0  (strong positive reinforcement)
    ///   Neutral   → +0.1  (weak positive — at least they engaged)
    ///   Ignored   → -0.5  (negative — interruption wasted attention)
    ///   Rejected  → -1.5  (strong negative — violated boundaries)
    pub fn reward_for(feedback: UserFeedback) -> f32 {
        match feedback {
            UserFeedback::Accepted => 1.0,
            UserFeedback::Neutral => 0.1,
            UserFeedback::Ignored => -0.5,
            UserFeedback::Rejected => -1.5,
        }
    }

    /// Compute exploration bonus for a given context.
    ///
    /// Returns a small perturbation vector that encourages trying
    /// slightly different weights when in unfamiliar emotional territory.
    pub fn exploration_vector(&self, features: &[f32]) -> Vec<f32> {
        features
            .iter()
            .enumerate()
            .map(|(i, x)| {
                let uncertainty = if i < self.feature_stats.len() {
                    (self.feature_stats[i].var + 0.01).sqrt()
                } else {
                    1.0
                };
                self.exploration_bonus * uncertainty * x.signum()
            })
            .collect()
    }

    pub fn exploration_discount(&self, features: &[f32]) -> f32 {
        let active = features.iter().filter(|x| x.abs() > 0.01).count();
        if active == 0 {
            return 0.0;
        }

        let energy = self
            .exploration_vector(features)
            .into_iter()
            .map(|x| x * x)
            .sum::<f32>()
            / active as f32;

        energy.sqrt().min(0.05)
    }

    /// Serialize learner state to JSON for persistence in Aurora.
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "learning_rate": self.learning_rate,
            "exploration_bonus": self.exploration_bonus,
            "update_count": self.update_count,
            "linear_weights": self.linear_weights,
            "feature_stats": self.feature_stats.iter().map(|s| serde_json::json!({
                "mean": s.mean,
                "var": s.var,
                "count": s.count,
            })).collect::<Vec<_>>(),
        })
    }

    /// Deserialize learner state from JSON.
    pub fn from_json(value: &serde_json::Value) -> Option<Self> {
        let lr = value.get("learning_rate")?.as_f64()? as f32;
        let bonus = value.get("exploration_bonus")?.as_f64()? as f32;
        let count = value.get("update_count")?.as_u64()?;
        let stats = value.get("feature_stats")?.as_array()?;
        let linear_weights = value
            .get("linear_weights")
            .and_then(|weights| weights.as_array())
            .map(|weights| {
                weights
                    .iter()
                    .filter_map(|weight| weight.as_f64().map(|w| w as f32))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_else(|| vec![0.0; DEFAULT_FEATURE_COUNT]);

        let mut feature_stats = Vec::with_capacity(stats.len());
        for s in stats {
            let mean = s.get("mean")?.as_f64()? as f32;
            let var = s.get("var")?.as_f64()? as f32;
            let c = s.get("count")?.as_u64()? as u32;
            feature_stats.push(RunningStat {
                mean,
                var,
                count: c,
            });
        }

        Some(Self {
            learning_rate: lr,
            exploration_bonus: bonus,
            feature_stats,
            linear_weights,
            update_count: count,
        })
    }
}

/// A feedback buffer that batches events before applying weight updates.
/// This smooths out noise from single interactions.
#[derive(Clone, Debug)]
pub struct FeedbackBuffer {
    events: Vec<FeedbackEvent>,
    /// Minimum events before applying a batch update.
    batch_size: usize,
}

impl FeedbackBuffer {
    pub fn new(batch_size: usize) -> Self {
        Self {
            events: Vec::new(),
            batch_size,
        }
    }

    pub fn push(&mut self, event: FeedbackEvent) -> bool {
        self.events.push(event);
        self.events.len() >= self.batch_size
    }

    /// Compute average reward for the batch and clear.
    pub fn drain_batch(&mut self) -> Vec<FeedbackEvent> {
        let drained = self.events.drain(..).collect();
        drained
    }

    pub fn is_empty(&self) -> bool {
        self.events.is_empty()
    }
}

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
            BanditLearner::classify_response("", 600_000), // 10 min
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
    fn test_adaptive_lr_decay() {
        let mut learner = BanditLearner::default();
        let mut weights = vec![0.0; 3];
        let features = vec![1.0, 1.0, 1.0];

        // First update
        learner.update_weights(&mut weights, &features, 1.0);
        let delta_early = weights[0];

        // Second update
        let w_after_first = weights[0];
        learner.update_weights(&mut weights, &features, 1.0);
        let delta_second = weights[0] - w_after_first;

        // Many more updates
        for _ in 0..200 {
            learner.update_weights(&mut weights, &features, 1.0);
        }

        // Final update
        let w_before_last = weights[0];
        learner.update_weights(&mut weights, &features, 1.0);
        let delta_late = weights[0] - w_before_last;

        // The per-step delta should decrease over time due to adaptive LR decay
        assert!(
            delta_late < delta_early,
            "late delta ({}) should be smaller than early delta ({})",
            delta_late,
            delta_early
        );
        assert!(
            delta_late < delta_second,
            "late delta ({}) should be smaller than second delta ({})",
            delta_late,
            delta_second
        );
    }

    #[test]
    fn test_json_roundtrip() {
        let learner = BanditLearner::default();
        let json = learner.to_json();
        let restored = BanditLearner::from_json(&json).unwrap();
        assert_eq!(restored.learning_rate, learner.learning_rate);
        assert_eq!(restored.exploration_bonus, learner.exploration_bonus);
        assert_eq!(restored.update_count, learner.update_count);
    }

    #[test]
    fn test_feedback_buffer_batching() {
        let mut buf = FeedbackBuffer::new(3);
        // Push 2 events — should NOT trigger batch yet
        assert!(!buf.push(FeedbackEvent {
            action_type: "notify".to_string(),
            affective_state: (0.0, 0.0),
            interruption_cost: 0.3,
            response: UserFeedback::Accepted,
            timestamp: String::new(),
        }));
        assert!(!buf.push(FeedbackEvent {
            action_type: "notify".to_string(),
            affective_state: (0.0, 0.0),
            interruption_cost: 0.3,
            response: UserFeedback::Accepted,
            timestamp: String::new(),
        }));
        // 3rd event triggers the batch
        assert!(buf.push(FeedbackEvent {
            action_type: "notify".to_string(),
            affective_state: (0.0, 0.0),
            interruption_cost: 0.3,
            response: UserFeedback::Accepted,
            timestamp: String::new(),
        }));
        let batch = buf.drain_batch();
        assert_eq!(batch.len(), 3);
    }
}
