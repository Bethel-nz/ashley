// ashley-core/src/memory/recall.rs
use crate::memory::{facts::fetch_all_facts, memvid::MemvidStore, turns::fetch_recent};
use anyhow::Result;
use aurora_db::Aurora;
use serde::Serialize;

#[derive(Serialize)]
pub struct EpisodicResult {
    pub text: String,
    pub session_id: String,
    pub timestamp: String,
    /// "raw" for verbatim turns, "summary" for consolidated episodes
    pub frame_type: String,
}

#[derive(Serialize)]
pub struct FactResult {
    pub key: String,
    pub value: serde_json::Value,
}

#[derive(Serialize)]
pub struct RecentTurn {
    pub user_msg: String,
    pub ashley_msg: String,
    pub created_at: String,
}

#[derive(Serialize)]
pub struct RecallResult {
    pub episodes: Vec<EpisodicResult>,
    pub facts: Vec<FactResult>,
    /// Last N raw turns — recency-bias context while episode backlog builds up
    pub recent_turns: Vec<RecentTurn>,
}

const RECENT_TURNS_N: usize = 6;

/// Parallel query: Memvid semantic search + Aurora structured facts + recent turns.
pub async fn recall(
    db: &Aurora,
    memvid: Option<&mut MemvidStore>,
    query: &str,
    top_k: usize,
) -> Result<RecallResult> {
    // Memvid search (episodic)
    let episodes = if let Some(mv) = memvid {
        mv.search(query, top_k)?
            .into_iter()
            .map(|h| EpisodicResult {
                text: h.text,
                session_id: h.session_id,
                timestamp: h.timestamp,
                frame_type: h.frame_type,
            })
            .collect()
    } else {
        vec![]
    };

    // Aurora facts (long-term identity)
    let facts = fetch_all_facts(db)
        .await?
        .into_iter()
        .map(|f| FactResult {
            key: f.key,
            value: f.value,
        })
        .collect();

    // Recent raw turns (recency bias — bridges the gap before episodes accumulate)
    let recent_turns = fetch_recent(db, RECENT_TURNS_N)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|t| RecentTurn {
            user_msg: t.user_msg,
            ashley_msg: t.ashley_msg,
            created_at: t.created_at,
        })
        .collect();

    Ok(RecallResult {
        episodes,
        facts,
        recent_turns,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::{facts::upsert_fact, schema::init_schema};
    use aurora_db::Aurora;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_recall_returns_facts() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        upsert_fact(&db, "user_name", &serde_json::json!("Alice"))
            .await
            .unwrap();
        upsert_fact(&db, "prefers", &serde_json::json!("dark mode"))
            .await
            .unwrap();

        // Memvid search will return empty (no frames yet) — that's fine
        let result = recall(&db, None, "tasks", 5).await.unwrap();
        assert_eq!(result.facts.len(), 2);
    }
}
