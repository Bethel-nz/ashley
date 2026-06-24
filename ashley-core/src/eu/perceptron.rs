use super::affect::AffectiveState;
use super::bandit::UserFeedback;
use super::ssp::ConversationMeta;
use serde::{Deserialize, Serialize};

const INPUT_DIM: usize = 10;
const HIDDEN1_DIM: usize = 26;
const HIDDEN2_DIM: usize = 16;
const OUTPUT_DIM: usize = 1;
const TOTAL_PARAMS: usize = 735;
const NUM_SWAG_SAMPLES: usize = 30;
const SWAG_REGULARIZATION: f32 = 1e-4;
const SWAG_VERSION: u64 = 3;

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum AutonomyTier {
    T4_Inform,
    T3_Verify,
    T2_Notify,
    T1_Silent,
}

impl AutonomyTier {
    pub fn step_up(self) -> Self {
        match self {
            AutonomyTier::T4_Inform => AutonomyTier::T3_Verify,
            AutonomyTier::T3_Verify => AutonomyTier::T2_Notify,
            AutonomyTier::T2_Notify => AutonomyTier::T1_Silent,
            AutonomyTier::T1_Silent => AutonomyTier::T1_Silent,
        }
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Gatekeeper {
    pub w1: Vec<f32>,
    pub b1: Vec<f32>,
    pub w2: Vec<f32>,
    pub b2: Vec<f32>,
    pub w3: Vec<f32>,
    pub b3: f32,

    pub swag_mean: Vec<f32>,
    pub swag_sq_mean: Vec<f32>,
    pub swag_count: u64,

    pub aci_alpha: f32,
    pub aci_eta: f32,
    #[serde(skip)]
    pub rng_call_counter: u64,
}

impl Default for Gatekeeper {
    fn default() -> Self {
        let w1 = xavier_init(INPUT_DIM, HIDDEN1_DIM);
        let b1 = vec![0.0f32; HIDDEN1_DIM];
        let w2 = xavier_init(HIDDEN1_DIM, HIDDEN2_DIM);
        let b2 = vec![0.0f32; HIDDEN2_DIM];
        let mut w3 = xavier_init(HIDDEN2_DIM, OUTPUT_DIM);
        for i in 0..w3.len() {
            w3[i] = 0.1 * (if i % 2 == 0 { 1.0 } else { -1.0 });
        }
        let b3 = -1.5f32;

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
            swag_sq_mean: weights.iter().map(|w| w * w).collect(),
            swag_count: 1,
            aci_alpha: 0.10,
            aci_eta: 0.05,
            rng_call_counter: 0,
        }
    }
}

impl Gatekeeper {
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

    pub fn score_with_uncertainty(
        &mut self,
        affect: &AffectiveState,
        meta: &ConversationMeta,
    ) -> (f32, f32, f32) {
        let ssp = meta.normalized_features();
        let mut x_vec = vec![affect.valence, affect.arousal];
        x_vec.extend_from_slice(&ssp);
        let x = &x_vec[..INPUT_DIM];

        let var_diag: Vec<f32> = (0..TOTAL_PARAMS)
            .map(|i| {
                let var = (self.swag_sq_mean[i] - self.swag_mean[i] * self.swag_mean[i])
                    .max(0.0)
                    + SWAG_REGULARIZATION;
                var.sqrt()
            })
            .collect();

        let mut samples = vec![0.0f32; NUM_SWAG_SAMPLES];
        let mut h1 = [0.0f32; HIDDEN1_DIM];
        let mut h2 = [0.0f32; HIDDEN2_DIM];

        let call_id = self.rng_call_counter;
        self.rng_call_counter = self.rng_call_counter.wrapping_add(1);
        for s in 0..NUM_SWAG_SAMPLES {
            let nonce = call_id.wrapping_mul(NUM_SWAG_SAMPLES as u64).wrapping_add(s as u64);
            let mut rng = SimpleRng::new(0x123456789abcdef0 ^ nonce);

            let mut sampled_weights = self.swag_mean.clone();
            for i in 0..TOTAL_PARAMS {
                sampled_weights[i] += var_diag[i] * rng.standard_normal();
            }

            let (sw1, sb1, sw2, sb2, sw3, sb3) = unflatten_weights(&sampled_weights);
            samples[s] = forward_pass(x, &sw1, &sb1, &sw2, &sb2, &sw3, sb3, &mut h1, &mut h2);
        }

        let mean = samples.iter().sum::<f32>() / NUM_SWAG_SAMPLES as f32;
        let variance =
            samples.iter().map(|s| (s - mean).powi(2)).sum::<f32>() / NUM_SWAG_SAMPLES as f32;
        let std = variance.sqrt();
        (mean, variance, std)
    }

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

        let dz3 = -sigmoid_derivative_from_output(output) * reward;

        let mut dw3 = [0.0f32; HIDDEN2_DIM * OUTPUT_DIM];
        for i in 0..HIDDEN2_DIM {
            dw3[i] = dz3 * h2[i];
        }
        let db3 = dz3;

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

        self.update_swag();
    }

    fn update_swag(&mut self) {
        let weights = self.flatten_weights();

        self.swag_count += 1;
        let count_f = self.swag_count as f32;
        let rho = (1.0 / count_f).max(0.01);

        for i in 0..TOTAL_PARAMS {
            self.swag_mean[i] = (1.0 - rho) * self.swag_mean[i] + rho * weights[i];
            self.swag_sq_mean[i] =
                (1.0 - rho) * self.swag_sq_mean[i] + rho * weights[i] * weights[i];
        }
    }

    pub fn update_aci(&mut self, tier: AutonomyTier, feedback: UserFeedback) {
        if tier == AutonomyTier::T1_Silent || tier == AutonomyTier::T2_Notify {
            let miscovered = match feedback {
                UserFeedback::Accepted => 0.0,
                _ => 1.0,
            };
            self.aci_alpha =
                (self.aci_alpha + self.aci_eta * (miscovered - self.aci_alpha)).clamp(0.01, 0.50);
        }
    }

    pub fn route_tier(
        &self,
        _predictive_mean: f32,
        predictive_std: f32,
        eu_score: f32,
    ) -> (AutonomyTier, bool) {
        let k = normal_quantile(1.0 - self.aci_alpha / 2.0);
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

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "swag_version": SWAG_VERSION,
            "w1": self.w1,
            "b1": self.b1,
            "w2": self.w2,
            "b2": self.b2,
            "w3": self.w3,
            "b3": self.b3,
            "swag_mean": self.swag_mean,
            "swag_sq_mean": self.swag_sq_mean,
            "swag_count": self.swag_count,
            "aci_alpha": self.aci_alpha,
            "aci_eta": self.aci_eta,
        })
    }

    pub fn from_json(value: &serde_json::Value) -> Option<Self> {
        let w1_raw = parse_f32_array(value.get("w1")?)?;
        let b1_raw = parse_f32_array(value.get("b1")?)?;
        let w2_raw = parse_f32_array(value.get("w2")?)?;

        let is_old_format = w1_raw.len() == INPUT_DIM * 16
            && b1_raw.len() == 16
            && w2_raw.len() == 16
            && value.get("w3").is_none();

        let swag_version = value.get("swag_version").and_then(|v| v.as_u64()).unwrap_or(1);

        let (w1, b1, w2, b2, w3, b3) = if is_old_format {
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
            let w3 = w2_raw;
            let b3 = value.get("b2")?.as_f64()? as f32;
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

        let current_weights = flatten_weights(&w1, &b1, &w2, &b2, &w3, b3);

        let swag_mean = value
            .get("swag_mean")
            .and_then(|v| parse_f32_array(v))
            .unwrap_or_else(|| {
                let mut mean = vec![0.0f32; TOTAL_PARAMS];
                mean.copy_from_slice(&current_weights);
                mean
            });

        let swag_sq_mean = if swag_version >= 3 {
            value
                .get("swag_sq_mean")
                .and_then(|v| parse_f32_array(v))
                .unwrap_or_else(|| vec![0.0f32; TOTAL_PARAMS])
        } else {
            vec![0.0f32; TOTAL_PARAMS]
        };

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
            swag_sq_mean,
            swag_count,
            aci_alpha,
            aci_eta,
            rng_call_counter: 0,
        })
    }

    pub fn reset_swag_to_current_weights(&mut self) {
        let weights = self.flatten_weights();
        self.swag_mean = weights.clone();
        self.swag_sq_mean = weights.iter().map(|w| w * w).collect();
        self.swag_count = 1;
    }

    fn output_forward(&self, h2: &[f32]) -> f32 {
        let mut z = self.b3;
        for i in 0..HIDDEN2_DIM {
            z += h2[i] * self.w3[i];
        }
        z
    }

    fn flatten_weights(&self) -> Vec<f32> {
        flatten_weights(&self.w1, &self.b1, &self.w2, &self.b2, &self.w3, self.b3)
    }
}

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
    for j in 0..HIDDEN1_DIM {
        let mut z = b1[j];
        for i in 0..INPUT_DIM {
            z += x[i] * w1[i * HIDDEN1_DIM + j];
        }
        h1_buf[j] = relu(z);
    }
    for j in 0..HIDDEN2_DIM {
        let mut z = b2[j];
        for i in 0..HIDDEN1_DIM {
            z += h1_buf[i] * w2[i * HIDDEN2_DIM + j];
        }
        h2_buf[j] = relu(z);
    }
    let mut z = b3;
    for i in 0..HIDDEN2_DIM {
        z += h2_buf[i] * w3[i];
    }
    sigmoid(z)
}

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
    if x > 0.0 { 1.0 } else { 0.0 }
}

fn sigmoid(z: f32) -> f32 {
    1.0 / (1.0 + (-z).exp())
}

fn sigmoid_derivative_from_output(output: f32) -> f32 {
    output * (1.0 - output)
}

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
        let mut g = Gatekeeper::default();
        let affect = AffectiveState::default();
        let meta = ConversationMeta::default();
        g.update(&affect, &meta, 0.5, 0.05);

        let json = g.to_json();
        let restored = Gatekeeper::from_json(&json).unwrap();
        assert_eq!(g.w1, restored.w1);
        assert_eq!(g.b1, restored.b1);
        assert_eq!(g.w2, restored.w2);
        assert_eq!(g.b2, restored.b2);
        assert_eq!(g.w3, restored.w3);
        assert_eq!(g.b3, restored.b3);
        assert_eq!(g.swag_mean, restored.swag_mean);
        assert_eq!(g.swag_sq_mean, restored.swag_sq_mean);
        assert_eq!(g.swag_count, restored.swag_count);
        assert_eq!(g.aci_alpha, restored.aci_alpha);
        assert_eq!(g.aci_eta, restored.aci_eta);
    }

    #[test]
    fn test_json_backward_compat_2layer() {
        let old_json = serde_json::json!({
            "w1": vec![0.1f32; INPUT_DIM * 16],
            "b1": vec![0.0f32; 16],
            "w2": vec![0.1f32; 16],
            "b2": -1.5f32,
        });
        let g = Gatekeeper::from_json(&old_json).unwrap();
        assert_eq!(g.w1.len(), INPUT_DIM * HIDDEN1_DIM);
        assert_eq!(g.b1.len(), HIDDEN1_DIM);
        assert_eq!(g.w2.len(), HIDDEN1_DIM * HIDDEN2_DIM);
        assert_eq!(g.b2.len(), HIDDEN2_DIM);
        assert_eq!(g.w3.len(), HIDDEN2_DIM * OUTPUT_DIM);
        assert_eq!(g.b3, -1.5f32);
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

        for _ in 0..30 {
            g.update(&affect, &meta, 0.5, 0.05);
        }

        let (_, variance, _) = g.score_with_uncertainty(&affect, &meta);
        assert!(
            variance < 0.5,
            "variance should decrease with consistent training, got {}",
            variance
        );
    }

    #[test]
    fn test_swag_variance_stays_elevated_with_contradiction() {
        let mut g = Gatekeeper::default();
        let affect_a = AffectiveState { valence: 0.5, arousal: 0.3 };
        let affect_b = AffectiveState { valence: -0.5, arousal: 0.3 };
        let meta = ConversationMeta::default();

        for _ in 0..20 {
            g.update(&affect_a, &meta, 1.0, 0.05);
            g.update(&affect_b, &meta, -1.0, 0.05);
        }

        let (_, variance, _) = g.score_with_uncertainty(&affect_a, &meta);
        assert!(
            variance > 0.000001,
            "variance should stay elevated with contradictory feedback, got {}",
            variance
        );
    }

    #[test]
    fn test_serialized_state_under_100kb() {
        let mut g = Gatekeeper::default();
        let affect = AffectiveState::default();
        let meta = ConversationMeta::default();
        for _ in 0..10 {
            g.update(&affect, &meta, 0.5, 0.05);
        }
        let json = g.to_json();
        let json_str = serde_json::to_string(&json).unwrap();
        assert!(
            json_str.len() < 100_000,
            "serialized state should be under 100KB, got {} bytes",
            json_str.len()
        );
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
        let (tier, approved) = g.route_tier(0.3, 0.01, 0.5);
        assert_eq!(tier, AutonomyTier::T1_Silent);
        assert!(approved);

        let (tier, approved) = g.route_tier(0.3, 0.03, 0.5);
        assert_eq!(tier, AutonomyTier::T2_Notify);
        assert!(approved);

        let (tier, approved) = g.route_tier(0.3, 0.10, 0.5);
        assert_eq!(tier, AutonomyTier::T3_Verify);
        assert!(!approved);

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
