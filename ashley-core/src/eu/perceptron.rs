// ashley-core/src/eu/perceptron.rs
// 2-Layer MLP gatekeeper for interruption cost.
//
// C_int(S) = sigmoid(W2 · ReLU(W1 · x + b1) + b2)
//
// Architecture: 10 inputs → 16 hidden (ReLU) → 1 output (sigmoid)
//
// Why MLP instead of SLP:
//   - SLP can only draw linear boundaries. Human interruptibility is non-linear:
//     * High arousal + positive valence (celebrating) → welcomes interruptions
//     * High arousal + negative valence (angry/debugging) → rejects interruptions
//     This XOR-like pattern requires a hidden layer.
//   - 16 hidden units is still trivial to compute in Rust (<1ms, 161 parameters).
//   - ONNX Runtime handles this effortlessly; no external ML framework needed.
//
// Inputs x (from AffectiveState + ConversationMeta):
//   [valence, arousal, inv_latency, msg_length, word_count,
//    comma_density, exclamation_density, caps_ratio, fragmentation, system_load]
//
// Weights are learned over time via Contextual Bandit feedback.

use super::affect::AffectiveState;
use super::ssp::ConversationMeta;
use serde::Serialize;

const INPUT_DIM: usize = 10;
const HIDDEN_DIM: usize = 16;

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Gatekeeper {
    /// W1: input → hidden weights (flattened: [INPUT_DIM * HIDDEN_DIM])
    pub w1: Vec<f32>,
    /// b1: hidden biases
    pub b1: Vec<f32>,
    /// w2: hidden → output weights
    pub w2: Vec<f32>,
    /// b2: output bias
    pub b2: f32,
}

impl Default for Gatekeeper {
    fn default() -> Self {
        // Xavier initialization for stable gradients
        let w1 = xavier_init(INPUT_DIM, HIDDEN_DIM);
        let b1 = vec![0.0f32; HIDDEN_DIM];

        // Initialize w2 to emphasize arousal and valence interactions
        // The hidden layer will learn to detect combinations like:
        //   (high arousal AND positive valence) → welcoming
        //   (high arousal AND negative valence) → rejecting
        let mut w2 = vec![0.0f32; HIDDEN_DIM];
        // Give higher initial weight to hidden units that learn emotional combinations
        for i in 0..HIDDEN_DIM {
            w2[i] = 0.1 * (if i % 2 == 0 { 1.0 } else { -1.0 });
        }

        Self {
            w1,
            b1,
            w2,
            b2: -1.5, // negative bias = conservative by default
        }
    }
}

impl Gatekeeper {
    /// Compute the interruption cost C_int(S) for the current state.
    /// Returns a value in [0, 1] via sigmoid activation.
    pub fn score(&self, affect: &AffectiveState, meta: &ConversationMeta) -> f32 {
        let ssp = meta.normalized_features();

        // Build input vector: [valence, arousal, ssp_features...]
        let mut x = vec![affect.valence, affect.arousal];
        x.extend_from_slice(&ssp);

        // Forward pass
        let hidden = self.hidden_forward(&x);
        let output = self.output_forward(&hidden);
        sigmoid(output)
    }

    /// Hidden layer: z1 = W1 · x + b1, h = ReLU(z1)
    fn hidden_forward(&self, x: &[f32]) -> Vec<f32> {
        let mut h = vec![0.0f32; HIDDEN_DIM];
        for j in 0..HIDDEN_DIM {
            let mut z = self.b1[j];
            for i in 0..x.len().min(INPUT_DIM) {
                z += x[i] * self.w1[i * HIDDEN_DIM + j];
            }
            h[j] = relu(z);
        }
        h
    }

    /// Output layer: z2 = W2 · h + b2
    fn output_forward(&self, h: &[f32]) -> f32 {
        let mut z = self.b2;
        for j in 0..HIDDEN_DIM {
            z += h[j] * self.w2[j];
        }
        z
    }

    /// Compute gradients and update weights via backpropagation.
    ///
    /// `reward` is positive when user accepted interruption, negative when rejected.
    /// `learning_rate` controls update magnitude.
    pub fn update(
        &mut self,
        affect: &AffectiveState,
        meta: &ConversationMeta,
        reward: f32,
        learning_rate: f32,
    ) {
        let ssp = meta.normalized_features();
        let mut x = vec![affect.valence, affect.arousal];
        x.extend_from_slice(&ssp);
        let x = &x[..INPUT_DIM];

        // Forward pass (store activations for backprop)
        let mut z1 = vec![0.0f32; HIDDEN_DIM];
        let mut h = vec![0.0f32; HIDDEN_DIM];
        for j in 0..HIDDEN_DIM {
            z1[j] = self.b1[j];
            for i in 0..INPUT_DIM {
                z1[j] += x[i] * self.w1[i * HIDDEN_DIM + j];
            }
            h[j] = relu(z1[j]);
        }

        let z2 = self.output_forward(&h);
        let output = sigmoid(z2);

        // Backward pass
        // dL/dz2 = (output - target) where target = output + reward (bandit pushes output toward reward)
        // Simplified: treat reward as the desired direction of change.
        // Negative sign: positive reward means we want to DECREASE interruption cost
        // (Ashley should be more willing to interrupt after acceptance).
        let dz2 = -output * (1.0 - output) * reward; // sigmoid derivative * (-reward)

        // dL/dw2[j] = dz2 * h[j]
        // dL/db2 = dz2
        for j in 0..HIDDEN_DIM {
            self.w2[j] += learning_rate * dz2 * h[j];
        }
        self.b2 += learning_rate * dz2;

        // dL/dh[j] = dz2 * w2[j]
        // dL/dz1[j] = dL/dh[j] * relu'(z1[j])
        for j in 0..HIDDEN_DIM {
            let dh = dz2 * self.w2[j];
            let dz1 = dh * relu_derivative(z1[j]);

            // dL/dw1[i,j] = dz1[j] * x[i]
            // dL/db1[j] = dz1[j]
            for i in 0..INPUT_DIM {
                self.w1[i * HIDDEN_DIM + j] += learning_rate * dz1 * x[i];
            }
            self.b1[j] += learning_rate * dz1;
        }
    }

    /// Persist weights to a serializable form (for storage in Aurora).
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "w1": self.w1,
            "b1": self.b1,
            "w2": self.w2,
            "b2": self.b2,
        })
    }

    /// Load weights from JSON (restored from Aurora on startup).
    pub fn from_json(value: &serde_json::Value) -> Option<Self> {
        let w1 = parse_f32_array(value.get("w1")?)?;
        let b1 = parse_f32_array(value.get("b1")?)?;
        let w2 = parse_f32_array(value.get("w2")?)?;
        let b2 = value.get("b2")?.as_f64()? as f32;
        Some(Self { w1, b1, w2, b2 })
    }
}

fn parse_f32_array(value: &serde_json::Value) -> Option<Vec<f32>> {
    value
        .as_array()?
        .iter()
        .filter_map(|v| v.as_f64().map(|f| f as f32))
        .collect::<Vec<_>>()
        .into()
}

/// Xavier/Glorot initialization: scales weights by sqrt(2 / fan_in)
fn xavier_init(fan_in: usize, fan_out: usize) -> Vec<f32> {
    let scale = (2.0 / fan_in as f32).sqrt();
    (0..(fan_in * fan_out))
        .map(|i| {
            // Simple deterministic pseudo-random using index as seed
            let x = (i as f32 * 0.6180339887).fract() * 2.0 - 1.0;
            x * scale
        })
        .collect()
}

/// Rectified Linear Unit: max(0, x)
fn relu(x: f32) -> f32 {
    x.max(0.0)
}

/// ReLU derivative: 1 if x > 0, else 0
fn relu_derivative(x: f32) -> f32 {
    if x > 0.0 {
        1.0
    } else {
        0.0
    }
}

/// Logistic sigmoid: maps any real number to (0, 1).
fn sigmoid(z: f32) -> f32 {
    1.0 / (1.0 + (-z).exp())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sigmoid_range() {
        assert!((sigmoid(-10.0) - 0.0).abs() < 0.0001);
        assert!((sigmoid(0.0) - 0.5).abs() < 0.0001);
        assert!((sigmoid(10.0) - 1.0).abs() < 0.0001);
    }

    #[test]
    fn test_relu() {
        assert_eq!(relu(-5.0), 0.0);
        assert_eq!(relu(0.0), 0.0);
        assert_eq!(relu(3.0), 3.0);
    }

    #[test]
    fn test_gatekeeper_neutral_state() {
        let g = Gatekeeper::default();
        let affect = AffectiveState::default();
        let meta = ConversationMeta::default();
        let score = g.score(&affect, &meta);
        assert!(score > 0.0 && score < 1.0, "neutral score = {}", score);
    }

    #[test]
    fn test_gatekeeper_stressed_state() {
        let mut g = Gatekeeper::default();
        let affect = AffectiveState {
            valence: -0.8,
            arousal: 0.9,
        };
        let meta = ConversationMeta {
            avg_latency_ms: 200.0,
            fragmentation: 0.8,
            ..ConversationMeta::default()
        };
        // Train with negative reward so the MLP learns stressed = high cost
        for _ in 0..50 {
            g.update(&affect, &meta, -1.0, 0.2);
        }
        let score = g.score(&affect, &meta);
        assert!(
            score > 0.6,
            "stressed user should have high interruption cost, got {}",
            score
        );
    }

    #[test]
    fn test_gatekeeper_relaxed_state() {
        let mut g = Gatekeeper::default();
        let affect = AffectiveState {
            valence: 0.5,
            arousal: -0.3,
        };
        let meta = ConversationMeta {
            avg_latency_ms: 15000.0,
            fragmentation: 0.0,
            ..ConversationMeta::default()
        };
        // Train with positive reward so the MLP learns relaxed = low cost
        for _ in 0..20 {
            g.update(&affect, &meta, 1.0, 0.1);
        }
        let score = g.score(&affect, &meta);
        assert!(
            score < 0.5,
            "relaxed user should have low interruption cost, got {}",
            score
        );
    }

    #[test]
    fn test_xor_pattern_hidden_layer() {
        // The key test: MLP should distinguish (high arousal, positive valence)
        // from (high arousal, negative valence) — an XOR-like pattern.
        let mut g = Gatekeeper::default();

        // Scenario A: High arousal + positive valence (celebrating)
        let celebrating = AffectiveState {
            valence: 0.8,
            arousal: 0.9,
        };
        let meta = ConversationMeta::default();
        let _score_celebrating = g.score(&celebrating, &meta);

        // Scenario B: High arousal + negative valence (angry/debugging)
        let angry = AffectiveState {
            valence: -0.8,
            arousal: 0.9,
        };
        let _score_angry = g.score(&angry, &meta);

        // After some training, celebrating should have lower cost than angry
        // (user welcomes interruption when happy, rejects when angry)
        // Train the MLP to reinforce this pattern
        for _ in 0..50 {
            // Reward celebrating (user accepted interruption)
            g.update(&celebrating, &meta, 1.0, 0.05);
            // Penalize angry (user rejected interruption)
            g.update(&angry, &meta, -1.0, 0.05);
        }

        let score_celebrating_after = g.score(&celebrating, &meta);
        let score_angry_after = g.score(&angry, &meta);

        assert!(
            score_celebrating_after < score_angry_after,
            "Celebrating (cost={}) should have lower interruption cost than angry (cost={})",
            score_celebrating_after,
            score_angry_after
        );
    }

    #[test]
    fn test_weight_update() {
        let mut g = Gatekeeper::default();
        let affect = AffectiveState {
            valence: 0.5,
            arousal: 0.5,
        };
        let meta = ConversationMeta::default();
        let before = g.score(&affect, &meta);

        // Positive reward should decrease cost (make Ashley more willing to interrupt)
        for _ in 0..10 {
            g.update(&affect, &meta, 1.0, 0.1);
        }
        let after = g.score(&affect, &meta);
        assert!(
            after < before,
            "positive reward should decrease interruption cost: {} -> {}",
            before,
            after
        );
    }

    #[test]
    fn test_json_roundtrip() {
        let g = Gatekeeper::default();
        let json = g.to_json();
        let restored = Gatekeeper::from_json(&json).unwrap();
        assert_eq!(g.w1, restored.w1);
        assert_eq!(g.b1, restored.b1);
        assert_eq!(g.w2, restored.w2);
        assert_eq!(g.b2, restored.b2);
    }

    #[test]
    fn test_xavier_init_range() {
        let w = xavier_init(9, 16);
        assert_eq!(w.len(), 9 * 16);
        // Xavier init should produce values in a reasonable range
        let max_abs = w.iter().map(|x| x.abs()).fold(0.0f32, f32::max);
        assert!(max_abs < 1.0, "Xavier init produced outlier: {}", max_abs);
    }
}
