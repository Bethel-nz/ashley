use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

const BASE_DIM: usize = 10;
const ALPHA_FAST: f32 = 0.5;
const ALPHA_SLOW: f32 = 0.05;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TrajectoryTracker {
    pub fast: Vec<f32>,
    pub slow: Vec<f32>,
    pub last_update: Option<String>,
    pub initialized: bool,
}

impl Default for TrajectoryTracker {
    fn default() -> Self {
        Self {
            fast: vec![0.0f32; BASE_DIM],
            slow: vec![0.0f32; BASE_DIM],
            last_update: None,
            initialized: false,
        }
    }
}

impl TrajectoryTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Update the tracker with a new 10-dim feature vector.
    /// Applies gap handling if wall-clock gap > 0.
    pub fn update(&mut self, features: &[f32]) {
        let _gap_minutes = if let Some(ref last) = self.last_update {
            DateTime::parse_from_rfc3339(last)
                .ok()
                .map(|t| {
                    (Utc::now() - t.with_timezone(&Utc))
                        .num_minutes()
                        .max(0) as u64
                })
                .unwrap_or(0)
        } else {
            0
        };

        if !self.initialized {
            self.fast = features.to_vec();
            self.slow = features.to_vec();
            self.initialized = true;
        } else {
            if _gap_minutes > 0 {
                self.decay_toward_neutral(_gap_minutes);
            }
            for i in 0..BASE_DIM {
                let x = features[i];
                self.fast[i] = ALPHA_FAST * x + (1.0 - ALPHA_FAST) * self.fast[i];
                self.slow[i] = ALPHA_SLOW * x + (1.0 - ALPHA_SLOW) * self.slow[i];
            }
        }

        self.last_update = Some(chrono::Utc::now().to_rfc3339());
    }

    /// Build the full 30-dim feature vector: [current (10) | fast (10) | fast - slow (10)]
    pub fn build_features(&self, current: &[f32]) -> Vec<f32> {
        let mut features = Vec::with_capacity(30);
        features.extend_from_slice(current);
        features.extend_from_slice(&self.fast);
        for i in 0..BASE_DIM {
            features.push(current[i] - self.slow[i]);
        }
        features
    }

    fn decay_toward_neutral(&mut self, gap_minutes: u64) {
        let neutral = [0.0f32; BASE_DIM];
        let k = (gap_minutes / 5).min(24) as u32;
        for _ in 0..k {
            for i in 0..BASE_DIM {
                self.fast[i] =
                    ALPHA_FAST * neutral[i] + (1.0 - ALPHA_FAST) * self.fast[i];
                self.slow[i] =
                    ALPHA_SLOW * neutral[i] + (1.0 - ALPHA_SLOW) * self.slow[i];
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_after_20_identical_turns_convergence() {
        let mut tracker = TrajectoryTracker::new();
        let features = vec![0.5f32; BASE_DIM];
        for _ in 0..20 {
            tracker.update(&features);
        }
        for i in 0..BASE_DIM {
            let diff = (tracker.fast[i] - tracker.slow[i]).abs();
            assert!(diff < 0.05, "fast and slow should converge: dim {} diff {}", i, diff);
        }
        for i in 0..BASE_DIM {
            assert!(
                (tracker.fast[i] - 0.5).abs() < 0.05,
                "fast should be ~0.5: dim {} got {}",
                i,
                tracker.fast[i]
            );
        }
    }

    #[test]
    fn test_sudden_valence_drop_delta() {
        let mut tracker = TrajectoryTracker::new();
        let neutral = vec![0.0f32; BASE_DIM];
        for _ in 0..10 {
            tracker.update(&neutral);
        }
        let negative = {
            let mut v = vec![0.0f32; BASE_DIM];
            v[0] = -0.8;
            v
        };
        tracker.update(&negative);
        tracker.update(&negative);

        let current = negative.clone();
        let features = tracker.build_features(&current);
        // features[10..20] = fast EMA
        // features[20..30] = fast - slow
        let delta = features[20];
        assert!(delta < 0.0, "valence delta should be negative after drop, got {}", delta);
    }

    #[test]
    fn test_long_gap_decays_to_neutral() {
        let mut tracker = TrajectoryTracker::new();
        let high_valence = {
            let mut v = vec![0.0f32; BASE_DIM];
            v[0] = 0.8;
            v
        };
        for _ in 0..5 {
            tracker.update(&high_valence);
        }
        assert!(tracker.fast[0] > 0.7, "should have high valence before gap");

        // Simulate 2-hour gap by manipulating last_update
        let two_hours_ago = (Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
        tracker.last_update = Some(two_hours_ago);

        let neutral = vec![0.0f32; BASE_DIM];
        tracker.update(&neutral);

        assert!(
            tracker.fast[0].abs() < 0.15,
            "after 2h gap, fast should be near neutral: got {}",
            tracker.fast[0]
        );
    }

    #[test]
    fn test_serialization_roundtrip() {
        let mut tracker = TrajectoryTracker::new();
        let features = vec![0.3f32; BASE_DIM];
        tracker.update(&features);

        let json = serde_json::to_string(&tracker).unwrap();
        let restored: TrajectoryTracker = serde_json::from_str(&json).unwrap();

        assert_eq!(tracker.fast, restored.fast);
        assert_eq!(tracker.slow, restored.slow);
        assert!(restored.initialized);
    }

    #[test]
    fn test_feature_vector_dim() {
        let mut tracker = TrajectoryTracker::new();
        let features = vec![0.2f32; BASE_DIM];
        tracker.update(&features);

        let current = vec![0.3f32; BASE_DIM];
        let output = tracker.build_features(&current);
        assert_eq!(output.len(), 30, "feature vector should be 30 dims");
    }
}
