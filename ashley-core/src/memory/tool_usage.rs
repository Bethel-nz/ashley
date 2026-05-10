// ashley-core/src/memory/tool_usage.rs
// Dedicated collection for tracking tool execution telemetry.
// Separated from the `facts` collection to keep identity facts lean
// and enable efficient tool-specific queries.

use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ToolUsage {
    pub tool: String,
    pub count: u64,
    pub success_count: u64,
    pub last_intents: Vec<String>,
    pub last_used: String,
}

pub async fn record_tool_usage(
    db: &Aurora,
    tool: &str,
    intent: &str,
    success: bool,
) -> Result<ToolUsage> {
    // Fetch existing record, if any
    let existing = get_tool_usage(db, tool).await?;

    let updated = match existing {
        Some(mut u) => {
            u.count += 1;
            if success {
                u.success_count += 1;
            }
            u.last_intents.insert(0, intent.to_string());
            u.last_intents.truncate(5);
            u.last_used = chrono::Utc::now().to_rfc3339();
            u
        }
        None => ToolUsage {
            tool: tool.to_string(),
            count: 1,
            success_count: if success { 1 } else { 0 },
            last_intents: vec![intent.to_string()],
            last_used: chrono::Utc::now().to_rfc3339(),
        },
    };

    let value_json = serde_json::to_string(&updated)?;

    let aql = doc!("
        mutation($tool: String, $value_json: String) {
            upsert(
                collection: \"tool_usage\",
                where: { tool: { eq: $tool } },
                data: { tool: $tool, value_json: $value_json }
            ) { id }
        }
    ", {
        "tool": tool,
        "value_json": value_json
    });

    db.execute(aql).await?;
    Ok(updated)
}

pub async fn get_tool_usage(db: &Aurora, tool: &str) -> Result<Option<ToolUsage>> {
    let aql = doc!("
        query($tool: String) {
            tool_usage(where: { tool: { eq: $tool } }) {
                value_json
            }
        }
    ", { "tool": tool });

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let usage = q.documents.into_iter().next().and_then(|doc| {
            let value_json = doc.data.get("value_json")?.as_str()?;
            serde_json::from_str(value_json).ok()
        });
        Ok(usage)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

pub async fn list_tool_usage(db: &Aurora) -> Result<Vec<ToolUsage>> {
    let aql = doc!(
        "
        query {
            tool_usage {
                value_json
            }
        }
    "
    );

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let usages = q
            .documents
            .into_iter()
            .filter_map(|doc| {
                let value_json = doc.data.get("value_json")?.as_str()?;
                serde_json::from_str(value_json).ok()
            })
            .collect();
        Ok(usages)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::schema::init_schema;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_record_and_get_tool_usage() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        // First record
        let u1 = record_tool_usage(&db, "csv_reader", "parse a CSV file", true)
            .await
            .unwrap();
        assert_eq!(u1.count, 1);
        assert_eq!(u1.success_count, 1);
        assert_eq!(u1.last_intents, vec!["parse a CSV file"]);

        // Second record (failure)
        let u2 = record_tool_usage(&db, "csv_reader", "read malformed CSV", false)
            .await
            .unwrap();
        assert_eq!(u2.count, 2);
        assert_eq!(u2.success_count, 1);
        assert_eq!(u2.last_intents.len(), 2);
        assert_eq!(u2.last_intents[0], "read malformed CSV");

        // Get directly
        let fetched = get_tool_usage(&db, "csv_reader").await.unwrap().unwrap();
        assert_eq!(fetched.count, 2);

        // List all
        let all = list_tool_usage(&db).await.unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].tool, "csv_reader");
    }

    #[tokio::test]
    async fn test_get_missing_tool_returns_none() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        let result = get_tool_usage(&db, "nonexistent").await.unwrap();
        assert!(result.is_none());
    }
}
