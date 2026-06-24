import type { AshleyBridge } from "./bridge";
import type { StepConstraints } from "./constraints";
import { evaluateConstraints } from "./constraints";
import { getGuardrails } from "./guardrails";
import { ProgressGauge, stepSummary } from "./progress";
import type { ApprovalFn, ToolRegistry } from "./tools/registry";
import { verifyPlanOutcome, rerunStep } from "./verifier";

export interface PlanStep {
	step_id: string;
	tool: string;
	/** step:  "pending" | "running" | "done" | "failed" | "skipped"
	 *  plan:  "completed" | "failed" | "blocked" | "halted" */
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

export type PlanExecutorEvent =
	| {
			type: "plan_loaded";
			planId: string;
			goal: string;
			steps: PlanStep[];
	  }
	| {
			type: "step_status";
			planId: string;
			stepId: string;
			tool: string;
			status: string;
			resultJson?: string | null;
			durationMs?: number;
			reason?: string;
	  }
	| {
			type: "plan_complete";
			planId: string;
			status: string;
			steps: PlanStep[];
	  };

export interface ResumeOptions {
	/** Reset failed steps to pending and retry them. Default: false. */
	retryFailed?: boolean;
}

const DEBUG = !!process.env.ASHLEY_DEBUG;
function dbg(label: string, data?: unknown) {
	if (!DEBUG) return;
	// Diagnostic, not an error — keep it off stderr so [ERR] stays meaningful.
	console.log(
		`\x1b[2m[dbg:${label}]\x1b[0m`,
		data === undefined ? "" : JSON.stringify(data, null, 2),
	);
}

function backoffMs(attempt: number): number {
	return Math.min(500 * 2 ** attempt, 8_000);
}

/**
 * Drill into an object via a dotted path that may include array indices.
 * "results[0].path" -> ["results", "0", "path"] -> value at obj.results[0].path
 */
function getNestedPath(obj: unknown, path: string): unknown {
	const parts = path.replace(/\[(\d+)\]/g, ".$1").split(".");
	let cur = obj;
	for (const part of parts) {
		if (cur === null || cur === undefined) return undefined;
		cur = (cur as Record<string, unknown>)[part];
	}
	return cur;
}

/**
 * Walk an input value and replace any string matching `$.stepId.path` with the
 * corresponding value from that step's result_json. Returns both the resolved
 * value and any refs that could not be resolved (missing step, null result, or
 * path resolves to undefined -- e.g. step returned []).
 */
function resolveStepRefs(
	input: unknown,
	steps: PlanStep[],
): { value: unknown; unresolvable: string[] } {
	const unresolvable: string[] = [];

	function walk(val: unknown): unknown {
		if (typeof val === "string") {
			const m = val.match(/^\$\.([a-zA-Z0-9_]+)\.(.+)$/);
			if (m) {
				const [, stepId, path] = m as [string, string, string];
				const dep = steps.find((s) => s.step_id === stepId);
				if (!dep?.result_json) { unresolvable.push(val); return val; }
				try {
					const resolved = getNestedPath(JSON.parse(dep.result_json), path);
					if (resolved === undefined) { unresolvable.push(val); return val; }
					return resolved;
				} catch { unresolvable.push(val); return val; }
			}
			return val;
		}
		if (Array.isArray(val)) return val.map(walk);
		if (val !== null && typeof val === "object") {
			return Object.fromEntries(
				Object.entries(val as Record<string, unknown>).map(([k, v]) => [k, walk(v)]),
			);
		}
		return val;
	}

	return { value: walk(input), unresolvable };
}

/** "done" or "skipped" both count as a satisfied dependency. */
function isSatisfied(status: string): boolean {
	return status === "done" || status === "skipped";
}

export class PlanExecutor {
	constructor(
		private bridge: AshleyBridge,
		private registry: ToolRegistry,
		private onEvent?: (event: PlanExecutorEvent) => void,
	) {}

	async resume(
		planId: string,
		approve: ApprovalFn,
		opts: ResumeOptions = {},
	): Promise<PlanResult> {
		const resp = await this.bridge.send<any>({ op: "get_plan", id: planId });
		if (!resp.ok) throw new Error(`get_plan failed: ${resp.error}`);

		const plan = resp.data;
		const steps: PlanStep[] = plan.steps ?? [];

		if (plan.status === "completed") return { status: "completed", steps };

		const toReset = steps.filter(
			(s) =>
				s.status === "running" || (opts.retryFailed && s.status === "failed"),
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

		// The plan's original goal is the intent anchor — used by the progress gauge
		// to determine whether execution is converging on or drifting from the task.
		const planGoal: string = resp.data.goal ?? "";

		const steps: PlanStep[] = (resp.data.steps ?? []).map((s: any) => ({
			step_id: s.step_id,
			tool: s.tool,
			status: s.status,
			depends_on: Array.isArray(s.depends_on) ? s.depends_on : [],
			input_json: s.input_json,
			result_json: s.result_json ?? null,
			constraints_json: s.constraints_json ?? null,
		}));
		this.onEvent?.({ type: "plan_loaded", planId, goal: planGoal, steps });

		// Guard: reject oversized plans immediately
		if (steps.length > g.maxPlanSteps) {
			await this.bridge.send({
				op: "complete_plan",
				id: planId,
				status: "failed",
			});
			const failedSteps = steps.map((s) => ({
				...s,
				status: s.status === "pending" ? "failed" : s.status,
			}));
			this.onEvent?.({
				type: "plan_complete",
				planId,
				status: "failed",
				steps: failedSteps,
			});
			return {
				status: "failed",
				steps: failedSteps,
			};
		}

		const gauge = g.progressEnabled
			? new ProgressGauge(g.progressThreshold)
			: null;
		/** Completed steps in execution order — feeds the sliding window. */
		const completedWindow: ReturnType<typeof stepSummary>[] = [];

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
				const planStatus = steps.some((s) => s.status === "failed")
					? "failed"
					: "blocked";
				await this.bridge.send({
					op: "complete_plan",
					id: planId,
					status: planStatus,
				});
				this.onEvent?.({ type: "plan_complete", planId, status: planStatus, steps });
				return { status: planStatus, steps };
			}

			const step = ready[0]!;

			// Ghost guard: prevents a step that was already dispatched (but hasn't returned) from being double-executed in the same tick.
			if (step.status === "running") continue;

			// Resolve $.stepId.path references from prior step results before dispatching.
			// If any reference is unresolvable (e.g. dependency returned []), skip this
			// step rather than passing a literal "$." string to the tool.
			const { value: resolvedInput, unresolvable } = resolveStepRefs(
				JSON.parse(step.input_json || "{}"),
				steps,
			);
			if (unresolvable.length > 0) {
				step.status = "skipped";
				await this.bridge.send({
					op: "skip_plan_step",
					plan_id: planId,
					step_id: step.step_id,
				});
				this.onEvent?.({
					type: "step_status",
					planId,
					stepId: step.step_id,
					tool: step.tool,
					status: "skipped",
					reason: "unresolvable refs",
				});
				dbg(`plan:step_skipped ${step.step_id}`, { reason: "unresolvable refs", refs: unresolvable });
				continue;
			}

			step.status = "running";
			await this.bridge.send({
				op: "update_plan_step",
				plan_id: planId,
				step_id: step.step_id,
				status: "running",
				result_json: null,
			});

			dbg(`plan:step_start ${step.step_id}`, { tool: step.tool });
			this.onEvent?.({
				type: "step_status",
				planId,
				stepId: step.step_id,
				tool: step.tool,
				status: "running",
			});

			// Per-step retry loop with exponential backoff
			let output: unknown;
			let stepStatus = "failed";
			let lastAttempt = 0;
			const startedAt = Date.now();
			for (let attempt = 0; attempt <= g.maxStepRetries; attempt++) {
				lastAttempt = attempt;
				if (attempt > 0) {
					await new Promise((r) => setTimeout(r, backoffMs(attempt - 1)));
				}
				try {
					const input = resolvedInput as Record<string, unknown>;
					const timeoutSignal = AbortSignal.timeout(g.stepTimeoutMs);
					output = await Promise.race([
						this.registry.dispatch(step.tool, input, approve),
						new Promise<never>((_, reject) =>
							timeoutSignal.addEventListener("abort", () =>
								reject(
									new Error(
										`step ${step.step_id} timed out after ${g.stepTimeoutMs}ms`,
									),
								),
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

			dbg(`plan:step ${step.step_id}`, {
				tool: step.tool,
				status: stepStatus,
				attempt: lastAttempt,
			});
			this.onEvent?.({
				type: "step_status",
				planId,
				stepId: step.step_id,
				tool: step.tool,
				status: stepStatus,
				resultJson,
				durationMs: Date.now() - startedAt,
			});

			if (stepStatus === "failed") {
				await this.bridge.send({
					op: "complete_plan",
					id: planId,
					status: "failed",
				});
				this.onEvent?.({ type: "plan_complete", planId, status: "failed", steps });
				return { status: "failed", steps };
			}

			// ── Sliding-window progress check ────────────────────────────────────────
			// Push this step into the window and evaluate every progressWindowSize
			// completed steps. If the gauge finds no progress or drift, halt the plan
			// early rather than continuing into useless or off-goal territory.
			if (gauge && planGoal) {
				completedWindow.push(stepSummary(step));
				if (completedWindow.length % g.progressWindowSize === 0) {
					const window = completedWindow.slice(-g.progressWindowSize);
					const report = await gauge.evaluate(planGoal, window);
					dbg("plan:progress", {
						plan_id: planId,
						window_end: step.step_id,
						score: report.score,
						drifted: report.drifted,
						reason: report.reason,
						halted: report.halted,
					});
					if (report.halted) {
						await this.bridge.send({
							op: "complete_plan",
							id: planId,
							status: "halted",
						});
						dbg("plan:halted", { plan_id: planId, reason: report.reason });
						this.onEvent?.({ type: "plan_complete", planId, status: "halted", steps });
						return { status: "halted", steps };
					}
				}
			}

			// ── Constraint pass ─────────────────────────────────────────────────────
			// Run after each successful step. Non-fatal: a constraint error must not
			// kill the plan — log it and continue.
			if (step.constraints_json) {
				try {
					const constraints: StepConstraints = JSON.parse(
						step.constraints_json,
					);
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
							this.onEvent?.({
								type: "step_status",
								planId,
								stepId: skipId,
								tool: target.tool,
								status: "skipped",
								reason: `constraint from ${step.step_id}`,
							});
							dbg(`plan:step_skipped ${skipId}`, {
								reason: `constraint from ${step.step_id}`,
							});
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
					dbg("plan:constraint_error", {
						step: step.step_id,
						error: String(e),
					});
				}
			}
		}

        // ── Recursive verification ─────────────────────────────────────────────
        // Before marking complete, verify the plan actually achieved its goal.
        // If the verifier finds gaps, rerun the flagged steps automatically.
        let finalStatus = steps.every((s) => isSatisfied(s.status))
            ? "completed"
            : "failed";

        if (g.verifyPlansEnabled && finalStatus === "completed" && planGoal) {
            const report = await verifyPlanOutcome(
                planGoal,
                steps.map((s) => ({
                    step_id: s.step_id,
                    tool: s.tool,
                    status: s.status,
                    result: s.result_json ? JSON.parse(s.result_json) : null,
                })),
            );
            dbg("plan:verify", {
                passed: report.passed,
                confidence: report.confidence,
                gaps: report.gaps,
                reruns: report.reruns.length,
            });

            if (!report.passed && report.reruns.length > 0) {
                // Auto-rerun flagged steps
                for (const inst of report.reruns) {
                    const rerun = await rerunStep(
                        this.bridge,
                        planId,
                        inst.step_id,
                        inst.suggested_input_patch,
                    );
                    if (!rerun.ok) {
                        dbg("plan:rerun_failed", { step: inst.step_id, error: rerun.error });
                    }
                }
                // Resume execution after reruns
                return this.run(planId, approve);
            }

            if (!report.passed) {
                finalStatus = "failed";
            }
        }

        await this.bridge.send({
            op: "complete_plan",
            id: planId,
            status: finalStatus,
        });
        dbg("plan:complete", {
            plan_id: planId,
            status: finalStatus,
            steps: steps.map((s) => ({ id: s.step_id, status: s.status })),
        });
        this.onEvent?.({ type: "plan_complete", planId, status: finalStatus, steps });
        return { status: finalStatus, steps };
	}
}
