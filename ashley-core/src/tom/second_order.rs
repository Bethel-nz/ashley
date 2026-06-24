use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct SecondOrderState {
    pub user_believes_agent_is_capable_of: Vec<CapabilityBelief>,
    pub user_trust_level: f32,
    pub updated_at: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct CapabilityBelief {
    pub capability: String,
    pub user_believes_capable: bool,
    pub confidence: f32,
    pub last_updated: String,
}

impl Default for SecondOrderState {
    fn default() -> Self {
        Self {
            user_believes_agent_is_capable_of: Vec::new(),
            user_trust_level: 0.5,
            updated_at: chrono::Utc::now().to_rfc3339(),
        }
    }
}

impl SecondOrderState {
    pub fn user_believes_capable(&self, capability: &str) -> Option<bool> {
        self.user_believes_agent_is_capable_of
            .iter()
            .find(|c| c.capability == capability)
            .map(|c| c.user_believes_capable)
    }

    pub fn update_capability(&mut self, capability: &str, believes_capable: bool, confidence: f32) {
        if let Some(existing) = self.user_believes_agent_is_capable_of
            .iter_mut()
            .find(|c| c.capability == capability)
        {
            existing.user_believes_capable = believes_capable;
            existing.confidence = confidence;
            existing.last_updated = chrono::Utc::now().to_rfc3339();
        } else {
            self.user_believes_agent_is_capable_of.push(CapabilityBelief {
                capability: capability.to_string(),
                user_believes_capable: believes_capable,
                confidence,
                last_updated: chrono::Utc::now().to_rfc3339(),
            });
        }
        self.updated_at = chrono::Utc::now().to_rfc3339();
    }

    pub fn adjust_trust(&mut self, delta: f32) {
        self.user_trust_level = (self.user_trust_level + delta).clamp(0.0, 1.0);
        self.updated_at = chrono::Utc::now().to_rfc3339();
    }

    pub fn capable_traits(&self) -> Vec<String> {
        self.user_believes_agent_is_capable_of
            .iter()
            .filter(|c| c.user_believes_capable && c.confidence > 0.5)
            .map(|c| c.capability.clone())
            .collect()
    }

    pub fn incapable_traits(&self) -> Vec<String> {
        self.user_believes_agent_is_capable_of
            .iter()
            .filter(|c| !c.user_believes_capable && c.confidence > 0.5)
            .map(|c| c.capability.clone())
            .collect()
    }
}

pub async fn load_second_order(db: &Aurora) -> Result<SecondOrderState> {
    let aql = doc!("query { second_order { value_json } }");
    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        Ok(q.documents.into_iter().next().and_then(|doc| {
            let value_json = doc.data.get("value_json")?.as_str()?;
            serde_json::from_str(value_json).ok()
        }).unwrap_or_default())
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

pub async fn save_second_order(db: &Aurora, state: &SecondOrderState) -> Result<()> {
    let value_json = serde_json::to_string(state)?;
    let aql = doc!("
        mutation($value_json: String) {
            upsert(
                collection: \"second_order\",
                where: { _sid: { ne: null } },
                data: { value_json: $value_json }
            ) { _sid }
        }
    ", { "value_json": value_json });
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
    async fn test_load_default_when_empty() {
        let db = fresh_db().await;
        let state = load_second_order(&db).await.unwrap();
        assert_eq!(state.user_trust_level, 0.5);
        assert!(state.user_believes_agent_is_capable_of.is_empty());
    }

    #[tokio::test]
    async fn test_save_and_load_roundtrip() {
        let db = fresh_db().await;
        let mut state = SecondOrderState::default();
        state.update_capability("sql", true, 0.9);
        state.update_capability("browser_automation", false, 0.8);
        state.adjust_trust(0.2);
        save_second_order(&db, &state).await.unwrap();

        let loaded = load_second_order(&db).await.unwrap();
        assert!((loaded.user_trust_level - 0.7).abs() < 0.001);
        assert_eq!(loaded.user_believes_agent_is_capable_of.len(), 2);
        assert_eq!(loaded.user_believes_capable("sql"), Some(true));
        assert_eq!(loaded.user_believes_capable("browser_automation"), Some(false));
    }

    #[test]
    fn test_capable_traits_filtering() {
        let mut state = SecondOrderState::default();
        state.update_capability("sql", true, 0.9);
        state.update_capability("writing", true, 0.6);
        state.update_capability("complex_math", false, 0.8);
        let capable = state.capable_traits();
        assert!(capable.contains(&"sql".to_string()));
        assert!(capable.contains(&"writing".to_string()));
        assert!(!capable.contains(&"complex_math".to_string()));
    }

    #[test]
    fn test_trust_clamps() {
        let mut state = SecondOrderState::default();
        state.adjust_trust(10.0);
        assert!((state.user_trust_level - 1.0).abs() < 0.001);
        state.adjust_trust(-10.0);
        assert!((state.user_trust_level - 0.0).abs() < 0.001);
    }
}
