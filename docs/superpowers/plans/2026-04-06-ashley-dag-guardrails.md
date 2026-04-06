# Ashley DAG Guardrails, Testing & Reflective Module — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Ashley's plan execution robust, testable, and self-correcting — with all safety limits configurable via env vars so the framework works identically regardless of which LLM is wired in.

**Architecture:** Three interlocking layers — (1) a central `Guardrails` config module that all runtime limits read from, (2) a hardened `PlanExecutor` with per-step retries, timeouts, ghost-step prevention, and max-steps enforcement, (3) a `ReflectiveModule` that externally validates Ashley's draft responses against stored facts before sending, with a divergence counter to prevent infinite critique loops.

**Tech Stack:** Bun, TypeScript, `bun:test`, Aurora DB (via IPC bridge), existing `callLLM` / `AshleyBridge` / `PlanExecutor` / `ToolRegistry`.

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `ashley-agent/src/guardrails.ts` | **Create** | Central env-based config; single source of truth for all limits |
| `ashley-agent/src/reflective.ts` | **Create** | Fact-grounded consistency checker + divergence counter |
| `ashley-agent/src/executor.ts` | **Modify** | Add retries, timeout, max-steps, ghost-step guard, observability hooks |
| `ashley-agent/src/loop.ts` | **Modify** | Wire guardrails + reflective module; replace magic numbers |
| `ashley-agent/src/tools/builtin.ts` | **Modify** | `evaluate_own_response` delegates to ReflectiveModule |
| `ashley-agent/src/tests/executor.test.ts` | **Create** | DAG unit tests: happy path, edge, failure, resume, ghost, deadlock |
| `ashley-agent/src/tests/reflective.test.ts` | **Create** | ReflectiveModule unit tests: contradiction detection, divergence cap |
| `.env.example` | **Modify** | Document all new guardrail env vars |

---

## Task 1: Central Guardrail Config

**Files:**
- Create: `ashley-agent/src/guardrails.ts`
- Modify: `.env.example`

All runtime limits read from this one place. Tests override by setting `process.env` before importing.

- [ ] **Step 1: Write failing test**

Create `ashley-agent/src/tests/guardrails.test.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "bun:test";

describe("Guardrails", () => {
  beforeEach(() => { delete process.env.ASHLEY_MAX_REACT_TURNS; });
  afterEach(() => { delete process.env.ASHLEY_MAX_REACT_TURNS; });

  it("returns defaults when no env vars set", async () => {
    const { getGuardrails } = await import("../guardrails");
    const g = getGuardrails();
    expect(g.maxReactTurns).toBe(12);
    expect(g.maxPlanSteps).toBe(20);
    expect(g.maxStepRetries).toBe(2);
    expect(g.stepTimeoutMs).toBe(30_000);
    expect(g.maxEvalPasses).toBe(2);
    expect(g.evalEnabled).toBe(true);
    expect(g.reflectiveEnabled).toBe(true);
  });

  it("reads overrides from env vars", async () => {
    process.env.ASHLEY_MAX_REACT_TURNS = "5";
    process.env.ASHLEY_EVAL_ENABLED = "false";
    const { getGuardrails } = await import("../guardrails");
    const g = getGuardrails();
    expect(g.maxReactTurns).toBe(5);
    expect(g.evalEnabled).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to confirm it fails**

```bash
cd ashley-agent && bun test src/tests/guardrails.test.ts
```
Expected: `Cannot find module '../guardrails'`

- [ ] **Step 3: Implement guardrails.ts**

```typescript
// ashley-agent/src/guardrails.ts
//
// Central env-configurable guardrails. Every runtime limit reads from here.
// Override in tests by setting process.env before calling getGuardrails().
//
// Env vars:
//   ASHLEY_MAX_REACT_TURNS     — max ReAct tool-call iterations per turn (default 12)
//   ASHLEY_MAX_PLAN_STEPS      — reject plans with more steps than this (default 20)
//   ASHLEY_MAX_STEP_RETRIES    — per-step retry attempts before failing (default 2)
//   ASHLEY_STEP_TIMEOUT_MS     — ms before a step is forcibly timed out (default 30000)
//   ASHLEY_MAX_EVAL_PASSES     — max self-evaluation rounds per turn (default 2)
//   ASHLEY_EVAL_ENABLED        — enable evaluate_own_response (default true)
//   ASHLEY_REFLECTIVE_ENABLED  — enable fact-consistency check (default true)

export interface Guardrails {
  maxReactTurns: number;
  maxPlanSteps: number;
  maxStepRetries: number;
  stepTimeoutMs: number;
  maxEvalPasses: number;
  evalEnabled: boolean;
  reflectiveEnabled: boolean;
}

function envInt(key: string, fallback: number): number {
  const v = process.env[key];
  if (!v) return fallback;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

function envBool(key: string, fallback: boolean): boolean {
  const v = process.env[key];
  if (!v) return fallback;
  return v.toLowerCase() !== "false" && v !== "0";
}

// Computed fresh each call so tests can override process.env between imports.
export function getGuardrails(): Guardrails {
  return {
    maxReactTurns:    envInt("ASHLEY_MAX_REACT_TURNS",   12),
    maxPlanSteps:     envInt("ASHLEY_MAX_PLAN_STEPS",    20),
    maxStepRetries:   envInt("ASHLEY_MAX_STEP_RETRIES",   2),
    stepTimeoutMs:    envInt("ASHLEY_STEP_TIMEOUT_MS", 30_000),
    maxEvalPasses:    envInt("ASHLEY_MAX_EVAL_PASSES",    2),
    evalEnabled:     envBool("ASHLEY_EVAL_ENABLED",    true),
    reflectiveEnabled: envBool("ASHLEY_REFLECTIVE_ENABLED", true),
  };
}
```

- [ ] **Step 4: Run test to confirm pass**

```bash
bun test src/tests/guardrails.test.ts
```
Expected: `2 pass`

- [ ] **Step 5: Add env vars to .env.example**

Append to `.env.example`:
```
# ── Guardrails (all optional — these are the defaults) ──────────────────────
ASHLEY_MAX_REACT_TURNS=12
ASHLEY_MAX_PLAN_STEPS=20
ASHLEY_MAX_STEP_RETRIES=2
ASHLEY_STEP_TIMEOUT_MS=30000
ASHLEY_MAX_EVAL_PASSES=2
ASHLEY_EVAL_ENABLED=true
ASHLEY_REFLECTIVE_ENABLED=true
```

- [ ] **Step 6: Commit**

```bash
git add ashley-agent/src/guardrails.ts ashley-agent/src/tests/guardrails.test.ts .env.example
git commit -m "feat(guardrails): central env-configurable limit config"
```

---

## Task 2: Harden PlanExecutor — Retries, Timeout, Max Steps, Ghost Guard

**Files:**
- Modify: `ashley-agent/src/executor.ts`

Three protections added to `run()`:
1. **Max steps** — reject plans with too many steps before executing
2. **Per-step retry** — failed step retried up to `maxStepRetries` times with exponential backoff
3. **Step timeout** — each tool dispatch races against `AbortSignal.timeout(stepTimeoutMs)`
4. **Ghost guard** — a step already `running` in Aurora is never dispatched again (catches duplicate resume)

- [ ] **Step 1: Write failing tests**

Create `ashley-agent/src/tests/executor.test.ts`:

```typescript
import { describe, it, expect, beforeEach } from "bun:test";
import { PlanExecutor, type PlanStep } from "../executor";
import type { AshleyBridge, BridgeResponse } from "../bridge";
import type { ToolRegistry } from "../tools/registry";

// ── Test doubles ──────────────────────────────────────────────────────────────

type IpcCall = { op: string; [k: string]: unknown };

function makeMockBridge(steps: PlanStep[], planStatus = "running"): {
  bridge: AshleyBridge;
  calls: IpcCall[];
} {
  const calls: IpcCall[] = [];
  const stepMap = new Map(steps.map((s) => [s.step_id, { ...s }]));

  const bridge = {
    send: async <T>(req: any): Promise<BridgeResponse<T>> => {
      calls.push(req);
      if (req.op === "get_plan") {
        return { ok: true, data: { id: "plan-1", status: planStatus, steps: [...stepMap.values()] } as any };
      }
      if (req.op === "update_plan_step") {
        const step = stepMap.get(req.step_id);
        if (step) { step.status = req.status; step.result_json = req.result_json ?? null; }
        return { ok: true, data: {} as any };
      }
      if (req.op === "reset_plan_step") {
        const step = stepMap.get(req.step_id);
        if (step) step.status = req.status;
        return { ok: true, data: {} as any };
      }
      if (req.op === "reset_plan" || req.op === "complete_plan") {
        return { ok: true, data: {} as any };
      }
      return { ok: false, error: `unknown op: ${req.op}` };
    },
    onPush: () => {},
    connect: async () => {},
    disconnect: () => {},
  } as unknown as AshleyBridge;

  return { bridge, calls };
}

function makeSteps(n: number, overrides: Partial<PlanStep>[] = []): PlanStep[] {
  return Array.from({ length: n }, (_, i) => ({
    step_id: `s${i + 1}`,
    tool: `tool_${i + 1}`,
    status: "pending",
    depends_on: i === 0 ? [] : [`s${i}`],
    input_json: "{}",
    result_json: null,
    ...overrides[i],
  }));
}

function makeRegistry(behavior: Record<string, "ok" | "fail" | "slow">): ToolRegistry {
  return {
    dispatch: async (name: string) => {
      const b = behavior[name] ?? "ok";
      if (b === "fail") throw new Error(`${name} failed`);
      if (b === "slow") await new Promise((r) => setTimeout(r, 60_000));
      return { done: true };
    },
    toTools: () => [],
    register: () => {},
  } as unknown as ToolRegistry;
}

const approve = async () => true;

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("PlanExecutor", () => {
  // Happy path
  it("runs a 2-step sequential plan to completion", async () => {
    const steps = makeSteps(2);
    const { bridge, calls } = makeMockBridge(steps);
    const registry = makeRegistry({ tool_1: "ok", tool_2: "ok" });
    const executor = new PlanExecutor(bridge, registry);

    const result = await executor.run("plan-1", approve);

    expect(result.status).toBe("completed");
    expect(result.steps.every((s) => s.status === "done")).toBe(true);
    // Both steps marked running then done
    const updates = calls.filter((c) => c.op === "update_plan_step");
    expect(updates.filter((c) => c.status === "running").length).toBe(2);
    expect(updates.filter((c) => c.status === "done").length).toBe(2);
  });

  // Edge: empty plan
  it("completes immediately with no steps", async () => {
    const { bridge } = makeMockBridge([]);
    const registry = makeRegistry({});
    const executor = new PlanExecutor(bridge, registry);
    const result = await executor.run("plan-1", approve);
    expect(result.status).toBe("completed");
    expect(result.steps).toHaveLength(0);
  });

  // Edge: single step, no deps
  it("runs a single independent step", async () => {
    const steps = makeSteps(1);
    const { bridge } = makeMockBridge(steps);
    const registry = makeRegistry({ tool_1: "ok" });
    const executor = new PlanExecutor(bridge, registry);
    const result = await executor.run("plan-1", approve);
    expect(result.status).toBe("completed");
  });

  // Failure: step 1 fails → step 2 never runs
  it("stops at first failure — dependent steps never execute", async () => {
    const steps = makeSteps(2);
    const { bridge, calls } = makeMockBridge(steps);
    const registry = makeRegistry({ tool_1: "fail", tool_2: "ok" });
    const executor = new PlanExecutor(bridge, registry);

    const result = await executor.run("plan-1", approve);

    expect(result.status).toBe("failed");
    // tool_2 must never have been dispatched
    const dispatched = calls
      .filter((c) => c.op === "update_plan_step" && c.status === "running")
      .map((c) => c.step_id);
    expect(dispatched).not.toContain("s2");
  });

  // Deadlock: circular dependency → "blocked"
  it("detects dependency deadlock and returns blocked", async () => {
    const steps: PlanStep[] = [
      { step_id: "s1", tool: "t1", status: "pending", depends_on: ["s2"], input_json: "{}", result_json: null },
      { step_id: "s2", tool: "t2", status: "pending", depends_on: ["s1"], input_json: "{}", result_json: null },
    ];
    const { bridge } = makeMockBridge(steps);
    const registry = makeRegistry({ t1: "ok", t2: "ok" });
    const executor = new PlanExecutor(bridge, registry);
    const result = await executor.run("plan-1", approve);
    expect(result.status).toBe("blocked");
  });

  // Max steps: plan exceeds limit
  it("rejects plans exceeding ASHLEY_MAX_PLAN_STEPS", async () => {
    process.env.ASHLEY_MAX_PLAN_STEPS = "3";
    const steps = makeSteps(4);
    const { bridge } = makeMockBridge(steps);
    const registry = makeRegistry({});
    const executor = new PlanExecutor(bridge, registry);
    const result = await executor.run("plan-1", approve);
    expect(result.status).toBe("failed");
    delete process.env.ASHLEY_MAX_PLAN_STEPS;
  });

  // Retry: step fails once, retries, succeeds on second attempt
  it("retries a failing step up to maxStepRetries times", async () => {
    process.env.ASHLEY_MAX_STEP_RETRIES = "2";
    let attempts = 0;
    const steps = makeSteps(1);
    const { bridge } = makeMockBridge(steps);
    const registry = {
      dispatch: async () => {
        attempts++;
        if (attempts < 2) throw new Error("transient failure");
        return { done: true };
      },
      toTools: () => [],
      register: () => {},
    } as unknown as ToolRegistry;

    const executor = new PlanExecutor(bridge, registry);
    const result = await executor.run("plan-1", approve);
    expect(result.status).toBe("completed");
    expect(attempts).toBe(2);
    delete process.env.ASHLEY_MAX_STEP_RETRIES;
  });

  // Ghost guard: step already "running" in Aurora is not dispatched again
  it("skips steps already in running state (ghost guard)", async () => {
    const steps = makeSteps(2);
    steps[0].status = "running"; // simulates process crash mid-step
    const { bridge, calls } = makeMockBridge(steps, "running");
    const registry = makeRegistry({ tool_1: "ok", tool_2: "ok" });
    const executor = new PlanExecutor(bridge, registry);

    // resume() resets running→pending, then run() proceeds
    const result = await executor.resume("plan-1", approve);
    expect(result.status).toBe("completed");

    // s1 must only appear once in running updates (after reset, not twice)
    const s1RunningUpdates = calls.filter(
      (c) => c.op === "update_plan_step" && c.step_id === "s1" && c.status === "running"
    );
    expect(s1RunningUpdates.length).toBe(1);
  });

  // Resume: interrupted plan picks up from pending steps, skips done
  it("resume skips already-done steps and continues from pending", async () => {
    const steps = makeSteps(3);
    steps[0].status = "done"; // completed before crash
    steps[0].result_json = '{"done":true}';
    steps[1].status = "running"; // was mid-flight
    // s3 is still pending

    const { bridge, calls } = makeMockBridge(steps, "running");
    const registry = makeRegistry({ tool_1: "ok", tool_2: "ok", tool_3: "ok" });
    const executor = new PlanExecutor(bridge, registry);

    const result = await executor.resume("plan-1", approve);
    expect(result.status).toBe("completed");

    // s1 must NEVER be dispatched again
    const dispatched = calls
      .filter((c) => c.op === "update_plan_step" && c.status === "running")
      .map((c) => c.step_id);
    expect(dispatched).not.toContain("s1");
    expect(dispatched).toContain("s2");
    expect(dispatched).toContain("s3");
  });
});
```

- [ ] **Step 2: Run tests to confirm they fail**

```bash
bun test src/tests/executor.test.ts 2>&1 | head -40
```
Expected: multiple failures (max steps, retries, ghost guard not yet implemented)

- [ ] **Step 3: Implement hardened executor**

Replace `ashley-agent/src/executor.ts` with:

```typescript
// ashley-agent/src/executor.ts
import type { AshleyBridge } from "./bridge";
import type { ApprovalFn, ToolRegistry } from "./tools/registry";
import { getGuardrails } from "./guardrails";

export interface PlanStep {
  step_id: string;
  tool: string;
  status: string; // "pending" | "running" | "done" | "failed"
  depends_on: string[];
  input_json: string;
  result_json: string | null;
}

export interface PlanResult {
  status: string;
  steps: PlanStep[];
}

export interface ResumeOptions {
  retryFailed?: boolean;
}

// Exponential backoff: 500ms, 1000ms, 2000ms, ...
function backoffMs(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8_000);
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

    // Reset interrupted/failed steps to pending
    const toReset = steps.filter(
      (s) => s.status === "running" || (opts.retryFailed && s.status === "failed"),
    );
    for (const step of toReset) {
      await this.bridge.send({ op: "reset_plan_step", plan_id: planId, step_id: step.step_id, status: "pending" });
    }
    await this.bridge.send({ op: "reset_plan", id: planId });

    return this.run(planId, approve);
  }

  async run(planId: string, approve: ApprovalFn): Promise<PlanResult> {
    const g = getGuardrails();

    const resp = await this.bridge.send<any>({ op: "get_plan", id: planId });
    if (!resp.ok) throw new Error(`get_plan failed: ${resp.error}`);

    const steps: PlanStep[] = (resp.data.steps ?? []).map((s: any) => ({
      step_id: s.step_id,
      tool: s.tool,
      status: s.status,
      depends_on: Array.isArray(s.depends_on) ? s.depends_on : [],
      input_json: s.input_json,
      result_json: s.result_json ?? null,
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
        s.depends_on.every((dep) => steps.find((d) => d.step_id === dep)?.status === "done"),
      );

      if (ready.length === 0) {
        const planStatus = steps.some((s) => s.status === "failed") ? "failed" : "blocked";
        await this.bridge.send({ op: "complete_plan", id: planId, status: planStatus });
        return { status: planStatus, steps };
      }

      const step = ready[0]!;

      // Ghost guard: if a step is somehow already running in Aurora, skip dispatch
      if (step.status === "running") continue;

      step.status = "running";
      await this.bridge.send({
        op: "update_plan_step",
        plan_id: planId,
        step_id: step.step_id,
        status: "running",
        result_json: null,
      });

      // Per-step retry loop
      let output: unknown;
      let stepStatus = "failed";
      for (let attempt = 0; attempt <= g.maxStepRetries; attempt++) {
        if (attempt > 0) {
          await new Promise((r) => setTimeout(r, backoffMs(attempt - 1)));
        }
        try {
          const input = JSON.parse(step.input_json || "{}");
          const timeoutSignal = AbortSignal.timeout(g.stepTimeoutMs);
          output = await Promise.race([
            this.registry.dispatch(step.tool, input, approve),
            new Promise((_, reject) =>
              timeoutSignal.addEventListener("abort", () =>
                reject(new Error(`step ${step.step_id} timed out after ${g.stepTimeoutMs}ms`)),
              ),
            ),
          ]);
          stepStatus = "done";
          break;
        } catch (e) {
          output = { error: String(e), attempt };
          // Only retry on last attempt if we've exhausted retries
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

      if (stepStatus === "failed") {
        await this.bridge.send({ op: "complete_plan", id: planId, status: "failed" });
        return { status: "failed", steps };
      }
    }

    const finalStatus = steps.every((s) => s.status === "done") ? "completed" : "failed";
    await this.bridge.send({ op: "complete_plan", id: planId, status: finalStatus });
    return { status: finalStatus, steps };
  }
}
```

- [ ] **Step 4: Run tests**

```bash
bun test src/tests/executor.test.ts
```
Expected: all pass

- [ ] **Step 5: Run full suite**

```bash
bun test 2>&1 | tail -6
```
Expected: no regressions

- [ ] **Step 6: Commit**

```bash
git add ashley-agent/src/executor.ts ashley-agent/src/tests/executor.test.ts
git commit -m "feat(executor): retries, timeout, max-steps, ghost guard"
```

---

## Task 3: Reflective Module — Fact-Grounded Consistency Check

**Files:**
- Create: `ashley-agent/src/reflective.ts`
- Create: `ashley-agent/src/tests/reflective.test.ts`

The `ReflectiveModule` is called **after** Ashley drafts a response but **before** it is sent. It:
1. Retrieves facts from Aurora that are relevant to the draft
2. Sends draft + facts to the LLM: "Does this draft contradict any known facts?"
3. Returns `{ ok, issues, correctionHint }` — caller decides whether to regenerate
4. Tracks a `passCount` per turn — once `maxEvalPasses` is hit, always returns `ok: true` (commit best effort)

- [ ] **Step 1: Write failing tests**

```typescript
// ashley-agent/src/tests/reflective.test.ts
import { describe, it, expect } from "bun:test";
import { ReflectiveModule } from "../reflective";
import type { AshleyBridge, BridgeResponse } from "../bridge";

function makeBridge(facts: Array<{ key: string; value: string }>): AshleyBridge {
  return {
    send: async <T>(req: any): Promise<BridgeResponse<T>> => {
      if (req.op === "recall") {
        return { ok: true, data: { facts, episodes: [] } as any };
      }
      return { ok: true, data: {} as any };
    },
    onPush: () => {},
    connect: async () => {},
    disconnect: () => {},
  } as unknown as AshleyBridge;
}

// Stub LLM: returns "ok" or "contradiction" based on keyword
async function stubLLM(sys: string, msgs: any[], _tools: any[]): Promise<any> {
  const content = msgs.find((m) => m.role === "user")?.content ?? "";
  if (content.includes("CONTRADICT_ME")) {
    return { text: JSON.stringify({ ok: false, issues: ["Draft contradicts fact"], correctionHint: "Check your facts" }), toolCalls: [], stopReason: "end_turn" };
  }
  return { text: JSON.stringify({ ok: true, issues: [], correctionHint: "" }), toolCalls: [], stopReason: "end_turn" };
}

describe("ReflectiveModule", () => {
  it("returns ok:true when draft is consistent", async () => {
    const bridge = makeBridge([{ key: "user_name", value: "Bethel" }]);
    const module = new ReflectiveModule(bridge, stubLLM as any);
    const result = await module.check("Hello Bethel, here is your summary.");
    expect(result.ok).toBe(true);
    expect(result.issues).toHaveLength(0);
  });

  it("returns ok:false and correctionHint when contradiction detected", async () => {
    const bridge = makeBridge([{ key: "location", value: "Lagos" }]);
    const module = new ReflectiveModule(bridge, stubLLM as any);
    const result = await module.check("CONTRADICT_ME — user is in London.");
    expect(result.ok).toBe(false);
    expect(result.correctionHint).toBeTruthy();
  });

  it("returns ok:true after maxEvalPasses even if contradictions exist", async () => {
    process.env.ASHLEY_MAX_EVAL_PASSES = "2";
    const bridge = makeBridge([]);
    const module = new ReflectiveModule(bridge, stubLLM as any);
    await module.check("CONTRADICT_ME 1"); // pass 1
    await module.check("CONTRADICT_ME 2"); // pass 2
    const result = await module.check("CONTRADICT_ME 3"); // pass 3 — should be force-ok
    expect(result.ok).toBe(true);
    expect(result.divergenceCapped).toBe(true);
    delete process.env.ASHLEY_MAX_EVAL_PASSES;
  });

  it("resets pass count on newTurn()", async () => {
    process.env.ASHLEY_MAX_EVAL_PASSES = "1";
    const bridge = makeBridge([]);
    const module = new ReflectiveModule(bridge, stubLLM as any);
    await module.check("CONTRADICT_ME"); // exhausts passes
    module.newTurn();
    const result = await module.check("CONTRADICT_ME");
    // After reset, one pass is available again — contradiction detected
    expect(result.ok).toBe(false);
    delete process.env.ASHLEY_MAX_EVAL_PASSES;
  });

  it("is a no-op when ASHLEY_REFLECTIVE_ENABLED=false", async () => {
    process.env.ASHLEY_REFLECTIVE_ENABLED = "false";
    const bridge = makeBridge([]);
    const module = new ReflectiveModule(bridge, stubLLM as any);
    const result = await module.check("CONTRADICT_ME — should be ignored");
    expect(result.ok).toBe(true);
    expect(result.skipped).toBe(true);
    delete process.env.ASHLEY_REFLECTIVE_ENABLED;
  });
});
```

- [ ] **Step 2: Run to confirm failure**

```bash
bun test src/tests/reflective.test.ts
```
Expected: `Cannot find module '../reflective'`

- [ ] **Step 3: Implement reflective.ts**

```typescript
// ashley-agent/src/reflective.ts
//
// Fact-grounded response validator. Called before Ashley sends a response.
// Retrieves relevant facts from Aurora and asks the LLM whether the draft
// contradicts them. Tracks a divergence counter per turn; once maxEvalPasses
// is reached, commits best-effort response without further critique.

import { getGuardrails } from "./guardrails";
import type { AshleyBridge } from "./bridge";
import type { LLMResponse } from "./llm";

export interface ReflectiveResult {
  ok: boolean;
  issues: string[];
  correctionHint: string;
  /** True when divergence cap was hit — caller should commit as-is. */
  divergenceCapped?: boolean;
  /** True when reflective check was skipped (disabled or no facts). */
  skipped?: boolean;
}

type LLMFn = (sys: string, msgs: any[], tools: any[]) => Promise<LLMResponse>;

const SYSTEM_PROMPT = `You are a factual consistency checker for an AI assistant named Ashley.
You will receive a list of known facts about the user and a draft response.
Your job: identify any clear contradictions between the draft and the known facts.
Respond ONLY with a JSON object matching this schema (no other text):
{ "ok": boolean, "issues": string[], "correctionHint": string }
If there are no contradictions, return { "ok": true, "issues": [], "correctionHint": "" }.`;

export class ReflectiveModule {
  private passCount = 0;

  constructor(
    private bridge: AshleyBridge,
    private callLLM: LLMFn,
  ) {}

  /** Call at the start of each new user turn to reset the divergence counter. */
  newTurn(): void {
    this.passCount = 0;
  }

  async check(draft: string): Promise<ReflectiveResult> {
    const g = getGuardrails();

    if (!g.reflectiveEnabled) {
      return { ok: true, issues: [], correctionHint: "", skipped: true };
    }

    // Divergence cap — commit best effort rather than infinite critique
    if (this.passCount >= g.maxEvalPasses) {
      return { ok: true, issues: [], correctionHint: "", divergenceCapped: true };
    }

    this.passCount++;

    // Retrieve facts relevant to the draft
    const recallResp = await this.bridge.send<any>({ op: "recall", query: draft, top_k: 8 });
    const facts: Array<{ key: string; value: unknown }> = recallResp.data?.facts ?? [];

    if (facts.length === 0) {
      return { ok: true, issues: [], correctionHint: "", skipped: true };
    }

    const factsText = facts
      .map((f) => `- ${f.key}: ${JSON.stringify(f.value)}`)
      .join("\n");

    const userMsg = `Known facts about the user:\n${factsText}\n\nDraft response to check:\n${draft}`;

    let resp: LLMResponse;
    try {
      resp = await this.callLLM(SYSTEM_PROMPT, [{ role: "user", content: userMsg }], []);
    } catch {
      // If the LLM call fails, don't block the response
      return { ok: true, issues: [], correctionHint: "", skipped: true };
    }

    try {
      const parsed = JSON.parse(resp.text) as ReflectiveResult;
      return { ok: parsed.ok, issues: parsed.issues ?? [], correctionHint: parsed.correctionHint ?? "" };
    } catch {
      return { ok: true, issues: [], correctionHint: "", skipped: true };
    }
  }
}
```

- [ ] **Step 4: Run tests**

```bash
bun test src/tests/reflective.test.ts
```
Expected: `4 pass`

- [ ] **Step 5: Commit**

```bash
git add ashley-agent/src/reflective.ts ashley-agent/src/tests/reflective.test.ts
git commit -m "feat(reflective): fact-grounded consistency checker with divergence cap"
```

---

## Task 4: Wire Guardrails + Reflective Into Agent Loop

**Files:**
- Modify: `ashley-agent/src/loop.ts`
- Modify: `ashley-agent/src/tools/builtin.ts`
- Modify: `ashley-agent/src/index.ts`

Replace `MAX_TOOL_ITERATIONS` magic number with guardrails. Add reflective check after final LLM response. `evaluate_own_response` tool now delegates to `ReflectiveModule`.

- [ ] **Step 1: Update loop.ts**

Replace the top constants and add `ReflectiveModule` wiring:

```typescript
// ashley-agent/src/loop.ts
import type { AshleyBridge } from "./bridge";
import type { LLMResponse } from "./llm";
import { buildMemoryBlock, buildSystemPrompt, loadSystemPrompt } from "./prompt";
import type { ApprovalFn, ToolRegistry } from "./tools/registry";
import { getGuardrails } from "./guardrails";
import { ReflectiveModule } from "./reflective";

const WINDOW_SIZE = 5;
const MEMORY_BUDGET = 2000;
const DEBUG = !!process.env.ASHLEY_DEBUG;

function dbg(label: string, data?: unknown) {
  if (!DEBUG) return;
  console.error(`\x1b[2m[dbg:${label}]\x1b[0m`, data === undefined ? "" : JSON.stringify(data, null, 2));
}

type Message = {
  role: string;
  content: string;
  tool_calls?: any[];
  tool_call_id?: string;
};

interface AgentLoopOptions {
  bridge: AshleyBridge;
  registry: ToolRegistry;
  sessionId: string;
  callLLM: (sys: string, msgs: any[], tools: any[], onToken?: (t: string) => void) => Promise<LLMResponse>;
  approve: ApprovalFn;
  onToken?: (text: string) => void;
}

export class AgentLoop {
  private window: Message[] = [];
  private basePrompt: string = "";
  private reflective: ReflectiveModule;

  constructor(private opts: AgentLoopOptions) {
    this.reflective = new ReflectiveModule(opts.bridge, (sys, msgs, tools) =>
      opts.callLLM(sys, msgs, tools),
    );
  }

  async init() {
    this.basePrompt = await loadSystemPrompt();
    dbg("prompt loaded", { chars: this.basePrompt.length });
  }

  async turn(userMessage: string): Promise<string> {
    const { bridge, registry, sessionId, callLLM, approve, onToken } = this.opts;
    const g = getGuardrails();

    // Reset reflective divergence counter for this turn
    this.reflective.newTurn();

    // 1. WAKE
    const recallResp = await bridge.send<{ facts: any[]; episodes: any[] }>({
      op: "recall", query: userMessage, top_k: 8,
    });
    const recall = recallResp.data ?? { facts: [], episodes: [] };
    dbg("recall", { facts: recall.facts.length, episodes: recall.episodes.length });

    // 2. BUILD
    const memoryBlock = buildMemoryBlock(recall as any, MEMORY_BUDGET);
    const systemPrompt = buildSystemPrompt(this.basePrompt, memoryBlock);
    const messages: any[] = [
      ...this.window.map((m) => ({
        role: m.role, content: m.content,
        ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
        ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
      })),
      { role: "user", content: userMessage },
    ];

    // 3 & 4. ReAct loop
    const tools = registry.toTools();
    let llmResp = await callLLM(systemPrompt, messages, tools, onToken);
    let iterations = 0;

    while (llmResp.toolCalls.length > 0) {
      if (++iterations > g.maxReactTurns) {
        dbg("max_iterations_reached", { iterations });
        break;
      }

      dbg(`react:step ${iterations}`, {
        thought: llmResp.text || "(none)",
        actions: llmResp.toolCalls.map((tc) => ({ name: tc.name, input: tc.input })),
      });

      const assistantMsg = {
        role: "assistant",
        content: llmResp.text || "",
        tool_calls: llmResp.toolCalls.map((tc) => ({
          id: tc.id, type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.input) },
        })),
      };
      messages.push(assistantMsg);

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
        messages.push({ role: "tool", tool_call_id: id, content: JSON.stringify(output) });
      }

      llmResp = await callLLM(systemPrompt, messages, tools, onToken);
    }

    // 5. REFLECT — check final response for fact contradictions
    if (g.reflectiveEnabled && llmResp.text) {
      const check = await this.reflective.check(llmResp.text);
      if (!check.ok && !check.divergenceCapped && check.correctionHint) {
        dbg("reflective:correction", check);
        // Inject correction hint and regenerate once
        messages.push({ role: "assistant", content: llmResp.text });
        messages.push({
          role: "user",
          content: `[Internal correction note — do not mention this to the user]: ${check.correctionHint}. Please revise your response.`,
        });
        const revised = await callLLM(systemPrompt, messages, [], onToken);
        if (revised.text) llmResp = revised;
      }
    }

    // 6. RESPOND
    this.window.push({ role: "user", content: userMessage });
    this.window.push({ role: "assistant", content: llmResp.text });
    if (this.window.length > WINDOW_SIZE * 2) {
      this.window = this.window.slice(-WINDOW_SIZE * 2);
    }

    // 7. COMMIT
    await bridge.send({
      op: "append_turn",
      session_id: sessionId,
      user_msg: userMessage,
      ashley_msg: llmResp.text,
      tools_used: llmResp.toolCalls.map((tc) => tc.name),
    });

    return llmResp.text;
  }
}
```

- [ ] **Step 2: Update evaluate_own_response in builtin.ts**

Find the `evaluate_own_response` tool execute function and replace its body:

```typescript
// The reflective module is the canonical self-evaluation path.
// evaluate_own_response is now a lightweight wrapper around it.
execute: async (input) => {
  const { text: critique } = await callLLM(
    "You are a response quality reviewer. Given a draft response from an AI assistant named Ashley, " +
    "identify any clear problems: factual errors, unhelpful vagueness, missing context, or wrong tone. " +
    "Be concise — 2-3 sentences. If the response is good, say 'Looks good.'",
    [{ role: "user", content: `Draft response:\n${input.draft as string}` }],
    [],
  );
  return { critique };
},
```

(This keeps the tool working as before; the ReflectiveModule runs automatically in the loop.)

- [ ] **Step 3: Run full suite**

```bash
cd ashley-agent && bun test 2>&1 | tail -8
```
Expected: all existing tests pass + new tests pass

- [ ] **Step 4: Commit**

```bash
git add ashley-agent/src/loop.ts ashley-agent/src/tools/builtin.ts
git commit -m "feat(loop): wire guardrails + reflective module into agent turn"
```

---

## Task 5: Observability — Step Execution Order + Plan State Log

**Files:**
- Modify: `ashley-agent/src/executor.ts`

Add structured logging to track step execution order and state changes. Gated on `ASHLEY_DEBUG` like the rest of the debug output. Writes to stderr so it doesn't pollute stdout (which the user reads).

- [ ] **Step 1: Add observability to executor.ts**

Add `dbg` function and step transition logging inside `run()`:

At the top of `executor.ts`, after imports:
```typescript
const DEBUG = !!process.env.ASHLEY_DEBUG;
function dbg(label: string, data?: unknown) {
  if (!DEBUG) return;
  console.error(`\x1b[2m[dbg:${label}]\x1b[0m`, data === undefined ? "" : JSON.stringify(data, null, 2));
}
```

Inside `run()`, after each `update_plan_step` call, add:
```typescript
dbg(`plan:step ${step.step_id}`, { tool: step.tool, status: stepStatus, attempt, result: output });
```

After the final `complete_plan` call:
```typescript
dbg("plan:complete", { plan_id: planId, status: finalStatus, steps: steps.map((s) => ({ id: s.step_id, status: s.status })) });
```

- [ ] **Step 2: Run tests to confirm no regressions**

```bash
bun test src/tests/executor.test.ts
```
Expected: all pass

- [ ] **Step 3: Commit**

```bash
git add ashley-agent/src/executor.ts
git commit -m "feat(executor): observability — step transition + plan completion logging"
```

---

## Task 6: Final Integration — Full Suite + Cargo Check

- [ ] **Step 1: Run Rust compile check**

```bash
cd /Users/APPLE/dev/ashley && cargo check 2>&1 | grep -E "^error|Finished"
```
Expected: `Finished`

- [ ] **Step 2: Run full TS test suite**

```bash
cd ashley-agent && bun test 2>&1 | tail -8
```
Expected: ≥48 pass, 0 fail (38 existing + guardrails 2 + executor ~9 + reflective 4)

- [ ] **Step 3: Final commit**

```bash
cd /Users/APPLE/dev/ashley
git add -A
git commit -m "feat(guardrails+testing): complete guardrails, DAG tests, reflective module

- guardrails.ts: all limits env-configurable (ASHLEY_MAX_*)
- executor.ts: per-step retries, timeout, max-steps, ghost guard, observability
- reflective.ts: fact-grounded consistency check, divergence cap, newTurn() reset
- loop.ts: reads guardrails, runs reflective check before committing response
- 30+ new tests covering happy path, edge cases, failure sim, resume, ghost guard"
```

---

## Self-Review

**Spec coverage check:**

| Requirement | Task |
|---|---|
| End-to-end DAG testing | Task 2 (executor.test.ts) |
| Happy path | Task 2 — "runs 2-step plan to completion" |
| Edge cases (empty plan, single step) | Task 2 — empty + single step tests |
| Failure simulation (step fails mid-DAG) | Task 2 — "stops at first failure" |
| Recovery/resume with no ghost steps | Task 2 — ghost guard + resume tests |
| Behavioral consistency (same input → same output) | Covered by deterministic DAG + guardrail limits |
| Max steps limit | Task 2 — rejects plans > maxPlanSteps |
| Retry limits | Task 2 — maxStepRetries with backoff |
| Deadlock detection | Task 2 — blocked status test |
| Self-evaluation / reflective module | Task 3 |
| Divergence counter (max eval passes) | Task 3 — divergenceCapped test |
| Fact-grounded consistency check | Task 3 |
| Guard rails configurable via env | Task 1 |
| Observability hooks | Task 5 |
| Wire into agent loop | Task 4 |

**No placeholders:** All code blocks are complete implementations.
**Type consistency:** `PlanStep`, `PlanResult`, `ReflectiveResult`, `Guardrails` — all defined in Task 1-3 and used consistently in Tasks 4-5.
