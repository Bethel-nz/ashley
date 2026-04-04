// ashley-core/src/memory/recall.rs
use anyhow::Result;
use aurora_db::Aurora;
use crate::memory::{facts::fetch_all_facts, memvid::MemvidStore};
use serde::Serialize;

#[derive(Serialize)]
pub struct EpisodicResult {
    pub text: String,
    pub session_id: String,
    pub timestamp: String,
}

#[derive(Serialize)]
pub struct FactResult {
    pub key: String,
    pub value: serde_json::Value,
}

#[derive(Serialize)]
pub struct RecallResult {
    pub episodes: Vec<EpisodicResult>,
    pub facts: Vec<FactResult>,
}

/// Parallel query: Memvid semantic search + Aurora structured facts.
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
                text:       h.text,
                session_id: h.session_id,
                timestamp:  h.timestamp,
            })
            .collect()
    } else {
        vec![]
    };

    // Aurora facts (semantic memory)
    let facts = fetch_all_facts(db).await?
        .into_iter()
        .map(|f| FactResult { key: f.key, value: f.value })
        .collect();

    Ok(RecallResult { episodes, facts })
}

#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;
    use crate::memory::{schema::init_schema, facts::upsert_fact};
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_recall_returns_facts() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();
        
        upsert_fact(&db, "user_name", &serde_json::json!("Alice")).await.unwrap();
        upsert_fact(&db, "prefers", &serde_json::json!("dark mode")).await.unwrap();

        // Memvid search will return empty (no frames yet) — that's fine
        let result = recall(&db, None, "tasks", 5).await.unwrap();
        assert_eq!(result.facts.len(), 2);
    }
}
