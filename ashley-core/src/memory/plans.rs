// ashley-core/src/memory/plans.rs
use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct StepRecord {
    pub sid: String,
    pub step_id: String,
    pub tool: String,
    pub status: String,
    pub depends_on: Vec<String>, // deserialized at read time
    pub input_json: String,
    pub result_json: Option<String>,
    pub executed_at: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Plan {
    pub id: String,
    pub name: String,
    pub goal: String,
    pub trigger_kind: String,
    pub status: String,
    pub created_at: String,
    pub steps: Vec<StepRecord>,
}

pub struct StepDef {
    pub step_id: String,
    pub tool: String,
    pub input_json: String,
    pub depends_on: Vec<String>,
}

pub async fn create_plan(
    db: &Aurora,
    name: &str,
    goal: &str,
    trigger_kind: &str,
    steps: Vec<StepDef>,
) -> Result<String> {
    let created_at = chrono::Utc::now().to_rfc3339();

    // Insert the plan header
    let created_at_clone = created_at.clone();
    let aql = doc!("
        mutation($name: String, $goal: String, $trigger_kind: String, $created_at: String) {
            insertInto(collection: \"plans\", data: {
                name:         $name,
                goal:         $goal,
                trigger_kind: $trigger_kind,
                status:       \"pending\",
                created_at:   $created_at
            }) { _sid }
        }
    ", {
        "name": name,
        "goal": goal,
        "trigger_kind": trigger_kind,
        "created_at": created_at_clone
    });

    let result = db.execute(aql).await?;
    let plan_id = if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = result {
        m.returned_documents
            .first()
            .map(|d| d._sid.clone())
            .unwrap_or_default()
    } else {
        return Err(anyhow::anyhow!("Unexpected result from plan insert"));
    };

    // Insert all steps
    for step in steps {
        let depends_json = serde_json::to_string(&step.depends_on)?;
        let s_plan_id = plan_id.clone();
        let s_step_id = step.step_id.clone();
        let s_tool = step.tool.clone();
        let s_input_json = step.input_json.clone();
        let s_created_at = created_at.clone();

        let step_aql = doc!("
            mutation($plan_id: String, $step_id: String, $tool: String, $depends_on: String, $input_json: String, $created_at: String) {
                insertInto(collection: \"plan_steps\", data: {
                    plan_id:    $plan_id,
                    step_id:    $step_id,
                    tool:       $tool,
                    status:     \"pending\",
                    depends_on: $depends_on,
                    input_json: $input_json,
                    created_at: $created_at
                }) { _sid }
            }
        ", {
            "plan_id": s_plan_id,
            "step_id": s_step_id,
            "tool": s_tool,
            "depends_on": depends_json,
            "input_json": s_input_json,
            "created_at": s_created_at
        });
        db.execute(step_aql).await?;
    }

    Ok(plan_id)
}

pub async fn get_plan(db: &Aurora, plan_id: &str) -> Result<Option<Plan>> {
    let aql = doc!("
        query($plan_id: String) {
            plans(where: { _sid: { eq: $plan_id } }) {
                _sid name goal trigger_kind status created_at completed_at
                lookup(collection: \"plan_steps\", localField: \"_sid\", foreignField: \"plan_id\") {
                    _sid step_id tool status depends_on input_json result_json executed_at
                }
            }
        }
    ", { "plan_id": plan_id });

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let Some(doc) = q.documents.into_iter().next() else {
            return Ok(None);
        };

        let steps_raw = doc
            .data
            .get("lookup")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let steps: Vec<StepRecord> = steps_raw
            .into_iter()
            .filter_map(|s| {
                // s is aurora_db::Value::Object — call as_object() to get the HashMap,
                // then use .get() on the HashMap (aurora_db::Value has no .get() method).
                let obj = s.as_object()?;
                let sid = obj.get("_sid").and_then(|v| v.as_str())?.to_string();
                let step_id = obj.get("step_id").and_then(|v| v.as_str())?.to_string();
                let tool = obj.get("tool").and_then(|v| v.as_str())?.to_string();
                let status = obj.get("status").and_then(|v| v.as_str())?.to_string();
                let dep_raw = obj
                    .get("depends_on")
                    .and_then(|v| v.as_str())
                    .unwrap_or("[]");
                let input_json = obj.get("input_json").and_then(|v| v.as_str())?.to_string();
                let result_json = obj
                    .get("result_json")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let executed_at = obj
                    .get("executed_at")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());

                Some(StepRecord {
                    sid,
                    step_id,
                    tool,
                    status,
                    depends_on: parse_depends_on(dep_raw),
                    input_json,
                    result_json,
                    executed_at,
                })
            })
            .collect();

        let plan = Plan {
            id: doc._sid.clone(),
            name: doc
                .data
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            goal: doc
                .data
                .get("goal")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            trigger_kind: doc
                .data
                .get("trigger_kind")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            status: doc
                .data
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            created_at: doc
                .data
                .get("created_at")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            steps,
        };
        Ok(Some(plan))
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

pub async fn update_step(
    db: &Aurora,
    plan_id: &str,
    step_id: &str,
    status: &str,
    result_json: Option<&str>,
) -> Result<()> {
    let executed_at = chrono::Utc::now().to_rfc3339();

    let aql = if let Some(r) = result_json {
        doc!("
            mutation($status: String, $executed_at: String, $result_json: String, $plan_id: String, $step_id: String) {
                update(
                    collection: \"plan_steps\",
                    data: { status: $status, executed_at: $executed_at, result_json: $result_json },
                    where: {
                        and: [
                            { plan_id: { eq: $plan_id } },
                            { step_id: { eq: $step_id } }
                        ]
                    }
                ) { _sid }
            }
        ", {
            "status": status,
            "executed_at": executed_at,
            "result_json": r,
            "plan_id": plan_id,
            "step_id": step_id
        })
    } else {
        doc!("
            mutation($status: String, $executed_at: String, $plan_id: String, $step_id: String) {
                update(
                    collection: \"plan_steps\",
                    data: { status: $status, executed_at: $executed_at, result_json: null },
                    where: {
                        and: [
                            { plan_id: { eq: $plan_id } },
                            { step_id: { eq: $step_id } }
                        ]
                    }
                ) { _sid }
            }
        ", {
            "status": status,
            "executed_at": executed_at,
            "plan_id": plan_id,
            "step_id": step_id
        })
    };

    db.execute(aql).await?;
    Ok(())
}

pub async fn complete_plan(db: &Aurora, plan_id: &str, status: &str) -> Result<()> {
    let completed_at = chrono::Utc::now().to_rfc3339();
    let aql = doc!("
        mutation($status: String, $completed_at: String, $plan_id: String) {
            update(
                collection: \"plans\",
                data: { status: $status, completed_at: $completed_at },
                where: { _sid: { eq: $plan_id } }
            ) { _sid }
        }
    ", {
        "status": status,
        "completed_at": completed_at,
        "plan_id": plan_id
    });
    db.execute(aql).await?;
    Ok(())
}

/// Reset a plan's status back to "running" so the executor can resume it.
/// Step statuses must be reset separately via update_step.
pub async fn reset_plan(db: &Aurora, plan_id: &str) -> Result<()> {
    let aql = doc!("
        mutation($plan_id: String) {
            update(
                collection: \"plans\",
                data: { status: \"running\" },
                where: { _sid: { eq: $plan_id } }
            ) { _sid }
        }
    ", { "plan_id": plan_id });
    db.execute(aql).await?;
    Ok(())
}

/// List plans filtered by status. Pass "" to get all plans.
pub async fn list_plans(db: &Aurora, status: &str) -> Result<Vec<Plan>> {
    let aql = if status.is_empty() {
        doc!(
            "
            query {
                plans {
                    _sid name goal trigger_kind status created_at
                }
            }
        "
        )
    } else {
        doc!("
            query($status: String) {
                plans(where: { status: { eq: $status } }) {
                    _sid name goal trigger_kind status created_at
                }
            }
        ", { "status": status })
    };

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let plans = q
            .documents
            .into_iter()
            .map(|doc| Plan {
                id: doc._sid.clone(),
                name: doc
                    .data
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                goal: doc
                    .data
                    .get("goal")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                trigger_kind: doc
                    .data
                    .get("trigger_kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                status: doc
                    .data
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                created_at: doc
                    .data
                    .get("created_at")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                steps: vec![], // not loaded in list view — use get_plan for full detail
            })
            .collect();
        Ok(plans)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

/// Mark a step as "skipped" — treated like "done" for dependency resolution.
pub async fn skip_step(db: &Aurora, plan_id: &str, step_id: &str) -> Result<()> {
    update_step(db, plan_id, step_id, "skipped", None).await
}

/// Merge a JSON patch into a step's stored input_json.
/// Used by the constraint forward mapping to inject upstream results.
pub async fn patch_step_input(
    db: &Aurora,
    plan_id: &str,
    step_id: &str,
    patch_json: &str,
) -> Result<()> {
    // Read current input
    let aql = doc!("
        query($plan_id: String, $step_id: String) {
            plan_steps(where: {
                and: [
                    { plan_id: { eq: $plan_id } },
                    { step_id: { eq: $step_id } }
                ]
            }) {
                input_json
            }
        }
    ", { "plan_id": plan_id, "step_id": step_id });

    let result = db.execute(aql).await?;
    let current_json = if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        q.documents
            .first()
            .and_then(|d| d.data.get("input_json"))
            .and_then(|v| v.as_str())
            .unwrap_or("{}")
            .to_string()
    } else {
        "{}".to_string()
    };

    // Merge patch into current
    let mut base: serde_json::Value =
        serde_json::from_str(&current_json).unwrap_or(serde_json::json!({}));
    let patch: serde_json::Value = serde_json::from_str(patch_json)?;
    if let (serde_json::Value::Object(ref mut b), serde_json::Value::Object(ref ext)) =
        (&mut base, &patch)
    {
        b.extend(ext.clone());
    }
    let merged = serde_json::to_string(&base)?;

    let update_aql = doc!("
        mutation($merged: String, $plan_id: String, $step_id: String) {
            update(
                collection: \"plan_steps\",
                data: { input_json: $merged },
                where: {
                    and: [
                        { plan_id: { eq: $plan_id } },
                        { step_id: { eq: $step_id } }
                    ]
                }
            ) { _sid }
        }
    ", {
        "merged": merged,
        "plan_id": plan_id,
        "step_id": step_id
    });
    db.execute(update_aql).await?;
    Ok(())
}

fn parse_depends_on(raw: &str) -> Vec<String> {
    serde_json::from_str(raw).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::schema::init_schema;
    use aurora_db::Aurora;
    use tempfile::tempdir;

    fn make_steps() -> Vec<StepDef> {
        vec![
            StepDef {
                step_id: "s1".into(),
                tool: "get_date_time".into(),
                input_json: "{}".into(),
                depends_on: vec![],
            },
            StepDef {
                step_id: "s2".into(),
                tool: "notify".into(),
                input_json: r#"{"title":"Morning","body":"Time to start"}"#.into(),
                depends_on: vec!["s1".into()],
            },
        ]
    }

    #[tokio::test]
    async fn test_create_plan_returns_id() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();

        let id = create_plan(
            &db,
            "morning_checkin",
            "Start the day",
            "user_request",
            make_steps(),
        )
        .await
        .unwrap();
        assert!(!id.is_empty());
    }

    #[tokio::test]
    async fn test_get_plan_loads_steps() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();

        let id = create_plan(&db, "p1", "do stuff", "user_request", make_steps())
            .await
            .unwrap();
        let plan = get_plan(&db, &id)
            .await
            .unwrap()
            .expect("plan should exist");

        assert_eq!(plan.steps.len(), 2);
        assert!(plan.steps.iter().any(|s| s.step_id == "s1"));
        assert_eq!(
            plan.steps
                .iter()
                .find(|s| s.step_id == "s2")
                .unwrap()
                .depends_on,
            vec!["s1"]
        );
    }

    #[tokio::test]
    async fn test_update_step_sets_result() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();

        let plan_id = create_plan(&db, "p", "g", "user_request", make_steps())
            .await
            .unwrap();
        update_step(&db, &plan_id, "s1", "done", Some(r#"{"time":"08:00"}"#))
            .await
            .unwrap();

        let plan = get_plan(&db, &plan_id).await.unwrap().unwrap();
        let s1 = plan.steps.iter().find(|s| s.step_id == "s1").unwrap();
        assert_eq!(s1.status, "done");
        assert_eq!(s1.result_json.as_deref(), Some(r#"{"time":"08:00"}"#));
    }

    #[tokio::test]
    async fn test_complete_plan_updates_status() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();

        let id = create_plan(&db, "p", "g", "user_request", make_steps())
            .await
            .unwrap();
        complete_plan(&db, &id, "completed").await.unwrap();

        let plan = get_plan(&db, &id).await.unwrap().unwrap();
        assert_eq!(plan.status, "completed");
    }

    #[tokio::test]
    async fn test_list_plans_filters_by_status() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();

        create_plan(&db, "active", "g", "user_request", make_steps())
            .await
            .unwrap();
        let done_id = create_plan(&db, "done", "g", "user_request", make_steps())
            .await
            .unwrap();
        complete_plan(&db, &done_id, "completed").await.unwrap();

        let running = list_plans(&db, "pending").await.unwrap();
        assert_eq!(running.len(), 1);
        assert_eq!(running[0].name, "active");
    }
}
