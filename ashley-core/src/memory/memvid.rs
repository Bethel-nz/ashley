use anyhow::Result;
use memvid_core::{Memvid, PutOptions, SearchRequest};

pub struct MemvidStore {
    mem: Memvid,
}
#[allow(dead_code)]
pub struct EpisodicHit {
    pub text: String,
    pub session_id: String,
    pub timestamp: String,
}

impl MemvidStore {
    pub fn create(path: &str) -> Result<Self> {
        let mut mem = Memvid::create(path)?;
        mem.set_vec_model("bge-small-en-v1.5")?;
        Ok(Self { mem })
    }

    #[allow(dead_code)]
    pub fn open(path: &str) -> Result<Self> {
        let mut mem = Memvid::open(path)?;
        mem.set_vec_model("bge-small-en-v1.5")?;
        Ok(Self { mem })
    }

    #[allow(dead_code)]
    pub fn open_or_create(path: &str) -> Result<Self> {
        if std::path::Path::new(path).exists() {
            Self::open(path)
        } else {
            Self::create(path)
        }
    }


    /// Appends a summarized episode frame and commits.
    /// `enable_embedding(true)` is required — the default is false and skips HNSW indexing.
    pub fn put_frame(&mut self, summary: &str, session_id: &str, timestamp: &str) -> Result<()> {
        let opts = PutOptions::builder()
            .tag("session_id", session_id)
            .tag("timestamp", timestamp)
            .enable_embedding(true)
            .build();
        self.mem.put_bytes_with_options(summary.as_bytes(), opts)?;
        self.mem.commit()?;
        Ok(())
    }

    /// Semantic search over episodic frames.
    pub fn search(&mut self, query: &str, top_k: usize) -> Result<Vec<EpisodicHit>> {

        let response = self.mem.search(SearchRequest {
            query: query.into(),
            top_k,
            snippet_chars: 300,
            uri: None,
            scope: None,
            cursor: None,
            temporal: None,
            as_of_frame: None,
            as_of_ts: None,
            no_sketch: false,
            acl_context: None,
            acl_enforcement_mode: memvid_core::AclEnforcementMode::Audit,
        })?;

        let hits = response.hits.into_iter().map(|h| {
            let extra = h.metadata
                .as_ref()
                .map(|m| &m.extra_metadata);

            EpisodicHit {
                text:       h.text,
                session_id: extra
                    .and_then(|e| e.get("session_id"))
                    .cloned()
                    .unwrap_or_default(),
                timestamp:  extra
                    .and_then(|e| e.get("timestamp"))
                    .cloned()
                    .unwrap_or_default(),
            }
        }).collect();

        Ok(hits)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_put_and_search() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("test.mv2");

        let mut store = MemvidStore::create(path.to_str().unwrap()).unwrap();
        store.put_frame(
            "We discussed the project alpha timeline and budget",
            "sess-1",
            "2026-04-05",
        ).unwrap();

        let results = store.search("project alpha", 5).unwrap();
        assert!(!results.is_empty());
        assert!(results[0].text.contains("alpha"));
    }
}
