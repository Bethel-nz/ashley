# Dynamic Constraint Injection — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the DAG executor adaptive — after each step succeeds, evaluate declarative constraints on its output to skip now-obsolete downstream steps or inject its data into future steps' inputs.

**Architecture:** Two constraint types live as JSON on each step at plan-creation time: `skip_if` (skip designated steps when a condition on the current result is true) and `forward` (inject output fields into future steps' inputs). A pure TypeScript evaluator reads them after each step success; two new IPC ops (`skip_plan_step`, `patch_plan_step_input`) persist the changes so plans survive crashes. The `"skipped"` status is treated identically to `"done"` for dependency resolution and plan completion.

**Tech Stack:** Bun, TypeScript, `bun:test`, Rust (aurora_db, serde_json), existing `PlanExecutor` / `AshleyBridge` / `plan_and_run` tool.

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `ashley-agent/src/constraints.ts` | **Create** | JSONPath resolver, condition evaluator, `evaluateConstraints()` |
| `ashley-agent/src/executor.ts` | **Modify** | Constraint pass after each step; skip/patch; "skipped" in dep resolution + final status |
| `ashley-agent/src/tools/builtin.ts` | **Modify** | Add `constraints` field to `plan_and_run` step schema; pass through to `create_plan` |
| `ashley-core/src/memory/schema.rs` | **Modify** | Add `constraints_json` column to `plan_steps` |
| `ashley-core/src/memory/plans.rs` | **Modify** | `StepDef`/`StepRecord` gain `constraints_json`; add `skip_step`, `patch_step_input` fns |
| `ashley-core/src/ipc/protocol.rs` | **Modify** | Add `SkipPlanStep`, `PatchPlanStepInput`; update `StepDef` |
| `ashley-core/src/ipc/handler.rs` | **Modify** | Handle two new ops |
| `ashley-agent/src/tests/constraints.test.ts` | **Create** | Unit tests: JSONPath, conditions, evaluateConstraints |
| `ashley-agent/src/tests/executor.test.ts` | **Modify** | Add skip + forward integration tests |

---

## Task 1: `constraints.ts` — Pure Constraint Evaluator

**Files:**
- Create: `ashley-agent/src/constraints.ts`
- Create: `ashley-agent/src/tests/constraints.test.ts`

The entire evaluation is a pure synchronous function with no I/O — fast and trivially testable. JSONPath support is intentionally minimal: `$.field`, `$.a.b.c`, `$.arr[0]`, `$.arr.length`. No third-party library needed.

- [ ] **Step 1: Write failing tests**

Create `ashley-agent/src/tests/constraints.test.ts`:

```typescript
import { describe, expect, it } from "bun:test";
import {
  evaluateCondition,
  evaluateConstraints,
  resolveJsonPath,
} from "../constraints";
import type { StepConstraints } from "../constraints";

describe("resolveJsonPath", () => {
  const obj = { count: 3, items: ["a", "b", "c"], nested: { value: 42 }, empty: [] };

  it("resolves a top-level field", () => {
    expect(resolveJsonPath(obj, "$.count")).toBe(3);
  });

  it("resolves a nested field", () => {
    expect(resolveJsonPath(obj, "$.nested.value")).toBe(42);
  });

  it("resolves an array index", () => {
    expect(resolveJsonPath(obj, "$.items[0]")).toBe("a");
    expect(resolveJsonPath(obj, "$.items[2]")).toBe("c");
  });

  it("resolves .length of an array", () => {
    expect(resolveJsonPath(obj, "$.items.length")).toBe(3);
    expect(resolveJsonPath(obj, "$.empty.length")).toBe(0);
  });

  it("returns undefined for a missing field", () => {
    expect(resolveJsonPath(obj, "$.missing")).toBeUndefined();
  });

  it("returns undefined when traversing through null", () => {
    expect(resolveJsonPath({ a: null }, "$.a.b")).toBeUndefined();
  });
});

describe("evaluateCondition", () => {
  it("eq: strict equality", () => {
    expect(evaluateCondition(3, "eq", 3)).toBe(true);
    expect(evaluateCondition(3, "eq", 4)).toBe(false);
    expect(evaluateCondition("x", "eq", "x")).toBe(true);
  });

  it("neq: inequality", () => {
    expect(evaluateCondition(3, "neq", 4)).toBe(true);
    expect(evaluateCondition(3, "neq", 3)).toBe(false);
  });

  it("lt / gt: numeric comparison", () => {
    expect(evaluateCondition(2, "lt", 5)).toBe(true);
    expect(evaluateCondition(5, "lt", 2)).toBe(false);
    expect(evaluateCondition(5, "gt", 2)).toBe(true);
  });

  it("lte / gte: inclusive comparison", () => {
    expect(evaluateCondition(5, "lte", 5)).toBe(true);
    expect(evaluateCondition(5, "gte", 5)).toBe(true);
    expect(evaluateCondition(6, "lte", 5)).toBe(false);
  });

  it("empty: null, undefined, empty string, empty array", () => {
    expect(evaluateCondition(null, "empty")).toBe(true);
    expect(evaluateCondition(undefined, "empty")).toBe(true);
    expect(evaluateCondition("", "empty")).toBe(true);
    expect(evaluateCondition([], "empty")).toBe(true);
    expect(evaluateCondition([1], "empty")).toBe(false);
    expect(evaluateCondition("x", "empty")).toBe(false);
  });

  it("not_empty: inverse of empty", () => {
    expect(evaluateCondition([1], "not_empty")).toBe(true);
    expect(evaluateCondition([], "not_empty")).toBe(false);
    expect(evaluateCondition(null, "not_empty")).toBe(false);
  });
});

describe("evaluateConstraints", () => {
  it("returns empty effect when constraints object is empty", () => {
    const effect = evaluateConstraints({ x: 1 }, {});
    expect(effect.skip).toHaveLength(0);
    expect(effect.patches).toHaveLength(0);
  });

  it("fires skip when skip_if condition matches", () => {
    const result = { items: [] };
    const constraints: StepConstraints = {
      skip_if: [{ path: "$.items", op: "empty", skip: ["s3", "s4"] }],
    };
    const effect = evaluateConstraints(result, constraints);
    expect(effect.skip).toEqual(["s3", "s4"]);
    expect(effect.patches).toHaveLength(0);
  });

  it("does not skip when skip_if condition does not match", () => {
    const result = { items: ["x"] };
    const constraints: StepConstraints = {
      skip_if: [{ path: "$.items", op: "empty", skip: ["s3"] }],
    };
    expect(evaluateConstraints(result, constraints).skip).toHaveLength(0);
  });

  it("builds patch from forward mapping", () => {
    const result = { user: "Bethel", score: 95 };
    const constraints: StepConstraints = {
      forward: [{ to_step: "s2", mapping: { name: "$.user", final_score: "$.score" } }],
    };
    const effect = evaluateConstraints(result, constraints);
    expect(effect.patches).toHaveLength(1);
    expect(effect.patches[0]!.step_id).toBe("s2");
    expect(effect.patches[0]!.patch).toEqual({ name: "Bethel", final_score: 95 });
  });

  it("multiple skip_if conditions can each contribute step ids", () => {
    const result = { count: 0, flag: true };
    const constraints: StepConstraints = {
      skip_if: [
        { path: "$.count", op: "eq", value: 0, skip: ["s2"] },
        { path: "$.flag", op: "eq", value: true, skip: ["s3"] },
      ],
    };
    const effect = evaluateConstraints(result, constraints);
    expect(effect.skip).toContain("s2");
    expect(effect.skip).toContain("s3");
  });

  it("forward mapping with missing source path produces undefined value", () => {
    const result = { name: "Bethel" };
    const constraints: StepConstraints = {
      forward: [{ to_step: "s2", mapping: { score: "$.missing_field" } }],
    };
    const effect = evaluateConstraints(result, constraints);
    expect(effect.patches[0]!.patch.score).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run to confirm failure**

```bash
cd /Users/APPLE/dev/ashley/ashley-agent && bun test src/tests/constraints.test.ts 2>&1 | head -5
```
Expected: `Cannot find module '../constraints'`

- [ ] **Step 3: Implement constraints.ts**

Create `ashley-agent/src/constraints.ts`:

```typescript
// ashley-agent/src/constraints.ts
//
// Pure, synchronous constraint evaluator for the DAG executor.
// No I/O, no async — just data-in, decision-out.
//
// Supported JSONPath subset:
//   $.field         — top-level field
//   $.a.b.c         — nested fields
//   $.arr[0]        — array index
//   $.arr.length    — array or string length

export interface SkipCondition {
  /** JSONPath expression evaluated on the current step's result object. */
  path: string;
  op: "eq" | "neq" | "lt" | "gt" | "lte" | "gte" | "empty" | "not_empty";
  /** Comparison target — not used for "empty" / "not_empty". */
  value?: unknown;
  /** step_ids to mark as skipped if this condition is true. */
  skip: string[];
}

export interface ForwardMapping {
  /** Target step_id to inject data into. */
  to_step: string;
  /**
   * Map of { targetInputKey: "$.sourcePath" }.
   * Each source path is resolved against the current step's result.
   */
  mapping: Record<string, string>;
}

/** Per-step constraint declaration — serialised as JSON in the DB. */
export interface StepConstraints {
  skip_if?: SkipCondition[];
  forward?: ForwardMapping[];
}

/** Output of evaluateConstraints — tells the executor what mutations to apply. */
export interface ConstraintEffect {
  /** step_ids to mark as skipped (must be pending). */
  skip: string[];
  /** Input patches to merge into downstream steps. */
  patches: Array<{ step_id: string; patch: Record<string, unknown> }>;
}

// ── JSONPath resolver ─────────────────────────────────────────────────────────

/**
 * Resolve a minimal JSONPath expression against an object.
 * Supports: $.field, $.a.b, $.arr[0], $.arr.length
 */
export function resolveJsonPath(obj: unknown, path: string): unknown {
  if (!path.startsWith("$.")) return undefined;
  const parts = path.slice(2).split(".");
  let current: unknown = obj;

  for (const part of parts) {
    if (current === null || current === undefined) return undefined;

    // Array index: e.g. items[0]
    const arrMatch = part.match(/^(.+)\[(\d+)\]$/);
    if (arrMatch) {
      const [, key, idxStr] = arrMatch;
      current = (current as Record<string, unknown>)[key!];
      if (Array.isArray(current)) {
        current = current[parseInt(idxStr!, 10)];
      } else {
        return undefined;
      }
      continue;
    }

    // .length shorthand for arrays and strings
    if (part === "length") {
      if (Array.isArray(current) || typeof current === "string") {
        return (current as unknown[]).length;
      }
      return undefined;
    }

    current = (current as Record<string, unknown>)[part];
  }

  return current;
}

// ── Condition evaluator ───────────────────────────────────────────────────────

export function evaluateCondition(
  value: unknown,
  op: SkipCondition["op"],
  target?: unknown,
): boolean {
  switch (op) {
    case "eq":  return value === target;
    case "neq": return value !== target;
    case "lt":  return typeof value === "number" && typeof target === "number" && value < target;
    case "gt":  return typeof value === "number" && typeof target === "number" && value > target;
    case "lte": return typeof value === "number" && typeof target === "number" && value <= target;
    case "gte": return typeof value === "number" && typeof target === "number" && value >= target;
    case "empty":
      return (
        value === null ||
        value === undefined ||
        value === "" ||
        (Array.isArray(value) && value.length === 0)
      );
    case "not_empty":
      return !(
        value === null ||
        value === undefined ||
        value === "" ||
        (Array.isArray(value) && value.length === 0)
      );
    default:
      return false;
  }
}

// ── Constraint evaluator ──────────────────────────────────────────────────────

/**
 * Given a completed step's result and its constraint declaration,
 * returns which downstream steps to skip and which to patch.
 */
export function evaluateConstraints(
  result: unknown,
  constraints: StepConstraints,
): ConstraintEffect {
  const skip: string[] = [];
  const patches: ConstraintEffect["patches"] = [];

  for (const cond of constraints.skip_if ?? []) {
    const value = resolveJsonPath(result, cond.path);
    if (evaluateCondition(value, cond.op, cond.value)) {
      skip.push(...cond.skip);
    }
  }

  for (const fwd of constraints.forward ?? []) {
    const patch: Record<string, unknown> = {};
    for (const [targetKey, sourcePath] of Object.entries(fwd.mapping)) {
      patch[targetKey] = resolveJsonPath(result, sourcePath);
    }
    patches.push({ step_id: fwd.to_step, patch });
  }

  return { skip, patches };
}
```

- [ ] **Step 4: Run tests**

```bash
bun test src/tests/constraints.test.ts
```
Expected: `11 pass, 0 fail`

- [ ] **Step 5: Commit**

```bash
cd /Users/APPLE/dev/ashley
git add ashley-agent/src/constraints.ts ashley-agent/src/tests/constraints.test.ts
git commit -m "feat(constraints): pure JSONPath evaluator and constraint effect engine"
```

---

## Task 2: Rust — Schema, Storage, and New IPC Ops

**Files:**
- Modify: `ashley-core/src/memory/schema.rs`
- Modify: `ashley-core/src/memory/plans.rs`
- Modify: `ashley-core/src/ipc/protocol.rs`
- Modify: `ashley-core/src/ipc/handler.rs`

Two new IPC ops: `skip_plan_step` sets a step's status to `"skipped"`. `patch_plan_step_input` merges a JSON patch into the step's stored `input_json` so resumed plans see the patched input.

- [ ] **Step 1: Add `constraints_json` to schema**

In `ashley-core/src/memory/schema.rs`, inside the `plan_steps` collection definition, add one line after `executed_at`:

```rust
            define collection plan_steps if not exists {
                plan_id:          String! @indexed
                step_id:          String! @indexed
                tool:             String! @indexed
                status:           String! @indexed
                depends_on:       String!
                input_json:       String!
                result_json:      String
                constraints_json: String
                created_at:       String!
                executed_at:      String
            }
```

- [ ] **Step 2: Update `StepDef` and `StepRecord` in plans.rs**

Open `ashley-core/src/memory/plans.rs`. Make these changes:

**`StepRecord`** — add `constraints_json`:
```rust
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct StepRecord {
    pub sid:              String,
    pub step_id:          String,
    pub tool:             String,
    pub status:           String,
    pub depends_on:       Vec<String>,
    pub input_json:       String,
    pub result_json:      Option<String>,
    pub executed_at:      Option<String>,
    pub constraints_json: Option<String>,
}
```

**`StepDef`** — add `constraints_json`:
```rust
pub struct StepDef {
    pub step_id:          String,
    pub tool:             String,
    pub input_json:       String,
    pub depends_on:       Vec<String>,
    pub constraints_json: Option<String>,
}
```

- [ ] **Step 3: Update `create_plan` to store constraints_json**

In the step insert loop inside `create_plan`, replace the `step_aql` format string:

```rust
for step in steps {
    let depends_json = serde_json::to_string(&step.depends_on)?;
    let constraints_field = match &step.constraints_json {
        Some(c) => format!(r#", constraints_json: "{}""#, aql_escape(c)),
        None    => String::new(),
    };
    let step_aql = format!(r#"
        mutation {{
            insertInto(collection: "plan_steps", data: {{
                plan_id:    "{}",
                step_id:    "{}",
                tool:       "{}",
                status:     "pending",
                depends_on: "{}",
                input_json: "{}",
                created_at: "{}"{}
            }}) {{ _sid }}
        }}
    "#,
        aql_escape(&plan_id),
        aql_escape(&step.step_id),
        aql_escape(&step.tool),
        aql_escape(&depends_json),
        aql_escape(&step.input_json),
        aql_escape(&created_at),
        constraints_field,
    );
    db.execute(step_aql).await?;
}
```

- [ ] **Step 4: Update `get_plan` to read constraints_json**

Inside the `filter_map` closure in `get_plan`, add one line after `executed_at`:

```rust
let constraints_json = obj.get("constraints_json").and_then(|v| v.as_str()).map(|s| s.to_string());
```

And add it to the `StepRecord` constructor:
```rust
Some(StepRecord {
    sid,
    step_id,
    tool,
    status,
    depends_on: parse_depends_on(dep_raw),
    input_json,
    result_json,
    executed_at,
    constraints_json,
})
```

- [ ] **Step 5: Add `skip_step` and `patch_step_input` to plans.rs**

Add these two functions at the end of `plans.rs` (before `fn parse_depends_on`):

```rust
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
    let aql = format!(r#"
        query {{
            plan_steps(where: {{
                and: [
                    {{ plan_id: {{ eq: "{}" }} }},
                    {{ step_id: {{ eq: "{}" }} }}
                ]
            }}) {{
                input_json
            }}
        }}
    "#, aql_escape(plan_id), aql_escape(step_id));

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
    let mut base: serde_json::Value = serde_json::from_str(&current_json).unwrap_or(serde_json::json!({}));
    let patch: serde_json::Value = serde_json::from_str(patch_json)?;
    if let (serde_json::Value::Object(ref mut b), serde_json::Value::Object(ref ext)) = (&mut base, &patch) {
        b.extend(ext.clone());
    }
    let merged = serde_json::to_string(&base)?;

    let update_aql = format!(r#"
        mutation {{
            update(
                collection: "plan_steps",
                data: {{ input_json: "{}" }},
                where: {{
                    and: [
                        {{ plan_id: {{ eq: "{}" }} }},
                        {{ step_id: {{ eq: "{}" }} }}
                    ]
                }}
            ) {{ _sid }}
        }}
    "#,
        aql_escape(&merged),
        aql_escape(plan_id),
        aql_escape(step_id),
    );
    db.execute(update_aql).await?;
    Ok(())
}
```

- [ ] **Step 6: Add new ops to protocol.rs**

In `ashley-core/src/ipc/protocol.rs`, add to the `StepDef` struct:

```rust
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct StepDef {
    pub step_id:          String,
    pub tool:             String,
    pub input_json:       String,
    pub depends_on:       Vec<String>,
    pub constraints_json: Option<String>,
}
```

Add to the `Request` enum (after `ResetPlanStep`):

```rust
/// Mark a step as skipped — treated like done for dependency resolution.
SkipPlanStep {
    plan_id: String,
    step_id: String,
},
/// Merge a JSON patch into a pending step's stored input_json.
PatchPlanStepInput {
    plan_id:    String,
    step_id:    String,
    patch_json: String,
},
```

- [ ] **Step 7: Handle new ops in handler.rs**

In `ashley-core/src/ipc/handler.rs`, add to the imports:

```rust
use crate::memory::plans::{
    create_plan, get_plan, list_plans, reset_plan, update_step, complete_plan,
    skip_step, patch_step_input,
    StepDef as PlanStepDef,
};
```

Add the two new match arms (before `Request::Query`):

```rust
Request::SkipPlanStep { plan_id, step_id } => {
    crate::dbg!("skip_plan_step", "plan={:?} step={:?}", plan_id, step_id);
    match skip_step(&state.db, &plan_id, &step_id).await {
        Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
        Err(e) => Response::err(e.to_string()),
    }
}

Request::PatchPlanStepInput { plan_id, step_id, patch_json } => {
    crate::dbg!("patch_plan_step_input", "plan={:?} step={:?}", plan_id, step_id);
    match patch_step_input(&state.db, &plan_id, &step_id, &patch_json).await {
        Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
        Err(e) => Response::err(e.to_string()),
    }
}
```

Also update the `CreatePlan` handler to pass `constraints_json` through:

```rust
Request::CreatePlan { name, goal, trigger_kind, steps } => {
    crate::dbg!("create_plan", "name={:?} steps={}", name, steps.len());
    let step_defs = steps.into_iter().map(|s| PlanStepDef {
        step_id:          s.step_id,
        tool:             s.tool,
        input_json:       s.input_json,
        depends_on:       s.depends_on,
        constraints_json: s.constraints_json,
    }).collect();
    match create_plan(&state.db, &name, &goal, &trigger_kind, step_defs).await {
        Ok(id)  => Response::ok(serde_json::json!({ "id": id })),
        Err(e)  => Response::err(e.to_string()),
    }
}
```

- [ ] **Step 8: Cargo check**

```bash
cd /Users/APPLE/dev/ashley && cargo check 2>&1 | grep -E "^error|Finished"
```
Expected: `Finished`

- [ ] **Step 9: Commit**

```bash
git add ashley-core/src/memory/schema.rs ashley-core/src/memory/plans.rs \
        ashley-core/src/ipc/protocol.rs ashley-core/src/ipc/handler.rs
git commit -m "feat(plans): constraints_json on steps, skip_step, patch_step_input IPC ops"
```

---

## Task 3: Harden `executor.ts` — Constraint Pass After Each Step

**Files:**
- Modify: `ashley-agent/src/executor.ts`
- Modify: `ashley-agent/src/tests/executor.test.ts`

Three changes to `executor.ts`:
1. `PlanStep` gains `constraints_json: string | null`
2. After each successful step, run `evaluateConstraints` and apply its effects
3. `"skipped"` counts as a satisfied dependency and a valid terminal state

- [ ] **Step 1: Write failing executor tests for constraints**

Add these tests to `ashley-agent/src/tests/executor.test.ts` inside the `describe("PlanExecutor", ...)` block. The `makeMockBridge` and `makeSteps` helpers need two additions:

First, update `makeMockBridge` to handle the two new ops — add these cases inside the `send` mock:

```typescript
if (req.op === "skip_plan_step") {
  const step = stepMap.get(req.step_id);
  if (step) step.status = "skipped";
  return { ok: true, data: {} as any };
}
if (req.op === "patch_plan_step_input") {
  const step = stepMap.get(req.step_id);
  if (step) {
    try {
      const base = JSON.parse(step.input_json || "{}");
      const patch = JSON.parse(req.patch_json as string || "{}");
      step.input_json = JSON.stringify({ ...base, ...patch });
    } catch {}
  }
  return { ok: true, data: {} as any };
}
```

Then add the new tests:

```typescript
it("skips downstream steps when skip_if condition is met", async () => {
  const steps: PlanStep[] = [
    {
      step_id: "s1", tool: "tool_1", status: "pending", depends_on: [],
      input_json: "{}", result_json: null,
      constraints_json: JSON.stringify({
        skip_if: [{ path: "$.empty_result", op: "eq", value: true, skip: ["s2"] }],
      }),
    },
    {
      step_id: "s2", tool: "tool_2", status: "pending", depends_on: ["s1"],
      input_json: "{}", result_json: null, constraints_json: null,
    },
  ];

  const { bridge, calls } = makeMockBridge(steps);
  const registry = {
    dispatch: async (name: string) => {
      if (name === "tool_1") return { empty_result: true };
      return { done: true };
    },
    toTools: () => [], register: () => {},
  } as unknown as ToolRegistry;

  const executor = new PlanExecutor(bridge, registry);
  const result = await executor.run("plan-1", approve);

  expect(result.status).toBe("completed");
  // s2 must never have been dispatched
  const dispatched = calls
    .filter((c) => c.op === "update_plan_step" && c.status === "running")
    .map((c) => c.step_id);
  expect(dispatched).not.toContain("s2");
  expect(calls.some((c) => c.op === "skip_plan_step" && c.step_id === "s2")).toBe(true);
});

it("plan is completed when all steps are done or skipped", async () => {
  const steps: PlanStep[] = [
    {
      step_id: "s1", tool: "tool_1", status: "pending", depends_on: [],
      input_json: "{}", result_json: null,
      constraints_json: JSON.stringify({
        skip_if: [{ path: "$.skip_rest", op: "eq", value: true, skip: ["s2", "s3"] }],
      }),
    },
    { step_id: "s2", tool: "tool_2", status: "pending", depends_on: ["s1"], input_json: "{}", result_json: null, constraints_json: null },
    { step_id: "s3", tool: "tool_3", status: "pending", depends_on: ["s1"], input_json: "{}", result_json: null, constraints_json: null },
  ];

  const { bridge } = makeMockBridge(steps);
  const registry = {
    dispatch: async () => ({ skip_rest: true }),
    toTools: () => [], register: () => {},
  } as unknown as ToolRegistry;

  const executor = new PlanExecutor(bridge, registry);
  const result = await executor.run("plan-1", approve);
  expect(result.status).toBe("completed");
});

it("forwards step output into a downstream step's input via constraints", async () => {
  const steps: PlanStep[] = [
    {
      step_id: "s1", tool: "tool_1", status: "pending", depends_on: [],
      input_json: "{}", result_json: null,
      constraints_json: JSON.stringify({
        forward: [{ to_step: "s2", mapping: { user_name: "$.name" } }],
      }),
    },
    {
      step_id: "s2", tool: "tool_2", status: "pending", depends_on: ["s1"],
      input_json: "{}", result_json: null, constraints_json: null,
    },
  ];

  let s2ReceivedInput: unknown;
  const { bridge, calls } = makeMockBridge(steps);
  const registry = {
    dispatch: async (name: string, input: unknown) => {
      if (name === "tool_1") return { name: "Bethel" };
      s2ReceivedInput = input;
      return { done: true };
    },
    toTools: () => [], register: () => {},
  } as unknown as ToolRegistry;

  const executor = new PlanExecutor(bridge, registry);
  await executor.run("plan-1", approve);

  expect((s2ReceivedInput as any).user_name).toBe("Bethel");
  expect(calls.some((c) => c.op === "patch_plan_step_input" && c.step_id === "s2")).toBe(true);
});

it("skipped steps satisfy dependencies for downstream steps", async () => {
  // s1 → s2 (will be skipped) → s3
  // If s2 is skipped, s3 should still run (s2 counts as satisfied)
  const steps: PlanStep[] = [
    {
      step_id: "s1", tool: "tool_1", status: "pending", depends_on: [],
      input_json: "{}", result_json: null,
      constraints_json: JSON.stringify({
        skip_if: [{ path: "$.skip_s2", op: "eq", value: true, skip: ["s2"] }],
      }),
    },
    { step_id: "s2", tool: "tool_2", status: "pending", depends_on: ["s1"], input_json: "{}", result_json: null, constraints_json: null },
    { step_id: "s3", tool: "tool_3", status: "pending", depends_on: ["s2"], input_json: "{}", result_json: null, constraints_json: null },
  ];

  const dispatched: string[] = [];
  const { bridge } = makeMockBridge(steps);
  const registry = {
    dispatch: async (name: string) => {
      dispatched.push(name);
      return { skip_s2: true };
    },
    toTools: () => [], register: () => {},
  } as unknown as ToolRegistry;

  const executor = new PlanExecutor(bridge, registry);
  const result = await executor.run("plan-1", approve);

  expect(result.status).toBe("completed");
  expect(dispatched).toContain("tool_1");
  expect(dispatched).not.toContain("tool_2"); // skipped
  expect(dispatched).toContain("tool_3");      // runs because s2 (skipped) satisfies its dep
});
```

- [ ] **Step 2: Run to confirm failures**

```bash
bun test src/tests/executor.test.ts 2>&1 | tail -5
```
Expected: 4 new failures (constraints not yet integrated)

- [ ] **Step 3: Update executor.ts**

Full replacement of `ashley-agent/src/executor.ts`:

```typescript
// ashley-agent/src/executor.ts
import type { AshleyBridge } from "./bridge";
import { evaluateConstraints } from "./constraints";
import type { StepConstraints } from "./constraints";
import { getGuardrails } from "./guardrails";
import type { ApprovalFn, ToolRegistry } from "./tools/registry";

export interface PlanStep {
  step_id: string;
  tool: string;
  /** "pending" | "running" | "done" | "failed" | "skipped" */
  status: string;
  depends_on: string[];
  input_json: string;
  result_json: string | null;
  constraints_json: string | null;
}

export interface PlanResult {
  status: string;
  steps: PlanStep[];
}

export interface ResumeOptions {
  /** Reset failed steps to pending and retry them. Default: false. */
  retryFailed?: boolean;
}

const DEBUG = !!process.env.ASHLEY_DEBUG;
function dbg(label: string, data?: unknown) {
  if (!DEBUG) return;
  console.error(`\x1b[2m[dbg:${label}]\x1b[0m`, data === undefined ? "" : JSON.stringify(data, null, 2));
}

function backoffMs(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8_000);
}

/** "done" or "skipped" both count as a satisfied dependency. */
function isSatisfied(status: string): boolean {
  return status === "done" || status === "skipped";
}

export class PlanExecutor {
  constructor(
    private bridge: AshleyBridge,
    private registry: ToolRegistry,
  ) {}

  async resume(planId: string, approve: ApprovalFn, opts: ResumeOptions = {}): Promise<PlanResult> {
    const resp = await this.bridge.send<any>({ op: "get_plan", id: planId });
    if (!resp.ok) throw new Error(`get_plan failed: ${resp.error}`);

    const plan = resp.data;
    const steps: PlanStep[] = plan.steps ?? [];

    if (plan.status === "completed") return { status: "completed", steps };

    const toReset = steps.filter(
      (s) => s.status === "running" || (opts.retryFailed && s.status === "failed"),
    );
    for (const step of toReset) {
      await this.bridge.send({
        op: "reset_plan_step",
        plan_id: planId,
        step_id: step.step_id,
        status: "pending",
      });
    }
    await this.bridge.send({ op: "reset_plan", id: planId });
    return this.run(planId, approve);
  }

  async run(planId: string, approve: ApprovalFn): Promise<PlanResult> {
    const g = getGuardrails();

    const resp = await this.bridge.send<any>({ op: "get_plan", id: planId });
    if (!resp.ok) throw new Error(`get_plan failed: ${resp.error}`);

    const steps: PlanStep[] = (resp.data.steps ?? []).map((s: any) => ({
      step_id:          s.step_id,
      tool:             s.tool,
      status:           s.status,
      depends_on:       Array.isArray(s.depends_on) ? s.depends_on : [],
      input_json:       s.input_json,
      result_json:      s.result_json ?? null,
      constraints_json: s.constraints_json ?? null,
    }));

    // Guard: reject oversized plans immediately
    if (steps.length > g.maxPlanSteps) {
      await this.bridge.send({ op: "complete_plan", id: planId, status: "failed" });
      return {
        status: "failed",
        steps: steps.map((s) => ({ ...s, status: s.status === "pending" ? "failed" : s.status })),
      };
    }

    while (true) {
      const pending = steps.filter((s) => s.status === "pending");
      if (pending.length === 0) break;

      const ready = pending.filter((s) =>
        s.depends_on.every((dep) => {
          const depStep = steps.find((d) => d.step_id === dep);
          return depStep ? isSatisfied(depStep.status) : false;
        }),
      );

      if (ready.length === 0) {
        const planStatus = steps.some((s) => s.status === "failed") ? "failed" : "blocked";
        await this.bridge.send({ op: "complete_plan", id: planId, status: planStatus });
        return { status: planStatus, steps };
      }

      const step = ready[0]!;

      // Ghost guard
      if (step.status === "running") continue;

      step.status = "running";
      await this.bridge.send({
        op: "update_plan_step",
        plan_id: planId,
        step_id: step.step_id,
        status: "running",
        result_json: null,
      });

      dbg(`plan:step_start ${step.step_id}`, { tool: step.tool });

      // Per-step retry loop with exponential backoff
      let output: unknown;
      let stepStatus = "failed";
      let lastAttempt = 0;
      for (let attempt = 0; attempt <= g.maxStepRetries; attempt++) {
        lastAttempt = attempt;
        if (attempt > 0) {
          await new Promise((r) => setTimeout(r, backoffMs(attempt - 1)));
        }
        try {
          const input = JSON.parse(step.input_json || "{}");
          const timeoutSignal = AbortSignal.timeout(g.stepTimeoutMs);
          output = await Promise.race([
            this.registry.dispatch(step.tool, input, approve),
            new Promise<never>((_, reject) =>
              timeoutSignal.addEventListener("abort", () =>
                reject(new Error(`step ${step.step_id} timed out after ${g.stepTimeoutMs}ms`)),
              ),
            ),
          ]);
          stepStatus = "done";
          break;
        } catch (e) {
          output = { error: String(e), attempt };
        }
      }

      const resultJson = JSON.stringify(output);
      step.status = stepStatus;
      step.result_json = resultJson;

      await this.bridge.send({
        op: "update_plan_step",
        plan_id: planId,
        step_id: step.step_id,
        status: stepStatus,
        result_json: resultJson,
      });

      dbg(`plan:step ${step.step_id}`, { tool: step.tool, status: stepStatus, attempt: lastAttempt });

      if (stepStatus === "failed") {
        await this.bridge.send({ op: "complete_plan", id: planId, status: "failed" });
        return { status: "failed", steps };
      }

      // ── Constraint pass ─────────────────────────────────────────────────────
      // Run after each successful step. Non-fatal: a constraint error must not
      // kill the plan — log it and continue.
      if (step.constraints_json) {
        try {
          const constraints: StepConstraints = JSON.parse(step.constraints_json);
          const effect = evaluateConstraints(output, constraints);

          // Apply skips to pending downstream steps
          for (const skipId of effect.skip) {
            const target = steps.find((s) => s.step_id === skipId);
            if (target && target.status === "pending") {
              target.status = "skipped";
              await this.bridge.send({
                op: "skip_plan_step",
                plan_id: planId,
                step_id: skipId,
              });
              dbg(`plan:step_skipped ${skipId}`, { reason: `constraint from ${step.step_id}` });
            }
          }

          // Apply forward patches to pending downstream steps
          for (const { step_id, patch } of effect.patches) {
            const target = steps.find((s) => s.step_id === step_id);
            if (target && target.status === "pending") {
              const current = JSON.parse(target.input_json || "{}");
              target.input_json = JSON.stringify({ ...current, ...patch });
              await this.bridge.send({
                op: "patch_plan_step_input",
                plan_id: planId,
                step_id,
                patch_json: JSON.stringify(patch),
              });
              dbg(`plan:step_patched ${step_id}`, { patch });
            }
          }
        } catch (e) {
          dbg("plan:constraint_error", { step: step.step_id, error: String(e) });
        }
      }
    }

    const finalStatus = steps.every((s) => isSatisfied(s.status)) ? "completed" : "failed";
    await this.bridge.send({ op: "complete_plan", id: planId, status: finalStatus });
    dbg("plan:complete", { plan_id: planId, status: finalStatus, steps: steps.map((s) => ({ id: s.step_id, status: s.status })) });
    return { status: finalStatus, steps };
  }
}
```

- [ ] **Step 4: Run executor tests**

```bash
bun test src/tests/executor.test.ts
```
Expected: all pass (the new tests + the existing 12)

- [ ] **Step 5: Run full suite**

```bash
bun test 2>&1 | tail -5
```
Expected: 0 fail

- [ ] **Step 6: Commit**

```bash
cd /Users/APPLE/dev/ashley
git add ashley-agent/src/executor.ts ashley-agent/src/tests/executor.test.ts
git commit -m "feat(executor): constraint pass after each step — skip, forward, skipped status"
```

---

## Task 4: Wire Constraints into `plan_and_run` Tool

**Files:**
- Modify: `ashley-agent/src/tools/builtin.ts`

The LLM creates plans via `plan_and_run`. Expose `constraints` as an optional field on each step so the model can declare skip conditions and forward mappings at plan-creation time.

- [ ] **Step 1: Update the step schema and execution in `plan_and_run`**

Find the `plan_and_run` registration in `ashley-agent/src/tools/builtin.ts`. Replace the `items` schema inside `steps` and the `stepDefs` mapping:

**Updated `items` schema** (inside the `steps` array property):

```typescript
items: {
  type: "object",
  properties: {
    step_id: { type: "string", description: "Local ID for this step, e.g. 's1', 's2'" },
    tool: { type: "string", description: "Name of the tool to call" },
    input: { type: "object", description: "Arguments for the tool" },
    depends_on: {
      type: "array",
      items: { type: "string" },
      description: "step_ids that must complete before this step runs. Empty array means no dependencies.",
    },
    constraints: {
      type: "object",
      description:
        "Optional. Declarative rules that fire after this step succeeds. " +
        "skip_if: skip downstream steps when a condition on this step's output is met. " +
        "forward: inject fields from this step's output into a downstream step's input. " +
        "Example: { skip_if: [{ path: '$.items', op: 'empty', skip: ['s3'] }], " +
        "forward: [{ to_step: 's2', mapping: { user: '$.name' } }] }",
      properties: {
        skip_if: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path:  { type: "string", description: "JSONPath on this step's result, e.g. '$.count'" },
              op:    { type: "string", enum: ["eq", "neq", "lt", "gt", "lte", "gte", "empty", "not_empty"] },
              value: { description: "Comparison target (not needed for empty/not_empty)" },
              skip:  { type: "array", items: { type: "string" }, description: "step_ids to skip" },
            },
            required: ["path", "op", "skip"],
          },
        },
        forward: {
          type: "array",
          items: {
            type: "object",
            properties: {
              to_step: { type: "string", description: "Target step_id" },
              mapping: { type: "object", description: "{ targetInputKey: '$.sourceResultPath' }" },
            },
            required: ["to_step", "mapping"],
          },
        },
      },
    },
  },
  required: ["step_id", "tool", "input", "depends_on"],
},
```

**Updated `stepDefs` mapping** (in the `execute` function):

```typescript
const stepDefs = rawSteps.map((s) => ({
  step_id:          s.step_id as string,
  tool:             s.tool as string,
  input_json:       JSON.stringify(s.input ?? {}),
  depends_on:       (s.depends_on as string[]) ?? [],
  constraints_json: s.constraints ? JSON.stringify(s.constraints) : null,
}));
```

- [ ] **Step 2: Run full suite to confirm no regressions**

```bash
cd /Users/APPLE/dev/ashley/ashley-agent && bun test 2>&1 | tail -5
```
Expected: 0 fail

- [ ] **Step 3: Commit**

```bash
cd /Users/APPLE/dev/ashley
git add ashley-agent/src/tools/builtin.ts
git commit -m "feat(plan_and_run): expose constraints field so LLM can declare skip_if and forward rules"
```

---

## Task 5: Final Integration — Cargo Check + Full Suite

- [ ] **Step 1: Rust compile check**

```bash
cd /Users/APPLE/dev/ashley && cargo check 2>&1 | grep -E "^error|Finished"
```
Expected: `Finished`

- [ ] **Step 2: Full TypeScript test suite**

```bash
cd /Users/APPLE/dev/ashley/ashley-agent && bun test 2>&1 | tail -8
```
Expected: ≥75 pass, 0 fail (previous 59 + 11 constraint + 4 executor constraint)

- [ ] **Step 3: Final commit**

```bash
cd /Users/APPLE/dev/ashley
git add -A
git commit -m "feat(dynamic-constraints): adaptive DAG — skip_if and forward injection

- constraints.ts: pure JSONPath evaluator, skip/forward constraint types
- executor.ts: constraint pass after each step, 'skipped' status satisfies deps
- plans.rs: constraints_json on steps, skip_step, patch_step_input
- protocol.rs: SkipPlanStep + PatchPlanStepInput ops
- plan_and_run tool: LLM can now declare skip_if and forward per step
- 74+ tests covering all constraint paths"
```

---

## Self-Review

**Spec coverage:**
- ✓ Post-step constraint extraction — `evaluateConstraints` runs after every `done` step
- ✓ Skip obsolete steps — `skip_if` conditions mark pending steps as `"skipped"`
- ✓ Inject data into future steps — `forward` mapping patches `input_json` before dispatch
- ✓ DAG re-evaluation — `"skipped"` satisfies `depends_on`, downstream steps still run
- ✓ Durability — `skip_plan_step` and `patch_plan_step_input` persist to Aurora so resume picks up the correct state
- ✓ Non-fatal errors — constraint parse/eval failures are logged and the plan continues

**Placeholder scan:** None found.

**Type consistency:**
- `StepConstraints` defined in `constraints.ts`, imported in `executor.ts` — consistent
- `ConstraintEffect.patches[].step_id` matches `PlanStep.step_id` — consistent
- `isSatisfied()` used everywhere `"done"` check was used — consistent
- `PlanStep.constraints_json` added to both the interface and the `run()` loader — consistent
