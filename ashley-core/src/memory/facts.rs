// ashley-core/src/memory/facts.rs
use anyhow::Result;
use aurora_db::Aurora;
use serde_json::Value as JsonValue;

pub struct Fact {
    pub key: String,
    pub value: JsonValue,
}

use super::aql_escape;

pub async fn upsert_fact(db: &Aurora, key: &str, value: &JsonValue) -> Result<()> {
    let value_json = serde_json::to_string(value)?;

    let aql = format!(r#"
        mutation {{
            upsert(
                collection: "facts",
                where: {{ key: {{ eq: "{}" }} }},
                data: {{ key: "{}", value_json: "{}" }}
            ) {{ id }}
        }}
    "#,
        aql_escape(key),
        aql_escape(key),
        aql_escape(&value_json),
    );

    db.execute(aql).await?;
    Ok(())
}

pub async fn fetch_all_facts(db: &Aurora) -> Result<Vec<Fact>> {
    let aql = r#"
        query {
            facts {
                key
                value_json
            }
        }
    "#.to_string();

    let result = db.execute(aql).await?;

    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let facts = q.documents.into_iter().filter_map(|doc| {
            let key = doc.data.get("key").and_then(|v| v.as_str())?.to_string();
            let value_json = doc.data.get("value_json").and_then(|v| v.as_str())?;
            let value = serde_json::from_str(value_json).ok()?;
            Some(Fact { key, value })
        }).collect();
        Ok(facts)
    } else {
        Err(anyhow::anyhow!("Expected query result, got {:?}", result))
    }
}

pub async fn delete_fact(db: &Aurora, key: &str) -> Result<()> {
    let aql = format!(r#"
        mutation {{
            deleteFrom(
                collection: "facts",
                where: {{ key: {{ eq: "{}" }} }}
            ) {{ _sid }}
        }}
    "#, aql_escape(key));
    db.execute(aql).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;
    use crate::memory::schema::init_schema;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_upsert_and_fetch_facts() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        upsert_fact(&db, "user_name", &serde_json::json!("Alice")).await.unwrap();
        upsert_fact(&db, "user_name", &serde_json::json!("Alice B.")).await.unwrap(); // overwrite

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

        upsert_fact(&db, "city", &serde_json::json!("Lagos")).await.unwrap();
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
