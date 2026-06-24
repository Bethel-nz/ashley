use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Intention {
    pub id: String,
    pub description: String,
    pub desire: String,
    pub status: String,
    pub created_at: String,
}

pub async fn create_intention(db: &Aurora, intention: &Intention) -> Result<()> {
    let id: &str = &intention.id;
    let description: &str = &intention.description;
    let desire: &str = &intention.desire;
    let status: &str = &intention.status;
    let created_at: &str = &intention.created_at;
    let aql = doc!("
        mutation($id: String, $description: String, $desire: String, $status: String, $created_at: String) {
            upsert(
                collection: \"active_intentions\",
                where: { id: { eq: $id } },
                data: { id: $id, description: $description, desire: $desire, status: $status, created_at: $created_at }
            ) { id }
        }
    ", {
        "id": id,
        "description": description,
        "desire": desire,
        "status": status,
        "created_at": created_at,
    });
    db.execute(aql).await?;
    Ok(())
}

pub async fn list_intentions(db: &Aurora, status_filter: &Option<String>) -> Result<Vec<Intention>> {
    let aql = match status_filter {
        Some(s) => doc!("
            query($status: String) {
                active_intentions(
                    where: { status: { eq: $status } },
                    orderBy: { field: \"created_at\", direction: DESC }
                ) {
                    _sid id description desire status created_at
                }
            }
        ", { "status": s.as_str() }),
        None => doc!("query {
            active_intentions(
                orderBy: { field: \"created_at\", direction: DESC }
            ) {
                _sid id description desire status created_at
            }
        }", {}),
    };

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let items = q.documents.into_iter().filter_map(|doc| {
            Some(Intention {
                id: doc.data.get("id")?.as_str()?.to_string(),
                description: doc.data.get("description")?.as_str()?.to_string(),
                desire: doc.data.get("desire")?.as_str()?.to_string(),
                status: doc.data.get("status")?.as_str()?.to_string(),
                created_at: doc.data.get("created_at")?.as_str()?.to_string(),
            })
        }).collect();
        Ok(items)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

pub async fn update_intention_status(db: &Aurora, id: &str, new_status: &str) -> Result<()> {
    let aql = doc!("
        mutation($status: String, $id: String) {
            update(
                collection: \"active_intentions\",
                data: { status: $status },
                where: { _sid: { eq: $id } }
            ) { _sid }
        }
    ", { "status": new_status, "id": id });
    db.execute(aql).await?;
    Ok(())
}

pub async fn delete_intention(db: &Aurora, id: &str) -> Result<()> {
    let aql = doc!("
        mutation($id: String) {
            deleteFrom(
                collection: \"active_intentions\",
                where: { id: { eq: $id } }
            ) { id }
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

    async fn fresh_db() -> Aurora {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
        init_schema(&db).await.unwrap();
        db
    }

    #[tokio::test]
    async fn test_create_and_list() {
        let db = fresh_db().await;
        let intention = Intention {
            id: "int_1".into(),
            description: "Deploy the latest build".into(),
            desire: "risk_mitigation".into(),
            status: "active".into(),
            created_at: chrono::Utc::now().to_rfc3339(),
        };
        create_intention(&db, &intention).await.unwrap();
        let all = list_intentions(&db, &None).await.unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].description, "Deploy the latest build");
    }

    #[tokio::test]
    async fn test_filter_by_status() {
        let db = fresh_db().await;
        let i1 = Intention {
            id: "int_1".into(), description: "Task A".into(), desire: "speed".into(),
            status: "active".into(), created_at: String::new(),
        };
        let i2 = Intention {
            id: "int_2".into(), description: "Task B".into(), desire: "thoroughness".into(),
            status: "completed".into(), created_at: String::new(),
        };
        create_intention(&db, &i1).await.unwrap();
        create_intention(&db, &i2).await.unwrap();
        let active = list_intentions(&db, &Some("active".into())).await.unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, "int_1");
    }

    #[tokio::test]
    async fn test_update_status() {
        let db = fresh_db().await;
        let intention = Intention {
            id: "int_1".into(), description: "Investigate bug".into(), desire: "thoroughness".into(),
            status: "active".into(), created_at: String::new(),
        };
        create_intention(&db, &intention).await.unwrap();
        update_intention_status(&db, "int_1", "completed").await.unwrap();
        let all = list_intentions(&db, &None).await.unwrap();
        assert_eq!(all[0].status, "completed");
    }

    #[tokio::test]
    async fn test_delete() {
        let db = fresh_db().await;
        let intention = Intention {
            id: "int_1".into(), description: "Temp".into(), desire: "speed".into(),
            status: "active".into(), created_at: String::new(),
        };
        create_intention(&db, &intention).await.unwrap();
        delete_intention(&db, "int_1").await.unwrap();
        let all = list_intentions(&db, &None).await.unwrap();
        assert_eq!(all.len(), 0);
    }
}
