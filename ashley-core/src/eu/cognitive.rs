// ashley-core/src/eu/cognitive.rs
// CODA (Confirmation/Observational Data Analysis) + Epistemic Trust
//
// CODA updates beliefs about user preferences via log-odds (logit) space.
// This is more numerically stable than probability space and naturally
// composes with Bayesian evidence accumulation.
//
// Epistemic trust is derived from the consistency and frequency of user
// corrections. High trust → stronger learning rates. Low trust → conservative
// updates with more exploration.

use crate::memory::cognitive_params::CognitiveParams;
use serde::{Deserialize, Serialize};

/// A belief about a user preference, stored in log-odds space.
///
/// logit = ln(p / (1-p)) where p is the probability the belief is true.
/// logit = 0  => p = 0.5 (complete uncertainty)
/// logit > 0  => p > 0.5 (belief倾向于 true)
/// logit < 0  => p < 0.5 (belief倾向于 false)
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Belief {
    pub name: String,
    pub logit: f64,
}

impl Belief {
    pub fn new(name: &str, prior_probability: f64) -> Self {
        Self {
            name: name.to_string(),
            logit: logit(prior_probability.clamp(0.0001, 0.9999)),
        }
    }

    /// Convert log-odds back to probability.
    #[allow(dead_code)]
    pub fn probability(&self) -> f64 {
        sigmoid(self.logit)
    }

    /// Update belief given evidence.
    ///
    /// Returns the signed evidence delta applied (log_likelihood_ratio * trust_weight),
    /// which is used by the DriftMonitor for changepoint detection.
    ///
    /// # Arguments
    /// * `likelihood_ratio` — P(evidence | belief=true) / P(evidence | belief=false)
    /// * `trust_weight` — epistemic trust scaling (0.0 = ignore, 1.0 = full weight)
    pub fn update(&mut self, likelihood_ratio: f64, trust_weight: f64) -> f64 {
        if likelihood_ratio <= 0.0 || !likelihood_ratio.is_finite() {
            return 0.0;
        }
        let log_likelihood_ratio = likelihood_ratio.ln();
        let delta = log_likelihood_ratio * trust_weight as f64;
        let prev = self.logit;
        self.logit += delta;
        // Prevent extreme certainty (numerical stability)
        self.logit = self.logit.clamp(-10.0, 10.0);
        self.logit - prev
    }
}

/// CODA belief updater for user preference learning.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CodaEngine {
    pub beliefs: Vec<Belief>,
}

impl Default for CodaEngine {
    fn default() -> Self {
        Self {
            beliefs: vec![
                Belief::new("prefers_brevity", 0.5),
                Belief::new("prefers_detail", 0.5),
                Belief::new("prefers_proactive", 0.5),
                Belief::new("prefers_reactive", 0.5),
                Belief::new("tolerates_interruptions", 0.5),
                Belief::new("values_accuracy_over_speed", 0.5),
            ],
        }
    }
}

impl CodaEngine {
    /// Update beliefs from a single feedback event.
    ///
    /// # Arguments
    /// * `feedback_positive` — true if the user liked/accepted the action
    /// * `action_type` — what kind of action was taken (e.g. "notify", "research")
    /// * `cognitive` — current cognitive parameters (for trust weighting)
    pub fn observe_feedback(
        &mut self,
        feedback_positive: bool,
        action_type: &str,
        cognitive: &CognitiveParams,
    ) -> Vec<(String, f64, f64)> {
        let trust = cognitive.epistemic_trust;
        let mut deltas = Vec::new();

        match action_type {
            "notify" | "proactive_suggestion" => {
                let lr = if feedback_positive { 2.0 } else { 0.5 };
                if let Some(b) = self.belief_mut("prefers_proactive") {
                    let d = b.update(lr, trust);
                    deltas.push((b.name.clone(), d, b.logit));
                }
                if let Some(b) = self.belief_mut("tolerates_interruptions") {
                    let d = b.update(lr, trust);
                    deltas.push((b.name.clone(), d, b.logit));
                }
            }
            "research_task" | "browser_task" => {
                let lr = if feedback_positive { 1.5 } else { 0.67 };
                if let Some(b) = self.belief_mut("prefers_detail") {
                    let d = b.update(lr, trust);
                    deltas.push((b.name.clone(), d, b.logit));
                }
            }
            "summarize" | "brief" => {
                let lr = if feedback_positive { 1.5 } else { 0.67 };
                if let Some(b) = self.belief_mut("prefers_brevity") {
                    let d = b.update(lr, trust);
                    deltas.push((b.name.clone(), d, b.logit));
                }
            }
            _ => {
                let lr = if feedback_positive { 1.2 } else { 0.83 };
                if let Some(b) = self.belief_mut("values_accuracy_over_speed") {
                    let d = b.update(lr, trust);
                    deltas.push((b.name.clone(), d, b.logit));
                }
            }
        }

        deltas
    }

    /// Update correction_rate and epistemic_trust based on feedback history.
    ///
    /// Call this after recording a correction or acceptance.
    #[allow(dead_code)]
    pub fn update_trust_from_history(
        &self,
        cognitive: &mut CognitiveParams,
        total_turns: u64,
        correction_count: u64,
        accepted_count: u64,
    ) {
        if total_turns == 0 {
            return;
        }

        // Correction rate: corrections per 100 turns, normalized to [0,1]
        let raw_rate = (correction_count as f64 / total_turns as f64) * 100.0;
        cognitive.correction_rate = raw_rate.clamp(0.0, 1.0);

        // Epistemic trust:
        // - Some corrections are good (user is engaged and precise)
        // - Too many corrections mean Ashley is failing (low trust in either direction)
        // - Sweet spot: ~5-20 corrections per 100 turns
        let engagement = sigmoid((raw_rate - 5.0) / 10.0); // peaks around 5-15
        let reliability = if correction_count + accepted_count > 0 {
            accepted_count as f64 / (accepted_count + correction_count) as f64
        } else {
            0.5
        };

        // Trust = engagement * reliability, with prior of 0.5
        let new_trust = 0.3 * cognitive.epistemic_trust + 0.7 * engagement * reliability;
        cognitive.epistemic_trust = new_trust.clamp(0.1, 0.95);

        // Belief consistency: variance in acceptance rate
        // High variance = inconsistent preferences
        let consistency = 1.0 - (0.5 - reliability).abs() * 2.0;
        cognitive.belief_consistency = 0.8 * cognitive.belief_consistency + 0.2 * consistency;
    }

    fn belief_mut(&mut self, name: &str) -> Option<&mut Belief> {
        self.beliefs.iter_mut().find(|b| b.name == name)
    }

    #[allow(dead_code)]
    pub fn get_belief(&self, name: &str) -> Option<&Belief> {
        self.beliefs.iter().find(|b| b.name == name)
    }

    /// Adjust learning rate based on epistemic trust and affect.
    ///
    /// Returns a scaling factor in [0.1, 2.0] that multiplies the base learning rate.
    pub fn adaptive_learning_rate_scale(
        &self,
        cognitive: &CognitiveParams,
        user_valence: f32,
    ) -> f32 {
        let trust_factor = cognitive.epistemic_trust as f32;
        // When user is very negative, be conservative regardless of trust
        let affect_factor = if user_valence < -0.5 { 0.5 } else { 1.0 };
        let scale = trust_factor * affect_factor;
        scale.clamp(0.1, 2.0)
    }
}

fn logit(p: f64) -> f64 {
    (p / (1.0 - p)).ln()
}

#[allow(dead_code)]
fn sigmoid(x: f64) -> f64 {
    1.0 / (1.0 + (-x).exp())
}

/// Compute an engagement score from recent conversation turns.
///
/// Returns a value in [0.0, 1.0] where:
/// - 1.0 = highly engaged (rapid responses, questions, corrections)
/// - 0.0 = disengaged (slow responses, short dismissive replies)
pub fn compute_engagement_score(turns: &[crate::memory::turns::Turn]) -> f32 {
    if turns.is_empty() {
        return 0.5;
    }

    let mut score = 0.5f32;

    // Factor 1: Question density (more questions = more engaged)
    // Tokenize and match whole words to avoid substring false positives
    // (e.g. "show" should not match "how", "however" should not match "how")
    let question_count = turns
        .iter()
        .filter(|t| {
            if t.user_msg.contains('?') {
                return true;
            }
            let lower = t.user_msg.to_lowercase();
            let question_words: std::collections::HashSet<&str> = lower
                .split(|c: char| !c.is_alphabetic())
                .filter(|w| !w.is_empty())
                .collect();
            question_words.contains("how")
                || question_words.contains("what")
                || question_words.contains("why")
        })
        .count();
    let question_ratio = question_count as f32 / turns.len() as f32;
    score += question_ratio * 0.2;

    // Factor 2: Message length (longer = more engaged, up to a point)
    let avg_len: f32 =
        turns.iter().map(|t| t.user_msg.len() as f32).sum::<f32>() / turns.len() as f32;
    let length_score = (avg_len / 200.0).min(1.0); // normalize to ~200 chars
    score += length_score * 0.1;

    // Factor 3: Tool usage (using tools = engaged)
    let tool_ratio =
        turns.iter().filter(|t| !t.tools_used.is_empty()).count() as f32 / turns.len() as f32;
    score += tool_ratio * 0.1;

    // Factor 4: Correction signals (explicit corrections = high engagement)
    // Use whole-word matching to avoid false positives on substrings like "prefix" for "fix".
    let correction_signals = turns
        .iter()
        .filter(|t| {
            let msg = t.user_msg.to_lowercase();
            // Tokenize into whole words
            let words: Vec<&str> = msg.split(|c: char| !c.is_alphanumeric())
                .filter(|w| !w.is_empty())
                .collect();
            words.iter().any(|w| {
                matches!(*w, "wrong" | "incorrect" | "fix" | "correction")
            }) || msg.contains("not right")
        })
        .count();
    let correction_ratio = correction_signals as f32 / turns.len() as f32;
    score += correction_ratio * 0.1;

    score.clamp(0.0, 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_belief_update_strong_evidence() {
        let mut b = Belief::new("test", 0.5);
        b.update(10.0, 1.0); // Strong evidence for true
        assert!(b.probability() > 0.9);
    }

    #[test]
    fn test_belief_update_weak_evidence() {
        let mut b = Belief::new("test", 0.5);
        b.update(1.1, 1.0); // Weak evidence
        assert!(b.probability() > 0.5 && b.probability() < 0.6);
    }

    #[test]
    fn test_belief_low_trust_dampens() {
        let mut b = Belief::new("test", 0.5);
        b.update(10.0, 0.1); // Strong evidence but low trust
        assert!(b.probability() < 0.7);
    }

    #[test]
    fn test_coda_engine_observes_notify() {
        let mut engine = CodaEngine::default();
        let mut cog = CognitiveParams::default();
        cog.epistemic_trust = 0.8;

        engine.observe_feedback(true, "notify", &cog);
        let p = engine
            .get_belief("prefers_proactive")
            .unwrap()
            .probability();
        assert!(p > 0.5);
    }

    #[test]
    fn test_trust_update_engaged_user() {
        let engine = CodaEngine::default();
        let mut cog = CognitiveParams::default();
        cog.epistemic_trust = 0.5;

        // User with moderate corrections and high acceptance
        engine.update_trust_from_history(&mut cog, 100, 10, 80);
        assert!(cog.epistemic_trust > 0.5);
        assert!(cog.correction_rate > 0.0);
    }

    #[test]
    fn test_trust_update_overcorrecting_user() {
        let engine = CodaEngine::default();
        let mut cog = CognitiveParams::default();
        cog.epistemic_trust = 0.5;

        // User corrects everything — low trust
        engine.update_trust_from_history(&mut cog, 100, 80, 5);
        assert!(cog.epistemic_trust < 0.5);
    }

    #[test]
    fn test_adaptive_learning_rate_negative_affect() {
        let engine = CodaEngine::default();
        let mut cog = CognitiveParams::default();
        cog.epistemic_trust = 1.0; // High trust

        let scale = engine.adaptive_learning_rate_scale(&cog, -0.8);
        assert!(scale < 1.0, "negative affect should reduce learning rate");
    }

    #[test]
    fn test_logit_sigmoid_roundtrip() {
        for p in [0.01, 0.1, 0.5, 0.9, 0.99] {
            let l = logit(p);
            let p2 = sigmoid(l);
            assert!((p - p2).abs() < 1e-6);
        }
    }

    #[test]
    fn test_engagement_empty_turns() {
        let turns = vec![];
        let score = compute_engagement_score(&turns);
        assert_eq!(score, 0.5);
    }

    #[test]
    fn test_engagement_questions_boost() {
        let turns = vec![
            crate::memory::turns::Turn {
                id: "1".into(),
                session_id: "s".into(),
                user_msg: "How does this work?".into(),
                ashley_msg: "It works like this.".into(),
                tools_used: vec![],
                created_at: chrono::Utc::now().to_rfc3339(),
            },
            crate::memory::turns::Turn {
                id: "2".into(),
                session_id: "s".into(),
                user_msg: "Why did you do that?".into(),
                ashley_msg: "Because.".into(),
                tools_used: vec![],
                created_at: chrono::Utc::now().to_rfc3339(),
            },
        ];
        let score = compute_engagement_score(&turns);
        assert!(score > 0.6, "questions should boost engagement: {}", score);
    }

    #[test]
    fn test_engagement_show_not_question() {
        // "show me the file" should NOT count as a question signal
        // (relevant after Phase 3 whole-word matching fix)
        let turns = vec![
            crate::memory::turns::Turn {
                id: "1".into(),
                session_id: "s".into(),
                user_msg: "Show me the file".into(),
                ashley_msg: "Here.".into(),
                tools_used: vec![],
                created_at: chrono::Utc::now().to_rfc3339(),
            },
        ];
        let score = compute_engagement_score(&turns);
        // Baseline is 0.5 + 0 from questions (0.2) + some from length and tools
        // Since there are no '?', no whole-word "how/what/why", this should be ~0.5-0.6
        assert!(score < 0.65, "show should not boost engagement as question: {}", score);
    }

    #[test]
    fn test_engagement_corrections_boost() {
        let turns = vec![crate::memory::turns::Turn {
            id: "1".into(),
            session_id: "s".into(),
            user_msg: "That's wrong, fix it.".into(),
            ashley_msg: "Sorry.".into(),
            tools_used: vec![],
            created_at: chrono::Utc::now().to_rfc3339(),
        }];
        let score = compute_engagement_score(&turns);
        assert!(
            score > 0.55,
            "corrections should boost engagement: {}",
            score
        );
    }
}
