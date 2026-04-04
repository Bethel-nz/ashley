// ashley-core/src/memory/turns.rs
use anyhow::Result;
use aurora_db::Aurora;
use serde::Deserialize;

#[allow(dead_code)]
#[derive(Deserialize, Debug)]
pub struct Turn {
    pub id: String,
    pub session_id: String,
    pub user_msg: String,
    pub ashley_msg: String,
    pub tools_used: Vec<String>,
}

pub async fn append_turn(
    db: &Aurora,
    session_id: &str,
    user_msg: &str,
    ashley_msg: &str,
    tools_used: &[String],
) -> Result<()> {
    let tools_json = serde_json::to_string(tools_used)?;
    
    // Using AQL mutation for insert
    let aql = format!(r#"
        mutation {{
            insertInto(collection: "conversation_turns", data: {{
                session_id: "{}",
                user_msg:   "{}",
                ashley_msg: "{}",
                tools_used: "{}",
                summarized: false
            }}) {{ id }}
        }}
    "#, 
        session_id.replace('"', r#"\""#),
        user_msg.replace('"', r#"\""#),
        ashley_msg.replace('"', r#"\""#),
        tools_json.replace('"', r#"\""#)
    );

    let result = db.execute(aql).await?;
    
    if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = result {
        if m.affected_count == 1 {
            Ok(())
        } else {
            Err(anyhow::anyhow!("Failed to append turn: affected_count was {}", m.affected_count))
        }
    } else {
        Err(anyhow::anyhow!("Expected mutation result, got {:?}", result))
    }
}

/// Fetches all unsummarized turns.
pub async fn fetch_unsummarized(db: &Aurora) -> Result<Vec<Turn>> {
    let aql = r#"
        query {
            conversation_turns(where: { summarized: { eq: false } }) {
                id
                session_id
                user_msg
                ashley_msg
                tools_used
            }
        }
    "#.to_string();

    let result = db.execute(aql).await?;

    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let turns = q.documents.into_iter().map(|doc| {
            let tools_json = doc.data.get("tools_used").and_then(|v| v.as_str()).unwrap_or("[]");
            let tools: Vec<String> = serde_json::from_str(tools_json).unwrap_or_default();

            Turn {
                id:         doc._sid.clone(),
                session_id: doc.data.get("session_id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                user_msg:   doc.data.get("user_msg").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                ashley_msg: doc.data.get("ashley_msg").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                tools_used: tools,
            }
        }).collect();
        Ok(turns)
    } else {
        Err(anyhow::anyhow!("Expected query result, got {:?}", result))
    }
}

pub async fn mark_summarized(db: &Aurora, ids: &[String]) -> Result<()> {
    for id in ids {
        let aql = format!(r#"
            mutation {{
                update(
                    collection: "conversation_turns",
                    data: {{ summarized: true }},
                    where: {{ _sid: {{ eq: "{id}" }} }}
                ) {{ _sid }}
            }}
        "#);
        let result = db.execute(aql).await?;
        if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = result {
            if m.affected_count == 0 {
                return Err(anyhow::anyhow!("mark_summarized failed: no row found with id {id}"));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;
    use crate::memory::schema::init_schema;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_append_and_fetch_unsummarized() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        append_turn(&db, "sess-1", "hello", "hey there", &[]).await.unwrap();
        append_turn(&db, "sess-1", "what time", "it's late", &[ "clock".to_string() ]).await.unwrap();

        let turns = fetch_unsummarized(&db).await.unwrap();
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].user_msg, "hello");
    }

    #[tokio::test]
    async fn test_mark_summarized() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        append_turn(&db, "sess-1", "msg", "resp", &[]).await.unwrap();
        let turns = fetch_unsummarized(&db).await.unwrap();
        assert!(!turns.is_empty(), "Should have fetched 1 turn");
        let id = turns[0].id.clone();
        assert!(!id.is_empty(), "Fetched ID should not be empty");

        mark_summarized(&db, &[id]).await.unwrap();
        let remaining = fetch_unsummarized(&db).await.unwrap();
        assert!(remaining.is_empty(), "Should have 0 unsummarized turns, found {}", remaining.len());
    }
}
