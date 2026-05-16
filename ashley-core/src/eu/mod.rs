// ashley-core/src/eu/mod.rs
// Expected Utility calculator with SWAG epistemic uncertainty and ACI calibration.
//
// Formula: EU(A|S) = Σ_G P(G|S) · U(A,G) - C_int(S)
//
// Where:
//   C_int(S) = MLP(affective + SSP features) with predictive variance
//   P(G|S)   = (cos_sim(goal_embed, context_embed) + 1) / 2
//   U(A,G)   = action_base_utility (provided by TS agent)
//
// The gatekeeper now outputs a predictive distribution over interruption cost
// via SWAG. Adaptive Conformal Inference (ACI) dynamically calibrates the
// width of the effective cost interval. The resulting 4-tier autonomy spectrum
// determines whether Ashley acts silently, acts with notification, asks for
// verification, or aborts entirely.

use anyhow::Result;
use serde::Serialize;

pub mod affect;
pub mod bandit;
pub mod cognitive;
pub mod drift;
pub mod emotion_engine;
pub mod goal;
pub mod perceptron;
pub mod ssp;

use affect::AffectiveState;
use bandit::{BanditLearner, FeedbackEvent};
use emotion_engine::EmotionEngine;
use goal::GoalProbability;
use perceptron::{AutonomyTier, Gatekeeper};
use ssp::ConversationMeta;

/// Result of an EU calculation, returned over the Unix socket.
#[derive(Serialize, Debug)]
pub struct ExpectedUtilityResult {
    pub eu_score: f32,
    pub approved: bool,
    /// Autonomy tier selected by the uncertainty router.
    pub tier: AutonomyTier,
    /// Predictive mean of the interruption cost.
    pub predictive_mean: f32,
    /// Predictive standard deviation.
    pub predictive_std: f32,
    /// Width of the conformal prediction interval.
    pub conformal_interval_width: f32,
    pub cost_of_interruption: f32,
    pub goal_alignment: f32,
    pub affective_state: AffectiveState,
}

/// Configuration for the EU calculator.
#[derive(Clone, Debug)]
pub struct EuConfig {
    /// Minimum EU score required for approval.
    pub approval_threshold: f32,
    /// Number of recent turns to analyze for affect and SSP.
    pub window_size: usize,
    /// Perceptron weights, SWAG state, and ACI parameters.
    pub perceptron: Gatekeeper,
    /// Bandit learner for online weight adaptation.
    pub bandit: BanditLearner,
}

impl Default for EuConfig {
    fn default() -> Self {
        Self {
            approval_threshold: 0.0,
            window_size: 5,
            perceptron: Gatekeeper::default(),
            bandit: BanditLearner::default(),
        }
    }
}

/// The main EU calculator.
pub struct ExpectedUtilityCalculator {
    pub config: EuConfig,
}

impl ExpectedUtilityCalculator {
    pub fn new(config: EuConfig) -> Self {
        Self { config }
    }

    /// Calculate EU for a proposed action given recent conversation context.
    ///
    /// Uses the Emotion Engine (prototype-based BGE embeddings) to extract
    /// continuous valence/arousal coordinates from conversation text.
    ///
    /// # Arguments
    /// * `action_type` — e.g. "research_task", "browser_task", "notify"
    /// * `action_base_utility` — static utility multiplier for this action (0.0–1.0)
    /// * `recent_turns` — last N conversation turns for affect/SSP analysis
    /// * `active_goals` — list of goal titles from Aurora DB
    /// * `context_embedding` — BGE embedding of the current conversation context
    pub fn calculate(
        &mut self,
        _action_type: &str,
        action_base_utility: f32,
        recent_turns: &[ConversationTurn],
        active_goals: &[String],
        context_embedding: Option<&[f32]>,
    ) -> Result<ExpectedUtilityResult> {
        let recent_turns = recent_window(recent_turns, self.config.window_size);

        // 1. Build combined conversation text from recent turns
        let combined_text = recent_turns
            .iter()
            .map(|t| format!("{} {}", t.user_msg, t.ashley_msg))
            .collect::<Vec<_>>()
            .join("\n");

        // 2. Run Emotion Engine: map text → prototype similarities → valence/arousal
        let engine = EmotionEngine::global();
        let analysis = engine.analyze_calibrated(&combined_text);
        let lexical_affect = AffectiveState::from_turns(recent_turns);
        let affect = AffectiveState {
            valence: analysis.valence,
            arousal: analysis.arousal,
        };
        let affect = if analysis.confidence < 0.02 {
            lexical_affect
        } else {
            affect
        };

        // 3. Extract SSP metadata (latency, length, punctuation)
        let meta = ConversationMeta::from_turns(recent_turns);

        // 4. Calculate interruption cost C_int(S) with epistemic uncertainty.
        let features = gatekeeper_features(&affect, &meta);
        let (dominant_emotion, emotion_score, _) = engine.dominant_emotion(&combined_text);
        let (predictive_mean, _predictive_variance, predictive_std) = self
            .config
            .perceptron
            .score_with_uncertainty(&affect, &meta);
        let base_interruption_cost = predictive_mean;
        let interruption_cost = (base_interruption_cost
            - self.config.bandit.exploration_discount(&features))
        .clamp(0.0, 1.0);

        // 5. Calculate goal alignment Σ P(G|S) · U(A,G)
        let goal_alignment = if let Some(ctx_emb) = context_embedding {
            GoalProbability::alignment_score(active_goals, ctx_emb, action_base_utility)
        } else {
            if active_goals.is_empty() {
                0.0
            } else {
                action_base_utility * (active_goals.len() as f32).recip()
            }
        };

        // 6. EU = goal_alignment - interruption_cost
        let eu_score = goal_alignment - interruption_cost;

        // 7. Route through 4-tier autonomy spectrum
        let (tier, approved) =
            self.config
                .perceptron
                .route_tier(predictive_mean, predictive_std, eu_score);

        // Conformal interval width for diagnostics
        let k = perceptron::normal_quantile(1.0 - self.config.perceptron.aci_alpha / 2.0);
        let conformal_interval_width = 2.0 * k * predictive_std;

        tracing::debug!(
            action = _action_type,
            emotion = %dominant_emotion,
            emotion_score = emotion_score,
            valence = affect.valence,
            arousal = affect.arousal,
            eu_score = eu_score,
            tier = ?tier,
            predictive_std = predictive_std,
            "expected utility calculated"
        );

        Ok(ExpectedUtilityResult {
            eu_score,
            approved,
            tier,
            predictive_mean,
            predictive_std,
            conformal_interval_width,
            cost_of_interruption: interruption_cost,
            goal_alignment,
            affective_state: affect,
        })
    }

    /// Process feedback with cognitive parameter integration.
    ///
    /// Additional steps beyond base `process_feedback`:
    /// 6. Update CODA beliefs about user preferences.
    /// 7. Scale learning rate by epistemic trust and affect.
    /// 8. Update correction rate and trust statistics.
    ///
    /// If `cognitive` is None, falls back to base behavior.
    pub fn process_feedback_cognitive(
        &mut self,
        action_type: &str,
        user_response: &str,
        response_latency_ms: u64,
        recent_turns: &[ConversationTurn],
        mut cognitive: Option<&mut crate::memory::cognitive_params::CognitiveParams>,
    ) -> (f32, String) {
        let recent_turns = recent_window(recent_turns, self.config.window_size);

        // 1. Classify response
        let feedback = BanditLearner::classify_response(user_response, response_latency_ms);

        // 2. Extract features from the state that led to the action
        let combined_text = recent_turns
            .iter()
            .map(|t| format!("{} {}", t.user_msg, t.ashley_msg))
            .collect::<Vec<_>>()
            .join("\n");

        let engine = EmotionEngine::global();
        let analysis = engine.analyze_calibrated(&combined_text);
        let lexical_affect = AffectiveState::from_turns(recent_turns);
        let affect = AffectiveState {
            valence: analysis.valence,
            arousal: analysis.arousal,
        };
        let affect = if analysis.confidence < 0.02 {
            lexical_affect
        } else {
            affect
        };
        let meta = ConversationMeta::from_turns(recent_turns);

        let base_interruption_cost = self.config.perceptron.score(&affect, &meta);
        let features = gatekeeper_features(&affect, &meta);

        // Scalar reward for perceptron backprop
        let reward = BanditLearner::reward_for(feedback);

        // --- Cognitive integration ---
        let mut learning_rate = self.config.bandit.adaptive_learning_rate();
        if let Some(ref mut cog) = cognitive {
            let mut coda = cognitive::CodaEngine::default();
            let feedback_positive = matches!(feedback, bandit::UserFeedback::Accepted);
            coda.observe_feedback(feedback_positive, action_type, cog);

            // Scale learning rate by epistemic trust and user valence
            let scale = coda.adaptive_learning_rate_scale(cog, affect.valence);
            learning_rate *= scale;

            // Update interruption tolerance from observed affect
            let tolerance_delta = if feedback_positive {
                0.02 * (1.0 - cog.interruption_tolerance)
            } else {
                -0.02 * cog.interruption_tolerance
            };
            cog.interruption_tolerance += tolerance_delta as f64;
            cog.clamp();
        }

        // 3. Update perceptron and train variational reward head (with scaled LR)
        self.apply_feedback_update(
            action_type,
            &affect,
            &meta,
            &features,
            feedback,
            base_interruption_cost,
            reward,
            Some(learning_rate),
        );

        // 4. Recompute the tier that was in effect for this action and update ACI
        let (predictive_mean, _var, predictive_std) = self
            .config
            .perceptron
            .score_with_uncertainty(&affect, &meta);
        let approximate_eu = 0.5 - base_interruption_cost;
        let (tier, _) =
            self.config
                .perceptron
                .route_tier(predictive_mean, predictive_std, approximate_eu);
        self.config.perceptron.update_aci(tier, feedback);

        let cog_summary = if cognitive.is_some() {
            let cog = cognitive.unwrap();
            format!(
                " trust={:.2} tolerance={:.2}",
                cog.epistemic_trust, cog.interruption_tolerance
            )
        } else {
            String::new()
        };

        let summary = format!(
            "action={} feedback={:?} reward={:.2} tier={:?} aci_alpha={:.3} weights_updated={}{}",
            action_type,
            feedback,
            reward,
            tier,
            self.config.perceptron.aci_alpha,
            self.config.bandit.update_count,
            cog_summary
        );

        (reward, summary)
    }

    /// Load perceptron weights and bandit state from Aurora fact store.
    /// Call this once at startup before using the calculator.
    pub fn load_from_facts(
        &mut self,
        weights_json: Option<&serde_json::Value>,
        bandit_json: Option<&serde_json::Value>,
    ) {
        if let Some(w) = weights_json {
            if let Some(gatekeeper) = Gatekeeper::from_json(w) {
                self.config.perceptron = gatekeeper;
            }
        }
        if let Some(b) = bandit_json {
            if let Some(learner) = BanditLearner::from_json(b) {
                self.config.bandit = learner;
            }
        }
    }

    /// Serialize current weights and bandit state for persistence.
    pub fn save_to_facts(&self) -> (serde_json::Value, serde_json::Value) {
        (
            self.config.perceptron.to_json(),
            self.config.bandit.to_json(),
        )
    }

    fn apply_feedback_update(
        &mut self,
        action_type: &str,
        affect: &AffectiveState,
        meta: &ConversationMeta,
        features: &[f32],
        feedback: bandit::UserFeedback,
        base_interruption_cost: f32,
        reward: f32,
        learning_rate_override: Option<f32>,
    ) {
        let learning_rate =
            learning_rate_override.unwrap_or_else(|| self.config.bandit.adaptive_learning_rate());

        // 1. Update perceptron with scalar reward
        self.config
            .perceptron
            .update(affect, meta, reward, learning_rate);

        // 2. Record feedback event for variational PbRL
        let event = FeedbackEvent {
            action_type: action_type.to_string(),
            affective_state: (affect.valence, affect.arousal),
            interruption_cost: base_interruption_cost,
            response: feedback,
            timestamp: chrono::Utc::now().to_rfc3339(),
            features: features.to_vec(),
        };
        self.config
            .bandit
            .record_event_and_train(event, learning_rate);
    }
}

/// A single conversation turn for EU analysis.
#[derive(Clone, Debug)]
pub struct ConversationTurn {
    pub user_msg: String,
    pub ashley_msg: String,
    pub timestamp: String,
    /// Response latency in milliseconds (agent response time).
    pub latency_ms: u64,
}

fn recent_window(turns: &[ConversationTurn], window_size: usize) -> &[ConversationTurn] {
    if window_size == 0 || turns.len() <= window_size {
        return turns;
    }
    &turns[turns.len() - window_size..]
}

fn gatekeeper_features(affect: &AffectiveState, meta: &ConversationMeta) -> Vec<f32> {
    let mut features = vec![affect.valence, affect.arousal];
    features.extend_from_slice(&meta.normalized_features());
    features
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_turns() -> Vec<ConversationTurn> {
        vec![ConversationTurn {
            user_msg: "hello".to_string(),
            ashley_msg: "hi there".to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            latency_ms: 500,
        }]
    }

    #[test]
    fn test_eu_approve_low_cost() {
        let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
        let turns = make_turns();
        let result = calc
            .calculate("browser_task", 0.8, &turns, &["ship v1".to_string()], None)
            .unwrap();

        assert!(result.goal_alignment > 0.0);
        assert!(result.cost_of_interruption >= 0.0 && result.cost_of_interruption <= 1.0);
        assert!(result.eu_score >= -1.0 && result.eu_score <= 1.0);
        assert!(
            result.eu_score > 0.0,
            "EU={} cost={} alignment={} — neutral greeting should have positive EU",
            result.eu_score,
            result.cost_of_interruption,
            result.goal_alignment
        );
        // Should be T1 or T2 for low-cost state
        assert!(
            result.approved,
            "neutral greeting with goal should be approved"
        );
    }

    #[test]
    fn test_eu_reject_high_cost() {
        let mut config = EuConfig::default();
        // Artificially bias MLP to produce very high interruption cost.
        config.perceptron = Gatekeeper {
            w1: vec![0.0; 10 * 26],
            b1: vec![0.0; 26],
            w2: vec![0.0; 26 * 16],
            b2: vec![0.0; 16],
            w3: vec![10.0; 16],
            b3: 5.0,
            ..Gatekeeper::default()
        };
        config.perceptron.reset_swag_to_current_weights();

        let mut calc = ExpectedUtilityCalculator::new(config);
        let turns = vec![ConversationTurn {
            user_msg: "STOP!!!".to_string(),
            ashley_msg: "OK".to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            latency_ms: 50,
        }];

        let result = calc
            .calculate("research_task", 0.8, &turns, &[], None)
            .unwrap();

        assert!(result.cost_of_interruption > 0.9);
        assert!(!result.approved);
    }

    #[test]
    fn test_eu_no_goals() {
        let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
        let turns = make_turns();
        let result = calc.calculate("notify", 0.5, &turns, &[], None).unwrap();

        assert_eq!(result.goal_alignment, 0.0);
        assert_eq!(result.eu_score, -result.cost_of_interruption);
    }

    #[test]
    fn test_recent_window_uses_last_n_turns() {
        let turns = vec![
            ConversationTurn {
                user_msg: "old".to_string(),
                ashley_msg: "old reply".to_string(),
                timestamp: "2026-01-01T00:00:00Z".to_string(),
                latency_ms: 500,
            },
            ConversationTurn {
                user_msg: "middle".to_string(),
                ashley_msg: "middle reply".to_string(),
                timestamp: "2026-01-01T00:00:01Z".to_string(),
                latency_ms: 500,
            },
            ConversationTurn {
                user_msg: "new".to_string(),
                ashley_msg: "new reply".to_string(),
                timestamp: "2026-01-01T00:00:02Z".to_string(),
                latency_ms: 500,
            },
        ];

        let window = recent_window(&turns, 2);

        assert_eq!(window.len(), 2);
        assert_eq!(window[0].user_msg, "middle");
        assert_eq!(window[1].user_msg, "new");
    }

    #[test]
    fn test_process_feedback_advances_bandit_update_count() {
        let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
        let turns = vec![ConversationTurn {
            user_msg: "This is great and useful".to_string(),
            ashley_msg: "I can help with that.".to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            latency_ms: 500,
        }];

        let (_, summary) =
            calc.process_feedback_cognitive("notify", "yes please", 500, &turns, None);

        assert_eq!(calc.config.bandit.update_count, 1);
        assert!(
            summary.contains("weights_updated=1"),
            "summary should report the incremented update count, got {summary}"
        );
    }

    #[test]
    fn test_stressed_vs_happy_feedback_simulation_converges() {
        let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
        let happy = AffectiveState {
            valence: 0.8,
            arousal: 0.9,
        };
        let stressed = AffectiveState {
            valence: -0.8,
            arousal: 0.9,
        };
        let meta = ConversationMeta::default();
        let happy_features = gatekeeper_features(&happy, &meta);
        let stressed_features = gatekeeper_features(&stressed, &meta);

        for _ in 0..40 {
            calc.apply_feedback_update(
                "notify",
                &happy,
                &meta,
                &happy_features,
                bandit::UserFeedback::Accepted,
                0.2,
                BanditLearner::reward_for(bandit::UserFeedback::Accepted),
                None,
            );
            calc.apply_feedback_update(
                "notify",
                &stressed,
                &meta,
                &stressed_features,
                bandit::UserFeedback::Rejected,
                0.8,
                BanditLearner::reward_for(bandit::UserFeedback::Rejected),
                None,
            );
        }

        let happy_cost = calc.config.perceptron.score(&happy, &meta);
        let stressed_cost = calc.config.perceptron.score(&stressed, &meta);

        assert_eq!(calc.config.bandit.update_count, 80);
        assert!(
            happy_cost < stressed_cost,
            "happy dev should become more interruptible than stressed dev: happy={happy_cost} stressed={stressed_cost}"
        );
    }

    #[test]
    fn test_exploration_discount_changes_with_training() {
        let mut bandit = BanditLearner::default();
        let features = vec![0.5; 10];
        let initial = bandit.exploration_discount(&features);

        // Seed a rejected event first so accepted events can form pairs
        bandit.record_event_and_train(
            bandit::FeedbackEvent {
                action_type: "notify".to_string(),
                affective_state: (0.0, 0.0),
                interruption_cost: 0.8,
                response: bandit::UserFeedback::Rejected,
                timestamp: String::new(),
                features: features.clone(),
            },
            0.05,
        );

        // Now train on accepted events — pairs will form against the rejected seed
        for _ in 0..20 {
            bandit.record_event_and_train(
                bandit::FeedbackEvent {
                    action_type: "notify".to_string(),
                    affective_state: (0.0, 0.0),
                    interruption_cost: 0.3,
                    response: bandit::UserFeedback::Accepted,
                    timestamp: String::new(),
                    features: features.clone(),
                },
                0.05,
            );
        }

        let after = bandit.exploration_discount(&features);
        // After training on preference pairs, uncertainty should change
        assert!(
            after != initial,
            "exploration discount should change after training: initial={initial} after={after}"
        );
    }
}
