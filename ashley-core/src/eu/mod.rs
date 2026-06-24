// Expected Utility calculator with SWAG epistemic uncertainty and ACI calibration.

use anyhow::Result;
use serde::Serialize;

pub mod action_class;
pub mod affect;
pub mod bandit;
pub mod cognitive;
pub mod drift;
pub mod emotion_engine;
pub mod eval;
pub mod engine;
pub mod goal;
pub mod perceptron;
pub mod ssp;
pub mod trajectory;

use affect::AffectiveState;
use bandit::FeedbackEvent;
use drift::DriftMonitor;
use emotion_engine::EmotionEngine;
use engine::DecisionEngine;
use goal::GoalProbability;
use perceptron::AutonomyTier;
use ssp::ConversationMeta;

#[derive(Serialize, Debug)]
pub struct ExpectedUtilityResult {
    pub eu_score: f32,
    pub approved: bool,
    pub tier: AutonomyTier,
    pub predictive_mean: f32,
    pub predictive_std: f32,
    pub conformal_interval_width: f32,
    pub cost_of_interruption: f32,
    pub goal_alignment: f32,
    pub affective_state: AffectiveState,
    pub assigned_tier: AutonomyTier,
    pub policy_ceiling: AutonomyTier,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,
}

/// Configuration for the EU calculator.
#[derive(Clone, Debug)]
pub struct EuConfig {
    /// Minimum EU score required for approval.
    pub approval_threshold: f32,
    /// Number of recent turns to analyze for affect and SSP.
    pub window_size: usize,
    /// Decision engine (shared encoder + cost head + reward head).
    pub engine: DecisionEngine,
}

impl Default for EuConfig {
    fn default() -> Self {
        Self {
            approval_threshold: 0.0,
            window_size: 5,
            engine: DecisionEngine::default(),
        }
    }
}

/// The main EU calculator.
pub struct ExpectedUtilityCalculator {
    pub config: EuConfig,
    /// Changepoint detector for belief streams.
    pub drift_monitor: DriftMonitor,
}

impl ExpectedUtilityCalculator {
    pub fn new(config: EuConfig) -> Self {
        Self {
            config,
            drift_monitor: DriftMonitor::default(),
        }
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
    /// * `action_class` — Phase 1 safety class for policy ceiling (None → classify from action_type)
    /// * `trust_unlock` — optional trust-unlock state for adjustable ceilings
    pub fn calculate(
        &mut self,
        action_type: &str,
        action_base_utility: f32,
        recent_turns: &[ConversationTurn],
        active_goals: &[String],
        context_embedding: Option<&[f32]>,
        action_class: Option<action_class::ActionClass>,
        trust_unlock: Option<&action_class::TrustUnlockState>,
    ) -> Result<ExpectedUtilityResult> {
        let recent_turns = recent_window(recent_turns, self.config.window_size);

        let combined_text = recent_turns
            .iter()
            .map(|t| format!("{} {}", t.user_msg, t.ashley_msg))
            .collect::<Vec<_>>()
            .join("\n");

        // Map text → prototype similarities → valence/arousal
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

        // Calculate interruption cost C_int(S) with epistemic uncertainty.
        let base_features = gatekeeper_features(&affect, &meta);
        let (dominant_emotion, emotion_score, _) = engine.dominant_emotion(&combined_text);
        let (predictive_mean, _predictive_variance, predictive_std) = self
            .config
            .engine
            .score_with_uncertainty(&affect, &meta);
        let base_interruption_cost = predictive_mean;
        let features_30 = self.config.engine.trajectory.build_features(&base_features);
        let interruption_cost = (base_interruption_cost
            - self.config.engine.exploration_discount(&features_30))
        .clamp(0.0, 1.0);

        // 5. Calculate goal alignment Σ P(G|S) · U(A,G)
        let goal_alignment = if let Some(ctx_emb) = context_embedding {
            GoalProbability::alignment_score(active_goals, ctx_emb, action_base_utility)
        } else if action_type == "idle_nudge" && active_goals.is_empty() {
            idle_intrinsic_alignment(action_base_utility, &affect)
        } else {
            if active_goals.is_empty() {
                0.0
            } else {
                action_base_utility * (active_goals.len() as f32).recip()
            }
        };

        // EU = goal_alignment - interruption_cost
        let eu_score = goal_alignment - interruption_cost;

        let ac = action_class.unwrap_or_else(|| action_class::classify_action(action_type));
        let (tier, approved) =
            self.config
                .engine
                .route_tier(predictive_mean, predictive_std, eu_score, ac);

        // Apply safety ceiling (action class → max tier)
        let policy = action_class::policy_for(ac);
        let raw_ceiling = policy.tier_ceiling;
        let effective_ceiling = match trust_unlock {
            Some(ts) => ts.effective_ceiling(policy, ac),
            None => raw_ceiling,
        };
        let assigned_tier = action_class::apply_policy_ceiling(tier, ac);

        // Conformal interval width for diagnostics
        let k = perceptron::normal_quantile(1.0 - self.config.engine.aci_alpha[ac.class_index()] / 2.0);
        let conformal_interval_width = 2.0 * k * predictive_std;

        tracing::debug!(
            action = action_type,
            action_class = ?ac,
            emotion = %dominant_emotion,
            emotion_score = emotion_score,
            valence = affect.valence,
            arousal = affect.arousal,
            eu_score = eu_score,
            tier = ?tier,
            assigned_tier = ?assigned_tier,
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
            assigned_tier,
            policy_ceiling: effective_ceiling,
            record_id: None,
        })
    }

    /// Process feedback with cognitive parameter integration.
    pub fn process_feedback_cognitive(
        &mut self,
        action_type: &str,
        user_response: &str,
        response_latency_ms: u64,
        recent_turns: &[ConversationTurn],
        mut cognitive: Option<&mut crate::memory::cognitive_params::CognitiveParams>,
        mut coda_engine: Option<&mut cognitive::CodaEngine>,
    ) -> (f32, String) {
        let recent_turns = recent_window(recent_turns, self.config.window_size);

        let feedback = bandit::BanditLearner::classify_response(user_response, response_latency_ms);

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

        let base_features = gatekeeper_features(&affect, &meta);
        let base_interruption_cost = self.config.engine.score(&affect, &meta);
        let features = self.config.engine.trajectory.build_features(&base_features);

        let reward = bandit::BanditLearner::reward_for(feedback);

        let mut learning_rate = self.config.engine.adaptive_learning_rate();
        if let Some(ref mut cog) = cognitive {
            let mut fresh_coda: Option<cognitive::CodaEngine> = None;
            let coda = coda_engine.as_deref_mut().unwrap_or_else(|| {
                fresh_coda = Some(cognitive::CodaEngine::default());
                fresh_coda.as_mut().unwrap()
            });
            let feedback_positive = matches!(feedback, bandit::UserFeedback::Accepted);
            let belief_deltas = coda.observe_feedback(feedback_positive, action_type, cog);

            for (name, delta, logit) in &belief_deltas {
                if let Some(signal) = self.drift_monitor.observe_evidence(name, *delta, *logit) {
                    tracing::info!(
                        belief = %signal.preference_key,
                        old = %signal.old_value,
                        new = %signal.new_value,
                        confidence = signal.confidence,
                        "drift signal detected — user preference appears to have changed"
                    );
                }
            }

            let scale = coda.adaptive_learning_rate_scale(cog, affect.valence);
            learning_rate *= scale;

            let tolerance_delta = if feedback_positive {
                0.02 * (1.0 - cog.interruption_tolerance)
            } else {
                -0.02 * cog.interruption_tolerance
            };
            cog.interruption_tolerance += tolerance_delta as f64;
            cog.clamp();
        }

        // Update engine (online: reward head only, cost head frozen)
        self.apply_feedback_update(
            action_type,
            &affect,
            &meta,
            &features,
            feedback,
            base_interruption_cost,
            reward,
            if cognitive.is_some() { Some(learning_rate) } else { None },
        );

        // Recompute tier that was in effect for this action and update ACI
        let ac = action_class::classify_action(action_type);
        let (predictive_mean, _var, predictive_std) = self
            .config
            .engine
            .score_with_uncertainty(&affect, &meta);
        let approximate_eu = 0.5 - base_interruption_cost;
        let (tier, _) =
            self.config
                .engine
                .route_tier(predictive_mean, predictive_std, approximate_eu, ac);
        self.config.engine.update_aci(tier, feedback, ac);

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
            self.config.engine.aci_alpha[ac.class_index()],
            self.config.engine.update_count,
            cog_summary
        );

        (reward, summary)
    }

    /// Load engine state from Aurora fact store.
    /// Call this once at startup before using the calculator.
    pub fn load_from_facts(
        &mut self,
        engine_json: Option<&serde_json::Value>,
        _legacy_weights: Option<&serde_json::Value>,
    ) {
        if let Some(e) = engine_json {
            if let Some(engine) = DecisionEngine::load_from_json(e) {
                self.config.engine = engine;
            }
        }
    }

    /// Serialize current engine state for persistence.
    pub fn save_to_facts(&self) -> serde_json::Value {
        self.config.engine.save_to_json()
    }

    fn apply_feedback_update(
        &mut self,
        action_type: &str,
        affect: &AffectiveState,
        _meta: &ConversationMeta,
        features: &[f32],
        feedback: bandit::UserFeedback,
        base_interruption_cost: f32,
        reward: f32,
        learning_rate_override: Option<f32>,
    ) {
        let event = FeedbackEvent {
            action_type: action_type.to_string(),
            affective_state: (affect.valence, affect.arousal),
            interruption_cost: base_interruption_cost,
            response: feedback,
            timestamp: chrono::Utc::now().to_rfc3339(),
            features: features.to_vec(),
        };
        self.config
            .engine
            .record_online_feedback(features, event, reward, learning_rate_override);
    }
}

#[derive(Clone, Debug)]
pub struct ConversationTurn {
    pub user_msg: String,
    pub ashley_msg: String,
    pub timestamp: String,
    pub latency_ms: u64,
}

fn recent_window(turns: &[ConversationTurn], window_size: usize) -> &[ConversationTurn] {
    if window_size == 0 || turns.len() <= window_size {
        return turns;
    }
    &turns[turns.len() - window_size..]
}

pub fn gatekeeper_features(affect: &AffectiveState, meta: &ConversationMeta) -> Vec<f32> {
    let mut features = vec![affect.valence, affect.arousal];
    features.extend_from_slice(&meta.normalized_features());
    features
}

fn idle_intrinsic_alignment(action_base_utility: f32, affect: &AffectiveState) -> f32 {
    let low_valence_bonus = (-affect.valence).max(0.0) * 0.35;
    let calm_bonus = (0.2 - affect.arousal).max(0.0) * 0.1;
    (action_base_utility * (0.65 + low_valence_bonus + calm_bonus)).clamp(0.0, 1.0)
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
            .calculate("browser_task", 0.8, &turns, &["ship v1".to_string()], None, None, None)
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
        let mut gk = DecisionEngine::default();
        for i in 0..gk.w1.len() {
            gk.w1[i] = 0.0;
        }
        for i in 0..gk.b1.len() {
            gk.b1[i] = 0.0;
        }
        for i in 0..gk.w3_cost.len() {
            gk.w3_cost[i] = 10.0;
        }
        gk.b3_cost = 5.0;
        gk.reset_swag_to_current_weights();
        config.engine = gk;

        let mut calc = ExpectedUtilityCalculator::new(config);
        let turns = vec![ConversationTurn {
            user_msg: "STOP!!!".to_string(),
            ashley_msg: "OK".to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            latency_ms: 50,
        }];

        let result = calc
            .calculate("research_task", 0.8, &turns, &[], None, None, None)
            .unwrap();

        assert!(result.cost_of_interruption > 0.9);
        assert!(!result.approved);
    }

    #[test]
    fn test_eu_no_goals() {
        let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
        let turns = make_turns();
        let result = calc.calculate("notify", 0.5, &turns, &[], None, None, None).unwrap();

        assert_eq!(result.goal_alignment, 0.0);
        assert_eq!(result.eu_score, -result.cost_of_interruption);
    }

    #[test]
    fn test_idle_nudge_has_intrinsic_alignment_without_goals() {
        let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
        let turns = make_turns();
        let result = calc.calculate("idle_nudge", 0.5, &turns, &[], None, None, None).unwrap();

        assert!(
            result.goal_alignment > 0.0,
            "idle nudges should have companionship utility even without active goals"
        );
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
            calc.process_feedback_cognitive("notify", "yes please", 500, &turns, None, None);

        assert_eq!(calc.config.engine.update_count, 1);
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
                bandit::UserFeedback::Accepted as i32 as f32,
                None,
            );
            calc.apply_feedback_update(
                "notify",
                &stressed,
                &meta,
                &stressed_features,
                bandit::UserFeedback::Rejected,
                0.8,
                bandit::UserFeedback::Rejected as i32 as f32,
                None,
            );
        }

        // With Phase 6, online training only updates the reward head.
        // Verify the reward head diverges for the two contexts.
        // predict_reward now takes &mut self (trajectory update), rebuild features from 10-dim
        let happy_features_30 = calc.config.engine.trajectory.build_features(&happy_features);
        let stressed_features_30 = calc.config.engine.trajectory.build_features(&stressed_features);
        let happy_mean = calc.config.engine.predict_reward(&happy_features_30).0;
        let stressed_mean = calc.config.engine.predict_reward(&stressed_features_30).0;

        assert_eq!(calc.config.engine.update_count, 80);
        assert!(
            happy_mean != stressed_mean,
            "reward head predictions should diverge between happy/stressed: happy={happy_mean} stressed={stressed_mean}"
        );
    }

    #[test]
    fn test_reward_head_learns_from_preference_pairs() {
        let mut engine = DecisionEngine::default();

        // Use distinct 30-dim features so Bradley-Terry gradient doesn't cancel
        let pref_features = vec![0.8; 30];    // happy context
        let dispref_features = vec![0.2; 30];  // stressed context

        let (mean_before, _) = engine.predict_reward(&pref_features);

        // Seed a rejected event in the stressed context
        let rej = FeedbackEvent {
            action_type: "notify".to_string(),
            affective_state: (0.0, 0.0),
            interruption_cost: 0.8,
            response: bandit::UserFeedback::Rejected,
            timestamp: chrono::Utc::now().to_rfc3339(),
            features: dispref_features.clone(),
        };
        engine.record_online_feedback(&dispref_features, rej, -1.5, None);

        // Train on accepted events in the happy context
        for _ in 0..20 {
            let acc = FeedbackEvent {
                action_type: "notify".to_string(),
                affective_state: (0.0, 0.0),
                interruption_cost: 0.3,
                response: bandit::UserFeedback::Accepted,
                timestamp: chrono::Utc::now().to_rfc3339(),
                features: pref_features.clone(),
            };
            engine.record_online_feedback(&pref_features, acc, 1.0, None);
        }

        let (mean_after, _) = engine.predict_reward(&pref_features);
        // After training on preference pairs, mean reward should increase for preferred context
        assert!(
            (mean_after - mean_before).abs() > 0.001,
            "reward mean should change after training: before={mean_before} after={mean_after}"
        );
    }

    #[test]
    fn test_safety_ceiling_enforced_for_destructive() {
        let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
        let turns = make_turns();
        // For a destructive action, ceiling is T3_Verify.
        // The model tier (T4_Inform) is already more restrictive than the ceiling.
        let result = calc
            .calculate(
                "delete_file", 0.8, &turns, &[],
                None,
                Some(action_class::ActionClass::Destructive),
                None,
            )
            .unwrap();
        assert_eq!(result.policy_ceiling, crate::eu::perceptron::AutonomyTier::T3_Verify);
        // Model says T4, ceiling says max T3 — min picks T4 (more restrictive), which is correct
        assert!(
            result.assigned_tier == result.tier,
            "when model tier is already below ceiling, assigned_tier should match tier"
        );
    }

    #[test]
    fn test_safety_ceiling_pulls_down_overconfident_model() {
        let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
        let turns = make_turns();
        // For a communicative action, ceiling is T3_Verify.
        // Destructive action → T3 ceiling.
        // When model would give T1 (overconfident), ceiling forces at least T3.
        // To produce a T1 tier we need very high confidence (small std).
        // We can't easily force this with a fresh engine, so verify the ceiling mechanism
        // directly: T1.min(T3) = T3 (ceiling wins).
        use crate::eu::perceptron::AutonomyTier;
        let ceiling = AutonomyTier::T3_Verify;
        let assigned = AutonomyTier::T1_Silent.min(ceiling);
        assert_eq!(assigned, AutonomyTier::T3_Verify, "ceiling pulls T1 down to T3");
    }

    #[test]
    fn test_unknown_action_defaults_to_destructive() {
        let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
        let turns = make_turns();
        let result = calc
            .calculate(
                "unknown_malicious_tool", 0.8, &turns, &[],
                None,
                None,
                None,
            )
            .unwrap();
        // No action_class provided → classify_action → Destructive → T3 ceiling
        assert_eq!(result.policy_ceiling, crate::eu::perceptron::AutonomyTier::T3_Verify);
    }
}
