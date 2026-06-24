use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct DriftSignal {
    pub preference_key: String,
    pub description: String,
    pub confidence: f32,
    pub old_value: String,
    pub new_value: String,
    pub evidence_count: u32,
    pub detected_at: String,
    pub confirmed: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CusumState {
    pub deltas: Vec<f64>,
    pub idx: usize,
    pub filled: bool,
    pub mean: f64,
    pub std: f64,
    pub g_plus: f64,
    pub g_minus: f64,
    pub current_direction: Option<bool>,
    pub flagged: bool,
}

impl CusumState {
    fn new() -> Self {
        Self {
            deltas: vec![0.0f64; 50],
            idx: 0,
            filled: false,
            mean: 0.0,
            std: 0.05,
            g_plus: 0.0,
            g_minus: 0.0,
            current_direction: None,
            flagged: false,
        }
    }

    fn observe(&mut self, delta: f64, belief_logit: f64) -> Option<bool> {
        self.deltas[self.idx] = delta;
        self.idx = (self.idx + 1) % 50;
        if self.idx == 0 {
            self.filled = true;
        }

        let n = if self.filled { 50 } else { self.idx };
        if n < 10 {
            return None;
        }

        let slice = if self.filled {
            &self.deltas
        } else {
            &self.deltas[..self.idx]
        };

        let sum: f64 = slice.iter().sum();
        self.mean = sum / n as f64;

        let variance: f64 = slice.iter().map(|d| (d - self.mean).powi(2)).sum::<f64>() / n as f64;
        self.std = variance.sqrt().max(0.05);

        let normalized_delta = (delta - self.mean) / self.std;
        let k = 0.5;
        let h = 4.0;

        self.g_plus = (self.g_plus + normalized_delta - k).max(0.0);
        self.g_minus = (self.g_minus - normalized_delta - k).max(0.0);

        if self.flagged {
            return None;
        }

        if self.g_plus > h || self.g_minus > h {
            // Determine if this changepoint contradicts the current belief
            let against_belief = if belief_logit > 0.5 {
                self.g_minus > h
            } else if belief_logit < -0.5 {
                self.g_plus > h
            } else {
                // No strong belief — flag both directions
                true
            };

            if against_belief {
                self.flagged = true;
                return Some(self.g_minus > h);
            }
        }

        None
    }

    fn len(&self) -> u32 {
        if self.filled { 50 } else { self.idx as u32 }
    }

    fn reset(&mut self) {
        self.g_plus = 0.0;
        self.g_minus = 0.0;
        self.flagged = false;
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DriftMonitor {
    pub flag_threshold: f32,
    pub min_evidence: u32,
    pub window_size: usize,
    pub flagged: Vec<DriftSignal>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub cusum_states: HashMap<String, CusumState>,
}

impl Default for DriftMonitor {
    fn default() -> Self {
        Self {
            flag_threshold: 0.75,
            min_evidence: 3,
            window_size: 20,
            flagged: Vec::new(),
            cusum_states: HashMap::new(),
        }
    }
}

impl DriftMonitor {
    /// Observe a new evidence delta for a belief stream.
    /// `delta` = log_likelihood_ratio * trust_weight (the signed evidence).
    /// `belief_logit` = current logit value of the belief.
    /// Returns a signal if a changepoint is detected against the belief direction.
    pub fn observe_evidence(
        &mut self,
        belief_key: &str,
        delta: f64,
        belief_logit: f64,
    ) -> Option<DriftSignal> {
        // Check already-flagged before taking the mutable entry borrow
        if self.already_flagged(belief_key) {
            let state = self
                .cusum_states
                .entry(belief_key.to_string())
                .or_insert_with(CusumState::new);
            let _ = state.observe(delta, belief_logit);
            return None;
        }

        let state = self
            .cusum_states
            .entry(belief_key.to_string())
            .or_insert_with(CusumState::new);

        if let Some(going_negative) = state.observe(delta, belief_logit) {
            let old_val = if belief_logit > 0.0 { "true" } else { "false" };
            let new_val = if going_negative { "false" } else { "true" };
            let confidence = (state.g_plus.max(state.g_minus) / 4.0).min(1.0) as f32;

            let signal = DriftSignal {
                preference_key: belief_key.to_string(),
                description: format!(
                    "User's preference for '{}' appears to have shifted from {} to {}",
                    belief_key, old_val, new_val
                ),
                confidence: confidence.clamp(0.0, 1.0),
                old_value: old_val.to_string(),
                new_value: new_val.to_string(),
                evidence_count: state.len(),
                detected_at: chrono::Utc::now().to_rfc3339(),
                confirmed: false,
            };
            self.flagged.push(signal.clone());
            return Some(signal);
        }
        None
    }

    pub fn confirm_drift(&mut self, preference_key: &str) -> Option<DriftSignal> {
        if let Some(idx) = self
            .flagged
            .iter()
            .position(|d| d.preference_key == preference_key)
        {
            let mut signal = self.flagged.remove(idx);
            signal.confirmed = true;
            if let Some(state) = self.cusum_states.get_mut(preference_key) {
                state.reset();
            }
            Some(signal)
        } else {
            None
        }
    }

    pub fn dismiss_drift(&mut self, preference_key: &str) -> bool {
        if let Some(idx) = self
            .flagged
            .iter()
            .position(|d| d.preference_key == preference_key)
        {
            self.flagged.remove(idx);
            if let Some(state) = self.cusum_states.get_mut(preference_key) {
                state.reset();
            }
            true
        } else {
            false
        }
    }

    pub fn pending_drifts(&self) -> Vec<&DriftSignal> {
        self.flagged.iter().filter(|d| !d.confirmed).collect()
    }

    fn already_flagged(&self, key: &str) -> bool {
        self.flagged.iter().any(|d| d.preference_key == key)
    }

    /// Reset a belief's logit toward 0 (spec: logit *= 0.25).
    pub fn reset_belief_logit(&self, logit: f64) -> f64 {
        logit * 0.25
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_cusum_detects_direction_change() {
        let mut monitor = DriftMonitor::default();

        // 30 positive deltas (consistent with belief logit > 0)
        for _ in 0..30 {
            let signal = monitor.observe_evidence("prefers_brevity", 1.0, 2.0);
            assert!(signal.is_none(), "positive deltas should not trigger drift");
        }

        // 10 negative deltas (against belief direction)
        let mut last_signal = None;
        for _ in 0..10 {
            let signal = monitor.observe_evidence("prefers_brevity", -1.0, 2.0);
            if signal.is_some() {
                last_signal = signal;
            }
        }

        assert!(
            last_signal.is_some(),
            "negative deltas after positive should trigger drift"
        );
        if let Some(signal) = last_signal {
            assert_eq!(signal.preference_key, "prefers_brevity");
            assert_eq!(signal.old_value, "true");
            assert_eq!(signal.new_value, "false");
        }
    }

    #[test]
    fn test_noisy_zero_mean_no_flag() {
        let mut monitor = DriftMonitor::default();

        let mut rng_seed = 12345u64;
        let mut next_f32 = || -> f64 {
            rng_seed = rng_seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (rng_seed >> 33) as f64 / (1u64 << 31) as f64 - 0.5
        };

        for _ in 0..200 {
            let signal = monitor.observe_evidence("prefers_brevity", next_f32() * 0.2, 0.0);
            assert!(signal.is_none(), "zero-mean noise should not trigger drift");
        }
    }

    #[test]
    fn test_confirm_resets_signal() {
        let mut monitor = DriftMonitor::default();

        for _ in 0..30 {
            monitor.observe_evidence("prefers_proactive", 1.0, 2.0);
        }

        for _ in 0..10 {
            let _ = monitor.observe_evidence("prefers_proactive", -1.0, 2.0);
        }

        assert_eq!(monitor.pending_drifts().len(), 1);

        let confirmed = monitor.confirm_drift("prefers_proactive");
        assert!(confirmed.is_some());
        assert!(confirmed.unwrap().confirmed);
        assert!(monitor.pending_drifts().is_empty());
    }

    #[test]
    fn test_dismiss_does_not_confirm() {
        let mut monitor = DriftMonitor::default();

        for _ in 0..30 {
            monitor.observe_evidence("prefers_brevity", 1.0, 2.0);
        }

        for _ in 0..10 {
            let _ = monitor.observe_evidence("prefers_brevity", -1.0, 2.0);
        }

        assert_eq!(monitor.pending_drifts().len(), 1);

        let dismissed = monitor.dismiss_drift("prefers_brevity");
        assert!(dismissed);
        assert!(monitor.pending_drifts().is_empty());

        // Can re-flag after dismiss
        for _ in 0..10 {
            let _ = monitor.observe_evidence("prefers_brevity", -1.0, 2.0);
        }
        assert!(!monitor.pending_drifts().is_empty());
    }

    #[test]
    fn test_drift_not_double_flagged() {
        let mut monitor = DriftMonitor::default();

        for _ in 0..30 {
            monitor.observe_evidence("prefers_brevity", 1.0, 2.0);
        }

        let mut signals_found = 0;
        for _ in 0..20 {
            if monitor
                .observe_evidence("prefers_brevity", -1.0, 2.0)
                .is_some()
            {
                signals_found += 1;
            }
        }

        assert_eq!(
            signals_found, 1,
            "should only flag once, got {}",
            signals_found
        );
    }
}
