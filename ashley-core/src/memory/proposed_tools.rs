// ashley-core/src/memory/proposed_tools.rs
//
// Tool proposal storage — Ashley's self-extension mechanism.
//
// Tools proposed by the agent are stored as facts with a `proposed_tool:` prefix.
// They have three statuses:
//   - "dry_run"   : Proposed but not yet approved. Agent sees them but they only simulate.
//   - "live"      : Approved by human. Agent sees them as real tools.
//   - "rejected"  : Explicitly rejected. Hidden from agent.
//
// This is the HITL (Human-In-The-Loop) gate for capability updates.

use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ProposedTool {
    pub name: String,
    pub description: String,
    pub input_schema: serde_json::Value,
    pub implementation_plan: String,
    pub status: String,                     // "dry_run" | "live" | "rejected"
    pub proposed_at: String,                // RFC3339
    pub approved_at: Option<String>,        // RFC3339
    pub proposal_reasoning: Option<String>, // Why Ashley proposed this tool
}

fn fact_key(name: &str) -> String {
    format!("proposed_tool:{}", name)
}

pub async fn propose_tool(
    db: &Aurora,
    name: &str,
    description: &str,
    input_schema: &serde_json::Value,
    implementation_plan: &str,
    proposal_reasoning: Option<&str>,
) -> Result<()> {
    let proposed_at = chrono::Utc::now().to_rfc3339();
    let tool = ProposedTool {
        name: name.to_string(),
        description: description.to_string(),
        input_schema: input_schema.clone(),
        implementation_plan: implementation_plan.to_string(),
        status: "dry_run".to_string(),
        proposed_at,
        approved_at: None,
        proposal_reasoning: proposal_reasoning.map(|s| s.to_string()),
    };

    let value = serde_json::to_value(&tool)?;
    crate::memory::facts::upsert_fact(db, &fact_key(name), &value).await
}

pub async fn list_proposed_tools(
    db: &Aurora,
    status_filter: Option<&str>,
) -> Result<Vec<ProposedTool>> {
    let facts = crate::memory::facts::fetch_all_facts(db).await?;
    let mut tools = Vec::new();

    for fact in facts {
        if !fact.key.starts_with("proposed_tool:") {
            continue;
        }
        if let Ok(tool) = serde_json::from_value::<ProposedTool>(fact.value) {
            if let Some(filter) = status_filter {
                if tool.status == filter {
                    tools.push(tool);
                }
            } else {
                tools.push(tool);
            }
        }
    }

    Ok(tools)
}

pub async fn approve_tool(db: &Aurora, name: &str) -> Result<bool> {
    let key = fact_key(name);
    let fact = crate::memory::facts::fetch_fact(db, &key).await?;

    match fact {
        Some(json_str) => {
            let mut tool: ProposedTool = serde_json::from_str(&json_str)?;
            if tool.status == "live" {
                return Ok(false); // Already approved
            }
            tool.status = "live".to_string();
            tool.approved_at = Some(chrono::Utc::now().to_rfc3339());
            let value = serde_json::to_value(&tool)?;
            crate::memory::facts::upsert_fact(db, &key, &value).await?;
            Ok(true)
        }
        None => Ok(false), // Tool not found
    }
}

pub async fn reject_tool(db: &Aurora, name: &str) -> Result<bool> {
    let key = fact_key(name);
    let fact = crate::memory::facts::fetch_fact(db, &key).await?;

    match fact {
        Some(json_str) => {
            let mut tool: ProposedTool = serde_json::from_str(&json_str)?;
            tool.status = "rejected".to_string();
            let value = serde_json::to_value(&tool)?;
            crate::memory::facts::upsert_fact(db, &key, &value).await?;
            Ok(true)
        }
        None => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::schema::init_schema;
    use aurora_db::Aurora;
    use tempfile::tempdir;

    async fn fresh_db() -> Aurora {
        let dir = Box::leak(Box::new(tempdir().unwrap()));
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();
        db
    }

    #[tokio::test]
    async fn test_propose_and_list() {
        let db = fresh_db().await;
        propose_tool(
            &db,
            "summarize_webpage",
            "Fetch and summarize a webpage",
            &serde_json::json!({"type": "object", "properties": {"url": {"type": "string"}}}),
            "Use reqwest to fetch HTML, then extract text with readability",
            Some("User frequently asks for webpage summaries"),
        )
        .await
        .unwrap();

        let tools = list_proposed_tools(&db, None).await.unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "summarize_webpage");
        assert_eq!(tools[0].status, "dry_run");
    }

    #[tokio::test]
    async fn test_approve_tool() {
        let db = fresh_db().await;
        propose_tool(
            &db,
            "test_tool",
            "A test tool",
            &serde_json::json!({}),
            "Does nothing",
            None,
        )
        .await
        .unwrap();

        let approved = approve_tool(&db, "test_tool").await.unwrap();
        assert!(approved);

        let tools = list_proposed_tools(&db, Some("live")).await.unwrap();
        assert_eq!(tools.len(), 1);
        assert!(tools[0].approved_at.is_some());
    }

    #[tokio::test]
    async fn test_reject_tool() {
        let db = fresh_db().await;
        propose_tool(
            &db,
            "bad_tool",
            "Bad tool",
            &serde_json::json!({}),
            "N/A",
            None,
        )
        .await
        .unwrap();

        reject_tool(&db, "bad_tool").await.unwrap();

        let all = list_proposed_tools(&db, None).await.unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].status, "rejected");

        let dry = list_proposed_tools(&db, Some("dry_run")).await.unwrap();
        assert!(dry.is_empty());
    }
}
