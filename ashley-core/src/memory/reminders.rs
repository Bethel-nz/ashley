// ashley-core/src/memory/reminders.rs
use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde::Serialize;

#[derive(Serialize, Debug, Clone)]
pub struct Reminder {
    pub id: String,
    pub title: String,
    pub body: Option<String>,
    pub remind_at: String, // ISO 8601
    pub status: String,    // "pending" | "sent" | "dismissed"
    pub created_at: String,
}

pub async fn create_reminder(
    db: &Aurora,
    title: &str,
    body: Option<&str>,
    remind_at: &str,
) -> Result<String> {
    let created_at = chrono::Utc::now().to_rfc3339();
    // Normalize remind_at to "Z" suffix so lexicographic lte comparison is consistent.
    // "2026-04-06T10:00:00Z" < "2026-04-06T10:00:00+00:00" because 'Z' > '+' in ASCII.
    let remind_at_norm = chrono::DateTime::parse_from_rfc3339(remind_at)
        .map(|dt| {
            dt.with_timezone(&chrono::Utc)
                .format("%Y-%m-%dT%H:%M:%SZ")
                .to_string()
        })
        .unwrap_or_else(|_| remind_at.to_string());

    let body_val = body.unwrap_or_default();
    let body_is_null = body.is_none();

    let aql = if body_is_null {
        doc!("
            mutation($title: String, $remind_at: String, $created_at: String) {
                insertInto(collection: \"reminders\", data: {
                    title:      $title,
                    body:       null,
                    remind_at:  $remind_at,
                    status:     \"pending\",
                    created_at: $created_at
                }) { _sid }
            }
        ", {
            "title": title,
            "remind_at": remind_at_norm,
            "created_at": created_at,
        })
    } else {
        doc!("
            mutation($title: String, $body: String, $remind_at: String, $created_at: String) {
                insertInto(collection: \"reminders\", data: {
                    title:      $title,
                    body:       $body,
                    remind_at:  $remind_at,
                    status:     \"pending\",
                    created_at: $created_at
                }) { _sid }
            }
        ", {
            "title": title,
            "body": body_val,
            "remind_at": remind_at_norm,
            "created_at": created_at,
        })
    };

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = result {
        Ok(m.returned_documents
            .first()
            .map(|d| d._sid.clone())
            .unwrap_or_default())
    } else {
        Err(anyhow::anyhow!("Unexpected result from reminder insert"))
    }
}

pub async fn list_due(db: &Aurora) -> Result<Vec<Reminder>> {
    // Use same Z-suffix format as stored remind_at values for correct lexicographic lte.
    let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
    let aql = doc!("
        query($now: String) {
            reminders(where: {
                and: [
                    { status: { eq: \"pending\" } },
                    { remind_at: { lte: $now } }
                ]
            }) {
                _sid title body remind_at status created_at
            }
        }
    ", { "now": now });

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let reminders = q
            .documents
            .into_iter()
            .filter_map(|doc| {
                Some(Reminder {
                    id: doc._sid.clone(),
                    title: doc.data.get("title")?.as_str()?.to_string(),
                    body: doc
                        .data
                        .get("body")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    remind_at: doc.data.get("remind_at")?.as_str()?.to_string(),
                    status: doc.data.get("status")?.as_str()?.to_string(),
                    created_at: doc.data.get("created_at")?.as_str()?.to_string(),
                })
            })
            .collect();
        Ok(reminders)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

pub async fn mark_sent(db: &Aurora, id: &str) -> Result<()> {
    let aql = doc!("
        mutation($id: String) {
            update(
                collection: \"reminders\",
                data: { status: \"sent\" },
                where: { _sid: { eq: $id } }
            ) { _sid }
        }
    ", { "id": id });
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
    async fn test_create_and_list_due_reminder() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        // remind_at in the past → should be listed as due
        let past = "2000-01-01T00:00:00Z";
        let id = create_reminder(&db, "Take a break", Some("You've been at it 2 hours"), past)
            .await
            .unwrap();
        assert!(!id.is_empty());

        let due = list_due(&db).await.unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].title, "Take a break");
    }

    #[tokio::test]
    async fn test_future_reminder_not_listed_as_due() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        let future = "2099-01-01T00:00:00Z";
        create_reminder(&db, "Far future", None, future)
            .await
            .unwrap();

        let due = list_due(&db).await.unwrap();
        assert!(due.is_empty());
    }

    #[tokio::test]
    async fn test_mark_sent_removes_from_due() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        let id = create_reminder(&db, "Now", None, "2000-01-01T00:00:00Z")
            .await
            .unwrap();
        mark_sent(&db, &id).await.unwrap();

        let due = list_due(&db).await.unwrap();
        assert!(due.is_empty());
    }
}
