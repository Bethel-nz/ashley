use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct EpistemicState {
    pub proposition_hash: String,
    pub description: String,
    pub agent_knows: bool,
    pub user_knows: bool,
    pub user_certainty: f32,
    pub updated_at: String,
}

pub async fn upsert_epistemic_state(db: &Aurora, state: &EpistemicState) -> Result<()> {
    let value_json = serde_json::to_string(state)?;
    let hash: &str = &state.proposition_hash;
    let aql = doc!("
        mutation($proposition_hash: String, $value_json: String) {
            upsert(
                collection: \"epistemic_state\",
                where: { proposition_hash: { eq: $proposition_hash } },
                data: { proposition_hash: $proposition_hash, value_json: $value_json }
            ) { id }
        }
    ", {
        "proposition_hash": hash,
        "value_json": value_json.as_str()
    });
    db.execute(aql).await?;
    Ok(())
}

pub async fn get_epistemic_state(db: &Aurora, proposition_hash: &str) -> Result<Option<EpistemicState>> {
    let aql = doc!("
        query($proposition_hash: String) {
            epistemic_state(where: { proposition_hash: { eq: $proposition_hash } }) {
                value_json
            }
        }
    ", { "proposition_hash": proposition_hash });

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        Ok(q.documents.into_iter().next().and_then(|doc| {
            let value_json = doc.data.get("value_json")?.as_str()?;
            serde_json::from_str(value_json).ok()
        }))
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

pub async fn list_epistemic_states(db: &Aurora) -> Result<Vec<EpistemicState>> {
    let aql = doc!("query { epistemic_state { value_json } }");
    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let states = q.documents.into_iter().filter_map(|doc| {
            let value_json = doc.data.get("value_json")?.as_str()?;
            serde_json::from_str(value_json).ok()
        }).collect();
        Ok(states)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

pub async fn get_epistemic_delta(db: &Aurora, action_description: &str) -> Result<Vec<EpistemicState>> {
    let all = list_epistemic_states(db).await?;
    let deltas: Vec<EpistemicState> = all.into_iter()
        .filter(|s| !s.agent_knows && !s.user_knows && s.description.to_lowercase().contains(&action_description.to_lowercase()))
        .collect();
    Ok(deltas)
}

pub async fn delete_epistemic_state(db: &Aurora, proposition_hash: &str) -> Result<()> {
    let aql = doc!("
        mutation($proposition_hash: String) {
            deleteFrom(
                collection: \"epistemic_state\",
                where: { proposition_hash: { eq: $proposition_hash } }
            ) { id }
        }
    ", { "proposition_hash": proposition_hash });
    db.execute(aql).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::schema::init_schema;
    use aurora_db::Aurora;
    use tempfile::tempdir;

    async fn fresh_db() -> Aurora {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
        init_schema(&db).await.unwrap();
        db
    }

    #[tokio::test]
    async fn test_upsert_and_get_epistemic_state() {
        let db = fresh_db().await;
        let state = EpistemicState {
            proposition_hash: "server_down_2026_06_18".into(),
            description: "Production server is down".into(),
            agent_knows: true,
            user_knows: false,
            user_certainty: 0.0,
            updated_at: chrono::Utc::now().to_rfc3339(),
        };
        upsert_epistemic_state(&db, &state).await.unwrap();
        let fetched = get_epistemic_state(&db, "server_down_2026_06_18").await.unwrap().unwrap();
        assert_eq!(fetched.description, "Production server is down");
        assert!(fetched.agent_knows);
        assert!(!fetched.user_knows);
    }

    #[tokio::test]
    async fn test_get_missing_returns_none() {
        let db = fresh_db().await;
        let result = get_epistemic_state(&db, "nonexistent").await.unwrap();
        assert!(result.is_none());
    }

    #[tokio::test]
    async fn test_delete_epistemic_state() {
        let db = fresh_db().await;
        let state = EpistemicState {
            proposition_hash: "to_delete".into(),
            description: "Something".into(),
            agent_knows: true,
            user_knows: true,
            user_certainty: 0.9,
            updated_at: chrono::Utc::now().to_rfc3339(),
        };
        upsert_epistemic_state(&db, &state).await.unwrap();
        delete_epistemic_state(&db, "to_delete").await.unwrap();
        let fetched = get_epistemic_state(&db, "to_delete").await.unwrap();
        assert!(fetched.is_none());
    }

    #[tokio::test]
    async fn test_list_epistemic_states() {
        let db = fresh_db().await;
        let s1 = EpistemicState {
            proposition_hash: "p1".into(),
            description: "First".into(),
            agent_knows: true, user_knows: true, user_certainty: 1.0,
            updated_at: String::new(),
        };
        let s2 = EpistemicState {
            proposition_hash: "p2".into(),
            description: "Second".into(),
            agent_knows: true, user_knows: false, user_certainty: 0.3,
            updated_at: String::new(),
        };
        upsert_epistemic_state(&db, &s1).await.unwrap();
        upsert_epistemic_state(&db, &s2).await.unwrap();
        let all = list_epistemic_states(&db).await.unwrap();
        assert_eq!(all.len(), 2);
    }
}
