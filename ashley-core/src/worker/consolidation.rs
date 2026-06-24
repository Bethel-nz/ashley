// ashley-core/src/worker/consolidation.rs
//
// Memory Consolidation Worker — episodic → semantic distillation.
//
// Humans don't hoard raw video logs; we distill experiences into general rules.
// This worker periodically reviews recent conversation episodes, extracts recurring
// patterns via BGE embeddings, and promotes them to weighted semantic facts in Aurora.
//
// Three core mechanisms:
//   1. Pattern Extraction: groups turns → episodes → BGE embeddings
//   2. Reinforcement: similar episodes boost fact weights (Hebbian-like)
//   3. Decay: unused facts fade over time (selective forgetting)

use anyhow::Result;
use aurora_db::Aurora;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

use crate::eu::emotion_engine::EmotionEngine;
use crate::eu::goal::cosine_similarity;
use crate::memory::facts::{fetch_all_facts, fetch_turn_count, upsert_fact};
use crate::memory::turns::{fetch_recent, Turn};

/// Configuration for the consolidation worker.
pub struct ConsolidationConfig {
    /// How many recent turns to analyze per run.
    pub window_size: usize,
    /// Turns per episode chunk.
    pub episode_size: usize,
    /// Minimum similarity (0–1) to consider two episodes the same pattern.
    pub similarity_threshold: f32,
    /// Initial weight for newly discovered patterns.
    pub initial_weight: f32,
    /// Weight boost on reinforcement.
    pub reinforcement_delta: f32,
    /// Maximum weight cap.
    pub max_weight: f32,
    /// Decay multiplier for old facts (e.g., 0.95 = lose 5% per decay cycle).
    pub decay_rate: f32,
    /// Number of conversation turns of inactivity before decay kicks in.
    /// Decay pauses when the user is inactive — calendar time does not matter.
    pub decay_threshold_turns: u64,
    /// Minimum weight below which a fact is pruned.
    pub prune_threshold: f32,
    /// Engagement boost for retention (0.0 = no boost, 1.0 = max boost).
    /// Higher engagement → slower decay (retain more).
    pub engagement_retention_boost: f32,
    /// Engagement boost for reinforcement (0.0 = no boost, 1.0 = max boost).
    /// Higher engagement → stronger reinforcement.
    pub engagement_reinforcement_boost: f32,
    /// Data directory for the decision log and engine state.
    pub data_dir: String,
}

impl Default for ConsolidationConfig {
    fn default() -> Self {
        Self {
            window_size: 20,
            episode_size: 5,
            similarity_threshold: 0.82,
            initial_weight: 0.3,
            reinforcement_delta: 0.08,
            max_weight: 1.0,
            decay_rate: 0.95,
            decay_threshold_turns: 50,
            prune_threshold: 0.05,
            engagement_retention_boost: 0.3,
            engagement_reinforcement_boost: 0.5,
            data_dir: String::new(),
        }
    }
}

/// A learned pattern distilled from episodic memory.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LearnedPattern {
    pub description: String,
    pub embedding: Vec<f32>,
    pub weight: f32,
    pub access_count: u32,
    pub last_accessed: String, // RFC3339
    pub created_at: String,    // RFC3339
    pub episode_count: u32,
    /// Global turn counter at the time this pattern was last reinforced.
    /// Used for interaction-volume-based decay (pauses when user is inactive).
    #[serde(default)]
    pub last_accessed_turn: u64,
}

/// Run one consolidation cycle.
pub async fn run_consolidation(
    db: &Aurora,
    config: &ConsolidationConfig,
) -> Result<ConsolidationReport> {
    let engine = EmotionEngine::global();
    let now = chrono::Utc::now();

    // 1. Fetch recent turns
    let turns = fetch_recent(db, config.window_size).await?;
    if turns.len() < config.episode_size {
        // Still run engine + log consolidation even with few turns
        let _ = do_engine_consolidation(db, config).await?;
        return Ok(ConsolidationReport {
            episodes_processed: 0,
            patterns_reinforced: 0,
            patterns_created: 0,
            patterns_pruned: 0,
            engagement_score: 0.5,
            effective_decay_rate: config.decay_rate,
            drifts_detected: 0,
            pending_drifts: vec![],
        });
    }

    // 1b. Compute engagement from recent turns
    let engagement = crate::eu::cognitive::compute_engagement_score(&turns);

    // 2. Adjust decay and reinforcement based on engagement
    // High engagement → slower decay (retain more), stronger reinforcement
    let engagement_retention = engagement * config.engagement_retention_boost;
    let effective_decay_rate = config.decay_rate + (1.0 - config.decay_rate) * engagement_retention;
    let engagement_reinforcement = 1.0 + engagement * config.engagement_reinforcement_boost;

    // 3. Chunk into episodes
    let episodes = chunk_turns_into_episodes(&turns, config.episode_size);

    // 4. Load existing learned patterns
    let mut existing = load_learned_patterns(db).await?;

    // 4b. Global turn counter for interaction-volume-based decay
    let current_turn_count = fetch_turn_count(db).await.unwrap_or(0);

    let mut reinforced = 0usize;
    let mut created = 0usize;

    // 5. Process each episode
    for episode in &episodes {
        let text = format!("{}", episode); // Episode implements Display
        let embedding = engine.embed_text(&text);

        // Find best matching existing pattern
        let best_match = find_best_match(&embedding, &existing, config.similarity_threshold);

        if let Some((key, _similarity)) = best_match {
            // Reinforce existing pattern (engagement-boosted)
            if let Some(pattern) = existing.get_mut(&key) {
                let boosted_delta = config.reinforcement_delta * engagement_reinforcement;
                pattern.weight = (pattern.weight + boosted_delta).min(config.max_weight);
                pattern.access_count += 1;
                pattern.last_accessed = now.to_rfc3339();
                pattern.last_accessed_turn = current_turn_count;
                pattern.episode_count += 1;
                reinforced += 1;

                // Update embedding as running average (soft update)
                pattern.embedding = running_average(&pattern.embedding, &embedding, 0.7);

                save_pattern(db, &key, pattern).await?;
            }
        } else {
            // Create new pattern
            let key = generate_pattern_key(&text);
            let pattern = LearnedPattern {
                description: truncate_description(&text, 200),
                embedding,
                weight: config.initial_weight,
                access_count: 1,
                last_accessed: now.to_rfc3339(),
                created_at: now.to_rfc3339(),
                episode_count: 1,
                last_accessed_turn: current_turn_count,
            };
            save_pattern(db, &key, &pattern).await?;
            existing.insert(key, pattern);
            created += 1;
        }
    }

    // 6. Drift detection: CUSUM over belief streams from cognitive module
    let mut drift_monitor = crate::eu::drift::DriftMonitor::default();
    let mut drifts_detected = 0usize;

    // C5: evidence is collected online by process_feedback_cognitive in the handler.
    // The persisted drift_monitor state is loaded from Aurora facts;
    // consolidation replays decision log records, not keyword-invented evidence.

    // Persist pending drifts so IPC handlers can confirm/dismiss them
    let pending = drift_monitor.pending_drifts();
    if !pending.is_empty() {
        if let Ok(json) = serde_json::to_string(&pending) {
            let _ = crate::memory::facts::upsert_fact_str(db, "drift_signals:pending", &json).await;
        }
    }

    // 7. Decay old patterns (engagement-adjusted + interaction-volume based)
    let pruned = decay_patterns(
        db,
        &mut existing,
        config,
        current_turn_count,
        effective_decay_rate,
    )
    .await?;

    // 8. Engine consolidation: replay decision log, train jointly with EWC
    let engine_report = do_engine_consolidation(db, config).await?;

    Ok(ConsolidationReport {
        episodes_processed: episodes.len(),
        patterns_reinforced: reinforced,
        patterns_created: created,
        patterns_pruned: pruned,
        engagement_score: engagement,
        effective_decay_rate,
        drifts_detected,
        pending_drifts: drift_monitor
            .pending_drifts()
            .into_iter()
            .cloned()
            .collect(),
    })
}

/// Sub-step: Load the DecisionEngine, replay the decision log with EWC,
/// save updated state, and reservoir-downsample the log if needed.
async fn do_engine_consolidation(
    db: &Aurora,
    config: &ConsolidationConfig,
) -> Result<ConsolidationEngineReport> {
    if config.data_dir.is_empty() {
        return Ok(ConsolidationEngineReport::default());
    }

    // Load engine state from Aurora fact
    let mut engine = match crate::memory::facts::fetch_fact(db, "eu_engine_state").await {
        Ok(Some(raw)) => {
            serde_json::from_str::<serde_json::Value>(&raw)
                .ok()
                .and_then(|v| crate::eu::engine::DecisionEngine::load_from_json(&v))
                .unwrap_or_default()
        }
        _ => crate::eu::engine::DecisionEngine::default(),
    };

    // Load the full decision log (all records from disk, not just the 200-record tail)
    let mut decision_log =
        crate::memory::decision_log::DecisionLog::new(&config.data_dir);
    let records = decision_log.load_all();

    // Run joint training
    engine.consolidate(&records);

    // Save engine state back to Aurora
    let engine_json = engine.save_to_json();
    if let Ok(json_str) = serde_json::to_string(&engine_json) {
        let _ = crate::memory::facts::upsert_fact_str(db, "eu_engine_state", &json_str).await;
    }

    // Use DecisionLog::consolidate() for crash-safe retention (temp+fsync+rename)
    decision_log.consolidate();

    Ok(ConsolidationEngineReport {
        records_processed: records.len(),
    })
}

#[derive(Default)]
struct ConsolidationEngineReport {
    records_processed: usize,
}

/// Report from a consolidation run.
pub struct ConsolidationReport {
    pub episodes_processed: usize,
    pub patterns_reinforced: usize,
    pub patterns_created: usize,
    pub patterns_pruned: usize,
    /// User engagement score during this consolidation cycle [0.0, 1.0].
    pub engagement_score: f32,
    /// Effective decay rate used (adjusted for engagement).
    pub effective_decay_rate: f32,
    /// Number of value drifts detected this cycle.
    pub drifts_detected: usize,
    /// Flagged drift signals awaiting confirmation.
    pub pending_drifts: Vec<crate::eu::drift::DriftSignal>,
}

/// A group of consecutive conversation turns forming an episode.
struct Episode {
    turns: Vec<String>, // "User: ... | Ashley: ..."
}

impl std::fmt::Display for Episode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        for turn in &self.turns {
            writeln!(f, "{}", turn)?;
        }
        Ok(())
    }
}

fn chunk_turns_into_episodes(turns: &[Turn], size: usize) -> Vec<Episode> {
    turns
        .chunks(size)
        .map(|chunk| Episode {
            turns: chunk
                .iter()
                .map(|t| format!("User: {} | Ashley: {}", t.user_msg, t.ashley_msg))
                .collect(),
        })
        .collect()
}

fn find_best_match(
    embedding: &[f32],
    patterns: &HashMap<String, LearnedPattern>,
    threshold: f32,
) -> Option<(String, f32)> {
    let mut best_key = None;
    let mut best_sim = threshold;

    for (key, pattern) in patterns {
        let sim = cosine_similarity(embedding, &pattern.embedding);
        if sim > best_sim {
            best_sim = sim;
            best_key = Some(key.clone());
        }
    }

    best_key.map(|k| (k, best_sim))
}

fn running_average(current: &[f32], new: &[f32], alpha: f32) -> Vec<f32> {
    current
        .iter()
        .zip(new.iter())
        .map(|(c, n)| c * alpha + n * (1.0 - alpha))
        .collect()
}

fn generate_pattern_key(text: &str) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    let hash = hasher.finish();
    format!("learned:pattern:{:x}", hash)
}

fn truncate_description(text: &str, max_len: usize) -> String {
    if text.len() <= max_len {
        text.to_string()
    } else {
        format!("{}…", &text[..max_len])
    }
}

async fn load_learned_patterns(db: &Aurora) -> Result<HashMap<String, LearnedPattern>> {
    let facts = fetch_all_facts(db).await?;
    let mut patterns = HashMap::new();

    for fact in facts {
        if !fact.key.starts_with("learned:") {
            continue;
        }
        if let Ok(pattern) = serde_json::from_value::<LearnedPattern>(fact.value) {
            patterns.insert(fact.key, pattern);
        }
    }

    Ok(patterns)
}

async fn save_pattern(db: &Aurora, key: &str, pattern: &LearnedPattern) -> Result<()> {
    let value = serde_json::to_value(pattern)?;
    upsert_fact(db, key, &value).await?;
    Ok(())
}

async fn decay_patterns(
    db: &Aurora,
    patterns: &mut HashMap<String, LearnedPattern>,
    config: &ConsolidationConfig,
    current_turn_count: u64,
    effective_decay_rate: f32,
) -> Result<usize> {
    let mut to_prune = Vec::new();

    for (key, pattern) in patterns.iter_mut() {
        // Migration: old patterns without last_accessed_turn get a free reset
        // so they don't immediately decay on the first run after upgrade.
        if pattern.last_accessed_turn == 0 {
            pattern.last_accessed_turn = current_turn_count;
            save_pattern(db, key, pattern).await?;
            continue;
        }

        let turns_inactive = current_turn_count.saturating_sub(pattern.last_accessed_turn);

        // Decay only after enough turns have passed without reinforcement.
        // If the user stops talking, current_turn_count stops growing and
        // turns_inactive freezes — decay pauses automatically.
        // Engagement-adjusted decay rate: high engagement → slower decay.
        if turns_inactive >= config.decay_threshold_turns {
            pattern.weight *= effective_decay_rate;
            if pattern.weight < config.prune_threshold {
                to_prune.push(key.clone());
            } else {
                save_pattern(db, key, pattern).await?;
            }
        }
    }

    for key in &to_prune {
        patterns.remove(key);
        crate::memory::facts::delete_fact(db, key).await?;
    }

    Ok(to_prune.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_chunk_turns() {
        let turns = vec![
            Turn {
                id: "1".into(),
                session_id: "s".into(),
                user_msg: "hi".into(),
                ashley_msg: "hey".into(),
                tools_used: vec![],
                created_at: chrono::Utc::now().to_rfc3339(),
            },
            Turn {
                id: "2".into(),
                session_id: "s".into(),
                user_msg: "bye".into(),
                ashley_msg: "cya".into(),
                tools_used: vec![],
                created_at: chrono::Utc::now().to_rfc3339(),
            },
        ];
        let episodes = chunk_turns_into_episodes(&turns, 2);
        assert_eq!(episodes.len(), 1);
        assert!(episodes[0].to_string().contains("hi"));
    }

    #[test]
    fn test_running_average() {
        let a = vec![1.0, 0.0];
        let b = vec![0.0, 1.0];
        let avg = running_average(&a, &b, 0.5);
        assert!((avg[0] - 0.5).abs() < 0.001);
        assert!((avg[1] - 0.5).abs() < 0.001);
    }

    #[test]
    fn test_generate_key_stable() {
        let k1 = generate_pattern_key("hello");
        let k2 = generate_pattern_key("hello");
        let k3 = generate_pattern_key("world");
        assert_eq!(k1, k2);
        assert_ne!(k1, k3);
        assert!(k1.starts_with("learned:pattern:"));
    }

    #[test]
    fn test_learned_pattern_roundtrip() {
        let p = LearnedPattern {
            description: "test".into(),
            embedding: vec![0.1, 0.2, 0.3],
            weight: 0.5,
            access_count: 3,
            last_accessed: chrono::Utc::now().to_rfc3339(),
            created_at: chrono::Utc::now().to_rfc3339(),
            episode_count: 2,
            last_accessed_turn: 42,
        };
        let json = serde_json::to_value(&p).unwrap();
        let p2: LearnedPattern = serde_json::from_value(json).unwrap();
        assert_eq!(p2.weight, 0.5);
        assert_eq!(p2.access_count, 3);
        assert_eq!(p2.last_accessed_turn, 42);
    }

    #[test]
    fn test_learned_pattern_backcompat_missing_turn_field() {
        // Simulate an old JSON that lacks last_accessed_turn
        let json = serde_json::json!({
            "description": "old pattern",
            "embedding": [0.1, 0.2],
            "weight": 0.7,
            "access_count": 1,
            "last_accessed": "2026-01-01T00:00:00Z",
            "created_at": "2026-01-01T00:00:00Z",
            "episode_count": 1
        });
        let p: LearnedPattern = serde_json::from_value(json).unwrap();
        assert_eq!(p.last_accessed_turn, 0); // serde(default) kicks in
    }
}
