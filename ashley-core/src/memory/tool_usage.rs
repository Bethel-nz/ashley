// ashley-core/src/memory/tool_usage.rs
// Dedicated collection for tracking tool execution telemetry.
// Separated from the `facts` collection to keep identity facts lean
// and enable efficient tool-specific queries.

use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ToolUsage {
    pub tool: String,
    pub count: u64,
    pub success_count: u64,
    #[serde(default)]
    pub failure_count: u64,
    #[serde(default)]
    pub errors: Vec<ToolFailure>,
    pub last_intents: Vec<String>,
    pub last_used: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ToolFailure {
    pub error_hash: String,
    pub message: String,
    pub count: u64,
    pub first_seen: String,
    pub last_seen: String,
}

pub async fn record_tool_usage(
    db: &Aurora,
    tool: &str,
    intent: &str,
    success: bool,
    error_message: Option<&str>,
) -> Result<ToolUsage> {
    // Fetch existing record, if any
    let existing = get_tool_usage(db, tool).await?;
    let now = chrono::Utc::now().to_rfc3339();

    let updated = match existing {
        Some(mut u) => {
            u.count += 1;
            if success {
                u.success_count += 1;
            } else {
                u.failure_count += 1;
                record_failure(&mut u.errors, error_message, &now);
            }
            u.last_intents.insert(0, intent.to_string());
            u.last_intents.truncate(5);
            u.last_used = now;
            u
        }
        None => ToolUsage {
            tool: tool.to_string(),
            count: 1,
            success_count: if success { 1 } else { 0 },
            failure_count: if success { 0 } else { 1 },
            errors: initial_failures(error_message, &now),
            last_intents: vec![intent.to_string()],
            last_used: now,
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

fn initial_failures(error_message: Option<&str>, now: &str) -> Vec<ToolFailure> {
    let Some(message) = normalize_error(error_message) else {
        return Vec::new();
    };

    vec![ToolFailure {
        error_hash: error_hash(&message),
        message,
        count: 1,
        first_seen: now.to_string(),
        last_seen: now.to_string(),
    }]
}

fn record_failure(errors: &mut Vec<ToolFailure>, error_message: Option<&str>, now: &str) {
    let Some(message) = normalize_error(error_message) else {
        return;
    };
    let hash = error_hash(&message);

    if let Some(existing) = errors.iter_mut().find(|e| e.error_hash == hash) {
        existing.count += 1;
        existing.last_seen = now.to_string();
        return;
    }

    errors.insert(
        0,
        ToolFailure {
            error_hash: hash,
            message,
            count: 1,
            first_seen: now.to_string(),
            last_seen: now.to_string(),
        },
    );
    errors.truncate(20);
}

fn normalize_error(error_message: Option<&str>) -> Option<String> {
    let message = error_message?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if message.is_empty() {
        None
    } else {
        Some(message.chars().take(500).collect())
    }
}

fn error_hash(message: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(message.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn normalize_usage(mut usage: ToolUsage) -> ToolUsage {
    if usage.failure_count == 0 && usage.count > usage.success_count {
        usage.failure_count = usage.count - usage.success_count;
    }
    usage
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
            serde_json::from_str(value_json).ok().map(normalize_usage)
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
                serde_json::from_str(value_json).ok().map(normalize_usage)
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
        let u1 = record_tool_usage(&db, "csv_reader", "parse a CSV file", true, None)
            .await
            .unwrap();
        assert_eq!(u1.count, 1);
        assert_eq!(u1.success_count, 1);
        assert_eq!(u1.failure_count, 0);
        assert!(u1.errors.is_empty());
        assert_eq!(u1.last_intents, vec!["parse a CSV file"]);

        // Second record (failure)
        let u2 = record_tool_usage(
            &db,
            "csv_reader",
            "read malformed CSV",
            false,
            Some("missing header: name"),
        )
        .await
        .unwrap();
        assert_eq!(u2.count, 2);
        assert_eq!(u2.success_count, 1);
        assert_eq!(u2.failure_count, 1);
        assert_eq!(u2.errors.len(), 1);
        assert_eq!(u2.errors[0].message, "missing header: name");
        assert_eq!(u2.errors[0].count, 1);
        assert_eq!(u2.last_intents.len(), 2);
        assert_eq!(u2.last_intents[0], "read malformed CSV");

        let u3 = record_tool_usage(
            &db,
            "csv_reader",
            "read another malformed CSV",
            false,
            Some("missing header: name"),
        )
        .await
        .unwrap();
        assert_eq!(u3.count, 3);
        assert_eq!(u3.failure_count, 2);
        assert_eq!(u3.errors.len(), 1);
        assert_eq!(u3.errors[0].count, 2);

        // Get directly
        let fetched = get_tool_usage(&db, "csv_reader").await.unwrap().unwrap();
        assert_eq!(fetched.count, 3);
        assert_eq!(fetched.failure_count, 2);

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
