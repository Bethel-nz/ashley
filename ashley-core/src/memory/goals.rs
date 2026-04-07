use anyhow::Result;
use aurora_db::Aurora;
use serde::{Deserialize, Serialize};

use super::aql_escape;

#[derive(Serialize, Deserialize, Debug)]
pub struct GoalRecord {
    pub id: String,
    pub title: String,
    pub status: String,
    pub progress_note: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

pub async fn create_goal(db: &Aurora, title: &str) -> Result<String> {
    let now = chrono::Utc::now().to_rfc3339();
    let aql = format!(
        r#"
        mutation {{
            insertInto(collection: "goals", data: {{
                title:         "{}",
                status:        "active",
                progress_note: null,
                created_at:    "{}",
                updated_at:    "{}"
            }}) {{ _sid }}
        }}
    "#,
        aql_escape(title),
        now,
        now
    );

    let res = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = res {
        if let Some(doc) = m.returned_documents.first() {
            return Ok(doc._sid.clone());
        }
    }
    Err(anyhow::anyhow!("Failed to get ID of new goal"))
}

pub async fn update_goal_progress(
    db: &Aurora,
    id: &str,
    status: &str,
    note: Option<&str>,
) -> Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    let note_val = match note {
        Some(s) => format!(r#""{}""#, aql_escape(s)),
        None => "null".to_string(),
    };

    let aql = format!(
        r#"
        mutation {{
            update(
                collection: "goals",
                data: {{
                    status:        "{}",
                    progress_note: {},
                    updated_at:    "{}"
                }},
                where: {{ _sid: {{ eq: "{}" }} }}
            ) {{ id }}
        }}
    "#,
        aql_escape(status),
        note_val,
        now,
        aql_escape(id)
    );

    db.execute(aql).await?;
    Ok(())
}

pub async fn list_goals(db: &Aurora, status: &str) -> Result<Vec<GoalRecord>> {
    let where_clause = if status.is_empty() {
        "".to_string()
    } else {
        format!(r#"where: {{ status: {{ eq: "{}" }} }},"#, aql_escape(status))
    };

    let aql = format!(
        r#"
        query {{
            goals(
                {}
                orderBy: {{ field: "updated_at", direction: DESC }}
            ) {{
                _sid title status progress_note created_at updated_at
            }}
        }}
    "#,
        where_clause
    );

    let res = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = res {
        let mut records = Vec::new();
        for doc in q.documents {
            let d = &doc.data;
            records.push(GoalRecord {
                id: doc._sid.clone(),
                title: d.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                status: d.get("status").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                progress_note: d.get("progress_note").and_then(|v| v.as_str()).map(|s| s.to_string()),
                created_at: d.get("created_at").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                updated_at: d.get("updated_at").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            });
        }
        Ok(records)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}