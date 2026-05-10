use anyhow::Result;
use aurora_db::Aurora;
use serde::{Deserialize, Serialize};

use super::commitments::list_commitments;
use super::goals::list_goals;

#[derive(Serialize, Deserialize, Debug)]
pub struct AgendaItem {
    pub item_type: String, // "reminder" | "commitment" | "goal"
    pub id: String,
    pub title: String,
    pub date: Option<String>,     // remind_at, deadline, or updated_at
    pub metadata: Option<String>, // body, logic, or progress_note
}

pub async fn get_agenda(db: &Aurora) -> Result<Vec<AgendaItem>> {
    let mut items = Vec::new();

    // 1. Reminders (pending)
    // We already have list_due which only returns reminders strictly *before* now.
    // Wait, an agenda should show upcoming things too!
    // Let's do a custom query for pending reminders (all of them, ordered by remind_at).
    let aql_reminders = r#"
        query {
            reminders(
                where: { status: { eq: "pending" } },
                orderBy: { field: "remind_at", direction: ASC }
            ) {
                _sid title body remind_at
            }
        }
    "#;
    if let Ok(aurora_db::parser::executor::ExecutionResult::Query(q)) =
        db.execute(aql_reminders.to_string()).await
    {
        for doc in q.documents {
            let d = &doc.data;
            items.push(AgendaItem {
                item_type: "reminder".into(),
                id: doc._sid.clone(),
                title: d
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                date: d
                    .get("remind_at")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                metadata: d
                    .get("body")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
            });
        }
    }

    // 2. Commitments (pending)
    if let Ok(commitments) = list_commitments(db, "pending").await {
        for c in commitments {
            items.push(AgendaItem {
                item_type: "commitment".into(),
                id: c.id,
                title: c.action,
                date: c.deadline,
                metadata: Some(c.logic),
            });
        }
    }

    // Sort reminders and commitments by date (nulls last)
    items.sort_by(|a, b| match (&a.date, &b.date) {
        (Some(da), Some(db)) => da.cmp(db),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });

    // 3. Goals (active) - Append to the end since they are ongoing
    if let Ok(goals) = list_goals(db, "active").await {
        for g in goals {
            items.push(AgendaItem {
                item_type: "goal".into(),
                id: g.id,
                title: g.title,
                date: Some(g.updated_at),
                metadata: g.progress_note,
            });
        }
    }

    Ok(items)
}
