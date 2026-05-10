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
        return Ok(ConsolidationReport {
            episodes_processed: 0,
            patterns_reinforced: 0,
            patterns_created: 0,
            patterns_pruned: 0,
        });
    }

    // 2. Chunk into episodes
    let episodes = chunk_turns_into_episodes(&turns, config.episode_size);

    // 3. Load existing learned patterns
    let mut existing = load_learned_patterns(db).await?;

    // 3b. Global turn counter for interaction-volume-based decay
    let current_turn_count = fetch_turn_count(db).await.unwrap_or(0);

    let mut reinforced = 0usize;
    let mut created = 0usize;

    // 4. Process each episode
    for episode in &episodes {
        let text = format!("{}", episode); // Episode implements Display
        let embedding = engine.embed_text(&text);

        // Find best matching existing pattern
        let best_match = find_best_match(&embedding, &existing, config.similarity_threshold);

        if let Some((key, _similarity)) = best_match {
            // Reinforce existing pattern
            if let Some(pattern) = existing.get_mut(&key) {
                pattern.weight =
                    (pattern.weight + config.reinforcement_delta).min(config.max_weight);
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

    // 5. Decay old patterns (interaction-volume based — pauses during inactivity)
    let pruned = decay_patterns(db, &mut existing, config, current_turn_count).await?;

    Ok(ConsolidationReport {
        episodes_processed: episodes.len(),
        patterns_reinforced: reinforced,
        patterns_created: created,
        patterns_pruned: pruned,
    })
}

/// Report from a consolidation run.
pub struct ConsolidationReport {
    pub episodes_processed: usize,
    pub patterns_reinforced: usize,
    pub patterns_created: usize,
    pub patterns_pruned: usize,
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
        if turns_inactive >= config.decay_threshold_turns {
            pattern.weight *= config.decay_rate;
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
