use crate::eu::{
    emotion_engine::EmotionEngine, ssp::ConversationMeta, ConversationTurn, EuConfig,
    ExpectedUtilityCalculator,
};
use crate::ipc::handler::AppState;
use crate::memory::{facts::fetch_all_facts, goals::list_goals, turns::fetch_recent};
use crate::worker::consolidation::LearnedPattern as StoredLearnedPattern;
use anyhow::Result;
use serde::Serialize;
use std::sync::Arc;
use tokio::task::JoinHandle;
use tokio::time::{sleep, Duration};

const SNAPSHOT_DEBOUNCE_MS: u64 = 150;

#[derive(Clone, Debug)]
pub struct CoreTelemetryEvent {
    pub op: String,
    pub data: serde_json::Value,
}

#[derive(Serialize)]
struct CoreTelemetrySnapshot {
    metrics: CoreMetrics,
    prototypes: Vec<CorePrototype>,
    closest_prototype: String,
    features: Vec<CoreFeature>,
    patterns: Vec<CoreLearnedPattern>,
}

#[derive(Serialize)]
struct CoreMetrics {
    valence: f32,
    arousal: f32,
    #[serde(rename = "cInt")]
    c_int: f32,
    eu: f32,
}

#[derive(Serialize)]
struct CorePrototype {
    name: String,
    sim: f32,
}

#[derive(Serialize)]
struct CoreFeature {
    k: String,
    v: f32,
}

#[derive(Serialize)]
struct CoreLearnedPattern {
    id: String,
    weight: f32,
    decay: &'static str,
    episodes: u32,
    accessed: u32,
    desc: String,
}

pub fn spawn_core_telemetry(state: Arc<AppState>) -> JoinHandle<()> {
    tokio::spawn(async move {
        publish_snapshot(&state).await;

        let db = state.db.clone();
        let mut turns = match db
            .query("conversation_turns")
            .debounce(Duration::from_millis(SNAPSHOT_DEBOUNCE_MS))
            .watch()
            .await
        {
            Ok(watcher) => watcher,
            Err(e) => {
                publish_error(&state, format!("conversation_turns watcher failed: {e}"));
                return;
            }
        };
        let mut facts = match db
            .query("facts")
            .debounce(Duration::from_millis(SNAPSHOT_DEBOUNCE_MS))
            .watch()
            .await
        {
            Ok(watcher) => watcher,
            Err(e) => {
                publish_error(&state, format!("facts watcher failed: {e}"));
                return;
            }
        };
        let mut goals = match db
            .query("goals")
            .debounce(Duration::from_millis(SNAPSHOT_DEBOUNCE_MS))
            .watch()
            .await
        {
            Ok(watcher) => watcher,
            Err(e) => {
                publish_error(&state, format!("goals watcher failed: {e}"));
                return;
            }
        };
        let mut cognitive = match db
            .query("cognitive_params")
            .debounce(Duration::from_millis(SNAPSHOT_DEBOUNCE_MS))
            .watch()
            .await
        {
            Ok(watcher) => watcher,
            Err(e) => {
                publish_error(&state, format!("cognitive_params watcher failed: {e}"));
                return;
            }
        };

        loop {
            tokio::select! {
                update = turns.next() => if update.is_none() { break; },
                update = facts.next() => if update.is_none() { break; },
                update = goals.next() => if update.is_none() { break; },
                update = cognitive.next() => if update.is_none() { break; },
            }

            sleep(Duration::from_millis(SNAPSHOT_DEBOUNCE_MS)).await;
            while turns.try_next().is_some() {}
            while facts.try_next().is_some() {}
            while goals.try_next().is_some() {}
            while cognitive.try_next().is_some() {}
            publish_snapshot(&state).await;
        }
    })
}

pub async fn snapshot(state: &AppState) -> Result<serde_json::Value> {
    let recent_turns = fetch_recent(&state.db, 5).await.unwrap_or_default();
    let turns = to_eu_turns(&recent_turns);
    let combined_text = turns
        .iter()
        .map(|turn| format!("{} {}", turn.user_msg, turn.ashley_msg))
        .collect::<Vec<_>>()
        .join("\n");

    let active_goals = list_goals(&state.db, "active")
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|goal| goal.title)
        .collect::<Vec<_>>();

    let weights_json = fetch_fact_json(state, "eu_perceptron_weights").await;
    let bandit_json = fetch_fact_json(state, "eu_bandit_state").await;
    let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
    calc.load_from_facts(weights_json.as_ref(), bandit_json.as_ref());

    let result = calc.calculate("core_status", 1.0, &turns, &active_goals, None, None, None)?;
    let engine = EmotionEngine::global();
    let analysis = engine.analyze_calibrated(&combined_text);
    let mut prototypes = analysis
        .scores
        .iter()
        .filter(|(name, _)| name.as_str() != "neutral")
        .map(|(name, score)| CorePrototype {
            name: name.clone(),
            sim: score.clamp(0.0, 1.0),
        })
        .collect::<Vec<_>>();
    prototypes.sort_by(|a, b| b.sim.total_cmp(&a.sim));
    prototypes.truncate(5);

    let meta = ConversationMeta::from_turns(&turns);
    let mut features = vec![
        CoreFeature {
            k: "valence".into(),
            v: result.affective_state.valence,
        },
        CoreFeature {
            k: "arousal".into(),
            v: result.affective_state.arousal,
        },
    ];
    features.extend(
        [
            "fast_response",
            "message_length",
            "word_count",
            "comma_density",
            "exclamation",
            "caps_ratio",
            "fragmentation",
            "system_load",
        ]
        .into_iter()
        .zip(meta.normalized_features())
        .map(|(k, v)| CoreFeature { k: k.into(), v }),
    );

    let payload = CoreTelemetrySnapshot {
        metrics: CoreMetrics {
            valence: result.affective_state.valence,
            arousal: result.affective_state.arousal,
            c_int: result.cost_of_interruption,
            eu: result.eu_score,
        },
        prototypes,
        closest_prototype: analysis.dominant,
        features,
        patterns: learned_patterns(state).await,
    };

    Ok(serde_json::to_value(payload)?)
}

async fn publish_snapshot(state: &AppState) {
    match snapshot(state).await {
        Ok(data) => publish(state, "core_telemetry", data),
        Err(e) => publish_error(state, e.to_string()),
    }
}

fn publish_error(state: &AppState, message: String) {
    publish(
        state,
        "core_telemetry_error",
        serde_json::json!({ "message": message }),
    );
}

fn publish(state: &AppState, op: &str, data: serde_json::Value) {
    let _ = state.telemetry_tx.send(CoreTelemetryEvent {
        op: op.to_string(),
        data,
    });
}

async fn fetch_fact_json(state: &AppState, key: &str) -> Option<serde_json::Value> {
    crate::memory::facts::fetch_fact(&state.db, key)
        .await
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
}

async fn learned_patterns(state: &AppState) -> Vec<CoreLearnedPattern> {
    let mut patterns = fetch_all_facts(&state.db)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|fact| fact.key.starts_with("learned:"))
        .filter_map(|fact| {
            let pattern = serde_json::from_value::<StoredLearnedPattern>(fact.value).ok()?;
            Some(CoreLearnedPattern {
                id: fact.key,
                weight: pattern.weight,
                decay: decay_status(pattern.weight),
                episodes: pattern.episode_count,
                accessed: pattern.access_count,
                desc: pattern.description,
            })
        })
        .collect::<Vec<_>>();
    patterns.sort_by(|a, b| b.weight.total_cmp(&a.weight));
    patterns.truncate(8);
    patterns
}

fn decay_status(weight: f32) -> &'static str {
    if weight < 0.25 {
        "pruning"
    } else if weight < 0.55 {
        "aging"
    } else {
        "active"
    }
}

fn to_eu_turns(turns: &[crate::memory::turns::Turn]) -> Vec<ConversationTurn> {
    turns
        .iter()
        .enumerate()
        .map(|(i, turn)| {
            let latency_ms = if i > 0 {
                match (
                    chrono::DateTime::parse_from_rfc3339(&turn.created_at),
                    chrono::DateTime::parse_from_rfc3339(&turns[i - 1].created_at),
                ) {
                    (Ok(curr), Ok(prev)) => (curr.timestamp_millis() - prev.timestamp_millis())
                        .unsigned_abs()
                        .min(60_000),
                    _ => 5000,
                }
            } else {
                5000
            };
            ConversationTurn {
                user_msg: turn.user_msg.clone(),
                ashley_msg: turn.ashley_msg.clone(),
                timestamp: turn.created_at.clone(),
                latency_ms,
            }
        })
        .collect()
}
