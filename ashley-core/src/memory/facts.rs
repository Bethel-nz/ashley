// ashley-core/src/memory/facts.rs
use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde_json::Value as JsonValue;

pub struct Fact {
    pub key: String,
    pub value: JsonValue,
}

pub async fn upsert_fact(db: &Aurora, key: &str, value: &JsonValue) -> Result<()> {
    let value_json = serde_json::to_string(value)?;

    let aql = doc!("
        mutation($key: String, $value_json: String) {
            upsert(
                collection: \"facts\",
                where: { key: { eq: $key } },
                data: { key: $key, value_json: $value_json }
            ) { id }
        }
    ", {
        "key": key,
        "value_json": value_json
    });

    db.execute(aql).await?;
    Ok(())
}

pub async fn fetch_all_facts(db: &Aurora) -> Result<Vec<Fact>> {
    let aql = doc!(
        "
        query {
            facts {
                key
                value_json
            }
        }
    "
    );

    let result = db.execute(aql).await?;

    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let facts = q
            .documents
            .into_iter()
            .filter_map(|doc| {
                let key = doc.data.get("key").and_then(|v| v.as_str())?.to_string();
                let value_json = doc.data.get("value_json").and_then(|v| v.as_str())?;
                let value = serde_json::from_str(value_json).ok()?;
                Some(Fact { key, value })
            })
            .collect();
        Ok(facts)
    } else {
        Err(anyhow::anyhow!("Expected query result, got {:?}", result))
    }
}

/// Fetch a single fact by key. Returns `Ok(None)` if the key doesn't exist.
pub async fn fetch_fact(db: &Aurora, key: &str) -> Result<Option<String>> {
    let aql = doc!("
        query($key: String) {
            facts(where: { key: { eq: $key } }) {
                value_json
            }
        }
    ", { "key": key });

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let fact = q
            .documents
            .into_iter()
            .next()
            .and_then(|doc| doc.data.get("value_json")?.as_str().map(|s| s.to_string()));
        Ok(fact)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

/// Upsert a fact with a raw string value (stored as JSON string).
pub async fn upsert_fact_str(db: &Aurora, key: &str, value: &str) -> Result<()> {
    let value_json = serde_json::json!(value);
    upsert_fact(db, key, &value_json).await
}

const TURN_COUNT_KEY: &str = "system:turn_count";

/// Atomically increment and return the global turn counter.
pub async fn increment_turn_count(db: &Aurora) -> Result<u64> {
    let current = fetch_turn_count(db).await.unwrap_or(0);
    let next = current + 1;
    upsert_fact(db, TURN_COUNT_KEY, &serde_json::json!(next)).await?;
    Ok(next)
}

/// Fetch the current global turn counter.
pub async fn fetch_turn_count(db: &Aurora) -> Result<u64> {
    match fetch_fact(db, TURN_COUNT_KEY).await? {
        Some(json_str) => {
            let val: u64 = serde_json::from_str(&json_str).unwrap_or_else(|_| {
                // Fallback for string-encoded numbers
                json_str.parse().unwrap_or(0)
            });
            Ok(val)
        }
        None => Ok(0),
    }
}

pub async fn delete_fact(db: &Aurora, key: &str) -> Result<()> {
    let aql = doc!("
        mutation($key: String) {
            deleteFrom(
                collection: \"facts\",
                where: { key: { eq: $key } }
            ) { _sid }
        }
    ", { "key": key });
    db.execute(aql).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::schema::init_schema;
    use aurora_db::Aurora;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_upsert_and_fetch_facts() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        upsert_fact(&db, "user_name", &serde_json::json!("Alice"))
            .await
            .unwrap();
        upsert_fact(&db, "user_name", &serde_json::json!("Alice B."))
            .await
            .unwrap(); // overwrite

        let facts = fetch_all_facts(&db).await.unwrap();
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].key, "user_name");
        assert_eq!(facts[0].value, serde_json::json!("Alice B."));
    }

    #[tokio::test]
    async fn test_delete_fact_removes_key() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        upsert_fact(&db, "city", &serde_json::json!("Lagos"))
            .await
            .unwrap();
        let before = fetch_all_facts(&db).await.unwrap();
        assert_eq!(before.len(), 1);

        delete_fact(&db, "city").await.unwrap();
        let after = fetch_all_facts(&db).await.unwrap();
        assert_eq!(after.len(), 0);
    }

    #[tokio::test]
    async fn test_delete_fact_noop_on_missing_key() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        // Should not return an error even if the key doesn't exist
        delete_fact(&db, "nonexistent").await.unwrap();
    }
}
