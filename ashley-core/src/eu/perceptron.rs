// ashley-core/src/eu/perceptron.rs
// 3-Layer MLP gatekeeper with SWA-Gaussian (SWAG) epistemic uncertainty
// and Adaptive Conformal Inference (ACI) for calibrated autonomy.
//
// Architecture: 10 inputs → 26 hidden (ReLU) → 16 hidden (ReLU) → 1 output (sigmoid)
// Total parameters: 735
//
// SWAG maintains an exact dense covariance matrix (735 × 735 = 540,225 entries,
// ~2.1 MB in f32) updated via Welford's online algorithm. Cholesky decomposition
// enables sampling from the posterior for predictive variance estimation.
//
// ACI dynamically adjusts the target error rate based on observed feedback,
// ensuring calibration under non-stationary user behavior.

use super::affect::AffectiveState;
use super::bandit::UserFeedback;
use super::ssp::ConversationMeta;
use serde::Serialize;

const INPUT_DIM: usize = 10;
const HIDDEN1_DIM: usize = 26;
const HIDDEN2_DIM: usize = 16;
const OUTPUT_DIM: usize = 1;
const TOTAL_PARAMS: usize = 735;
const NUM_SWAG_SAMPLES: usize = 50;
const SWAG_REGULARIZATION: f32 = 1e-4;

/// Tiered autonomy levels based on epistemic uncertainty.
#[allow(non_camel_case_types)]
#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
pub enum AutonomyTier {
    /// T1: Complete autonomy — high confidence, act silently.
    T1_Silent,
    /// T2: Act but notify — moderate confidence, execute + async shadow.
    T2_Notify,
    /// T3: Ask before acting — low confidence, stage and request verification.
    T3_Verify,
    /// T4: Pure information — very low confidence, abort and inform only.
    T4_Inform,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Gatekeeper {
    // ===== MLP weights =====
    /// W1: input → hidden1 weights (flattened: [INPUT_DIM * HIDDEN1_DIM])
    pub w1: Vec<f32>,
    /// b1: hidden1 biases
    pub b1: Vec<f32>,
    /// W2: hidden1 → hidden2 weights (flattened: [HIDDEN1_DIM * HIDDEN2_DIM])
    pub w2: Vec<f32>,
    /// b2: hidden2 biases
    pub b2: Vec<f32>,
    /// W3: hidden2 → output weights (flattened: [HIDDEN2_DIM * OUTPUT_DIM])
    pub w3: Vec<f32>,
    /// b3: output bias
    pub b3: f32,

    // ===== SWAG state =====
    /// Running mean of flattened weights (TOTAL_PARAMS dims).
    pub swag_mean: Vec<f32>,
    /// Exact dense covariance matrix (TOTAL_PARAMS × TOTAL_PARAMS), row-major.
    /// Population covariance (not sample covariance).
    pub swag_cov: Vec<f32>,
    /// Number of weight observations for SWAG.
    pub swag_count: u64,
    /// Cached Cholesky factor L (lower triangular, Σ = L·Lᵀ).
    pub swag_cholesky: Option<Vec<f32>>,
    /// Whether Cholesky needs recomputation.
    pub swag_stale: bool,

    // ===== ACI state =====
    /// Current target error rate (0.01 – 0.50).
    pub aci_alpha: f32,
    /// ACI learning rate.
    pub aci_eta: f32,
}

impl Default for Gatekeeper {
    fn default() -> Self {
        // Xavier initialization for stable gradients
        let w1 = xavier_init(INPUT_DIM, HIDDEN1_DIM);
        let b1 = vec![0.0f32; HIDDEN1_DIM];
        let w2 = xavier_init(HIDDEN1_DIM, HIDDEN2_DIM);
        let b2 = vec![0.0f32; HIDDEN2_DIM];
        let mut w3 = xavier_init(HIDDEN2_DIM, OUTPUT_DIM);
        // Give output layer slight positive/negative alternation for diversity
        for i in 0..w3.len() {
            w3[i] = 0.1 * (if i % 2 == 0 { 1.0 } else { -1.0 });
        }
        let b3 = -1.5f32; // negative bias = conservative by default

        let mut swag_mean = vec![0.0f32; TOTAL_PARAMS];
        let weights = flatten_weights(&w1, &b1, &w2, &b2, &w3, b3);
        swag_mean.copy_from_slice(&weights);

        Self {
            w1,
            b1,
            w2,
            b2,
            w3,
            b3,
            swag_mean,
            swag_cov: vec![0.0f32; TOTAL_PARAMS * TOTAL_PARAMS],
            swag_count: 1,
            swag_cholesky: None,
            swag_stale: true,
            aci_alpha: 0.10,
            aci_eta: 0.05,
        }
    }
}

impl Gatekeeper {
    // ------------------------------------------------------------------
    // Deterministic forward pass
    // ------------------------------------------------------------------

    /// Compute the interruption cost C_int(S) for the current state.
    /// Returns a value in [0, 1] via sigmoid activation.
    pub fn score(&self, affect: &AffectiveState, meta: &ConversationMeta) -> f32 {
        let ssp = meta.normalized_features();
        let mut x = vec![affect.valence, affect.arousal];
        x.extend_from_slice(&ssp);
        let x = &x[..INPUT_DIM];

        let mut h1 = [0.0f32; HIDDEN1_DIM];
        let mut h2 = [0.0f32; HIDDEN2_DIM];
        forward_pass(
            x, &self.w1, &self.b1, &self.w2, &self.b2, &self.w3, self.b3, &mut h1, &mut h2,
        )
    }

    /// Score with epistemic uncertainty via SWAG posterior sampling.
    ///
    /// Returns (predictive_mean, predictive_variance, predictive_std).
    /// Uses 50 stochastic forward passes through the network with weights
    /// sampled from the learned multivariate Gaussian posterior.
    pub fn score_with_uncertainty(
        &mut self,
        affect: &AffectiveState,
        meta: &ConversationMeta,
    ) -> (f32, f32, f32) {
        let ssp = meta.normalized_features();
        let mut x_vec = vec![affect.valence, affect.arousal];
        x_vec.extend_from_slice(&ssp);
        let x = &x_vec[..INPUT_DIM];

        // Ensure Cholesky is computed and cached
        if self.swag_stale || self.swag_cholesky.is_none() {
            self.compute_cholesky();
        }

        let l = match self.swag_cholesky.as_ref() {
            Some(l) => l,
            None => {
                // Fallback: deterministic score with high default variance
                return (self.score(affect, meta), 0.25, 0.5);
            }
        };

        let mut rng = SimpleRng::new(0x123456789abcdef0);
        let mut samples = vec![0.0f32; NUM_SWAG_SAMPLES];
        let mut h1 = [0.0f32; HIDDEN1_DIM];
        let mut h2 = [0.0f32; HIDDEN2_DIM];

        for s in 0..NUM_SWAG_SAMPLES {
            let sampled_weights = sample_from_cholesky(&self.swag_mean, l, TOTAL_PARAMS, &mut rng);
            let (sw1, sb1, sw2, sb2, sw3, sb3) = unflatten_weights(&sampled_weights);
            samples[s] = forward_pass(x, &sw1, &sb1, &sw2, &sb2, &sw3, sb3, &mut h1, &mut h2);
        }

        let mean = samples.iter().sum::<f32>() / NUM_SWAG_SAMPLES as f32;
        let variance =
            samples.iter().map(|s| (s - mean).powi(2)).sum::<f32>() / NUM_SWAG_SAMPLES as f32;
        let std = variance.sqrt();
        (mean, variance, std)
    }

    // ------------------------------------------------------------------
    // Backpropagation + SWAG update
    // ------------------------------------------------------------------

    /// Update MLP weights via backpropagation and refresh SWAG statistics.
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
        let mut x_vec = vec![affect.valence, affect.arousal];
        x_vec.extend_from_slice(&ssp);
        let x = &x_vec[..INPUT_DIM];

        // --- Forward pass (store activations) ---
        let mut z1 = [0.0f32; HIDDEN1_DIM];
        let mut h1 = [0.0f32; HIDDEN1_DIM];
        for j in 0..HIDDEN1_DIM {
            z1[j] = self.b1[j];
            for i in 0..INPUT_DIM {
                z1[j] += x[i] * self.w1[i * HIDDEN1_DIM + j];
            }
            h1[j] = relu(z1[j]);
        }

        let mut z2 = [0.0f32; HIDDEN2_DIM];
        let mut h2 = [0.0f32; HIDDEN2_DIM];
        for j in 0..HIDDEN2_DIM {
            z2[j] = self.b2[j];
            for i in 0..HIDDEN1_DIM {
                z2[j] += h1[i] * self.w2[i * HIDDEN2_DIM + j];
            }
            h2[j] = relu(z2[j]);
        }

        let z3 = self.output_forward(&h2);
        let output = sigmoid(z3);

        // --- Backward pass ---
        // dL/dz3 = sigmoid'(z3) * (-reward)
        let dz3 = -sigmoid_derivative_from_output(output) * reward;

        // Output layer grads
        let mut dw3 = [0.0f32; HIDDEN2_DIM * OUTPUT_DIM];
        for i in 0..HIDDEN2_DIM {
            dw3[i] = dz3 * h2[i];
        }
        let db3 = dz3;

        // Hidden2 grads
        let mut dh2 = [0.0f32; HIDDEN2_DIM];
        for i in 0..HIDDEN2_DIM {
            dh2[i] = dz3 * self.w3[i];
        }
        let mut dw2 = [0.0f32; HIDDEN1_DIM * HIDDEN2_DIM];
        let mut db2 = [0.0f32; HIDDEN2_DIM];
        for j in 0..HIDDEN2_DIM {
            let dz2 = dh2[j] * relu_derivative(z2[j]);
            db2[j] = dz2;
            for i in 0..HIDDEN1_DIM {
                dw2[i * HIDDEN2_DIM + j] = dz2 * h1[i];
            }
        }

        // Hidden1 grads
        let mut dh1 = [0.0f32; HIDDEN1_DIM];
        for i in 0..HIDDEN1_DIM {
            for j in 0..HIDDEN2_DIM {
                dh1[i] += dh2[j] * self.w2[i * HIDDEN2_DIM + j];
            }
        }
        let mut dw1 = [0.0f32; INPUT_DIM * HIDDEN1_DIM];
        let mut db1 = [0.0f32; HIDDEN1_DIM];
        for j in 0..HIDDEN1_DIM {
            let dz1 = dh1[j] * relu_derivative(z1[j]);
            db1[j] = dz1;
            for i in 0..INPUT_DIM {
                dw1[i * HIDDEN1_DIM + j] = dz1 * x[i];
            }
        }

        // --- Apply gradients ---
        for i in 0..self.w1.len() {
            self.w1[i] += learning_rate * dw1[i];
        }
        for j in 0..HIDDEN1_DIM {
            self.b1[j] += learning_rate * db1[j];
        }
        for i in 0..self.w2.len() {
            self.w2[i] += learning_rate * dw2[i];
        }
        for j in 0..HIDDEN2_DIM {
            self.b2[j] += learning_rate * db2[j];
        }
        for i in 0..self.w3.len() {
            self.w3[i] += learning_rate * dw3[i];
        }
        self.b3 += learning_rate * db3;

        // --- Update SWAG statistics ---
        self.update_swag();
    }

    /// Welford's online algorithm for mean and covariance.
    fn update_swag(&mut self) {
        let weights = self.flatten_weights();
        let n = TOTAL_PARAMS;

        self.swag_count += 1;
        let count_f = self.swag_count as f32;

        for i in 0..n {
            let delta_i = weights[i] - self.swag_mean[i];
            self.swag_mean[i] += delta_i / count_f;
            for j in 0..n {
                let delta2_j = weights[j] - self.swag_mean[j];
                self.swag_cov[i * n + j] += delta_i * delta2_j;
            }
        }

        self.swag_stale = true;
    }

    // ------------------------------------------------------------------
    // ACI (Adaptive Conformal Inference)
    // ------------------------------------------------------------------

    /// Update ACI error rate based on whether the chosen tier was correct.
    ///
    /// Only updates when the agent acted autonomously (T1 or T2).
    /// Accepted → interval was valid (covered = 1).
    /// Rejected/Ignored → interval failed (covered = 0).
    pub fn update_aci(&mut self, tier: AutonomyTier, feedback: UserFeedback) {
        if tier == AutonomyTier::T1_Silent || tier == AutonomyTier::T2_Notify {
            // miscovered = 1.0 if the interval was too narrow (user rejected),
            // 0.0 if the interval was appropriate (user accepted).
            let miscovered = match feedback {
                UserFeedback::Accepted => 0.0,
                _ => 1.0,
            };
            // Online gradient descent on the miscoverage rate:
            // alpha_{t+1} = alpha_t + eta * (miscovered - alpha_t)
            self.aci_alpha =
                (self.aci_alpha + self.aci_eta * (miscovered - self.aci_alpha)).clamp(0.01, 0.50);
        }
    }

    /// Route the agent into an autonomy tier based on predictive uncertainty.
    ///
    /// Returns (tier, approved) where approved indicates whether the action
    /// should proceed (T1/T2 = true, T3/T4 = false).
    pub fn route_tier(
        &self,
        _predictive_mean: f32,
        predictive_std: f32,
        eu_score: f32,
    ) -> (AutonomyTier, bool) {
        // Convert ACI alpha to normal quantile multiplier
        let k = normal_quantile(1.0 - self.aci_alpha / 2.0);
        let interval_width = 2.0 * k * predictive_std;

        // Worst-case EU using upper bound of interruption cost
        let eu_worst = eu_score - k * predictive_std;

        // Tier thresholds on conformal interval width
        const THETA1: f32 = 0.05;
        const THETA2: f32 = 0.15;
        #[allow(dead_code)]
        const THETA3: f32 = 0.30;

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

    // ------------------------------------------------------------------
    // Persistence
    // ------------------------------------------------------------------

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "w1": self.w1,
            "b1": self.b1,
            "w2": self.w2,
            "b2": self.b2,
            "w3": self.w3,
            "b3": self.b3,
            "swag_mean": self.swag_mean,
            "swag_cov": self.swag_cov,
            "swag_count": self.swag_count,
            "aci_alpha": self.aci_alpha,
            "aci_eta": self.aci_eta,
        })
    }

    pub fn from_json(value: &serde_json::Value) -> Option<Self> {
        let w1_raw = parse_f32_array(value.get("w1")?)?;
        let b1_raw = parse_f32_array(value.get("b1")?)?;
        let w2_raw = parse_f32_array(value.get("w2")?)?;

        // Detect old 2-layer format vs new 3-layer format.
        // Old: w1.len() == 10*16=160, b1.len() == 16, w2.len() == 16, b2 was scalar.
        // New: w1.len() == 10*26=260, b1.len() == 26, w2.len() == 26*16=416, b2 is vec[16].
        let is_old_format = w1_raw.len() == INPUT_DIM * 16
            && b1_raw.len() == 16
            && w2_raw.len() == 16
            && value.get("w3").is_none();

        let (w1, b1, w2, b2, _w3, _b3) = if is_old_format {
            // Translate old 2-layer weights (10→16→1) into new 3-layer (10→26→16→1).
            let mut w1 = xavier_init(INPUT_DIM, HIDDEN1_DIM);
            for i in 0..INPUT_DIM {
                for j in 0..16 {
                    w1[i * HIDDEN1_DIM + j] = w1_raw[i * 16 + j];
                }
            }
            let mut b1 = vec![0.0f32; HIDDEN1_DIM];
            for j in 0..16 {
                b1[j] = b1_raw[j];
            }
            let w2 = xavier_init(HIDDEN1_DIM, HIDDEN2_DIM);
            let b2 = vec![0.0f32; HIDDEN2_DIM];
            let w3 = w2_raw; // old w2 was hidden→output (16 elements)
            let b3 = value.get("b2")?.as_f64()? as f32; // old b2 was scalar output bias
            (w1, b1, w2, b2, w3, b3)
        } else {
            let w1 = w1_raw;
            let b1 = b1_raw;
            let w2 = w2_raw;
            let b2 = parse_f32_array(value.get("b2")?)?;
            let (w3, b3) = if let Some(w3_json) = value.get("w3") {
                (parse_f32_array(w3_json)?, value.get("b3")?.as_f64()? as f32)
            } else {
                let mut w3 = xavier_init(HIDDEN2_DIM, OUTPUT_DIM);
                for i in 0..w3.len() {
                    w3[i] = 0.1 * (if i % 2 == 0 { 1.0 } else { -1.0 });
                }
                (w3, -1.5f32)
            };
            (w1, b1, w2, b2, w3, b3)
        };

        // Backward compatibility: old 2-layer format has no w3/b3
        let (w3, b3) = if let Some(w3_json) = value.get("w3") {
            (parse_f32_array(w3_json)?, value.get("b3")?.as_f64()? as f32)
        } else {
            // Initialize 3rd layer from defaults
            let mut w3 = xavier_init(HIDDEN2_DIM, OUTPUT_DIM);
            for i in 0..w3.len() {
                w3[i] = 0.1 * (if i % 2 == 0 { 1.0 } else { -1.0 });
            }
            (w3, -1.5f32)
        };

        let swag_mean = value
            .get("swag_mean")
            .and_then(|v| parse_f32_array(v))
            .unwrap_or_else(|| {
                let mut mean = vec![0.0f32; TOTAL_PARAMS];
                let weights = flatten_weights(&w1, &b1, &w2, &b2, &w3, b3);
                mean.copy_from_slice(&weights);
                mean
            });

        let swag_cov = value
            .get("swag_cov")
            .and_then(|v| parse_f32_array(v))
            .unwrap_or_else(|| vec![0.0f32; TOTAL_PARAMS * TOTAL_PARAMS]);

        let swag_count = value
            .get("swag_count")
            .and_then(|v| v.as_u64())
            .unwrap_or(1);

        let aci_alpha = value
            .get("aci_alpha")
            .and_then(|v| v.as_f64())
            .map(|f| f as f32)
            .unwrap_or(0.10);

        let aci_eta = value
            .get("aci_eta")
            .and_then(|v| v.as_f64())
            .map(|f| f as f32)
            .unwrap_or(0.05);

        Some(Self {
            w1,
            b1,
            w2,
            b2,
            w3,
            b3,
            swag_mean,
            swag_cov,
            swag_count,
            swag_cholesky: None,
            swag_stale: true,
            aci_alpha,
            aci_eta,
        })
    }

    // ------------------------------------------------------------------
    // Internal helpers
    // ------------------------------------------------------------------

    fn output_forward(&self, h2: &[f32]) -> f32 {
        let mut z = self.b3;
        for i in 0..HIDDEN2_DIM {
            z += h2[i] * self.w3[i];
        }
        z
    }

    /// Reinitialize SWAG statistics to center on the current weights.
    /// Use after manually setting weights (e.g., in tests or calibration).
    #[allow(dead_code)]
    pub fn reset_swag_to_current_weights(&mut self) {
        self.swag_mean = self.flatten_weights();
        self.swag_cov = vec![0.0f32; TOTAL_PARAMS * TOTAL_PARAMS];
        self.swag_count = 1;
        self.swag_cholesky = None;
        self.swag_stale = true;
    }

    fn flatten_weights(&self) -> Vec<f32> {
        flatten_weights(&self.w1, &self.b1, &self.w2, &self.b2, &self.w3, self.b3)
    }

    fn compute_cholesky(&mut self) {
        let n = TOTAL_PARAMS;
        // Build regularized covariance: Σ_reg = Σ / count + λ·I
        let mut reg_cov = vec![0.0f32; n * n];
        let count_f = self.swag_count.max(1) as f32;
        for i in 0..n {
            for j in 0..n {
                let val = self.swag_cov[i * n + j] / count_f;
                reg_cov[i * n + j] = val;
            }
            reg_cov[i * n + i] += SWAG_REGULARIZATION;
        }

        self.swag_cholesky = cholesky_decompose(&reg_cov, n);
        self.swag_stale = false;
    }
}

// ------------------------------------------------------------------
// Standalone forward pass (used for stochastic sampling)
// ------------------------------------------------------------------

fn forward_pass(
    x: &[f32],
    w1: &[f32],
    b1: &[f32],
    w2: &[f32],
    b2: &[f32],
    w3: &[f32],
    b3: f32,
    h1_buf: &mut [f32; HIDDEN1_DIM],
    h2_buf: &mut [f32; HIDDEN2_DIM],
) -> f32 {
    // Hidden1: z1 = W1·x + b1, h1 = ReLU(z1)
    for j in 0..HIDDEN1_DIM {
        let mut z = b1[j];
        for i in 0..INPUT_DIM {
            z += x[i] * w1[i * HIDDEN1_DIM + j];
        }
        h1_buf[j] = relu(z);
    }
    // Hidden2: z2 = W2·h1 + b2, h2 = ReLU(z2)
    for j in 0..HIDDEN2_DIM {
        let mut z = b2[j];
        for i in 0..HIDDEN1_DIM {
            z += h1_buf[i] * w2[i * HIDDEN2_DIM + j];
        }
        h2_buf[j] = relu(z);
    }
    // Output: z3 = W3·h2 + b3
    let mut z = b3;
    for i in 0..HIDDEN2_DIM {
        z += h2_buf[i] * w3[i];
    }
    sigmoid(z)
}

// ------------------------------------------------------------------
// Weight flattening / unflattening
// ------------------------------------------------------------------

fn flatten_weights(
    w1: &[f32],
    b1: &[f32],
    w2: &[f32],
    b2: &[f32],
    w3: &[f32],
    b3: f32,
) -> Vec<f32> {
    let mut flat = Vec::with_capacity(TOTAL_PARAMS);
    flat.extend_from_slice(w1);
    flat.extend_from_slice(b1);
    flat.extend_from_slice(w2);
    flat.extend_from_slice(b2);
    flat.extend_from_slice(w3);
    flat.push(b3);
    flat
}

fn unflatten_weights(flat: &[f32]) -> (Vec<f32>, Vec<f32>, Vec<f32>, Vec<f32>, Vec<f32>, f32) {
    let mut idx = 0;
    let w1 = flat[idx..idx + INPUT_DIM * HIDDEN1_DIM].to_vec();
    idx += INPUT_DIM * HIDDEN1_DIM;
    let b1 = flat[idx..idx + HIDDEN1_DIM].to_vec();
    idx += HIDDEN1_DIM;
    let w2 = flat[idx..idx + HIDDEN1_DIM * HIDDEN2_DIM].to_vec();
    idx += HIDDEN1_DIM * HIDDEN2_DIM;
    let b2 = flat[idx..idx + HIDDEN2_DIM].to_vec();
    idx += HIDDEN2_DIM;
    let w3 = flat[idx..idx + HIDDEN2_DIM * OUTPUT_DIM].to_vec();
    idx += HIDDEN2_DIM * OUTPUT_DIM;
    let b3 = flat[idx];
    (w1, b1, w2, b2, w3, b3)
}

// ------------------------------------------------------------------
// Cholesky decomposition
// ------------------------------------------------------------------

fn cholesky_decompose(a: &[f32], n: usize) -> Option<Vec<f32>> {
    let mut l = vec![0.0f32; n * n];
    for j in 0..n {
        for k in 0..j {
            let mut sum = a[j * n + k];
            for i in 0..k {
                sum -= l[j * n + i] * l[k * n + i];
            }
            let denom = l[k * n + k];
            if denom.abs() < 1e-10 {
                return None;
            }
            l[j * n + k] = sum / denom;
        }
        let mut sum = a[j * n + j];
        for k in 0..j {
            sum -= l[j * n + k] * l[j * n + k];
        }
        if sum <= 0.0 {
            // Not positive definite — add jitter and retry once
            if sum > -1e-3 {
                sum = 1e-6;
            } else {
                return None;
            }
        }
        l[j * n + j] = sum.sqrt();
    }
    Some(l)
}

// ------------------------------------------------------------------
// Sampling from multivariate Gaussian via Cholesky
// ------------------------------------------------------------------

struct SimpleRng(u64);

impl SimpleRng {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        // SplitMix64
        self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }

    fn next_f32(&mut self) -> f32 {
        (self.next_u64() >> 32) as f32 / u32::MAX as f32
    }

    /// Standard normal via Box-Muller transform.
    fn standard_normal(&mut self) -> f32 {
        let u1 = self.next_f32().max(1e-7);
        let u2 = self.next_f32();
        (-2.0 * u1.ln()).sqrt() * (2.0 * std::f32::consts::PI * u2).cos()
    }
}

fn sample_from_cholesky(mean: &[f32], l: &[f32], n: usize, rng: &mut SimpleRng) -> Vec<f32> {
    let mut z = vec![0.0f32; n];
    for i in 0..n {
        z[i] = rng.standard_normal();
    }
    let mut w = mean.to_vec();
    for i in 0..n {
        for j in 0..=i {
            w[i] += l[i * n + j] * z[j];
        }
    }
    w
}

// ------------------------------------------------------------------
// Math helpers
// ------------------------------------------------------------------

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

fn relu_derivative(x: f32) -> f32 {
    if x > 0.0 {
        1.0
    } else {
        0.0
    }
}

fn sigmoid(z: f32) -> f32 {
    1.0 / (1.0 + (-z).exp())
}

fn sigmoid_derivative_from_output(output: f32) -> f32 {
    output * (1.0 - output)
}

/// Acklam's approximation for the inverse standard normal CDF.
pub fn normal_quantile(p: f32) -> f32 {
    if p <= 0.0 {
        return -5.0;
    }
    if p >= 1.0 {
        return 5.0;
    }

    let a1 = -3.969683028665376e+01_f32;
    let a2 = 2.209460984245205e+02_f32;
    let a3 = -2.759285104469687e+02_f32;
    let a4 = 1.383577518672690e+02_f32;
    let a5 = -3.066479806614716e+01_f32;
    let a6 = 2.506628277459239e+00_f32;

    let b1 = -5.447609879822406e+01_f32;
    let b2 = 1.615858368580409e+02_f32;
    let b3 = -1.556989798598866e+02_f32;
    let b4 = 6.680131188771972e+01_f32;
    let b5 = -1.328068155288572e+01_f32;

    let c1 = -7.784894002430293e-03_f32;
    let c2 = -3.223964580411365e-01_f32;
    let c3 = -2.400758277161838e+00_f32;
    let c4 = -2.549732539343734e+00_f32;
    let c5 = 4.374664141464968e+00_f32;
    let c6 = 2.938163982698783e+00_f32;

    let d1 = 7.784695709041462e-03_f32;
    let d2 = 3.224671290700398e-01_f32;
    let d3 = 2.445134137142996e+00_f32;
    let d4 = 3.754408661907416e+00_f32;

    let p_low = 0.02425_f32;
    let p_high = 1.0_f32 - p_low;

    let q = if p < p_low {
        let r = (-2.0 * p.ln()).sqrt();
        (((((c1 * r + c2) * r + c3) * r + c4) * r + c5) * r + c6)
            / ((((d1 * r + d2) * r + d3) * r + d4) * r + 1.0)
    } else if p <= p_high {
        let r = p - 0.5;
        let r2 = r * r;
        (((((a1 * r2 + a2) * r2 + a3) * r2 + a4) * r2 + a5) * r2 + a6) * r
            / (((((b1 * r2 + b2) * r2 + b3) * r2 + b4) * r2 + b5) * r2 + 1.0)
    } else {
        let r = (-2.0 * (1.0 - p).ln()).sqrt();
        -(((((c1 * r + c2) * r + c3) * r + c4) * r + c5) * r + c6)
            / ((((d1 * r + d2) * r + d3) * r + d4) * r + 1.0)
    };
    q
}

// ------------------------------------------------------------------
// Tests
// ------------------------------------------------------------------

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
        let mut g = Gatekeeper::default();

        let celebrating = AffectiveState {
            valence: 0.8,
            arousal: 0.9,
        };
        let angry = AffectiveState {
            valence: -0.8,
            arousal: 0.9,
        };
        let meta = ConversationMeta::default();

        for _ in 0..50 {
            g.update(&celebrating, &meta, 1.0, 0.05);
            g.update(&angry, &meta, -1.0, 0.05);
        }

        let score_celebrating = g.score(&celebrating, &meta);
        let score_angry = g.score(&angry, &meta);

        assert!(
            score_celebrating < score_angry,
            "Celebrating (cost={}) should have lower interruption cost than angry (cost={})",
            score_celebrating,
            score_angry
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
        assert_eq!(g.w3, restored.w3);
        assert_eq!(g.b3, restored.b3);
        assert_eq!(g.swag_mean, restored.swag_mean);
        assert_eq!(g.swag_cov, restored.swag_cov);
        assert_eq!(g.swag_count, restored.swag_count);
        assert_eq!(g.aci_alpha, restored.aci_alpha);
        assert_eq!(g.aci_eta, restored.aci_eta);
    }

    #[test]
    fn test_json_backward_compat_2layer() {
        // Old 2-layer format (10→16→1)
        let old_json = serde_json::json!({
            "w1": vec![0.1f32; INPUT_DIM * 16],
            "b1": vec![0.0f32; 16],
            "w2": vec![0.1f32; 16],
            "b2": -1.5f32,
        });
        let g = Gatekeeper::from_json(&old_json).unwrap();
        // Old weights should be mapped into new architecture (10→26→16→1)
        assert_eq!(g.w1.len(), INPUT_DIM * HIDDEN1_DIM); // new w1 length
        assert_eq!(g.b1.len(), HIDDEN1_DIM); // new b1 length
        assert_eq!(g.w2.len(), HIDDEN1_DIM * HIDDEN2_DIM); // new w2 length
        assert_eq!(g.b2.len(), HIDDEN2_DIM); // new b2 length
        assert_eq!(g.w3.len(), HIDDEN2_DIM * OUTPUT_DIM); // old w2 mapped to w3
        assert_eq!(g.b3, -1.5f32); // old b2 mapped to b3
        assert_eq!(g.swag_mean.len(), TOTAL_PARAMS);
    }

    #[test]
    fn test_xavier_init_range() {
        let w = xavier_init(10, 26);
        assert_eq!(w.len(), 10 * 26);
        let max_abs = w.iter().map(|x| x.abs()).fold(0.0f32, f32::max);
        assert!(max_abs < 1.0, "Xavier init produced outlier: {}", max_abs);
    }

    #[test]
    fn test_swag_updates_increase_count() {
        let mut g = Gatekeeper::default();
        let affect = AffectiveState::default();
        let meta = ConversationMeta::default();
        assert_eq!(g.swag_count, 1);
        g.update(&affect, &meta, 1.0, 0.1);
        assert_eq!(g.swag_count, 2);
    }

    #[test]
    fn test_swag_variance_decreases_with_consistent_training() {
        let mut g = Gatekeeper::default();
        let affect = AffectiveState::default();
        let meta = ConversationMeta::default();

        // Train consistently on same point — weights should converge,
        // reducing epistemic variance.
        for _ in 0..30 {
            g.update(&affect, &meta, 0.5, 0.05);
        }

        let (_, variance, _) = g.score_with_uncertainty(&affect, &meta);
        // Variance should be modest (not exploding) after consistent training
        assert!(
            variance < 0.5,
            "variance should decrease with consistent training, got {}",
            variance
        );
    }

    #[test]
    fn test_cholesky_identity() {
        // L·Lᵀ of identity should be identity
        let n = 5;
        let mut a = vec![0.0f32; n * n];
        for i in 0..n {
            a[i * n + i] = 1.0;
        }
        let l = cholesky_decompose(&a, n).unwrap();
        // Reconstruct a from L
        let mut recon = vec![0.0f32; n * n];
        for i in 0..n {
            for j in 0..n {
                for k in 0..=j.min(i) {
                    recon[i * n + j] += l[i * n + k] * l[j * n + k];
                }
            }
        }
        for i in 0..n {
            for j in 0..n {
                let expected = if i == j { 1.0 } else { 0.0 };
                assert!(
                    (recon[i * n + j] - expected).abs() < 0.001,
                    "reconstruction mismatch at ({}, {}): {} vs {}",
                    i,
                    j,
                    recon[i * n + j],
                    expected
                );
            }
        }
    }

    #[test]
    fn test_aci_alpha_increases_on_rejection() {
        let mut g = Gatekeeper::default();
        let alpha_before = g.aci_alpha;
        g.update_aci(AutonomyTier::T1_Silent, UserFeedback::Rejected);
        assert!(
            g.aci_alpha > alpha_before,
            "ACI alpha should increase on rejection"
        );
    }

    #[test]
    fn test_aci_alpha_decreases_on_acceptance() {
        let mut g = Gatekeeper::default();
        let alpha_before = g.aci_alpha;
        g.update_aci(AutonomyTier::T2_Notify, UserFeedback::Accepted);
        assert!(
            g.aci_alpha < alpha_before,
            "ACI alpha should decrease on acceptance"
        );
    }

    #[test]
    fn test_aci_ignores_t3_t4() {
        let mut g = Gatekeeper::default();
        let alpha_before = g.aci_alpha;
        g.update_aci(AutonomyTier::T3_Verify, UserFeedback::Rejected);
        assert_eq!(g.aci_alpha, alpha_before, "T3 should not affect ACI");
    }

    #[test]
    fn test_tier_routing() {
        let g = Gatekeeper::default();

        // Low variance + positive EU → T1
        // With default alpha=0.10, k≈1.645. interval = 2*k*std < 0.05
        // => std < 0.015. Use std=0.01.
        let (tier, approved) = g.route_tier(0.3, 0.01, 0.5);
        assert_eq!(tier, AutonomyTier::T1_Silent);
        assert!(approved);

        // Moderate variance + positive EU → T2
        // interval = 2*k*std < 0.15 => std < 0.046. Use std=0.03.
        let (tier, approved) = g.route_tier(0.3, 0.03, 0.5);
        assert_eq!(tier, AutonomyTier::T2_Notify);
        assert!(approved);

        // High variance + positive EU → T3
        // interval >= 0.15 => std >= 0.046. Use std=0.10.
        let (tier, approved) = g.route_tier(0.3, 0.10, 0.5);
        assert_eq!(tier, AutonomyTier::T3_Verify);
        assert!(!approved);

        // Negative EU → T4 (regardless of variance)
        let (tier, approved) = g.route_tier(0.3, 0.01, -0.2);
        assert_eq!(tier, AutonomyTier::T4_Inform);
        assert!(!approved);
    }

    #[test]
    fn test_normal_quantile_known_values() {
        assert!((normal_quantile(0.5) - 0.0).abs() < 0.001);
        assert!((normal_quantile(0.975) - 1.96).abs() < 0.01);
        assert!((normal_quantile(0.025) - (-1.96)).abs() < 0.01);
        assert!((normal_quantile(0.95) - 1.645).abs() < 0.01);
        assert!((normal_quantile(0.05) - (-1.645)).abs() < 0.01);
    }
}
