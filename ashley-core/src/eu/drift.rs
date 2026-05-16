// ashley-core/src/eu/drift.rs
// Value Drift Monitoring
//
// Detects when a user's observed behavior diverges from their established
// preferences (stored as learned patterns or CODA beliefs). This prevents
// Ashley from relying on outdated assumptions.
//
// Core mechanism:
//   1. Track stated preferences (from LearnedPatterns + CognitiveParams)
//   2. Observe recent behavior (from conversation turns)
//   3. Detect contradictions via embedding similarity + signal words
//   4. Flag drift if confidence exceeds threshold
//   5. Require explicit confirmation before overwriting high-weight patterns

use crate::memory::turns::Turn;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// A detected value drift between stated preference and observed behavior.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct DriftSignal {
    /// What preference is being contradicted (e.g. "prefers_brevity").
    pub preference_key: String,
    /// Human-readable description of the drift.
    pub description: String,
    /// Confidence in [0.0, 1.0] that this is a real drift (not noise).
    pub confidence: f32,
    /// The old assumed value (e.g. "true" or "0.8").
    pub old_value: String,
    /// The new observed value.
    pub new_value: String,
    /// Number of recent turns supporting the new behavior.
    pub evidence_count: u32,
    /// ISO timestamp of detection.
    pub detected_at: String,
    /// Whether the user has explicitly confirmed this drift.
    pub confirmed: bool,
}

/// Drift monitor that compares stated beliefs against observed behavior.
pub struct DriftMonitor {
    /// Minimum confidence to flag a drift for confirmation.
    pub flag_threshold: f32,
    /// Minimum number of evidence turns before considering drift.
    pub min_evidence: u32,
    /// Window of recent turns to analyze.
    pub window_size: usize,
    /// Currently flagged drifts awaiting confirmation.
    pub flagged: Vec<DriftSignal>,
}

impl Default for DriftMonitor {
    fn default() -> Self {
        Self {
            flag_threshold: 0.75,
            min_evidence: 3,
            window_size: 20,
            flagged: Vec::new(),
        }
    }
}

impl DriftMonitor {
    /// Scan recent turns for behavior that contradicts established preferences.
    ///
    /// Returns newly detected drift signals (not yet in `flagged`).
    pub fn detect_drift(
        &mut self,
        turns: &[Turn],
        beliefs: &HashMap<String, f32>, // key → probability [0,1]
    ) -> Vec<DriftSignal> {
        let mut new_signals = Vec::new();

        if turns.len() < self.min_evidence as usize {
            return new_signals;
        }

        let recent = &turns[turns.len().saturating_sub(self.window_size)..];

        // Check each known preference belief for contradictions
        for (belief_key, old_prob) in beliefs {
            let signal = match belief_key.as_str() {
                "prefers_brevity" => self.check_contradiction(
                    recent,
                    *old_prob,
                    "brevity",
                    &["long", "detailed", "explain", "elaborate", "more context"],
                    &["short", "brief", "quick", "tl;dr", "sum it up"],
                ),
                "prefers_proactive" => self.check_contradiction(
                    recent,
                    *old_prob,
                    "proactivity",
                    &["wait", "don't", "stop", "hold on", "not now"],
                    &["go ahead", "do it", "yes please", "help me"],
                ),
                "tolerates_interruptions" => self.check_contradiction(
                    recent,
                    *old_prob,
                    "interruptions",
                    &["annoying", "disruptive", "don't interrupt", "let me focus"],
                    &["feel free", "interrupt", "notify me", "keep me posted"],
                ),
                _ => continue,
            };

            if let Some((confidence, evidence_count, new_direction)) = signal {
                let old_val = if *old_prob > 0.5 { "true" } else { "false" };
                let new_val = if new_direction { "true" } else { "false" };

                if confidence >= self.flag_threshold
                    && old_val != new_val
                    && !self.already_flagged(belief_key)
                {
                    new_signals.push(DriftSignal {
                        preference_key: belief_key.clone(),
                        description: format!(
                            "User's preference for '{}' appears to have shifted from {} to {}",
                            belief_key, old_val, new_val
                        ),
                        confidence,
                        old_value: old_val.to_string(),
                        new_value: new_val.to_string(),
                        evidence_count,
                        detected_at: chrono::Utc::now().to_rfc3339(),
                        confirmed: false,
                    });
                }
            }
        }

        self.flagged.extend(new_signals.clone());
        new_signals
    }

    /// Confirm a flagged drift, allowing the system to update its beliefs.
    #[allow(dead_code)]
    pub fn confirm_drift(&mut self, preference_key: &str) -> Option<DriftSignal> {
        if let Some(idx) = self
            .flagged
            .iter()
            .position(|d| d.preference_key == preference_key)
        {
            let mut signal = self.flagged.remove(idx);
            signal.confirmed = true;
            Some(signal)
        } else {
            None
        }
    }

    /// Dismiss a flagged drift as noise / temporary.
    #[allow(dead_code)]
    pub fn dismiss_drift(&mut self, preference_key: &str) -> bool {
        if let Some(idx) = self
            .flagged
            .iter()
            .position(|d| d.preference_key == preference_key)
        {
            self.flagged.remove(idx);
            true
        } else {
            false
        }
    }

    /// Get all currently flagged (unconfirmed) drifts.
    pub fn pending_drifts(&self) -> Vec<&DriftSignal> {
        self.flagged.iter().filter(|d| !d.confirmed).collect()
    }

    fn already_flagged(&self, key: &str) -> bool {
        self.flagged.iter().any(|d| d.preference_key == key)
    }

    /// Check if recent behavior contradicts an established preference.
    ///
    /// Returns (confidence, evidence_count, new_direction) if contradiction detected.
    fn check_contradiction(
        &self,
        turns: &[Turn],
        old_prob: f32,
        _label: &str,
        contra_keywords: &[&str],
        pro_keywords: &[&str],
    ) -> Option<(f32, u32, bool)> {
        let old_direction = old_prob > 0.5; // true = preference is active

        let mut contra_count = 0u32;
        let mut pro_count = 0u32;

        for turn in turns {
            let msg = turn.user_msg.to_lowercase();
            if contra_keywords.iter().any(|kw| msg.contains(kw)) {
                contra_count += 1;
            }
            if pro_keywords.iter().any(|kw| msg.contains(kw)) {
                pro_count += 1;
            }
        }

        let total_signals = contra_count + pro_count;
        if total_signals < self.min_evidence {
            return None;
        }

        // If old preference was "true" (e.g. prefers brevity), and we see
        // many "long", "detailed" signals → contradiction
        let new_direction = if old_direction {
            pro_count > contra_count
        } else {
            contra_count > pro_count
        };

        // Don't flag if no real change
        if new_direction == old_direction {
            return None;
        }

        // Confidence = ratio of supporting signals to total signals,
        // weighted by how many turns we analyzed
        let signal_ratio = if old_direction {
            contra_count as f32 / total_signals as f32
        } else {
            pro_count as f32 / total_signals as f32
        };

        let coverage = (total_signals as f32 / turns.len() as f32).min(1.0);
        let confidence = signal_ratio * 0.7 + coverage * 0.3;

        Some((confidence.clamp(0.0, 1.0), total_signals, !old_direction))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_turn(msg: &str) -> Turn {
        Turn {
            id: "1".into(),
            session_id: "s".into(),
            user_msg: msg.into(),
            ashley_msg: "ok".into(),
            tools_used: vec![],
            created_at: chrono::Utc::now().to_rfc3339(),
        }
    }

    #[test]
    fn test_detect_drift_brevity_shift() {
        let mut monitor = DriftMonitor::default();
        let mut beliefs = HashMap::new();
        beliefs.insert("prefers_brevity".to_string(), 0.8); // User used to prefer brevity

        // Now user keeps asking for detailed explanations
        let turns = vec![
            make_turn("Can you give me more context?"),
            make_turn("I need a detailed explanation"),
            make_turn("Elaborate on that please"),
        ];

        let signals = monitor.detect_drift(&turns, &beliefs);
        assert_eq!(signals.len(), 1);
        assert_eq!(signals[0].preference_key, "prefers_brevity");
        assert!(signals[0].confidence > 0.5);
        assert_eq!(signals[0].old_value, "true");
        assert_eq!(signals[0].new_value, "false");
    }

    #[test]
    fn test_no_drift_when_consistent() {
        let mut monitor = DriftMonitor::default();
        let mut beliefs = HashMap::new();
        beliefs.insert("prefers_brevity".to_string(), 0.8);

        // User still wants brief answers
        let turns = vec![
            make_turn("Short version please"),
            make_turn("Quick summary"),
            make_turn("tl;dr"),
        ];

        let signals = monitor.detect_drift(&turns, &beliefs);
        assert!(signals.is_empty());
    }

    #[test]
    fn test_insufficient_evidence_no_drift() {
        let mut monitor = DriftMonitor::default();
        monitor.min_evidence = 5;
        let mut beliefs = HashMap::new();
        beliefs.insert("prefers_brevity".to_string(), 0.8);

        // Only 3 contradiction signals, below min_evidence
        let turns = vec![
            make_turn("More context please"),
            make_turn("Explain in detail"),
            make_turn("Long version"),
        ];

        let signals = monitor.detect_drift(&turns, &beliefs);
        assert!(signals.is_empty());
    }

    #[test]
    fn test_confirm_and_dismiss_drift() {
        let mut monitor = DriftMonitor::default();
        let mut beliefs = HashMap::new();
        beliefs.insert("prefers_proactive".to_string(), 0.8);

        let turns = vec![
            make_turn("Wait, don't do that"),
            make_turn("Stop interrupting me"),
            make_turn("Not now, hold on"),
        ];

        let signals = monitor.detect_drift(&turns, &beliefs);
        assert_eq!(signals.len(), 1);
        assert_eq!(monitor.pending_drifts().len(), 1);

        // Confirm
        let confirmed = monitor.confirm_drift("prefers_proactive");
        assert!(confirmed.is_some());
        assert!(confirmed.unwrap().confirmed);
        assert!(monitor.pending_drifts().is_empty());

        // Dismiss non-existent
        assert!(!monitor.dismiss_drift("nonexistent"));
    }

    #[test]
    fn test_drift_not_double_flagged() {
        let mut monitor = DriftMonitor::default();
        let mut beliefs = HashMap::new();
        beliefs.insert("prefers_brevity".to_string(), 0.8);

        let turns = vec![
            make_turn("I need a detailed explanation"),
            make_turn("Elaborate please"),
            make_turn("More context"),
        ];

        let s1 = monitor.detect_drift(&turns, &beliefs);
        assert_eq!(s1.len(), 1);

        // Second detection should not re-flag
        let s2 = monitor.detect_drift(&turns, &beliefs);
        assert!(s2.is_empty());
    }
}
