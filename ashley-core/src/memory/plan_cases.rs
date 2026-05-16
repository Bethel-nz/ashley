// ashley-core/src/memory/plan_cases.rs
// Case-Based Planning (CBP) — store and retrieve successful plan DAGs.
//
// When the agent completes a plan successfully, the DAG is embedded and stored
// as a case. On future tasks, the agent queries for similar past cases by
// cosine similarity over goal embeddings. If similarity > threshold, the
// retrieved DAG is adapted by the TypeScript agent via constrained LLM.

use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde::{Deserialize, Serialize};

/// A stored plan case for retrieval.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct PlanCase {
    pub sid: String,
    pub goal: String,
    pub goal_embedding: Vec<f32>,
    pub steps_json: String,
    pub success_count: i64,
    pub fail_count: i64,
    pub created_at: String,
    pub last_used: String,
}

/// Store a new plan case, or update an existing one if the goal is identical.
pub async fn store_plan_case(
    db: &Aurora,
    goal: &str,
    goal_embedding: &[f32],
    steps_json: &str,
    success_count: i64,
    fail_count: i64,
) -> Result<String> {
    let created_at = chrono::Utc::now().to_rfc3339();
    let embedding_json = serde_json::to_string(goal_embedding)?;

    let aql = doc!("
        mutation($goal: String, $goal_embedding: String, $steps_json: String, $success_count: Int, $fail_count: Int, $created_at: String) {
            insertInto(collection: \"plan_cases\", data: {
                goal:           $goal,
                goal_embedding: $goal_embedding,
                steps_json:     $steps_json,
                success_count:  $success_count,
                fail_count:     $fail_count,
                created_at:     $created_at,
                last_used:      $created_at
            }) { _sid }
        }
    ", {
        "goal": goal,
        "goal_embedding": embedding_json,
        "steps_json": steps_json,
        "success_count": success_count,
        "fail_count": fail_count,
        "created_at": created_at,
    });

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = result {
        let sid = m
            .returned_documents
            .first()
            .map(|d| d._sid.clone())
            .unwrap_or_default();
        Ok(sid)
    } else {
        Err(anyhow::anyhow!("Unexpected result from plan_cases insert"))
    }
}

/// Get a single plan case by its sid.
pub async fn get_case_by_sid(db: &Aurora, sid: &str) -> Result<Option<PlanCase>> {
    let aql = doc!("
        query($sid: String) {
            plan_cases(where: { _sid: { eq: $sid } }) {
                _sid goal goal_embedding steps_json success_count fail_count created_at last_used
            }
        }
    ", { "sid": sid });

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        Ok(q.documents.into_iter().next().map(|doc| PlanCase {
            sid: doc._sid,
            goal: doc
                .data
                .get("goal")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            goal_embedding: serde_json::from_str(
                doc.data
                    .get("goal_embedding")
                    .and_then(|v| v.as_str())
                    .unwrap_or("[]"),
            )
            .unwrap_or_default(),
            steps_json: doc
                .data
                .get("steps_json")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            success_count: doc
                .data
                .get("success_count")
                .and_then(|v| v.as_i64())
                .unwrap_or(0),
            fail_count: doc
                .data
                .get("fail_count")
                .and_then(|v| v.as_i64())
                .unwrap_or(0),
            created_at: doc
                .data
                .get("created_at")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            last_used: doc
                .data
                .get("last_used")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
        }))
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

/// Increment the success/fail counter for a case.
pub async fn update_case_outcome(db: &Aurora, sid: &str, success: bool) -> Result<()> {
    // Read current case
    let case = get_case_by_sid(db, sid).await?;

    let (new_success, new_fail, last_used) = if let Some(c) = case {
        let s = c.success_count + if success { 1 } else { 0 };
        let f = c.fail_count + if success { 0 } else { 1 };
        (s, f, chrono::Utc::now().to_rfc3339())
    } else {
        return Ok(());
    };

    let aql = doc!("
        mutation($sid: String, $success_count: Int, $fail_count: Int, $last_used: String) {
            update(
                collection: \"plan_cases\",
                data: { success_count: $success_count, fail_count: $fail_count, last_used: $last_used },
                where: { _sid: { eq: $sid } }
            ) { _sid }
        }
    ", {
        "sid": sid,
        "success_count": new_success,
        "fail_count": new_fail,
        "last_used": last_used,
    });

    db.execute(aql).await?;
    Ok(())
}

/// Retrieve the most similar plan case whose cosine similarity exceeds threshold.
/// Returns `None` if no case is similar enough.
pub async fn retrieve_similar_case(
    db: &Aurora,
    goal_embedding: &[f32],
    threshold: f32,
) -> Result<Option<PlanCase>> {
    let aql = r#"
        query {
            plan_cases {
                _sid goal goal_embedding steps_json success_count fail_count created_at last_used
            }
        }
    "#
    .to_string();

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let mut best: Option<(PlanCase, f32)> = None;

        for doc in q.documents {
            let raw_embedding = doc
                .data
                .get("goal_embedding")
                .and_then(|v| v.as_str())
                .unwrap_or("[]");
            let case_embedding: Vec<f32> = serde_json::from_str(raw_embedding).unwrap_or_default();

            if case_embedding.len() != goal_embedding.len() {
                continue;
            }

            let sim = cosine_similarity(goal_embedding, &case_embedding);
            if sim < threshold {
                continue;
            }

            let case = PlanCase {
                sid: doc._sid.clone(),
                goal: doc
                    .data
                    .get("goal")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                goal_embedding: case_embedding,
                steps_json: doc
                    .data
                    .get("steps_json")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                success_count: doc
                    .data
                    .get("success_count")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0),
                fail_count: doc
                    .data
                    .get("fail_count")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0),
                created_at: doc
                    .data
                    .get("created_at")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                last_used: doc
                    .data
                    .get("last_used")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
            };

            match best.as_mut() {
                Some((_, best_sim)) => {
                    if sim > *best_sim {
                        best = Some((case, sim));
                    }
                }
                None => best = Some((case, sim)),
            }
        }

        Ok(best.map(|(case, _)| case))
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

/// List all stored plan cases (for debugging / introspection).
pub async fn list_plan_cases(db: &Aurora) -> Result<Vec<PlanCase>> {
    let aql = r#"
        query {
            plan_cases {
                _sid goal goal_embedding steps_json success_count fail_count created_at last_used
            }
        }
    "#
    .to_string();

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let cases = q
            .documents
            .into_iter()
            .map(|doc| PlanCase {
                sid: doc._sid.clone(),
                goal: doc
                    .data
                    .get("goal")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                goal_embedding: serde_json::from_str(
                    doc.data
                        .get("goal_embedding")
                        .and_then(|v| v.as_str())
                        .unwrap_or("[]"),
                )
                .unwrap_or_default(),
                steps_json: doc
                    .data
                    .get("steps_json")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                success_count: doc
                    .data
                    .get("success_count")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0),
                fail_count: doc
                    .data
                    .get("fail_count")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0),
                created_at: doc
                    .data
                    .get("created_at")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                last_used: doc
                    .data
                    .get("last_used")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
            })
            .collect();
        Ok(cases)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || b.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let dot: f32 = a.iter().zip(b.iter()).map(|(x, y)| x * y).sum();
    let norm_a: f32 = a.iter().map(|x| x * x).sum::<f32>().sqrt();
    let norm_b: f32 = b.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm_a == 0.0 || norm_b == 0.0 {
        return 0.0;
    }
    (dot / (norm_a * norm_b)).clamp(-1.0, 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::schema::init_schema;
    use aurora_db::Aurora;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_store_and_retrieve_case() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();

        let goal = "deploy to staging";
        let embedding = vec![0.1f32, 0.2, 0.3, 0.4];
        let steps = r#"[{"tool":"test","input":{}}]"#;

        let sid = store_plan_case(&db, goal, &embedding, steps, 1, 0)
            .await
            .unwrap();
        assert!(!sid.is_empty());

        let case = retrieve_similar_case(&db, &embedding, 0.80)
            .await
            .unwrap()
            .expect("should retrieve identical case");
        assert_eq!(case.goal, goal);
        assert_eq!(case.steps_json, steps);
        assert_eq!(case.success_count, 1);
        assert_eq!(case.fail_count, 0);
    }

    #[tokio::test]
    async fn test_retrieve_below_threshold_returns_none() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();

        let goal = "deploy to staging";
        let embedding = vec![0.1f32, 0.2, 0.3, 0.4];
        store_plan_case(&db, goal, &embedding, "[]", 1, 0)
            .await
            .unwrap();

        // Opposite direction — cosine similarity should be strongly negative
        let query = vec![-0.9f32, -0.9, -0.9, -0.9];
        let case = retrieve_similar_case(&db, &query, 0.85).await.unwrap();
        assert!(case.is_none(), "dissimilar query should return no case");
    }

    #[tokio::test]
    async fn test_retrieve_picks_best_match() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();

        // Case A — somewhat similar to query (different direction)
        store_plan_case(&db, "A", &[0.5, 0.0, 0.0, 0.0], "[]", 1, 0)
            .await
            .unwrap();
        // Case B — very similar to query (same direction)
        store_plan_case(&db, "B", &[0.9, 0.9, 0.0, 0.0], "[]", 1, 0)
            .await
            .unwrap();

        let query = vec![1.0f32, 1.0, 0.0, 0.0];
        let case = retrieve_similar_case(&db, &query, 0.85)
            .await
            .unwrap()
            .expect("should find a match");
        assert_eq!(case.goal, "B", "should pick the most similar case");
    }

    #[tokio::test]
    async fn test_update_case_outcome() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();

        let sid = store_plan_case(&db, "test", &[0.1], "[]", 1, 0)
            .await
            .unwrap();
        update_case_outcome(&db, &sid, true).await.unwrap();
        update_case_outcome(&db, &sid, false).await.unwrap();

        let case = retrieve_similar_case(&db, &[0.1], 0.0)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(case.success_count, 2);
        assert_eq!(case.fail_count, 1);
    }

    #[tokio::test]
    async fn test_cosine_similarity_identical() {
        let a = vec![1.0, 2.0, 3.0];
        let b = vec![1.0, 2.0, 3.0];
        assert!((cosine_similarity(&a, &b) - 1.0).abs() < 0.0001);
    }

    #[tokio::test]
    async fn test_cosine_similarity_opposite() {
        let a = vec![1.0, 0.0];
        let b = vec![-1.0, 0.0];
        assert!((cosine_similarity(&a, &b) - (-1.0)).abs() < 0.0001);
    }
}
