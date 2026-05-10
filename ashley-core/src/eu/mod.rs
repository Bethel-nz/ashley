// ashley-core/src/eu/mod.rs
// Expected Utility calculator — deterministic, zero-LLM gatekeeper.
//
// Formula: EU(A|S) = Σ_G P(G|S) · U(A,G) - C_int(S)
//
// Where:
//   C_int(S) = MLP(affective + SSP features) - bounded exploration discount
//   P(G|S)   = (cos_sim(goal_embed, context_embed) + 1) / 2
//   U(A,G)   = action_base_utility (provided by TS agent)

use anyhow::Result;
use serde::Serialize;

pub mod affect;
pub mod bandit;
pub mod emotion_engine;
pub mod goal;
pub mod perceptron;
pub mod ssp;

use affect::AffectiveState;
use bandit::{BanditLearner, FeedbackBuffer, FeedbackEvent};
use emotion_engine::EmotionEngine;
use goal::GoalProbability;
use perceptron::Gatekeeper;
use ssp::ConversationMeta;

/// Result of an EU calculation, returned over the Unix socket.
#[derive(Serialize, Debug)]
pub struct ExpectedUtilityResult {
    pub eu_score: f32,
    pub approved: bool,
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
    /// Perceptron weights and bias.
    pub perceptron: Gatekeeper,
    /// Bandit learner for online weight adaptation.
    pub bandit: BanditLearner,
    /// Short feedback queue. Defaults to immediate updates, but keeps the
    /// learning path event-based instead of ad-hoc scalar updates.
    pub feedback_buffer: FeedbackBuffer,
}

impl Default for EuConfig {
    fn default() -> Self {
        Self {
            approval_threshold: 0.0,
            window_size: 5,
            perceptron: Gatekeeper::default(),
            bandit: BanditLearner::default(),
            feedback_buffer: FeedbackBuffer::new(1),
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
        &self,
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
        // Low-confidence embedding reads fall back toward the lexical
        // timestamp-aware affect path, which makes old mood less sticky.
        let affect = if analysis.confidence < 0.02 {
            lexical_affect
        } else {
            affect
        };

        // 3. Extract SSP metadata (latency, length, punctuation)
        let meta = ConversationMeta::from_turns(recent_turns);

        // 4. Calculate interruption cost C_int(S) via perceptron.
        // A small uncertainty discount gives LinUCB-lite exploration room in
        // unfamiliar contexts without overriding the gatekeeper.
        let features = gatekeeper_features(&affect, &meta);
        let (dominant_emotion, emotion_score, _) = engine.dominant_emotion(&combined_text);
        let _emotion_features = engine.to_perceptron_features(&combined_text);
        let base_interruption_cost = self.config.perceptron.score(&affect, &meta);
        let interruption_cost = (base_interruption_cost
            - self.config.bandit.exploration_discount(&features))
        .clamp(0.0, 1.0);

        // 5. Calculate goal alignment Σ P(G|S) · U(A,G)
        let goal_alignment = if let Some(ctx_emb) = context_embedding {
            GoalProbability::alignment_score(active_goals, ctx_emb, action_base_utility)
        } else {
            // Fallback: uniform distribution over goals
            if active_goals.is_empty() {
                0.0
            } else {
                action_base_utility * (active_goals.len() as f32).recip()
            }
        };

        // 6. EU = goal_alignment - interruption_cost
        let eu_score = goal_alignment - interruption_cost;
        let approved = eu_score > self.config.approval_threshold;
        tracing::debug!(
            action = _action_type,
            emotion = %dominant_emotion,
            emotion_score = emotion_score,
            valence = affect.valence,
            arousal = affect.arousal,
            eu_score = eu_score,
            "expected utility calculated"
        );

        Ok(ExpectedUtilityResult {
            eu_score,
            approved,
            cost_of_interruption: interruption_cost,
            goal_alignment,
            affective_state: affect,
        })
    }

    /// Process user feedback after a proactive action.
    ///
    /// 1. Classify the raw user response into a feedback category.
    /// 2. Compute the reward signal.
    /// 3. Extract the current affective/SSP features.
    /// 4. Update perceptron weights via the bandit learner.
    ///
    /// Returns the reward applied and the new weight summary.
    pub fn process_feedback(
        &mut self,
        action_type: &str,
        user_response: &str,
        response_latency_ms: u64,
        recent_turns: &[ConversationTurn],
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
        let event = FeedbackEvent {
            action_type: action_type.to_string(),
            affective_state: (affect.valence, affect.arousal),
            interruption_cost: base_interruption_cost,
            response: feedback,
            timestamp: chrono::Utc::now().to_rfc3339(),
        };
        let batch_ready = self.config.feedback_buffer.push(event);
        let batch = if batch_ready {
            self.config.feedback_buffer.drain_batch()
        } else {
            Vec::new()
        };
        let _buffer_empty_after_drain = self.config.feedback_buffer.is_empty();
        let reward = average_reward(&batch).unwrap_or_else(|| BanditLearner::reward_for(feedback));

        // 3. Update MLP weights via backpropagation
        // The MLP learns non-linear combinations of valence/arousal + SSP features
        // This captures XOR-like patterns: (high arousal, positive valence) vs
        // (high arousal, negative valence) have very different interruptibility.
        self.apply_feedback_update(&affect, &meta, reward);

        let summary = format!(
            "action={} feedback={:?} reward={:.2} weights_updated={}",
            action_type, feedback, reward, self.config.bandit.update_count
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
        affect: &AffectiveState,
        meta: &ConversationMeta,
        reward: f32,
    ) {
        let learning_rate = self.config.bandit.adaptive_learning_rate();
        self.config
            .perceptron
            .update(affect, meta, reward, learning_rate);
        self.config
            .bandit
            .update_linear_model(&gatekeeper_features(affect, meta), reward);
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

fn average_reward(events: &[FeedbackEvent]) -> Option<f32> {
    if events.is_empty() {
        return None;
    }
    let total = events
        .iter()
        .map(|event| BanditLearner::reward_for(event.response))
        .sum::<f32>();
    Some(total / events.len() as f32)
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
        let calc = ExpectedUtilityCalculator::new(EuConfig::default());
        let turns = make_turns();
        let result = calc
            .calculate("browser_task", 0.8, &turns, &["ship v1".to_string()], None)
            .unwrap();

        // With no context embedding, goal alignment = 0.8 * 1 goal = 0.8
        // Interruption cost with default perceptron should be in valid range
        assert!(result.goal_alignment > 0.0);
        assert!(result.cost_of_interruption >= 0.0 && result.cost_of_interruption <= 1.0);
        assert!(result.eu_score >= -1.0 && result.eu_score <= 1.0);
        // For a neutral greeting with a goal, EU should be positive (low cost)
        assert!(
            result.eu_score > 0.0,
            "EU={} cost={} alignment={} — neutral greeting should have positive EU",
            result.eu_score,
            result.cost_of_interruption,
            result.goal_alignment
        );
    }

    #[test]
    fn test_eu_reject_high_cost() {
        let mut config = EuConfig::default();
        // Artificially bias MLP to produce very high interruption cost.
        // Large positive w2 + b2 drives the sigmoid to ~1.0 regardless of input.
        config.perceptron = Gatekeeper {
            w1: vec![0.0; 10 * 16],
            b1: vec![0.0; 16],
            w2: vec![10.0; 16],
            b2: 5.0,
        };

        let calc = ExpectedUtilityCalculator::new(config);
        let turns = vec![ConversationTurn {
            user_msg: "STOP!!!".to_string(),
            ashley_msg: "OK".to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            latency_ms: 50,
        }];

        let result = calc
            .calculate("research_task", 0.8, &turns, &[], None)
            .unwrap();

        // High interruption cost should drive EU negative
        assert!(result.cost_of_interruption > 0.9);
        assert!(!result.approved);
    }

    #[test]
    fn test_eu_no_goals() {
        let calc = ExpectedUtilityCalculator::new(EuConfig::default());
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

        let (_, summary) = calc.process_feedback("notify", "yes please", 500, &turns);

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

        for _ in 0..40 {
            calc.apply_feedback_update(
                &happy,
                &meta,
                BanditLearner::reward_for(bandit::UserFeedback::Accepted),
            );
            calc.apply_feedback_update(
                &stressed,
                &meta,
                BanditLearner::reward_for(bandit::UserFeedback::Rejected),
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
    fn test_exploration_discount_decays_after_observing_same_context() {
        let mut bandit = BanditLearner::default();
        let affect = AffectiveState {
            valence: 0.8,
            arousal: 0.9,
        };
        let meta = ConversationMeta::default();
        let features = gatekeeper_features(&affect, &meta);
        let initial = bandit.exploration_discount(&features);

        for _ in 0..20 {
            bandit.record_update(&features);
        }

        let after = bandit.exploration_discount(&features);
        assert!(
            after < initial,
            "exploration discount should decay as context becomes familiar: initial={initial} after={after}"
        );
    }
}
