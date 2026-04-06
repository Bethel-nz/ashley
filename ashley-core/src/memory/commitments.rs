// ashley-core/src/memory/commitments.rs
use anyhow::Result;
use aurora_db::Aurora;
use serde::{Deserialize, Serialize};

use super::aql_escape;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Commitment {
    pub id:         String,
    pub action:     String,
    pub logic:      String,
    pub deadline:   Option<String>,
    pub status:     String, // "pending" | "completed" | "dismissed"
    pub created_at: String,
}

pub async fn create_commitment(
    db: &Aurora,
    action: &str,
    logic: &str,
    deadline: Option<&str>,
) -> Result<String> {
    let created_at = chrono::Utc::now().to_rfc3339();
    let deadline_val = match deadline {
        Some(d) => format!(r#""{}""#, aql_escape(d)),
        None    => "null".to_string(),
    };

    let aql = format!(r#"
        mutation {{
            insertInto(collection: "commitments", data: {{
                action:     "{}",
                logic:      "{}",
                deadline:   {},
                status:     "pending",
                created_at: "{}"
            }}) {{ id }}
        }}
    "#,
        aql_escape(action),
        aql_escape(logic),
        deadline_val,
        aql_escape(&created_at),
    );

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = result {
        Ok(m.returned_documents
            .first()
            .and_then(|d| d.data.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string())
    } else {
        Err(anyhow::anyhow!("Unexpected result from commitment insert"))
    }
}

pub async fn list_commitments(db: &Aurora, status: &str) -> Result<Vec<Commitment>> {
    let aql = format!(r#"
        query {{
            commitments(where: {{ status: {{ eq: "{}" }} }}) {{
                _sid action logic deadline status created_at
            }}
        }}
    "#, aql_escape(status));

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let items = q.documents.into_iter().filter_map(|doc| {
            Some(Commitment {
                id:         doc._sid.clone(),
                action:     doc.data.get("action")?.as_str()?.to_string(),
                logic:      doc.data.get("logic")?.as_str()?.to_string(),
                deadline:   doc.data.get("deadline").and_then(|v| v.as_str()).map(|s| s.to_string()),
                status:     doc.data.get("status")?.as_str()?.to_string(),
                created_at: doc.data.get("created_at")?.as_str()?.to_string(),
            })
        }).collect();
        Ok(items)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

pub async fn update_commitment_status(db: &Aurora, id: &str, status: &str) -> Result<()> {
    let aql = format!(r#"
        mutation {{
            update(
                collection: "commitments",
                data: {{ status: "{}" }},
                where: {{ _sid: {{ eq: "{}" }} }}
            ) {{ id }}
        }}
    "#, aql_escape(status), aql_escape(id));
    db.execute(aql).await?;
    Ok(())
}
