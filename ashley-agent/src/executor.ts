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

    // Performs an Aurora AQL lookup join to fetch the plan and all its associated plan_steps in a single query.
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

      // Ghost guard: prevents a step that was already dispatched (but hasn't returned) from being double-executed in the same tick.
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

          // Mark downstream steps as skipped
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

          // Inject output fields from this step into downstream step inputs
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