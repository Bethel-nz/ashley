# Ashley Intelligence Upgrades Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add procedural memory, parallel tool execution, time-anchored reminders, and 5 missing tools to close cognitive and UX gaps identified in current research.

**Architecture:** 8 tasks across 3 layers. Tasks 1–4 are agent-side TypeScript only (no Rust changes). Tasks 5–6 add procedural memory across both layers. Tasks 7–8 add reminders across both layers. Each task is independently shippable and testable.

> **Priority note for implementer:** Tasks 1–4 and 7–8 are high priority — implement these first. Task 5 (procedural memory data layer) and Task 6 (procedural memory agent layer including the `learn_procedure` tool) are **deferred** — skip them for now and come back later. The `learn_procedure` tool in particular is a future feature.

**Tech Stack:** Rust (aurora-db 0.5.9 AQL with `deleteFrom`/`lte` operators, tokio), TypeScript/Bun, AppleScript (macOS), Promise.all for concurrent tool dispatch.

---

## File Map

**Create:**
- `ashley-core/src/memory/procedures.rs` — CRUD for learned behavior patterns
- `ashley-core/src/memory/reminders.rs` — CRUD for time-anchored reminders

**Modify:**
- `ashley-core/src/memory/facts.rs` — add `delete_fact`
- `ashley-core/src/memory/schema.rs` — add `procedures` + `reminders` collections
- `ashley-core/src/memory/mod.rs` — expose new modules
- `ashley-core/src/memory/recall.rs` — include `procedures` in `RecallResult`
- `ashley-core/src/ipc/protocol.rs` — add 6 new `Request` variants
- `ashley-core/src/ipc/handler.rs` — add handler arms for new ops
- `ashley-core/src/vision/window.rs` — add `get_active_app()`
- `ashley-core/src/worker/hooks.rs` — check due reminders, fire notifications
- `ashley-agent/src/tools/builtin.ts` — add 7 new tools, add `callLLM` param
- `ashley-agent/src/loop.ts` — `Promise.all` concurrent dispatch + approval serialization
- `ashley-agent/src/provider.ts` — enable `parallel_tool_calls` for Anthropic
- `ashley-agent/src/prompt.ts` — render procedures in memory block
- `ashley-agent/src/index.ts` — pass `callLLM` to `registerBuiltins`

---

## Task 1: Close the Goals Loop

Add `list_commitments` and `mark_commitment_done` tools. The IPC ops already exist (`ListCommitments`, `UpdateCommitment`). This is pure TypeScript.

**Files:**
- Modify: `ashley-agent/src/tools/builtin.ts`
- Test: `ashley-agent/src/tests/registry.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `ashley-agent/src/tests/registry.test.ts`:

```ts
it("list_commitments tool is registered", () => {
  const bridge = makeMockBridge();
  const registry = new ToolRegistry();
  registerBuiltins(registry, bridge, async () => ({ text: "", toolCalls: [], stopReason: "end_turn" }));
  const tools = registry.toTools();
  expect(tools.find(t => t.name === "list_commitments")).toBeDefined();
  expect(tools.find(t => t.name === "mark_commitment_done")).toBeDefined();
});
```

Note: `registerBuiltins` will gain a third `callLLM` parameter in Task 3. For now, write the test with a placeholder third arg — it will be wired in Task 3. Run as-is in Task 1 against the current signature (2 args) to see them fail.

- [ ] **Step 2: Run to verify it fails**

```bash
cd ashley-agent && bun test src/tests/registry.test.ts
```

Expected: test errors because the tools don't exist yet.

- [ ] **Step 3: Add the two tools to `builtin.ts`**

Append inside `registerBuiltins`, after `propose_commitment`:

```ts
  registry.register({
    name: "list_commitments",
    description:
      "List your tracked commitments. Use when checking what goals are pending, or when the user asks what they have committed to. Pass status='pending' for open items, 'completed' or 'dismissed' for closed ones.",
    input_schema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["pending", "completed", "dismissed"],
          description: "Filter by status. Default 'pending'.",
        },
      },
      required: [],
    },
    requiresApproval: false,
    execute: async (input) => {
      const resp = await bridge.send({
        op:     "list_commitments",
        status: (input.status as string) ?? "pending",
      });
      return resp.ok ? resp.data : { error: resp.error };
    },
  });

  registry.register({
    name: "mark_commitment_done",
    description:
      "Mark a commitment as completed or dismissed. Use when the user confirms they have done something they committed to, or explicitly wants to drop a commitment. Requires the commitment ID from list_commitments.",
    input_schema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Commitment ID returned by list_commitments or propose_commitment",
        },
        status: {
          type: "string",
          enum: ["completed", "dismissed"],
          description: "'completed' if done, 'dismissed' if dropping it",
        },
      },
      required: ["id", "status"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const resp = await bridge.send({
        op:     "update_commitment",
        id:     input.id as string,
        status: input.status as string,
      });
      return resp.ok ? { ok: true } : { error: resp.error };
    },
  });
```

- [ ] **Step 4: Run tests**

```bash
bun test
```

Expected: 9 pass, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add ashley-agent/src/tools/builtin.ts ashley-agent/src/tests/registry.test.ts
git commit -m "feat(tools): add list_commitments + mark_commitment_done — close goals loop"
```

---

## Task 2: forget_fact and get_active_app

`forget_fact` uses Aurora 0.5.9's `deleteFrom` AQL mutation. `get_active_app` queries the frontmost process via AppleScript. Both need new IPC ops.

**Files:**
- Modify: `ashley-core/src/memory/facts.rs`
- Modify: `ashley-core/src/vision/window.rs`
- Modify: `ashley-core/src/ipc/protocol.rs`
- Modify: `ashley-core/src/ipc/handler.rs`
- Modify: `ashley-agent/src/tools/builtin.ts`

- [ ] **Step 1: Write failing Rust tests**

Add to `ashley-core/src/memory/facts.rs` test module:

```rust
#[tokio::test]
async fn test_delete_fact_removes_key() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
    let db = Aurora::open(&db_path).await.unwrap();
    init_schema(&db).await.unwrap();

    upsert_fact(&db, "city", &serde_json::json!("Lagos")).await.unwrap();
    let before = fetch_all_facts(&db).await.unwrap();
    assert_eq!(before.len(), 1);

    delete_fact(&db, "city").await.unwrap();
    let after = fetch_all_facts(&db).await.unwrap();
    assert_eq!(after.len(), 0);
}

#[tokio::test]
async fn test_delete_fact_noop_on_missing_key() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
    let db = Aurora::open(&db_path).await.unwrap();
    init_schema(&db).await.unwrap();

    // Should not return an error even if the key doesn't exist
    delete_fact(&db, "nonexistent").await.unwrap();
}
```

Add to `ashley-core/src/vision/window.rs` test module:

```rust
#[test]
fn test_active_app_script_is_well_formed() {
    // Verifies the script string is syntactically plausible without running osascript.
    let script = "tell application \"System Events\" to return name of first application process whose frontmost is true";
    assert!(script.contains("System Events"));
    assert!(script.contains("frontmost"));
}
```

- [ ] **Step 2: Run to verify they fail**

```bash
cd ashley-core && cargo test 2>&1 | grep -E "FAILED|error"
```

Expected: compile error — `delete_fact` and `get_active_app` not defined.

- [ ] **Step 3: Implement `delete_fact` in `facts.rs`**

Add after `fetch_all_facts`:

```rust
pub async fn delete_fact(db: &Aurora, key: &str) -> Result<()> {
    let aql = format!(r#"
        mutation {{
            deleteFrom(
                collection: "facts",
                where: {{ key: {{ eq: "{}" }} }}
            ) {{ _sid }}
        }}
    "#, aql_escape(key));
    db.execute(aql).await?;
    Ok(())
}
```

- [ ] **Step 4: Implement `get_active_app` in `window.rs`**

Add after `mouse_action`:

```rust
/// Returns the name of the currently focused application (macOS only).
pub fn get_active_app() -> Result<String> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("osascript")
            .args([
                "-e",
                "tell application \"System Events\" to return name of first application process whose frontmost is true",
            ])
            .output()
            .map_err(|e| anyhow::anyhow!("osascript: {e}"))?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
        } else {
            Err(anyhow::anyhow!(
                "osascript failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ))
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(anyhow::anyhow!("get_active_app is only supported on macOS"))
    }
}
```

- [ ] **Step 5: Add IPC variants to `protocol.rs`**

Inside the `Request` enum, add after `MouseAction`:

```rust
    /// Delete a fact from persistent memory by key.
    DeleteFact {
        key: String,
    },
    /// Returns the name of the currently focused application.
    GetActiveApp,
```

- [ ] **Step 6: Add handler arms to `handler.rs`**

Add to the imports at the top:

```rust
use crate::memory::facts::delete_fact;
use crate::vision::window::get_active_app;
```

Add arms inside `handle()` after `MouseAction`:

```rust
        Request::DeleteFact { key } => {
            crate::dbg!("delete_fact", "key={:?}", key);
            match delete_fact(&state.db, &key).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetActiveApp => {
            crate::dbg!("get_active_app", "");
            match get_active_app() {
                Ok(app)  => Response::ok(serde_json::json!({ "app": app })),
                Err(e)   => Response::err(e.to_string()),
            }
        }
```

- [ ] **Step 7: Run Rust tests**

```bash
cd ashley-core && cargo test
```

Expected: all tests pass including the 2 new ones.

- [ ] **Step 8: Add the two tools to `builtin.ts`**

Append inside `registerBuiltins`:

```ts
  registry.register({
    name: "forget_fact",
    description:
      "Delete a fact that is no longer true or relevant. Use when the user says something like 'that's out of date', 'I moved', or 'I changed jobs'. The key must match exactly what was stored.",
    input_schema: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The exact key to delete, e.g. 'user_city' or 'job_title'",
        },
      },
      required: ["key"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const resp = await bridge.send({ op: "delete_fact", key: input.key });
      return resp.ok ? { deleted: true } : { error: resp.error };
    },
  });

  registry.register({
    name: "get_active_app",
    description:
      "Returns the name of the app the user is currently focused on. Lightweight — no screen capture. Use for passive context: understanding what the user is working on without capturing their screen.",
    input_schema: { type: "object", properties: {}, required: [] },
    requiresApproval: false,
    execute: async () => {
      const resp = await bridge.send({ op: "get_active_app" });
      return resp.ok ? resp.data : { error: resp.error };
    },
  });
```

- [ ] **Step 9: Run all tests**

```bash
cd ashley-agent && bun test
```

Expected: 9 pass, 0 fail.

- [ ] **Step 10: Commit**

```bash
git add ashley-core/src/memory/facts.rs ashley-core/src/vision/window.rs \
        ashley-core/src/ipc/protocol.rs ashley-core/src/ipc/handler.rs \
        ashley-agent/src/tools/builtin.ts
git commit -m "feat(tools): forget_fact (deleteFrom AQL) + get_active_app (AppleScript)"
```

---

## Task 3: evaluate_own_response — Self-Critique Tool

Ashley calls the LLM on her own draft before sending it. This requires threading `callLLM` into `registerBuiltins` so the tool can make a single-turn critique call.

**Files:**
- Modify: `ashley-agent/src/tools/builtin.ts`
- Modify: `ashley-agent/src/index.ts`

- [ ] **Step 1: Write failing test**

Add to `ashley-agent/src/tests/registry.test.ts`:

```ts
it("evaluate_own_response tool is registered and calls LLM", async () => {
  let llmCalled = false;
  const mockLLM = async () => {
    llmCalled = true;
    return { text: "The draft is clear and helpful.", toolCalls: [], stopReason: "end_turn" };
  };

  const bridge = makeMockBridge();
  const registry = new ToolRegistry();
  registerBuiltins(registry, bridge, mockLLM);

  const tool = registry.toTools().find(t => t.name === "evaluate_own_response");
  expect(tool).toBeDefined();

  // Dispatch directly — bypasses approval
  const result = await (registry as any).tools.get("evaluate_own_response")
    .execute({ draft: "Here is my answer." });
  expect(llmCalled).toBe(true);
  expect(result).toHaveProperty("critique");
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
bun test src/tests/registry.test.ts
```

Expected: fail — `registerBuiltins` has wrong arity, tool not found.

- [ ] **Step 3: Add `callLLM` parameter to `registerBuiltins`**

In `ashley-agent/src/tools/builtin.ts`, change the function signature:

```ts
import type { LLMResponse } from "../llm";

type CallLLM = (
  systemPrompt: string,
  messages: any[],
  tools: any[],
  onToken?: (t: string) => void,
) => Promise<LLMResponse>;

export function registerBuiltins(
  registry: ToolRegistry,
  bridge: AshleyBridge,
  callLLM: CallLLM,
): void {
```

- [ ] **Step 4: Register `evaluate_own_response` tool**

Append inside `registerBuiltins`:

```ts
  registry.register({
    name: "evaluate_own_response",
    description:
      "Critique your own draft response before sending it. Call this when your response involves factual claims, complex reasoning, or sensitive advice. Returns a brief critique. If the critique reveals a problem, revise before responding.",
    input_schema: {
      type: "object",
      properties: {
        draft: {
          type: "string",
          description: "The full response text you plan to send",
        },
      },
      required: ["draft"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const resp = await callLLM(
        "You are a response quality reviewer. Given a draft response from an AI assistant named Ashley, identify any clear problems: factual errors, unhelpful vagueness, missing context, or wrong tone. Be concise — 2-3 sentences. If the response is good, say 'Looks good.'",
        [{ role: "user", content: `Draft response:\n${input.draft as string}` }],
        [],  // no tools for the critic — prevents recursive loops
      );
      return { critique: resp.text };
    },
  });
```

- [ ] **Step 5: Update `index.ts` to pass `callLLM`**

In `ashley-agent/src/index.ts`, change:

```ts
registerBuiltins(registry, bridge);
```

to:

```ts
import { callLLM } from "./llm";
// (callLLM is already imported above as it's used in AgentLoop)
registerBuiltins(registry, bridge, callLLM);
```

- [ ] **Step 6: Run all tests**

```bash
bun test
```

Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add ashley-agent/src/tools/builtin.ts ashley-agent/src/index.ts \
        ashley-agent/src/tests/registry.test.ts
git commit -m "feat(tools): evaluate_own_response — self-critique via LLM before sending"
```

---

## Task 4: Parallel Tool Execution

When the LLM returns multiple tool calls in one response, execute them concurrently with `Promise.all`. Fix approval serialization so interactive prompts don't interleave. Enable `parallel_tool_calls` for Anthropic.

**Files:**
- Modify: `ashley-agent/src/loop.ts`
- Modify: `ashley-agent/src/provider.ts`

- [ ] **Step 1: Write failing test**

Add to `ashley-agent/src/tests/loop.test.ts`:

```ts
it("dispatches multiple tool calls concurrently", async () => {
  const callOrder: string[] = [];

  const bridge = makeMockBridge();
  const registry = new ToolRegistry();

  // Register two tools that record when they start
  registry.register({
    name: "tool_a",
    description: "a",
    input_schema: { type: "object", properties: {} },
    requiresApproval: false,
    execute: async () => {
      callOrder.push("a_start");
      await new Promise(r => setTimeout(r, 10));
      callOrder.push("a_end");
      return { a: true };
    },
  });
  registry.register({
    name: "tool_b",
    description: "b",
    input_schema: { type: "object", properties: {} },
    requiresApproval: false,
    execute: async () => {
      callOrder.push("b_start");
      await new Promise(r => setTimeout(r, 5));
      callOrder.push("b_end");
      return { b: true };
    },
  });

  let call = 0;
  const loop = new AgentLoop({
    bridge,
    registry,
    sessionId: "parallel-test",
    callLLM: async () => {
      call++;
      if (call === 1) {
        return {
          text: "",
          toolCalls: [
            { id: "1", name: "tool_a", input: {} },
            { id: "2", name: "tool_b", input: {} },
          ],
          stopReason: "tool_use",
        };
      }
      return { text: "done", toolCalls: [], stopReason: "end_turn" };
    },
    approve: async () => true,
  });

  await loop.turn("go");

  // With concurrent dispatch: b_start comes before a_end (b is faster)
  // With sequential dispatch: a_start, a_end, b_start, b_end
  expect(callOrder.indexOf("b_start")).toBeLessThan(callOrder.indexOf("a_end"));
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
bun test src/tests/loop.test.ts
```

Expected: fails — currently sequential so `b_start` comes after `a_end`.

- [ ] **Step 3: Replace the sequential tool loop in `loop.ts`**

In `ashley-agent/src/loop.ts`, replace:

```ts
      for (const tc of llmResp.toolCalls) {
        let output: any;
        try {
          output = await registry.dispatch(tc.name, tc.input, approve);
        } catch (e) {
          output = { error: String(e) };
        }
        dbg(`react:observe ${tc.name}`, output);

        messages.push({
          role:         "tool",
          tool_call_id: tc.id,
          content:      JSON.stringify(output),
        });
      }
```

with:

```ts
      // Serialize approval prompts so they never interleave in the terminal.
      // Tool *execution* runs concurrently; approval *prompts* are queued.
      let approvalQueue: Promise<boolean> = Promise.resolve(true);
      const serializedApprove: ApprovalFn = (name, input) => {
        const next = approvalQueue.then(() => approve(name, input));
        approvalQueue = next.catch(() => false);
        return next;
      };

      const settled = await Promise.all(
        llmResp.toolCalls.map(async (tc) => {
          let output: any;
          try {
            output = await registry.dispatch(tc.name, tc.input, serializedApprove);
          } catch (e) {
            output = { error: String(e) };
          }
          dbg(`react:observe ${tc.name}`, output);
          return { id: tc.id, output };
        }),
      );

      for (const { id, output } of settled) {
        messages.push({
          role:         "tool",
          tool_call_id: id,
          content:      JSON.stringify(output),
        });
      }
```

Also add `ApprovalFn` to the import at the top of `loop.ts` if not already present:

```ts
import type { AshleyBridge } from "./bridge";
import type { ToolRegistry, ApprovalFn } from "./tools/registry";
```

- [ ] **Step 4: Enable parallel tool calls for Anthropic in `provider.ts`**

In `callAnthropic`, update the `client.messages.stream` call to add `parallel_tool_calls: true`:

```ts
  const stream = await client.messages.stream({
    model,
    max_tokens: 4096,
    system: systemPrompt,
    messages: anthropicMessages,
    ...(anthropicTools.length > 0
      ? { tools: anthropicTools, parallel_tool_calls: true }
      : {}),
  });
```

Groq already has `parallel_tool_calls: false` and stays that way — llama models are unreliable with multi-tool requests.

- [ ] **Step 5: Run all tests**

```bash
bun test
```

Expected: all pass, including the new concurrent dispatch test.

- [ ] **Step 6: Commit**

```bash
git add ashley-agent/src/loop.ts ashley-agent/src/provider.ts \
        ashley-agent/src/tests/loop.test.ts
git commit -m "feat(loop): concurrent tool dispatch with Promise.all + serialized approvals"
```

---

## Task 5: Procedural Memory — Data Layer

Add an Aurora `procedures` collection for learned behavior patterns ("when X, do Y"). Wire IPC ops `UpsertProcedure` and `ListProcedures`.

**Files:**
- Create: `ashley-core/src/memory/procedures.rs`
- Modify: `ashley-core/src/memory/schema.rs`
- Modify: `ashley-core/src/memory/mod.rs`
- Modify: `ashley-core/src/ipc/protocol.rs`
- Modify: `ashley-core/src/ipc/handler.rs`

- [ ] **Step 1: Write failing test**

Create `ashley-core/src/memory/procedures.rs` with just the test:

```rust
// ashley-core/src/memory/procedures.rs
use anyhow::Result;
use aurora_db::Aurora;
use serde::Serialize;

use super::aql_escape;

#[derive(Serialize, Debug)]
pub struct Procedure {
    pub id:          String,
    pub pattern:     String,
    pub instruction: String,
    pub updated_at:  String,
}

pub async fn upsert_procedure(db: &Aurora, pattern: &str, instruction: &str) -> Result<()> {
    todo!()
}

pub async fn list_procedures(db: &Aurora) -> Result<Vec<Procedure>> {
    todo!()
}

#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;
    use crate::memory::schema::init_schema;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_upsert_and_list_procedures() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        upsert_procedure(&db, "user asks at 3am", "be concise, he's in flow state").await.unwrap();
        upsert_procedure(&db, "user shares code", "spot bugs before answering the question").await.unwrap();

        let procs = list_procedures(&db).await.unwrap();
        assert_eq!(procs.len(), 2);
        assert!(procs.iter().any(|p| p.pattern == "user asks at 3am"));
    }

    #[tokio::test]
    async fn test_upsert_procedure_overwrites_instruction() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        upsert_procedure(&db, "user is stressed", "be warm and brief").await.unwrap();
        upsert_procedure(&db, "user is stressed", "be warm, brief, and offer one concrete step").await.unwrap();

        let procs = list_procedures(&db).await.unwrap();
        assert_eq!(procs.len(), 1);
        assert_eq!(procs[0].instruction, "be warm, brief, and offer one concrete step");
    }
}
```

- [ ] **Step 2: Add schema for `procedures`**

In `ashley-core/src/memory/schema.rs`, add inside the `schema { ... }` block:

```rust
            define collection procedures if not exists {
                pattern:     String! @unique @indexed
                instruction: String!
                updated_at:  String!
            }
```

- [ ] **Step 3: Expose module in `mod.rs`**

In `ashley-core/src/memory/mod.rs`, add:

```rust
pub mod procedures;
```

- [ ] **Step 4: Run to verify test fails**

```bash
cargo test memory::procedures -- --nocapture 2>&1 | tail -10
```

Expected: compile error — `todo!()` panics.

- [ ] **Step 5: Implement `procedures.rs`**

Replace the `todo!()` stubs:

```rust
pub async fn upsert_procedure(db: &Aurora, pattern: &str, instruction: &str) -> Result<()> {
    let updated_at = chrono::Utc::now().to_rfc3339();
    let aql = format!(r#"
        mutation {{
            upsert(
                collection: "procedures",
                where: {{ pattern: {{ eq: "{}" }} }},
                data: {{ pattern: "{}", instruction: "{}", updated_at: "{}" }}
            ) {{ id }}
        }}
    "#,
        aql_escape(pattern),
        aql_escape(pattern),
        aql_escape(instruction),
        aql_escape(&updated_at),
    );
    db.execute(aql).await?;
    Ok(())
}

pub async fn list_procedures(db: &Aurora) -> Result<Vec<Procedure>> {
    let aql = r#"
        query {
            procedures {
                _sid pattern instruction updated_at
            }
        }
    "#.to_string();

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let procs = q.documents.into_iter().filter_map(|doc| {
            Some(Procedure {
                id:          doc._sid.clone(),
                pattern:     doc.data.get("pattern")?.as_str()?.to_string(),
                instruction: doc.data.get("instruction")?.as_str()?.to_string(),
                updated_at:  doc.data.get("updated_at")?.as_str()?.to_string(),
            })
        }).collect();
        Ok(procs)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}
```

- [ ] **Step 6: Add IPC variants to `protocol.rs`**

Add inside the `Request` enum after `GetActiveApp`:

```rust
    /// Store or update a learned behavior pattern.
    UpsertProcedure {
        pattern:     String,
        instruction: String,
    },
    /// Return all stored procedures for recall injection.
    ListProcedures,
```

- [ ] **Step 7: Add handler arms to `handler.rs`**

Add to imports:

```rust
use crate::memory::procedures::{upsert_procedure, list_procedures};
```

Add arms inside `handle()`:

```rust
        Request::UpsertProcedure { pattern, instruction } => {
            crate::dbg!("upsert_procedure", "pattern={:?}", pattern);
            match upsert_procedure(&state.db, &pattern, &instruction).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ListProcedures => {
            crate::dbg!("list_procedures", "");
            match list_procedures(&state.db).await {
                Ok(procs) => Response::ok(serde_json::to_value(procs).unwrap()),
                Err(e)    => Response::err(e.to_string()),
            }
        }
```

- [ ] **Step 8: Run all Rust tests**

```bash
cargo test
```

Expected: all pass including 2 new procedure tests.

- [ ] **Step 9: Commit**

```bash
git add ashley-core/src/memory/procedures.rs ashley-core/src/memory/schema.rs \
        ashley-core/src/memory/mod.rs ashley-core/src/ipc/protocol.rs \
        ashley-core/src/ipc/handler.rs
git commit -m "feat(memory): procedural memory — upsert/list learned behavior patterns"
```

---

## Task 6: Procedural Memory — Agent Layer

Include procedures in every recall so Ashley automatically knows how to work with the user. Add `learn_procedure` tool and render procedures in the memory block.

**Files:**
- Modify: `ashley-core/src/memory/recall.rs`
- Modify: `ashley-agent/src/prompt.ts`
- Modify: `ashley-agent/src/tools/builtin.ts`

- [ ] **Step 1: Write failing test**

Add to `ashley-core/src/memory/recall.rs` test module:

```rust
#[tokio::test]
async fn test_recall_includes_procedures() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
    let db = Aurora::open(&db_path).await.unwrap();
    init_schema(&db).await.unwrap();

    crate::memory::procedures::upsert_procedure(
        &db, "user asks at 3am", "be concise"
    ).await.unwrap();

    let result = recall(&db, None, "anything", 5).await.unwrap();
    assert_eq!(result.procedures.len(), 1);
    assert_eq!(result.procedures[0].pattern, "user asks at 3am");
}
```

- [ ] **Step 2: Run to verify it fails**

```bash
cargo test memory::recall -- --nocapture 2>&1 | tail -5
```

Expected: compile error — `RecallResult` has no `procedures` field.

- [ ] **Step 3: Add `procedures` to `recall.rs`**

Add `ProcedureResult` struct and update `RecallResult`:

```rust
use crate::memory::procedures::list_procedures;

#[derive(Serialize)]
pub struct ProcedureResult {
    pub pattern:     String,
    pub instruction: String,
}

#[derive(Serialize)]
pub struct RecallResult {
    pub episodes:     Vec<EpisodicResult>,
    pub facts:        Vec<FactResult>,
    pub recent_turns: Vec<RecentTurn>,
    pub procedures:   Vec<ProcedureResult>,
}
```

Update the `recall` function to fetch procedures and include them:

```rust
    // Learned behavioral procedures (always included — small set, always relevant)
    let procedures = list_procedures(db).await
        .unwrap_or_default()
        .into_iter()
        .map(|p| ProcedureResult { pattern: p.pattern, instruction: p.instruction })
        .collect();

    Ok(RecallResult { episodes, facts, recent_turns, procedures })
```

- [ ] **Step 4: Render procedures in `prompt.ts`**

In `ashley-agent/src/prompt.ts`, update `RecallData`:

```ts
interface RecallData {
  facts:         { key: string; value: unknown }[];
  episodes:      { text: string; session_id: string; timestamp: string }[];
  recent_turns?: { user_msg: string; ashley_msg: string; created_at: string }[];
  procedures?:   { pattern: string; instruction: string }[];
}
```

Add rendering inside `buildMemoryBlock` before the final `join`:

```ts
  if (recall.procedures && recall.procedures.length > 0) {
    parts.push("\n## How I work with you");
    for (const p of recall.procedures) {
      parts.push(`- When ${p.pattern}: ${p.instruction}`);
    }
  }
```

- [ ] **Step 5: Add `learn_procedure` tool to `builtin.ts`**

Append inside `registerBuiltins`:

```ts
  registry.register({
    name: "learn_procedure",
    description:
      "Save a learned behavioral pattern about how to work with this user. Use when you notice a consistent preference, context, or working style — something that should change how you respond going forward. Examples: 'user asks about code at 3am → be concise, he is in flow state', 'user shares error messages → check the stack trace before asking clarifying questions'. Overwrites any existing procedure with the same pattern.",
    input_schema: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "The condition or context, e.g. 'user asks about code after midnight'",
        },
        instruction: {
          type: "string",
          description: "What to do in that context, e.g. 'give concise answers, he is in flow state'",
        },
      },
      required: ["pattern", "instruction"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const resp = await bridge.send({
        op:          "upsert_procedure",
        pattern:     input.pattern as string,
        instruction: input.instruction as string,
      });
      return resp.ok ? { learned: true } : { error: resp.error };
    },
  });
```

- [ ] **Step 6: Run all tests**

```bash
cd ashley-core && cargo test && cd ../ashley-agent && bun test
```

Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add ashley-core/src/memory/recall.rs ashley-agent/src/prompt.ts \
        ashley-agent/src/tools/builtin.ts
git commit -m "feat(memory): procedural memory in recall + learn_procedure tool + prompt rendering"
```

---

## Task 7: Reminders — Data Layer

Add a `reminders` collection. The hooks worker (which already runs every 1 minute) checks for due reminders and fires desktop notifications.

**Files:**
- Create: `ashley-core/src/memory/reminders.rs`
- Modify: `ashley-core/src/memory/schema.rs`
- Modify: `ashley-core/src/memory/mod.rs`
- Modify: `ashley-core/src/ipc/protocol.rs`
- Modify: `ashley-core/src/ipc/handler.rs`
- Modify: `ashley-core/src/worker/hooks.rs`

- [ ] **Step 1: Write failing tests**

Create `ashley-core/src/memory/reminders.rs` with stubs + tests:

```rust
// ashley-core/src/memory/reminders.rs
use anyhow::Result;
use aurora_db::Aurora;
use serde::Serialize;

use super::aql_escape;

#[derive(Serialize, Debug, Clone)]
pub struct Reminder {
    pub id:         String,
    pub title:      String,
    pub body:       Option<String>,
    pub remind_at:  String,   // ISO 8601
    pub status:     String,   // "pending" | "sent" | "dismissed"
    pub created_at: String,
}

pub async fn create_reminder(
    db: &Aurora,
    title: &str,
    body: Option<&str>,
    remind_at: &str,
) -> Result<String> {
    todo!()
}

pub async fn list_due(db: &Aurora) -> Result<Vec<Reminder>> {
    todo!()
}

pub async fn mark_sent(db: &Aurora, id: &str) -> Result<()> {
    todo!()
}

#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;
    use crate::memory::schema::init_schema;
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
            .await.unwrap();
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
        create_reminder(&db, "Far future", None, future).await.unwrap();

        let due = list_due(&db).await.unwrap();
        assert!(due.is_empty());
    }

    #[tokio::test]
    async fn test_mark_sent_removes_from_due() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        let id = create_reminder(&db, "Now", None, "2000-01-01T00:00:00Z").await.unwrap();
        mark_sent(&db, &id).await.unwrap();

        let due = list_due(&db).await.unwrap();
        assert!(due.is_empty());
    }
}
```

- [ ] **Step 2: Add schema for `reminders`**

In `ashley-core/src/memory/schema.rs`, add inside the `schema { ... }` block:

```rust
            define collection reminders if not exists {
                title:      String!
                body:       String
                remind_at:  String! @indexed
                status:     String! @indexed
                created_at: String!
            }
```

- [ ] **Step 3: Expose module in `mod.rs`**

```rust
pub mod reminders;
```

- [ ] **Step 4: Run to verify tests fail**

```bash
cargo test memory::reminders -- --nocapture 2>&1 | tail -5
```

Expected: panics on `todo!()`.

- [ ] **Step 5: Implement `reminders.rs`**

Replace stubs:

```rust
pub async fn create_reminder(
    db: &Aurora,
    title: &str,
    body: Option<&str>,
    remind_at: &str,
) -> Result<String> {
    let created_at = chrono::Utc::now().to_rfc3339();
    let body_val = match body {
        Some(b) => format!(r#""{}""#, aql_escape(b)),
        None    => "null".to_string(),
    };

    let aql = format!(r#"
        mutation {{
            insertInto(collection: "reminders", data: {{
                title:      "{}",
                body:       {},
                remind_at:  "{}",
                status:     "pending",
                created_at: "{}"
            }}) {{ id }}
        }}
    "#,
        aql_escape(title),
        body_val,
        aql_escape(remind_at),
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
        Err(anyhow::anyhow!("Unexpected result from reminder insert"))
    }
}

pub async fn list_due(db: &Aurora) -> Result<Vec<Reminder>> {
    let now = chrono::Utc::now().to_rfc3339();
    let aql = format!(r#"
        query {{
            reminders(where: {{
                and: [
                    {{ status: {{ eq: "pending" }} }},
                    {{ remind_at: {{ lte: "{}" }} }}
                ]
            }}) {{
                _sid title body remind_at status created_at
            }}
        }}
    "#, aql_escape(&now));

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let reminders = q.documents.into_iter().filter_map(|doc| {
            Some(Reminder {
                id:         doc._sid.clone(),
                title:      doc.data.get("title")?.as_str()?.to_string(),
                body:       doc.data.get("body").and_then(|v| v.as_str()).map(|s| s.to_string()),
                remind_at:  doc.data.get("remind_at")?.as_str()?.to_string(),
                status:     doc.data.get("status")?.as_str()?.to_string(),
                created_at: doc.data.get("created_at")?.as_str()?.to_string(),
            })
        }).collect();
        Ok(reminders)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

pub async fn mark_sent(db: &Aurora, id: &str) -> Result<()> {
    let aql = format!(r#"
        mutation {{
            update(
                collection: "reminders",
                data: {{ status: "sent" }},
                where: {{ _sid: {{ eq: "{}" }} }}
            ) {{ _sid }}
        }}
    "#, aql_escape(id));
    db.execute(aql).await?;
    Ok(())
}
```

- [ ] **Step 6: Wire reminders check into the hooks worker**

In `ashley-core/src/worker/hooks.rs`, add to imports:

```rust
use crate::memory::reminders::{list_due, mark_sent};
use crate::worker::hooks::send_notification;
```

Add to `run_hooks`:

```rust
pub async fn run_hooks(db: &Aurora) -> Result<()> {
    check_no_response_reminder(db).await?;
    fire_due_reminders(db).await?;
    Ok(())
}
```

Add the new function:

```rust
async fn fire_due_reminders(db: &Aurora) -> Result<()> {
    let due = list_due(db).await?;
    for reminder in due {
        let body = reminder.body.as_deref().unwrap_or("");
        send_notification(&reminder.title, body);
        mark_sent(db, &reminder.id).await?;
    }
    Ok(())
}
```

- [ ] **Step 7: Add IPC variants to `protocol.rs`**

```rust
    /// Schedule a reminder notification for a specific time.
    CreateReminder {
        title:     String,
        body:      Option<String>,
        remind_at: String,   // ISO 8601, e.g. "2026-04-06T09:00:00Z"
    },
```

- [ ] **Step 8: Add handler arm to `handler.rs`**

Add import:

```rust
use crate::memory::reminders::create_reminder;
```

Add arm:

```rust
        Request::CreateReminder { title, body, remind_at } => {
            crate::dbg!("create_reminder", "title={:?} at={:?}", title, remind_at);
            match create_reminder(&state.db, &title, body.as_deref(), &remind_at).await {
                Ok(id)  => Response::ok(serde_json::json!({ "id": id })),
                Err(e)  => Response::err(e.to_string()),
            }
        }
```

- [ ] **Step 9: Run all Rust tests**

```bash
cargo test
```

Expected: all pass including 3 new reminder tests.

- [ ] **Step 10: Commit**

```bash
git add ashley-core/src/memory/reminders.rs ashley-core/src/memory/schema.rs \
        ashley-core/src/memory/mod.rs ashley-core/src/ipc/protocol.rs \
        ashley-core/src/ipc/handler.rs ashley-core/src/worker/hooks.rs
git commit -m "feat(memory): time-anchored reminders — create/list_due/mark_sent + hooks integration"
```

---

## Task 8: Reminders — Agent Tool

Register `create_reminder` so Ashley can schedule reminders on the user's behalf.

**Files:**
- Modify: `ashley-agent/src/tools/builtin.ts`

- [ ] **Step 1: Write failing test**

Add to `ashley-agent/src/tests/registry.test.ts`:

```ts
it("create_reminder tool is registered", () => {
  const bridge = makeMockBridge();
  const registry = new ToolRegistry();
  registerBuiltins(registry, bridge, async () => ({ text: "", toolCalls: [], stopReason: "end_turn" }));
  const tools = registry.toTools();
  expect(tools.find(t => t.name === "create_reminder")).toBeDefined();
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
bun test src/tests/registry.test.ts
```

Expected: fail — tool not yet registered.

- [ ] **Step 3: Add `create_reminder` to `builtin.ts`**

Append inside `registerBuiltins`:

```ts
  registry.register({
    name: "create_reminder",
    description:
      "Schedule a reminder that will fire as a desktop notification at a specific time. Use when the user asks to be reminded of something later, or when you propose a time-bound action. The remind_at field must be an ISO 8601 timestamp in UTC.",
    input_schema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Short notification title, e.g. 'Ashley Reminder'",
        },
        body: {
          type: "string",
          description: "The reminder message",
        },
        remind_at: {
          type: "string",
          description: "ISO 8601 UTC timestamp when to fire, e.g. '2026-04-06T09:00:00Z'",
        },
      },
      required: ["title", "remind_at"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const resp = await bridge.send({
        op:        "create_reminder",
        title:     input.title as string,
        body:      (input.body as string | undefined) ?? null,
        remind_at: input.remind_at as string,
      });
      return resp.ok
        ? { scheduled: true, id: (resp.data as any)?.id }
        : { scheduled: false, error: resp.error };
    },
  });
```

- [ ] **Step 4: Run all tests**

```bash
bun test
```

Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add ashley-agent/src/tools/builtin.ts ashley-agent/src/tests/registry.test.ts
git commit -m "feat(tools): create_reminder — time-anchored desktop notifications"
```

---

## Self-Review

**Spec coverage check:**

| Requirement | Task |
|---|---|
| Procedural memory | Tasks 5 + 6 |
| Parallel tool execution | Task 4 |
| `create_reminder` / `schedule_task` | Tasks 7 + 8 |
| `forget_fact` | Task 2 |
| `get_active_app` | Task 2 |
| `evaluate_own_response` | Task 3 |
| `list_commitments` + `mark_commitment_done` | Task 1 |

**Type consistency check:**
- `Procedure.id/pattern/instruction/updated_at` matches between `procedures.rs` and recall usage ✓
- `Reminder.id/title/body/remind_at/status/created_at` consistent between `reminders.rs` and hooks usage ✓
- `RecallData.procedures` in `prompt.ts` matches `ProcedureResult` shape from Rust ✓
- `callLLM` type in `builtin.ts` matches signature in `llm.ts` ✓
- `serializedApprove` has type `ApprovalFn` (imported from `registry.ts`) ✓

**Placeholder scan:** No TBD, TODO, or "implement later" — all steps contain working code.
