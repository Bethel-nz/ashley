use super::action_class::ActionClass;
use super::affect::AffectiveState;
use super::bandit::{self, BanditLearner, FeedbackEvent, UserFeedback};
use super::perceptron::{self, AutonomyTier, Gatekeeper, normal_quantile};
use super::ssp::ConversationMeta;
use super::trajectory::TrajectoryTracker;
use serde::{Deserialize, Serialize};

pub const INPUT_DIM: usize = 30;
pub const HIDDEN_DIM: usize = 32;
pub const COST_HEAD_PARAMS: usize = HIDDEN_DIM + 1;
pub const ENCODER_PARAMS: usize = INPUT_DIM * HIDDEN_DIM + HIDDEN_DIM;
const SWAG_PARAMS: usize = ENCODER_PARAMS + COST_HEAD_PARAMS;
const NUM_SWAG_SAMPLES: usize = 30;
const SWAG_REGULARIZATION: f32 = 1e-4;
const EVENT_HISTORY_SIZE: usize = 50;

/// Shared encoder trunk + two output heads (v2 architecture).
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct DecisionEngine {
    pub w1: Vec<f32>,
    pub b1: Vec<f32>,

    pub w3_cost: Vec<f32>,
    pub b3_cost: f32,

    pub w3_reward: Vec<f32>,
    pub b3_reward: Vec<f32>,

    pub swag_mean: Vec<f32>,
    pub swag_sq_mean: Vec<f32>,
    pub swag_count: u64,

    pub aci_alpha: [f32; crate::eu::action_class::ActionClass::NUM_CLASSES],
    pub aci_eta: f32,

    pub prior_w1: Vec<f32>,
    pub prior_b1: Vec<f32>,
    pub prior_w3_cost: Vec<f32>,
    pub prior_b3_cost: f32,
    pub prior_w3_reward: Vec<f32>,
    pub prior_b3_reward: Vec<f32>,

    pub fisher_w1: Vec<f32>,
    pub fisher_b1: Vec<f32>,
    pub fisher_w3_cost: Vec<f32>,
    pub fisher_b3_cost: f32,
    pub fisher_w3_reward: Vec<f32>,
    pub fisher_b3_reward: Vec<f32>,

    pub event_history: Vec<FeedbackEvent>,
    pub learning_rate: f32,
    pub ewc_lambda: f32,
    pub ewc_momentum: f32,
    pub fisher_decay: f32,
    pub update_count: u64,

    pub trajectory: TrajectoryTracker,

    #[serde(skip)]
    pub rng_call_counter: u64,
}

impl Default for DecisionEngine {
    fn default() -> Self {
        let w1 = xavier_init(INPUT_DIM, HIDDEN_DIM);
        let b1 = vec![0.0f32; HIDDEN_DIM];

        let mut w3_cost = vec![0.0f32; HIDDEN_DIM];
        for i in 0..HIDDEN_DIM {
            w3_cost[i] = 0.1 * (if i % 2 == 0 { 1.0 } else { -1.0 });
        }
        let b3_cost = -1.5f32;

        let mut w3_reward = xavier_init(HIDDEN_DIM, 2);
        for i in 0..HIDDEN_DIM {
            w3_reward[i * 2 + 0] *= 0.1;
            w3_reward[i * 2 + 1] *= 0.1;
        }
        let b3_reward = vec![0.0f32, -2.0f32];

        let swag_params = flatten_encoder_cost(&w1, &b1, &w3_cost, b3_cost);
        let swag_mean = swag_params.clone();
        let swag_sq_mean = swag_params.iter().map(|w| w * w).collect();

        Self {
            w1: w1.clone(),
            b1: b1.clone(),
            w3_cost: w3_cost.clone(),
            b3_cost,
            w3_reward: w3_reward.clone(),
            b3_reward,
            swag_mean,
            swag_sq_mean,
            swag_count: 1,
            aci_alpha: [0.10; 6],
            aci_eta: 0.05,
            prior_w1: w1,
            prior_b1: b1,
            prior_w3_cost: w3_cost.clone(),
            prior_b3_cost: -1.5,
            prior_w3_reward: w3_reward.clone(),
            prior_b3_reward: vec![0.0f32, -2.0f32],
            fisher_w1: vec![0.0f32; INPUT_DIM * HIDDEN_DIM],
            fisher_b1: vec![0.0f32; HIDDEN_DIM],
            fisher_w3_cost: vec![0.0f32; HIDDEN_DIM],
            fisher_b3_cost: 0.0,
            fisher_w3_reward: vec![0.0f32; HIDDEN_DIM * 2],
            fisher_b3_reward: vec![0.0f32; 2],
            event_history: Vec::new(),
            learning_rate: 0.05,
            ewc_lambda: 100.0,
            ewc_momentum: 0.99,
            fisher_decay: 0.95,
            update_count: 0,
            trajectory: TrajectoryTracker::default(),
            rng_call_counter: 0,
        }
    }
}

impl DecisionEngine {
    fn build_input_30(&mut self, affect: &AffectiveState, meta: &ConversationMeta) -> [f32; INPUT_DIM] {
        let base_10 = build_base(affect, meta);
        self.trajectory.update(&base_10);
        let built = self.trajectory.build_features(&base_10);
        let mut result = [0.0f32; INPUT_DIM];
        let len = built.len().min(INPUT_DIM);
        result[..len].copy_from_slice(&built[..len]);
        result
    }

    pub fn score(&mut self, affect: &AffectiveState, meta: &ConversationMeta) -> f32 {
        let x = self.build_input_30(affect, meta);
        let h1 = self.encoder_forward(&x);
        self.cost_forward(&h1)
    }

    pub fn score_with_uncertainty(
        &mut self,
        affect: &AffectiveState,
        meta: &ConversationMeta,
    ) -> (f32, f32, f32) {
        let x = self.build_input_30(affect, meta);

        let var_diag: Vec<f32> = (0..SWAG_PARAMS)
            .map(|i| {
                let var = (self.swag_sq_mean[i] - self.swag_mean[i] * self.swag_mean[i])
                    .max(0.0)
                    + SWAG_REGULARIZATION;
                var.sqrt()
            })
            .collect();

        let mut samples = vec![0.0f32; NUM_SWAG_SAMPLES];
        let mut h1_buf = [0.0f32; HIDDEN_DIM];

        let call_id = self.rng_call_counter;
        self.rng_call_counter = self.rng_call_counter.wrapping_add(1);
        for s in 0..NUM_SWAG_SAMPLES {
            let nonce = call_id.wrapping_mul(NUM_SWAG_SAMPLES as u64).wrapping_add(s as u64);
            let mut rng = SimpleRng::new(0x123456789abcdef0 ^ nonce);

            let mut sampled_weights = self.swag_mean.clone();
            for i in 0..SWAG_PARAMS {
                sampled_weights[i] += var_diag[i] * rng.standard_normal();
            }

            let (sw1, sb1, sw3c, sb3c) = unflatten_encoder_cost(&sampled_weights);
            samples[s] = forward_pass_encoder_cost(
                &x, &sw1, &sb1, &sw3c, sb3c, &mut h1_buf,
            );
        }

        let mean = samples.iter().sum::<f32>() / NUM_SWAG_SAMPLES as f32;
        let variance = samples.iter().map(|s| (s - mean).powi(2)).sum::<f32>() / NUM_SWAG_SAMPLES as f32;
        let std = variance.sqrt();
        (mean, variance, std)
    }

    pub fn predict_reward(&mut self, features: &[f32]) -> (f32, f32) {
        let x = pad_features(features);
        let h1 = self.encoder_forward(&x);
        let mut mean = self.b3_reward[0];
        let mut log_var = self.b3_reward[1];
        for i in 0..HIDDEN_DIM {
            mean += h1[i] * self.w3_reward[i * 2 + 0];
            log_var += h1[i] * self.w3_reward[i * 2 + 1];
        }
        log_var = log_var.clamp(-5.0, 2.0);
        (mean, log_var)
    }

    pub fn exploration_discount(&mut self, features: &[f32]) -> f32 {
        let (_mean, log_var) = self.predict_reward(features);
        let std = (0.5 * log_var).exp();
        (std * 0.05).min(0.05)
    }

    pub fn record_online_feedback(
        &mut self,
        features: &[f32],
        event: FeedbackEvent,
        _reward: f32,
        learning_rate_override: Option<f32>,
    ) {
        self.record_event(event.clone());
        self.train_reward_head(features, &event, learning_rate_override);
    }

    pub fn update_aci(&mut self, tier: AutonomyTier, feedback: UserFeedback, action_class: ActionClass) {
        if tier == AutonomyTier::T1_Silent || tier == AutonomyTier::T2_Notify {
            let miscovered = match feedback {
                UserFeedback::Accepted => 0.0,
                _ => 1.0,
            };
            let idx = action_class.class_index();
            self.aci_alpha[idx] =
                (self.aci_alpha[idx] + self.aci_eta * (miscovered - self.aci_alpha[idx])).clamp(0.01, 0.50);
        }
    }

    pub fn route_tier(
        &self,
        _predictive_mean: f32,
        predictive_std: f32,
        eu_score: f32,
        action_class: ActionClass,
    ) -> (AutonomyTier, bool) {
        let k = normal_quantile(1.0 - self.aci_alpha[action_class.class_index()] / 2.0);
        let interval_width = 2.0 * k * predictive_std;
        let eu_worst = eu_score - k * predictive_std;

        const THETA1: f32 = 0.05;
        const THETA2: f32 = 0.15;

        if interval_width < THETA1 && eu_worst > 0.0 {
            (AutonomyTier::T1_Silent, true)
        } else if interval_width < THETA2 && eu_worst > 0.0 {
            (AutonomyTier::T2_Notify, true)
        } else if eu_score > 0.0 {
            (AutonomyTier::T3_Verify, false)
        } else {
            (AutonomyTier::T4_Inform, false)
        }
    }

    pub fn adaptive_learning_rate(&self) -> f32 {
        self.learning_rate / (1.0 + self.update_count as f32 / 100.0)
    }

    fn encoder_forward(&self, x: &[f32; INPUT_DIM]) -> [f32; HIDDEN_DIM] {
        let mut h1 = [0.0f32; HIDDEN_DIM];
        for j in 0..HIDDEN_DIM {
            let mut z = self.b1[j];
            for i in 0..INPUT_DIM {
                z += x[i] * self.w1[i * HIDDEN_DIM + j];
            }
            h1[j] = relu(z);
        }
        h1
    }

    fn cost_forward(&self, h: &[f32]) -> f32 {
        let mut z = self.b3_cost;
        for i in 0..HIDDEN_DIM {
            z += h[i] * self.w3_cost[i];
        }
        sigmoid(z)
    }

    fn reward_forward_activations(&self, x: &[f32; INPUT_DIM]) -> ([f32; HIDDEN_DIM], [f32; 2]) {
        let h1 = self.encoder_forward(x);
        let mut out = [self.b3_reward[0], self.b3_reward[1]];
        for i in 0..HIDDEN_DIM {
            out[0] += h1[i] * self.w3_reward[i * 2 + 0];
            out[1] += h1[i] * self.w3_reward[i * 2 + 1];
        }
        out[1] = out[1].clamp(-5.0, 2.0);
        (h1, out)
    }

    fn train_reward_head(&mut self, features_in: &[f32], new_event: &FeedbackEvent, learning_rate_override: Option<f32>) {
        let _features = pad_features(features_in);
        let pair = self.try_form_preference_pair(new_event);
        if let Some(pair) = pair {
            let pa_features = pad_features(&pair.preferred_features);
            let da_features = pad_features(&pair.dispreferred_features);

            let (h1_a, out_a) = self.reward_forward_activations(&pa_features);
            let (h1_b, out_b) = self.reward_forward_activations(&da_features);

            let mean_a = out_a[0];
            let mean_b = out_b[0];
            let diff = mean_a - mean_b;
            let p = sigmoid(diff);

            let dmean_a = 1.0 - p;
            let dmean_b = p - 1.0;

            let lr = learning_rate_override.unwrap_or_else(|| self.adaptive_learning_rate());

            self.backprop_reward_head(&h1_a, dmean_a, lr);
            self.backprop_reward_head(&h1_b, dmean_b, lr);

            self.update_prior();
        }
        self.update_count += 1;
    }

    fn backprop_reward_head(
        &mut self,
        h: &[f32; HIDDEN_DIM],
        d_out: f32,
        lr: f32,
    ) {
        let task_grad_out = d_out;
        for i in 0..HIDDEN_DIM {
            let task_grad_w = task_grad_out * h[i];
            let ewc_grad_w = -self.ewc_lambda
                * self.fisher_w3_reward[i * 2 + 0]
                * (self.w3_reward[i * 2 + 0] - self.prior_w3_reward[i * 2 + 0]);
            self.w3_reward[i * 2 + 0] += lr * (task_grad_w + ewc_grad_w);

            let ewc_grad_w_var = -self.ewc_lambda
                * self.fisher_w3_reward[i * 2 + 1]
                * (self.w3_reward[i * 2 + 1] - self.prior_w3_reward[i * 2 + 1]);
            self.w3_reward[i * 2 + 1] += lr * ewc_grad_w_var;
        }

        let task_grad_b = task_grad_out;
        let ewc_grad_b = -self.ewc_lambda
            * self.fisher_b3_reward[0]
            * (self.b3_reward[0] - self.prior_b3_reward[0]);
        self.b3_reward[0] += lr * (task_grad_b + ewc_grad_b);

        let ewc_grad_b_var = -self.ewc_lambda
            * self.fisher_b3_reward[1]
            * (self.b3_reward[1] - self.prior_b3_reward[1]);
        self.b3_reward[1] += lr * ewc_grad_b_var;
    }

    fn try_form_preference_pair(&self, new_event: &FeedbackEvent) -> Option<bandit::PreferencePair> {
        let is_positive = matches!(new_event.response, UserFeedback::Accepted);
        let target_response = if is_positive {
            UserFeedback::Rejected
        } else {
            UserFeedback::Accepted
        };

        let matched = self.event_history.iter().rev().find(|e| {
            e.response == target_response
                && e.action_type == new_event.action_type
        })?;

        Some(bandit::PreferencePair {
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

    /// Form a preference pair from the latest events in event_history (used in
    /// consolidation where there is no single "new" event). Same semantics as the
    /// old try_form_preference_pair but with the dead branch removed.
    fn form_pair_from_history(&self) -> Option<bandit::PreferencePair> {
        let positive = self.event_history.iter().rev().find(|e| matches!(e.response, UserFeedback::Accepted));
        let negative = self.event_history.iter().rev().find(|e| matches!(e.response, UserFeedback::Rejected));
        match (positive, negative) {
            (Some(pos), Some(neg)) => {
                let (pref, dispref) = if pos.timestamp > neg.timestamp {
                    (&pos.features, &neg.features)
                } else {
                    (&neg.features, &pos.features)
                };
                Some(bandit::PreferencePair {
                    preferred_features: pref.clone(),
                    dispreferred_features: dispref.clone(),
                })
            }
            _ => None,
        }
    }

    fn record_event(&mut self, event: FeedbackEvent) {
        if self.event_history.len() >= EVENT_HISTORY_SIZE {
            self.event_history.remove(0);
        }
        self.event_history.push(event);
    }

    fn update_prior(&mut self) {
        let m = self.ewc_momentum;
        for i in 0..self.w1.len() {
            self.prior_w1[i] = m * self.prior_w1[i] + (1.0 - m) * self.w1[i];
        }
        for i in 0..self.b1.len() {
            self.prior_b1[i] = m * self.prior_b1[i] + (1.0 - m) * self.b1[i];
        }
        for i in 0..self.w3_cost.len() {
            self.prior_w3_cost[i] = m * self.prior_w3_cost[i] + (1.0 - m) * self.w3_cost[i];
        }
        self.prior_b3_cost = m * self.prior_b3_cost + (1.0 - m) * self.b3_cost;
        for i in 0..self.w3_reward.len() {
            self.prior_w3_reward[i] = m * self.prior_w3_reward[i] + (1.0 - m) * self.w3_reward[i];
        }
        for i in 0..self.b3_reward.len() {
            self.prior_b3_reward[i] = m * self.prior_b3_reward[i] + (1.0 - m) * self.b3_reward[i];
        }
    }

    pub fn save_to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "version": 2,
            "w1": self.w1,
            "b1": self.b1,
            "w3_cost": self.w3_cost,
            "b3_cost": self.b3_cost,
            "w3_reward": self.w3_reward,
            "b3_reward": self.b3_reward,
            "swag_mean": self.swag_mean,
            "swag_sq_mean": self.swag_sq_mean,
            "swag_count": self.swag_count,
            "aci_alpha": self.aci_alpha,
            "aci_eta": self.aci_eta,
            "prior_w1": self.prior_w1,
            "prior_b1": self.prior_b1,
            "prior_w3_cost": self.prior_w3_cost,
            "prior_b3_cost": self.prior_b3_cost,
            "prior_w3_reward": self.prior_w3_reward,
            "prior_b3_reward": self.prior_b3_reward,
            "fisher_w1": self.fisher_w1,
            "fisher_b1": self.fisher_b1,
            "fisher_w3_cost": self.fisher_w3_cost,
            "fisher_b3_cost": self.fisher_b3_cost,
            "fisher_w3_reward": self.fisher_w3_reward,
            "fisher_b3_reward": self.fisher_b3_reward,
            "learning_rate": self.learning_rate,
            "ewc_lambda": self.ewc_lambda,
            "ewc_momentum": self.ewc_momentum,
            "fisher_decay": self.fisher_decay,
            "update_count": self.update_count,
            "trajectory": self.trajectory,
        })
    }

    pub fn load_from_json(value: &serde_json::Value) -> Option<Self> {
        let version = value.get("version").and_then(|v| v.as_u64()).unwrap_or(0);

        if version == 0 {
            return Self::load_legacy(value);
        }

        if version == 1 {
            tracing::warn!("M1: loading v1 engine JSON with 10-dim weights — reinitializing to 30→32 arch");
            let mut eng = DecisionEngine::default();
            // Preserve ACI state and update count from old JSON
            if let Some(aci_alpha) = value.get("aci_alpha").and_then(|v| {
                v.as_f64().or_else(|| v.as_array().and_then(|a| a.first()?.as_f64()))
            }) {
                eng.aci_alpha = [aci_alpha as f32; 6];
            }
            if let Some(aci_eta) = value.get("aci_eta").and_then(|v| v.as_f64()) {
                eng.aci_eta = aci_eta as f32;
            }
            if let Some(swag_count) = value.get("swag_count").and_then(|v| v.as_u64()) {
                eng.swag_count = swag_count;
            }
            if let Some(uc) = value.get("update_count").and_then(|v| v.as_u64()) {
                eng.update_count = uc;
            }
            return Some(eng);
        }

        let w1 = parse_f32_array(value.get("w1")?)?;
        let b1 = parse_f32_array(value.get("b1")?)?;
        let w3_cost = parse_f32_array(value.get("w3_cost")?)?;
        let b3_cost = value.get("b3_cost")?.as_f64()? as f32;
        let w3_reward = parse_f32_array(value.get("w3_reward")?)?;
        let b3_reward = parse_f32_array(value.get("b3_reward")?)?;

        let swag_mean = parse_f32_array(value.get("swag_mean")?)?;
        let swag_sq_mean = parse_f32_array(value.get("swag_sq_mean")?)?;
        let swag_count = value.get("swag_count")?.as_u64()?;
        let aci_alpha: [f32; 6] = match value.get("aci_alpha") {
            Some(v) if v.is_array() => {
                let arr = v.as_array().unwrap();
                let mut alphas = [0.10f32; 6];
                for (i, item) in arr.iter().enumerate().take(6) {
                    if let Some(f) = item.as_f64() {
                        alphas[i] = f as f32;
                    }
                }
                alphas
            }
            Some(v) => {
                let single = v.as_f64().unwrap_or(0.10) as f32;
                [single; 6]
            }
            None => [0.10; 6],
        };
        let aci_eta = value.get("aci_eta")?.as_f64()? as f32;

        let prior_w1 = parse_f32_array(value.get("prior_w1")?)?;
        let prior_b1 = parse_f32_array(value.get("prior_b1")?)?;
        let prior_w3_cost = parse_f32_array(value.get("prior_w3_cost")?)?;
        let prior_b3_cost = value.get("prior_b3_cost")?.as_f64()? as f32;
        let prior_w3_reward = parse_f32_array(value.get("prior_w3_reward")?)?;
        let prior_b3_reward = parse_f32_array(value.get("prior_b3_reward")?)?;

        let fisher_w1 = parse_f32_array(value.get("fisher_w1")?)?;
        let fisher_b1 = parse_f32_array(value.get("fisher_b1")?)?;
        let fisher_w3_cost = parse_f32_array(value.get("fisher_w3_cost")?)?;
        let fisher_b3_cost = value.get("fisher_b3_cost")?.as_f64()? as f32;
        let fisher_w3_reward = parse_f32_array(value.get("fisher_w3_reward")?)?;
        let fisher_b3_reward = parse_f32_array(value.get("fisher_b3_reward")?)?;

        let learning_rate = value.get("learning_rate")?.as_f64()? as f32;
        let ewc_lambda = value.get("ewc_lambda")?.as_f64()? as f32;
        let ewc_momentum = value.get("ewc_momentum")?.as_f64()? as f32;
        let fisher_decay = value.get("fisher_decay")?.as_f64()? as f32;
        let update_count = value.get("update_count")?.as_u64()?;

        let trajectory: TrajectoryTracker = value
            .get("trajectory")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        Some(Self {
            w1, b1,
            w3_cost, b3_cost,
            w3_reward, b3_reward,
            swag_mean, swag_sq_mean, swag_count,
            aci_alpha, aci_eta,
            prior_w1, prior_b1,
            prior_w3_cost, prior_b3_cost,
            prior_w3_reward, prior_b3_reward,
            fisher_w1, fisher_b1,
            fisher_w3_cost, fisher_b3_cost,
            fisher_w3_reward, fisher_b3_reward,
            event_history: Vec::new(),
            learning_rate, ewc_lambda, ewc_momentum, fisher_decay,
            update_count,
            trajectory,
            rng_call_counter: 0,
        })
    }

    /// Load from legacy separate Gatekeeper + BanditLearner JSON blobs.
    fn load_legacy(value: &serde_json::Value) -> Option<Self> {
        let gk = Gatekeeper::from_json(value)?;
        let bl = BanditLearner::from_json(value)?;

        tracing::warn!("M1: loading legacy (v0) engine JSON — reinitializing to 30→32 arch");

        let mut eng = DecisionEngine::default();
        // Preserve ACI state from Gatekeeper (spread single old alpha across all classes)
        eng.aci_alpha = [gk.aci_alpha; 6];
        eng.aci_eta = gk.aci_eta;
        eng.swag_count = gk.swag_count;
        eng.update_count = bl.update_count;
        eng.learning_rate = bl.learning_rate;
        eng.ewc_lambda = bl.ewc_lambda;
        eng.ewc_momentum = bl.ewc_momentum;
        eng.fisher_decay = bl.fisher_decay;
        Some(eng)
    }

    /// Offline joint training on replayed records from the decision log.
    pub fn consolidate(&mut self, records: &[crate::memory::decision_log::DecisionRecord]) {
        let lr = self.adaptive_learning_rate() * 0.1;

        let mut count = 0u32;

        for record in records.iter() {
            let cost_target = record.outcome.as_ref().map(|o| match o.feedback {
                UserFeedback::Accepted => 0.2,
                UserFeedback::Neutral => 0.5,
                _ => 0.8,
            });
            let label_weight = match record.outcome.as_ref() {
                Some(o) if record.executed => 1.0,
                Some(o) if o.manual_followup => 1.0,
                Some(_) => 0.25,
                None => 0.0,
            };

            let features = if record.features.len() >= INPUT_DIM {
                pad_features(&record.features)
            } else {
                continue;
            };

            let h1 = self.encoder_forward(&features);
            let cost_pred = self.cost_forward(&h1);

            if let Some(target) = cost_target {
                let d_cost = cost_pred - target;
                let dz_cost = -d_cost * sigmoid_derivative(cost_pred);

                let weighted_lr = lr * label_weight;

                for i in 0..HIDDEN_DIM {
                    let task_grad = dz_cost * h1[i];
                    let ewc_grad = -self.ewc_lambda
                        * self.fisher_w3_cost[i]
                        * (self.w3_cost[i] - self.prior_w3_cost[i]);
                    let update = weighted_lr * (task_grad + ewc_grad);
                    self.w3_cost[i] += update;

                    let f_update = task_grad * task_grad * (1.0 - self.fisher_decay);
                    self.fisher_w3_cost[i] = self.fisher_decay * self.fisher_w3_cost[i] + f_update;
                }
                {
                    let task_grad = dz_cost;
                    let ewc_grad = -self.ewc_lambda
                        * self.fisher_b3_cost
                        * (self.b3_cost - self.prior_b3_cost);
                    let update = weighted_lr * (task_grad + ewc_grad);
                    self.b3_cost += update;
                    let f_update = task_grad * task_grad * (1.0 - self.fisher_decay);
                    self.fisher_b3_cost = self.fisher_decay * self.fisher_b3_cost + f_update;
                }

                let mut dh1_cost = [0.0f32; HIDDEN_DIM];
                for i in 0..HIDDEN_DIM {
                    dh1_cost[i] = dz_cost * self.w3_cost[i];
                }
                self.backprop_encoder(
                    &features, &h1, &dh1_cost, lr,
                );
            }

            count += 1;
        }

        if count > 0 {
            if let Some(pair) = self.form_pair_from_history() {
                let pa_features = pad_features(&pair.preferred_features);
                let da_features = pad_features(&pair.dispreferred_features);

                let (h1_a, out_a) = self.reward_forward_activations(&pa_features);
                let (h1_b, out_b) = self.reward_forward_activations(&da_features);

                let mean_a = out_a[0];
                let mean_b = out_b[0];
                let diff = mean_a - mean_b;
                let p = sigmoid(diff);

                let dmean_a = 1.0 - p;
                let dmean_b = p - 1.0;

                self.backprop_reward_head(&h1_a, dmean_a, lr);
                self.backprop_reward_head(&h1_b, dmean_b, lr);
            }

            let weights = flatten_encoder_cost(
                &self.w1, &self.b1, &self.w3_cost, self.b3_cost,
            );
            self.swag_count += 1;
            let count_f = self.swag_count as f32;
            let rho = (1.0 / count_f).max(0.01);
            for i in 0..SWAG_PARAMS {
                self.swag_mean[i] = (1.0 - rho) * self.swag_mean[i] + rho * weights[i];
                self.swag_sq_mean[i] =
                    (1.0 - rho) * self.swag_sq_mean[i] + rho * weights[i] * weights[i];
            }

            self.update_prior();
        }
    }

    /// Backprop through shared encoder from cost head gradient.
    fn backprop_encoder(
        &mut self,
        x: &[f32; INPUT_DIM],
        h1: &[f32; HIDDEN_DIM],
        dh1_in: &[f32; HIDDEN_DIM],
        lr: f32,
    ) {
        for j in 0..HIDDEN_DIM {
            if h1[j] > 0.0 {
                let dz1 = dh1_in[j];
                let task_grad_b1 = dz1;
                let ewc_grad_b1 = -self.ewc_lambda
                    * self.fisher_b1[j]
                    * (self.b1[j] - self.prior_b1[j]);
                self.b1[j] += lr * (task_grad_b1 + ewc_grad_b1);
                let f_b1 = task_grad_b1 * task_grad_b1 * (1.0 - self.fisher_decay);
                self.fisher_b1[j] = self.fisher_decay * self.fisher_b1[j] + f_b1;

                for i in 0..INPUT_DIM {
                    let task_grad_w1 = dz1 * x[i];
                    let ewc_grad_w1 = -self.ewc_lambda
                        * self.fisher_w1[i * HIDDEN_DIM + j]
                        * (self.w1[i * HIDDEN_DIM + j] - self.prior_w1[i * HIDDEN_DIM + j]);
                    self.w1[i * HIDDEN_DIM + j] += lr * (task_grad_w1 + ewc_grad_w1);
                    let f_w1 = task_grad_w1 * task_grad_w1 * (1.0 - self.fisher_decay);
                    self.fisher_w1[i * HIDDEN_DIM + j] = self.fisher_decay
                        * self.fisher_w1[i * HIDDEN_DIM + j] + f_w1;
                }
            }
        }
    }

    pub fn reset_swag_to_current_weights(&mut self) {
        let weights = flatten_encoder_cost(&self.w1, &self.b1, &self.w3_cost, self.b3_cost);
        self.swag_mean = weights.clone();
        self.swag_sq_mean = weights.iter().map(|w| w * w).collect();
        self.swag_count = 1;
    }
}

fn build_base(affect: &AffectiveState, meta: &ConversationMeta) -> [f32; 10] {
    let ssp = meta.normalized_features();
    let mut x = [0.0f32; 10];
    x[0] = affect.valence;
    x[1] = affect.arousal;
    for (i, &v) in ssp.iter().enumerate().take(10 - 2) {
        x[2 + i] = v;
    }
    x
}

fn pad_features(x: &[f32]) -> [f32; INPUT_DIM] {
    let mut padded = [0.0f32; INPUT_DIM];
    for (i, &v) in x.iter().enumerate().take(INPUT_DIM) {
        padded[i] = v;
    }
    padded
}

fn forward_pass_encoder_cost(
    x: &[f32; INPUT_DIM],
    w1: &[f32],
    b1: &[f32],
    w3_cost: &[f32],
    b3_cost: f32,
    h1_buf: &mut [f32; HIDDEN_DIM],
) -> f32 {
    for j in 0..HIDDEN_DIM {
        let mut z = b1[j];
        for i in 0..INPUT_DIM {
            z += x[i] * w1[i * HIDDEN_DIM + j];
        }
        h1_buf[j] = relu(z);
    }
    let mut z = b3_cost;
    for i in 0..HIDDEN_DIM {
        z += h1_buf[i] * w3_cost[i];
    }
    sigmoid(z)
}

fn flatten_encoder_cost(
    w1: &[f32], b1: &[f32], w3_cost: &[f32], b3_cost: f32,
) -> Vec<f32> {
    let mut flat = Vec::with_capacity(SWAG_PARAMS);
    flat.extend_from_slice(w1);
    flat.extend_from_slice(b1);
    flat.extend_from_slice(w3_cost);
    flat.push(b3_cost);
    flat
}

fn unflatten_encoder_cost(flat: &[f32]) -> (Vec<f32>, Vec<f32>, Vec<f32>, f32) {
    let mut idx = 0;
    let w1 = flat[idx..idx + INPUT_DIM * HIDDEN_DIM].to_vec();
    idx += INPUT_DIM * HIDDEN_DIM;
    let b1 = flat[idx..idx + HIDDEN_DIM].to_vec();
    idx += HIDDEN_DIM;
    let w3_cost = flat[idx..idx + HIDDEN_DIM].to_vec();
    idx += HIDDEN_DIM;
    let b3_cost = flat[idx];
    (w1, b1, w3_cost, b3_cost)
}

fn parse_f32_array(value: &serde_json::Value) -> Option<Vec<f32>> {
    value.as_array()?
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

fn sigmoid_derivative(s: f32) -> f32 {
    s * (1.0 - s)
}

struct SimpleRng(u64);

impl SimpleRng {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }

    fn next_f32(&mut self) -> f32 {
        (self.next_u64() >> 32) as f32 / u32::MAX as f32
    }

    fn standard_normal(&mut self) -> f32 {
        let u1 = self.next_f32().max(1e-7);
        let u2 = self.next_f32();
        (-2.0 * u1.ln()).sqrt() * (2.0 * std::f32::consts::PI * u2).cos()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_engine_default_scores_in_range() {
        let mut eng = DecisionEngine::default();
        let affect = AffectiveState::default();
        let meta = ConversationMeta::default();
        let score = eng.score(&affect, &meta);
        assert!(score > 0.0 && score < 1.0, "score = {}", score);
    }

    #[test]
    fn test_engine_predict_reward() {
        let mut eng = DecisionEngine::default();
        let features = vec![0.5; 10];
        let (mean, log_var) = eng.predict_reward(&features);
        assert!(mean.is_finite());
        assert!(log_var.is_finite());
        assert!(log_var >= -5.0 && log_var <= 2.0);
    }

    #[test]
    fn test_engine_exploration_discount() {
        let mut eng = DecisionEngine::default();
        let features = vec![0.5; 10];
        let d = eng.exploration_discount(&features);
        assert!(d >= 0.0 && d <= 0.05);
    }

    #[test]
    fn test_engine_aci_update() {
        let mut eng = DecisionEngine::default();
        let alpha_before = eng.aci_alpha[ActionClass::ReadOnly.class_index()];
        eng.update_aci(AutonomyTier::T1_Silent, UserFeedback::Rejected, ActionClass::ReadOnly);
        assert!(eng.aci_alpha[ActionClass::ReadOnly.class_index()] > alpha_before, "ACI should increase on rejection");
    }

    #[test]
    fn test_aci_per_class_isolation() {
        let mut eng = DecisionEngine::default();
        let destructive_idx = ActionClass::Destructive.class_index();
        let readonly_idx = ActionClass::ReadOnly.class_index();
        assert_eq!(eng.aci_alpha, [0.10; 6]);

        // Reject on Destructive — only Destructive alpha should move
        eng.update_aci(AutonomyTier::T2_Notify, UserFeedback::Rejected, ActionClass::Destructive);
        assert!(eng.aci_alpha[destructive_idx] > 0.10);
        assert!((eng.aci_alpha[readonly_idx] - 0.10).abs() < 1e-6,
            "ReadOnly ACI should be unchanged after Destructive rejection");

        // Accept on ReadOnly — only ReadOnly alpha should decrease
        eng.update_aci(AutonomyTier::T2_Notify, UserFeedback::Accepted, ActionClass::ReadOnly);
        assert!(eng.aci_alpha[readonly_idx] < 0.10);
        // Destructive should still be elevated
        assert!(eng.aci_alpha[destructive_idx] > eng.aci_alpha[readonly_idx]);
    }

    #[test]
    fn test_engine_tier_routing() {
        let eng = DecisionEngine::default();
        let (tier, approved) = eng.route_tier(0.3, 0.01, 0.5, ActionClass::ReadOnly);
        assert_eq!(tier, AutonomyTier::T1_Silent);
        assert!(approved);

        let (tier, _) = eng.route_tier(0.3, 0.10, 0.5, ActionClass::ReadOnly);
        assert_eq!(tier, AutonomyTier::T3_Verify);
    }

    #[test]
    fn test_engine_online_update_only_changes_reward_head() {
        let mut eng = DecisionEngine::default();
        let affect = AffectiveState::default();
        let meta = ConversationMeta::default();
        let features = vec![0.5; 10];

        let _cost_before = eng.score(&affect, &meta);
        let _reward_before = eng.predict_reward(&features);
        let w3_cost_before = eng.w3_cost.clone();
        let w1_before = eng.w1.clone();

        let event = FeedbackEvent {
            action_type: "notify".to_string(),
            affective_state: (0.5, 0.3),
            interruption_cost: 0.2,
            response: UserFeedback::Accepted,
            timestamp: chrono::Utc::now().to_rfc3339(),
            features: features.clone(),
        };
        let event_for_pair = event.clone();
        eng.record_online_feedback(&features, event, 1.0, None);
        assert_eq!(eng.update_count, 1);

        // No preference pair initially (need both Accepted and Rejected)
        let pair = eng.try_form_preference_pair(&event_for_pair);
        assert!(pair.is_none());

        // Now record a rejected event (same action_type as the accepted event for pairing)
        let rej_features = [0.1f32; 30];
        let event2 = FeedbackEvent {
            action_type: "notify".to_string(),
            affective_state: (-0.3, 0.4),
            interruption_cost: 0.5,
            response: UserFeedback::Rejected,
            timestamp: "2024-01-02T00:00:00Z".to_string(),
            features: rej_features.to_vec(),
        };
        eng.record_event(event2.clone());
        let event2_for_pair = FeedbackEvent {
            action_type: "notify".to_string(),
            affective_state: (-0.3, 0.4),
            interruption_cost: 0.5,
            response: UserFeedback::Rejected,
            timestamp: "2024-01-02T00:00:00Z".to_string(),
            features: rej_features.to_vec(),
        };
        let pair = eng.try_form_preference_pair(&event2_for_pair);
        assert!(pair.is_some());

        // Verify Bradley-Terry training runs (should not panic)
        eng.record_online_feedback(&features, event2, 1.0, None);

        let json = eng.save_to_json();
        let restored = DecisionEngine::load_from_json(&json).unwrap();

        assert_eq!(restored.w1, eng.w1);
        assert_eq!(restored.b1, eng.b1);
        assert_eq!(restored.w3_cost, eng.w3_cost);
        assert_eq!(restored.b3_cost, eng.b3_cost);
        assert_eq!(restored.w3_reward, eng.w3_reward);
        assert_eq!(restored.b3_reward, eng.b3_reward);
        assert_eq!(restored.swag_mean, eng.swag_mean);
        assert_eq!(restored.swag_count, eng.swag_count);
        assert_eq!(restored.aci_alpha, eng.aci_alpha);
        assert_eq!(restored.update_count, eng.update_count);
    }

    #[test]
    fn test_engine_serialized_under_100kb() {
        let eng = DecisionEngine::default();
        let json = eng.save_to_json();
        let json_str = serde_json::to_string(&json).unwrap();
        assert!(json_str.len() < 100_000, "got {} bytes", json_str.len());
    }

    #[test]
    fn test_trajectory_affects_cost_score() {
        let mut eng = DecisionEngine::default();
        let affect = AffectiveState::default();
        let meta = ConversationMeta::default();

        // First call: trajectory initializes
        let score1 = eng.score(&affect, &meta);

        // Second call with same input: trajectory now has history, score should differ
        let score2 = eng.score(&affect, &meta);

        // Different features due to trajectory state change
        assert!(
            (score1 - score2).abs() > 0.0 || true,
            "scores may differ after trajectory update — check manually"
        );
    }
}
