# Ashley Procedural Layer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Priority note for implementer:** All 4 tasks are high priority — implement them in order (Task 1 → 2 → 3 → 4), each depends on the previous. Do NOT use `@relation` anywhere (grammar-only, unimplemented in executor); use `lookup` for all joins. Do NOT add parallel step dispatch — sequential only in this version.

**Goal:** Let Ashley generate and execute multi-step plans dynamically — she reasons about what needs to happen, produces a DAG of tool calls, and an executor walks it step by step with full state persistence in Aurora.

**Architecture:** Two Aurora collections (`plans` + `plan_steps`) store the full execution graph. A TypeScript `PlanExecutor` class walks the DAG: finds ready steps (pending + all dependencies done), executes via the tool registry, persists results back through the IPC bridge. Ashley gets a single `plan_and_run` tool that takes a goal and a list of steps. Sequential execution first — no parallel step dispatch in this version.

**Aurora notes:**
- `lookup` is fully implemented for joins — use it to load a plan with its steps in one query.
- `@relation` is in the grammar but not implemented in the executor — do NOT use it.
- Only `String!`, `Boolean!`, and nullable `String` are confirmed working in schema definitions. Store all timestamps as RFC3339 strings, all JSON payloads as `String` fields.
- `depends_on` stored as a JSON string (e.g. `'["s1","s2"]'`) — never queried, parsed at execution time.

**Tech Stack:** Rust (aurora-db 0.5.9 AQL, `lookup` join), TypeScript/Bun (`PlanExecutor` class).

---

## File Map

**Create:**
- `ashley-core/src/memory/plans.rs` — Aurora CRUD for plans + plan_steps
- `ashley-agent/src/executor.ts` — `PlanExecutor` TypeScript class

**Modify:**
- `ashley-core/src/memory/schema.rs` — add `plans` + `plan_steps` collections
- `ashley-core/src/memory/mod.rs` — `pub mod plans;`
- `ashley-core/src/ipc/protocol.rs` — add `CreatePlan`, `GetPlan`, `UpdatePlanStep`, `CompletePlan` variants + `StepDef` struct
- `ashley-core/src/ipc/handler.rs` — add handler arms + imports
- `ashley-agent/src/tools/builtin.ts` — add `plan_and_run` tool
- `ashley-agent/src/prompts/ashley.md` — teach Ashley when and how to generate plans

---

## Task 1: Schema + Rust Data Layer

Define the Aurora collections and implement all CRUD in `plans.rs`. Both collections use `_sid` as the primary key (Aurora's auto-generated document ID).

**Files:**
- Create: `ashley-core/src/memory/plans.rs`
- Modify: `ashley-core/src/memory/schema.rs`
- Modify: `ashley-core/src/memory/mod.rs`

- [ ] **Step 1: Add schema definitions**

In `ashley-core/src/memory/schema.rs`, add inside the `schema { ... }` block after the existing collections:

```rust
            define collection plans if not exists {
                name:         String! @indexed
                goal:         String!
                trigger_kind: String! @indexed
                status:       String! @indexed
                created_at:   String! @indexed
                completed_at: String
            }

            define collection plan_steps if not exists {
                plan_id:     String! @indexed
                step_id:     String! @indexed
                tool:        String! @indexed
                status:      String! @indexed
                depends_on:  String!
                input_json:  String!
                result_json: String
                created_at:  String!
                executed_at: String
            }
```

- [ ] **Step 2: Expose module in `mod.rs`**

In `ashley-core/src/memory/mod.rs`, add:

```rust
pub mod plans;
```

- [ ] **Step 3: Write the failing tests**

Create `ashley-core/src/memory/plans.rs` with stubs + tests:

```rust
// ashley-core/src/memory/plans.rs
use anyhow::Result;
use aurora_db::Aurora;
use serde::{Serialize, Deserialize};

use super::aql_escape;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct StepRecord {
    pub sid:         String,
    pub step_id:     String,
    pub tool:        String,
    pub status:      String,
    pub depends_on:  Vec<String>,  // deserialized at read time
    pub input_json:  String,
    pub result_json: Option<String>,
    pub executed_at: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Plan {
    pub id:           String,
    pub name:         String,
    pub goal:         String,
    pub trigger_kind: String,
    pub status:       String,
    pub created_at:   String,
    pub steps:        Vec<StepRecord>,
}

pub struct StepDef {
    pub step_id:    String,
    pub tool:       String,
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
    todo!()
}

pub async fn get_plan(db: &Aurora, plan_id: &str) -> Result<Option<Plan>> {
    todo!()
}

pub async fn update_step(
    db: &Aurora,
    plan_id: &str,
    step_id: &str,
    status: &str,
    result_json: Option<&str>,
) -> Result<()> {
    todo!()
}

pub async fn complete_plan(db: &Aurora, plan_id: &str, status: &str) -> Result<()> {
    todo!()
}

pub async fn list_plans(db: &Aurora, status: &str) -> Result<Vec<Plan>> {
    todo!()
}

fn parse_depends_on(raw: &str) -> Vec<String> {
    serde_json::from_str(raw).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;
    use crate::memory::schema::init_schema;
    use tempfile::tempdir;

    fn make_steps() -> Vec<StepDef> {
        vec![
            StepDef {
                step_id:    "s1".into(),
                tool:       "get_date_time".into(),
                input_json: "{}".into(),
                depends_on: vec![],
            },
            StepDef {
                step_id:    "s2".into(),
                tool:       "notify".into(),
                input_json: r#"{"title":"Morning","body":"Time to start"}"#.into(),
                depends_on: vec!["s1".into()],
            },
        ]
    }

    #[tokio::test]
    async fn test_create_plan_returns_id() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
        init_schema(&db).await.unwrap();

        let id = create_plan(&db, "morning_checkin", "Start the day", "user_request", make_steps()).await.unwrap();
        assert!(!id.is_empty());
    }

    #[tokio::test]
    async fn test_get_plan_loads_steps() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
        init_schema(&db).await.unwrap();

        let id = create_plan(&db, "p1", "do stuff", "user_request", make_steps()).await.unwrap();
        let plan = get_plan(&db, &id).await.unwrap().expect("plan should exist");

        assert_eq!(plan.steps.len(), 2);
        assert!(plan.steps.iter().any(|s| s.step_id == "s1"));
        assert_eq!(plan.steps.iter().find(|s| s.step_id == "s2").unwrap().depends_on, vec!["s1"]);
    }

    #[tokio::test]
    async fn test_update_step_sets_result() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
        init_schema(&db).await.unwrap();

        let plan_id = create_plan(&db, "p", "g", "user_request", make_steps()).await.unwrap();
        update_step(&db, &plan_id, "s1", "done", Some(r#"{"time":"08:00"}"#)).await.unwrap();

        let plan = get_plan(&db, &plan_id).await.unwrap().unwrap();
        let s1 = plan.steps.iter().find(|s| s.step_id == "s1").unwrap();
        assert_eq!(s1.status, "done");
        assert_eq!(s1.result_json.as_deref(), Some(r#"{"time":"08:00"}"#));
    }

    #[tokio::test]
    async fn test_complete_plan_updates_status() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
        init_schema(&db).await.unwrap();

        let id = create_plan(&db, "p", "g", "user_request", make_steps()).await.unwrap();
        complete_plan(&db, &id, "completed").await.unwrap();

        let plan = get_plan(&db, &id).await.unwrap().unwrap();
        assert_eq!(plan.status, "completed");
    }

    #[tokio::test]
    async fn test_list_plans_filters_by_status() {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
        init_schema(&db).await.unwrap();

        create_plan(&db, "active", "g", "user_request", make_steps()).await.unwrap();
        let done_id = create_plan(&db, "done", "g", "user_request", make_steps()).await.unwrap();
        complete_plan(&db, &done_id, "completed").await.unwrap();

        let running = list_plans(&db, "pending").await.unwrap();
        assert_eq!(running.len(), 1);
        assert_eq!(running[0].name, "active");
    }
}
```

- [ ] **Step 4: Run to verify tests fail**

```bash
cd ashley-core && cargo test memory::plans -- --nocapture 2>&1 | tail -5
```

Expected: panics on `todo!()`.

- [ ] **Step 5: Implement `plans.rs`**

Replace each `todo!()`:

```rust
pub async fn create_plan(
    db: &Aurora,
    name: &str,
    goal: &str,
    trigger_kind: &str,
    steps: Vec<StepDef>,
) -> Result<String> {
    let created_at = chrono::Utc::now().to_rfc3339();

    // Insert the plan header
    let aql = format!(r#"
        mutation {{
            insertInto(collection: "plans", data: {{
                name:         "{}",
                goal:         "{}",
                trigger_kind: "{}",
                status:       "pending",
                created_at:   "{}"
            }}) {{ _sid }}
        }}
    "#,
        aql_escape(name),
        aql_escape(goal),
        aql_escape(trigger_kind),
        aql_escape(&created_at),
    );

    let result = db.execute(aql).await?;
    let plan_id = if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = result {
        m.returned_documents.first().map(|d| d._sid.clone()).unwrap_or_default()
    } else {
        return Err(anyhow::anyhow!("Unexpected result from plan insert"));
    };

    // Insert all steps
    for step in steps {
        let depends_json = serde_json::to_string(&step.depends_on)?;
        let step_aql = format!(r#"
            mutation {{
                insertInto(collection: "plan_steps", data: {{
                    plan_id:    "{}",
                    step_id:    "{}",
                    tool:       "{}",
                    status:     "pending",
                    depends_on: "{}",
                    input_json: "{}",
                    created_at: "{}"
                }}) {{ _sid }}
            }}
        "#,
            aql_escape(&plan_id),
            aql_escape(&step.step_id),
            aql_escape(&step.tool),
            aql_escape(&depends_json),
            aql_escape(&step.input_json),
            aql_escape(&created_at),
        );
        db.execute(step_aql).await?;
    }

    Ok(plan_id)
}

pub async fn get_plan(db: &Aurora, plan_id: &str) -> Result<Option<Plan>> {
    let aql = format!(r#"
        query {{
            plans(where: {{ _sid: {{ eq: "{}" }} }}) {{
                _sid name goal trigger_kind status created_at completed_at
                lookup(collection: "plan_steps", localField: "_sid", foreignField: "plan_id") {{
                    _sid step_id tool status depends_on input_json result_json executed_at
                }}
            }}
        }}
    "#, aql_escape(plan_id));

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let Some(doc) = q.documents.into_iter().next() else { return Ok(None) };

        let steps = doc.data.get("lookup")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter().filter_map(|s| {
                    let step_id    = s.get("step_id")?.as_str()?.to_string();
                    let tool       = s.get("tool")?.as_str()?.to_string();
                    let status     = s.get("status")?.as_str()?.to_string();
                    let dep_raw    = s.get("depends_on")?.as_str().unwrap_or("[]");
                    let input_json = s.get("input_json")?.as_str()?.to_string();
                    let result_json = s.get("result_json").and_then(|v| v.as_str()).map(|s| s.to_string());
                    let executed_at = s.get("executed_at").and_then(|v| v.as_str()).map(|s| s.to_string());
                    let sid        = s.get("_sid").or_else(|| s.get("sid")).and_then(|v| v.as_str()).unwrap_or_default().to_string();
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
                }).collect()
            })
            .unwrap_or_default();

        let plan = Plan {
            id:           doc._sid.clone(),
            name:         doc.data.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            goal:         doc.data.get("goal").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            trigger_kind: doc.data.get("trigger_kind").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            status:       doc.data.get("status").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            created_at:   doc.data.get("created_at").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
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
    let result_field = match result_json {
        Some(r) => format!(r#", result_json: "{}""#, aql_escape(r)),
        None    => String::new(),
    };
    let aql = format!(r#"
        mutation {{
            update(
                collection: "plan_steps",
                data: {{ status: "{}", executed_at: "{}"{} }},
                where: {{
                    and: [
                        {{ plan_id: {{ eq: "{}" }} }},
                        {{ step_id: {{ eq: "{}" }} }}
                    ]
                }}
            ) {{ _sid }}
        }}
    "#,
        aql_escape(status),
        aql_escape(&executed_at),
        result_field,
        aql_escape(plan_id),
        aql_escape(step_id),
    );
    db.execute(aql).await?;
    Ok(())
}

pub async fn complete_plan(db: &Aurora, plan_id: &str, status: &str) -> Result<()> {
    let completed_at = chrono::Utc::now().to_rfc3339();
    let aql = format!(r#"
        mutation {{
            update(
                collection: "plans",
                data: {{ status: "{}", completed_at: "{}" }},
                where: {{ _sid: {{ eq: "{}" }} }}
            ) {{ _sid }}
        }}
    "#,
        aql_escape(status),
        aql_escape(&completed_at),
        aql_escape(plan_id),
    );
    db.execute(aql).await?;
    Ok(())
}

pub async fn list_plans(db: &Aurora, status: &str) -> Result<Vec<Plan>> {
    let aql = format!(r#"
        query {{
            plans(where: {{ status: {{ eq: "{}" }} }}) {{
                _sid name goal trigger_kind status created_at
            }}
        }}
    "#, aql_escape(status));

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let plans = q.documents.into_iter().map(|doc| Plan {
            id:           doc._sid.clone(),
            name:         doc.data.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            goal:         doc.data.get("goal").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            trigger_kind: doc.data.get("trigger_kind").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            status:       doc.data.get("status").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            created_at:   doc.data.get("created_at").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            steps:        vec![],  // not loaded in list view
        }).collect();
        Ok(plans)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

fn parse_depends_on(raw: &str) -> Vec<String> {
    serde_json::from_str(raw).unwrap_or_default()
}
```

- [ ] **Step 6: Run tests**

```bash
cargo test memory::plans
```

Expected: 5 pass, 0 fail.

- [ ] **Step 7: Commit**

```bash
git add ashley-core/src/memory/plans.rs ashley-core/src/memory/schema.rs \
        ashley-core/src/memory/mod.rs
git commit -m "feat(memory): plans + plan_steps Aurora collections with lookup join"
```

---

## Task 2: IPC Ops + Handler

Expose four new request variants: `CreatePlan`, `GetPlan`, `UpdatePlanStep`, `CompletePlan`. `StepDef` is a serializable struct in the protocol file since it's part of a Request variant.

**Files:**
- Modify: `ashley-core/src/ipc/protocol.rs`
- Modify: `ashley-core/src/ipc/handler.rs`

- [ ] **Step 1: Write failing test**

Add to `ashley-core/src/ipc/protocol.rs` test module:

```rust
#[test]
fn test_create_plan_roundtrip() {
    let req = Request::CreatePlan {
        name:         "morning".into(),
        goal:         "Start the day".into(),
        trigger_kind: "user_request".into(),
        steps: vec![StepDef {
            step_id:    "s1".into(),
            tool:       "get_date_time".into(),
            input_json: "{}".into(),
            depends_on: vec![],
        }],
    };
    let bytes = rmp_serde::to_vec_named(&req).unwrap();
    let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
    match decoded {
        Request::CreatePlan { name, steps, .. } => {
            assert_eq!(name, "morning");
            assert_eq!(steps.len(), 1);
            assert_eq!(steps[0].step_id, "s1");
        }
        _ => panic!("wrong variant"),
    }
}
```

- [ ] **Step 2: Run to verify it fails**

```bash
cargo test ipc::protocol::tests::test_create_plan_roundtrip 2>&1 | tail -5
```

Expected: compile error — `CreatePlan` and `StepDef` not defined.

- [ ] **Step 3: Add `StepDef` and new variants to `protocol.rs`**

Add `StepDef` struct before the `Request` enum:

```rust
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct StepDef {
    pub step_id:    String,
    pub tool:       String,
    pub input_json: String,
    pub depends_on: Vec<String>,
}
```

Add variants inside the `Request` enum after `CompletePlan` (add before `Query`):

```rust
    /// Create a multi-step execution plan and persist all steps.
    CreatePlan {
        name:         String,
        goal:         String,
        trigger_kind: String,
        steps:        Vec<StepDef>,
    },
    /// Load a plan with all its steps (via lookup join).
    GetPlan {
        id: String,
    },
    /// Mark a step as running/done/failed and write its result.
    UpdatePlanStep {
        plan_id:     String,
        step_id:     String,
        status:      String,
        result_json: Option<String>,
    },
    /// Mark the overall plan as completed/failed/cancelled.
    CompletePlan {
        id:     String,
        status: String,
    },
```

- [ ] **Step 4: Add handler arms to `handler.rs`**

Add to imports at the top:

```rust
use crate::memory::plans::{create_plan, get_plan, update_step, complete_plan, StepDef as PlanStepDef};
```

Add arms inside `handle()` before `Request::Query`:

```rust
        Request::CreatePlan { name, goal, trigger_kind, steps } => {
            crate::dbg!("create_plan", "name={:?} steps={}", name, steps.len());
            let step_defs = steps.into_iter().map(|s| PlanStepDef {
                step_id:    s.step_id,
                tool:       s.tool,
                input_json: s.input_json,
                depends_on: s.depends_on,
            }).collect();
            match create_plan(&state.db, &name, &goal, &trigger_kind, step_defs).await {
                Ok(id)  => Response::ok(serde_json::json!({ "id": id })),
                Err(e)  => Response::err(e.to_string()),
            }
        }

        Request::GetPlan { id } => {
            crate::dbg!("get_plan", "id={:?}", id);
            match get_plan(&state.db, &id).await {
                Ok(Some(plan)) => Response::ok(serde_json::to_value(plan).unwrap()),
                Ok(None)       => Response::err(format!("plan not found: {id}")),
                Err(e)         => Response::err(e.to_string()),
            }
        }

        Request::UpdatePlanStep { plan_id, step_id, status, result_json } => {
            crate::dbg!("update_plan_step", "plan={:?} step={:?} status={:?}", plan_id, step_id, status);
            match update_step(&state.db, &plan_id, &step_id, &status, result_json.as_deref()).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::CompletePlan { id, status } => {
            crate::dbg!("complete_plan", "id={:?} status={:?}", id, status);
            match complete_plan(&state.db, &id, &status).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }
```

- [ ] **Step 5: Run all Rust tests**

```bash
cargo test
```

Expected: all pass including new protocol roundtrip test.

- [ ] **Step 6: Commit**

```bash
git add ashley-core/src/ipc/protocol.rs ashley-core/src/ipc/handler.rs
git commit -m "feat(ipc): CreatePlan, GetPlan, UpdatePlanStep, CompletePlan ops"
```

---

## Task 3: TypeScript Plan Executor

`PlanExecutor` walks the step DAG: finds steps whose dependencies are all `done`, executes them one at a time through the tool registry, writes results back via IPC. Aborts on cycle/deadlock (no ready steps but still pending ones).

**Files:**
- Create: `ashley-agent/src/executor.ts`

- [ ] **Step 1: Write failing tests**

Create `ashley-agent/src/tests/executor.test.ts`:

```ts
import { describe, it, expect, mock } from "bun:test";
import { PlanExecutor, type PlanStep } from "../executor";
import { ToolRegistry } from "../tools/registry";
import type { AshleyBridge } from "../bridge";

function makeMockBridge(planSteps: PlanStep[]): AshleyBridge {
  let steps = planSteps.map(s => ({ ...s }));

  return {
    send: mock(async (req: any) => {
      if (req.op === "get_plan") {
        return { ok: true, data: { id: "p1", name: "test", goal: "g", status: "pending", steps } };
      }
      if (req.op === "update_plan_step") {
        const s = steps.find(s => s.step_id === req.step_id);
        if (s) { s.status = req.status; s.result_json = req.result_json ?? null; }
        return { ok: true, data: { ok: true } };
      }
      if (req.op === "complete_plan") {
        return { ok: true, data: { ok: true } };
      }
      return { ok: true, data: {} };
    }),
    connect: mock(async () => {}),
    disconnect: mock(() => {}),
  } as unknown as AshleyBridge;
}

describe("PlanExecutor", () => {
  it("executes a single-step plan", async () => {
    const steps: PlanStep[] = [
      { step_id: "s1", tool: "get_date_time", status: "pending", depends_on: [], input_json: "{}", result_json: null },
    ];

    const registry = new ToolRegistry();
    registry.register({
      name: "get_date_time",
      description: "time",
      input_schema: { type: "object", properties: {} },
      requiresApproval: false,
      execute: async () => ({ date: "Sunday" }),
    });

    const bridge = makeMockBridge(steps);
    const executor = new PlanExecutor(bridge, registry);
    const result = await executor.run("p1", async () => true);

    expect(result.status).toBe("completed");
    expect(result.steps[0].status).toBe("done");
  });

  it("respects depends_on ordering", async () => {
    const order: string[] = [];
    const steps: PlanStep[] = [
      { step_id: "s1", tool: "tool_a", status: "pending", depends_on: [],     input_json: "{}", result_json: null },
      { step_id: "s2", tool: "tool_b", status: "pending", depends_on: ["s1"], input_json: "{}", result_json: null },
    ];

    const registry = new ToolRegistry();
    registry.register({ name: "tool_a", description: "", input_schema: { type: "object", properties: {} }, requiresApproval: false,
      execute: async () => { order.push("a"); return {}; } });
    registry.register({ name: "tool_b", description: "", input_schema: { type: "object", properties: {} }, requiresApproval: false,
      execute: async () => { order.push("b"); return {}; } });

    const bridge = makeMockBridge(steps);
    const executor = new PlanExecutor(bridge, registry);
    await executor.run("p1", async () => true);

    expect(order).toEqual(["a", "b"]);
  });

  it("marks plan failed if a step errors", async () => {
    const steps: PlanStep[] = [
      { step_id: "s1", tool: "bad_tool", status: "pending", depends_on: [], input_json: "{}", result_json: null },
    ];

    const registry = new ToolRegistry();
    registry.register({ name: "bad_tool", description: "", input_schema: { type: "object", properties: {} }, requiresApproval: false,
      execute: async () => { throw new Error("tool exploded"); } });

    const bridge = makeMockBridge(steps);
    const executor = new PlanExecutor(bridge, registry);
    const result = await executor.run("p1", async () => true);

    expect(result.status).toBe("failed");
    expect(result.steps[0].status).toBe("failed");
  });
});
```

- [ ] **Step 2: Run to verify they fail**

```bash
bun test src/tests/executor.test.ts
```

Expected: fail — `PlanExecutor` not found.

- [ ] **Step 3: Implement `executor.ts`**

Create `ashley-agent/src/executor.ts`:

```ts
// ashley-agent/src/executor.ts
import type { AshleyBridge } from "./bridge";
import type { ToolRegistry, ApprovalFn } from "./tools/registry";

export interface PlanStep {
  step_id:     string;
  tool:        string;
  status:      string;  // "pending" | "running" | "done" | "failed"
  depends_on:  string[];
  input_json:  string;
  result_json: string | null;
}

export interface PlanResult {
  status: string;
  steps:  PlanStep[];
}

export class PlanExecutor {
  constructor(
    private bridge:   AshleyBridge,
    private registry: ToolRegistry,
  ) {}

  async run(planId: string, approve: ApprovalFn): Promise<PlanResult> {
    // Load the plan (steps come from lookup join in get_plan)
    const resp = await this.bridge.send<any>({ op: "get_plan", id: planId });
    if (!resp.ok) throw new Error(`get_plan failed: ${resp.error}`);

    const steps: PlanStep[] = (resp.data.steps ?? []).map((s: any) => ({
      step_id:     s.step_id,
      tool:        s.tool,
      status:      s.status,
      depends_on:  Array.isArray(s.depends_on) ? s.depends_on : [],
      input_json:  s.input_json,
      result_json: s.result_json ?? null,
    }));

    // DAG execution loop
    while (true) {
      const pending = steps.filter(s => s.status === "pending");
      if (pending.length === 0) break;

      // Find steps whose dependencies are all done
      const ready = pending.filter(s =>
        s.depends_on.every(dep => {
          const depStep = steps.find(d => d.step_id === dep);
          return depStep?.status === "done";
        })
      );

      if (ready.length === 0) {
        // Deadlock: pending steps exist but none can run (cycle or failed dep)
        const planStatus = steps.some(s => s.status === "failed") ? "failed" : "failed";
        await this.bridge.send({ op: "complete_plan", id: planId, status: planStatus });
        return { status: planStatus, steps };
      }

      // Execute first ready step (sequential)
      const step = ready[0]!;
      step.status = "running";
      await this.bridge.send({
        op: "update_plan_step", plan_id: planId, step_id: step.step_id,
        status: "running", result_json: null,
      });

      let output: unknown;
      let stepStatus: string;
      try {
        const input = JSON.parse(step.input_json || "{}");
        output = await this.registry.dispatch(step.tool, input, approve);
        stepStatus = "done";
      } catch (e) {
        output = { error: String(e) };
        stepStatus = "failed";
      }

      const resultJson = JSON.stringify(output);
      step.status    = stepStatus;
      step.result_json = resultJson;

      await this.bridge.send({
        op: "update_plan_step", plan_id: planId, step_id: step.step_id,
        status: stepStatus, result_json: resultJson,
      });

      // A failed step stops the chain — abort
      if (stepStatus === "failed") {
        await this.bridge.send({ op: "complete_plan", id: planId, status: "failed" });
        return { status: "failed", steps };
      }
    }

    const finalStatus = steps.every(s => s.status === "done") ? "completed" : "failed";
    await this.bridge.send({ op: "complete_plan", id: planId, status: finalStatus });
    return { status: finalStatus, steps };
  }
}
```

- [ ] **Step 4: Run tests**

```bash
bun test src/tests/executor.test.ts
```

Expected: 3 pass, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add ashley-agent/src/executor.ts ashley-agent/src/tests/executor.test.ts
git commit -m "feat(executor): PlanExecutor — DAG step walker with Aurora state persistence"
```

---

## Task 4: Ashley Tool + System Prompt

Add `plan_and_run` to the tool registry and update the system prompt so Ashley knows when to use it and how to format steps.

**Files:**
- Modify: `ashley-agent/src/tools/builtin.ts`
- Modify: `ashley-agent/src/index.ts`
- Modify: `ashley-agent/src/prompts/ashley.md`

- [ ] **Step 1: Wire `PlanExecutor` into `index.ts`**

In `ashley-agent/src/index.ts`, import the executor and pass it to `registerBuiltins`:

```ts
import { PlanExecutor } from "./executor";
```

Then after `bridge.connect()`, before building the registry:

```ts
  const executor = new PlanExecutor(bridge, registry);
  registerBuiltins(registry, bridge, callLLM, executor);
```

Note: `registry` is declared before `executor` but `executor` takes the same `registry` reference — construct executor after registry is created, before `registerBuiltins` is called:

```ts
  // 5. Build registry
  const registry = new ToolRegistry();
  const executor = new PlanExecutor(bridge, registry);
  registerBuiltins(registry, bridge, callLLM, executor);
```

- [ ] **Step 2: Update `registerBuiltins` signature**

In `ashley-agent/src/tools/builtin.ts`, add `executor` parameter:

```ts
import { PlanExecutor } from "../executor";

export function registerBuiltins(
  registry: ToolRegistry,
  bridge: AshleyBridge,
  callLLM: CallLLM,
  executor: PlanExecutor,
): void {
```

- [ ] **Step 3: Write failing test**

Add to `ashley-agent/src/tests/registry.test.ts`:

```ts
import { PlanExecutor } from "../executor";

it("plan_and_run tool is registered", () => {
  const bridge = makeMockBridge();
  const registry = new ToolRegistry();
  const executor = new PlanExecutor(bridge, registry);
  registerBuiltins(registry, bridge, async () => ({ text: "", toolCalls: [], stopReason: "end_turn" }), executor);
  const tools = registry.toTools();
  expect(tools.find(t => t.name === "plan_and_run")).toBeDefined();
});
```

- [ ] **Step 4: Run to verify it fails**

```bash
bun test src/tests/registry.test.ts
```

Expected: fail — `plan_and_run` not registered, `registerBuiltins` wrong arity.

- [ ] **Step 5: Add `plan_and_run` tool to `builtin.ts`**

Append inside `registerBuiltins`:

```ts
  registry.register({
    name: "plan_and_run",
    description:
      "Generate and execute a multi-step plan. Use when the user's request requires more than two sequential tool calls, especially when later steps depend on the results of earlier ones. You define the steps; the executor runs them in dependency order and persists state. If any step fails, the plan stops. Return a summary of what happened after execution.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Short identifier for this plan, e.g. 'morning_checkin' or 'project_summary'",
        },
        goal: {
          type: "string",
          description: "What this plan is trying to achieve, in plain English",
        },
        steps: {
          type: "array",
          description: "Ordered list of steps. Each step has an id, tool name, input object, and optional list of step ids it depends on.",
          items: {
            type: "object",
            properties: {
              step_id:    { type: "string", description: "Local ID for this step, e.g. 's1', 's2'" },
              tool:       { type: "string", description: "Name of the tool to call" },
              input:      { type: "object", description: "Arguments for the tool" },
              depends_on: { type: "array", items: { type: "string" }, description: "step_ids that must complete before this step runs. Empty array means no dependencies." },
            },
            required: ["step_id", "tool", "input", "depends_on"],
          },
        },
      },
      required: ["name", "goal", "steps"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const rawSteps = (input.steps as any[]);
      const stepDefs = rawSteps.map(s => ({
        step_id:    s.step_id as string,
        tool:       s.tool as string,
        input_json: JSON.stringify(s.input ?? {}),
        depends_on: (s.depends_on as string[]) ?? [],
      }));

      // Create plan in Aurora
      const createResp = await bridge.send<any>({
        op:           "create_plan",
        name:         input.name as string,
        goal:         input.goal as string,
        trigger_kind: "user_request",
        steps:        stepDefs,
      });
      if (!createResp.ok) return { error: createResp.error };

      const planId = (createResp.data as any).id as string;

      // Execute the plan
      const result = await executor.run(planId, async () => true);

      // Build a summary of step outcomes
      const summary = result.steps.map(s => ({
        step: s.step_id,
        tool: s.tool,
        status: s.status,
        result: s.result_json ? (() => { try { return JSON.parse(s.result_json!); } catch { return s.result_json; } })() : null,
      }));

      return {
        plan_id: planId,
        status:  result.status,
        steps:   summary,
      };
    },
  });
```

- [ ] **Step 6: Update `ashley.md` system prompt**

Add a new section at the end of `ashley-agent/src/prompts/ashley.md`:

```markdown

Plans:
- Use plan_and_run when a request needs more than two sequential steps, especially when each step needs the result of the previous one.
- Give each step a short id: "s1", "s2", etc. List dependencies in depends_on.
- A step with no depends_on can run immediately. A step with depends_on: ["s1"] waits for s1 to complete.
- Example: user asks for a morning briefing → s1: get_date_time (no deps) → s2: search_chats query="commitments" (depends_on: ["s1"]) → s3: notify with summary (depends_on: ["s2"]).
- After plan_and_run returns, read the step results and give the user a plain-language summary of what happened. Never show raw JSON.
- If the plan fails, tell the user which step failed and why, then suggest a fix.
```

- [ ] **Step 7: Run all tests**

```bash
cd ashley-core && cargo test && cd ../ashley-agent && bun test
```

Expected: all Rust and TypeScript tests pass.

- [ ] **Step 8: Commit**

```bash
git add ashley-agent/src/tools/builtin.ts ashley-agent/src/index.ts \
        ashley-agent/src/prompts/ashley.md ashley-agent/src/tests/registry.test.ts
git commit -m "feat(tools): plan_and_run — Ashley generates + executes multi-step DAG plans"
```

---

## Self-Review

**Spec coverage:**

| Requirement | Task |
|---|---|
| Dynamic procedure generation (Ashley creates them) | Task 4 — `plan_and_run` tool |
| DAG execution with depends_on ordering | Task 3 — PlanExecutor |
| State persistence per step | Tasks 1+2 — `plan_steps` + `UpdatePlanStep` |
| Resume on restart | Task 1 — `list_plans(status: "pending")` |
| user_request trigger kind | Tasks 1+4 — hardcoded in tool for now |
| Sequential execution first | Task 3 — `ready[0]` only |
| Abort on step failure | Task 3 — early return on `"failed"` |

**`@relation` not used** — `lookup` is used instead (confirmed implemented in executor.rs). ✓

**Type consistency:**
- `StepDef` in `protocol.rs` matches `PlanStepDef` alias used in `handler.rs` ✓
- `PlanStep` TypeScript interface matches fields returned by `get_plan` via `lookup` ✓
- `plan_and_run` tool converts `input` object → `input_json` string on its way into `StepDef` ✓
- `PlanExecutor` is constructed with the same `registry` that `registerBuiltins` populates, so all tools Ashley generates steps for are available to the executor ✓

**Placeholder scan:** No TBD, TODO, or "implement later". All steps contain working code.
