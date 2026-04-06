// ashley-agent/src/executor.ts
import type { AshleyBridge } from "./bridge";
import type { ApprovalFn, ToolRegistry } from "./tools/registry";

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
	/** Reset failed steps to pending and retry them. Default: false. */
	retryFailed?: boolean;
}

export class PlanExecutor {
	constructor(
		private bridge: AshleyBridge,
		private registry: ToolRegistry,
	) {}

	/**
	 * Resume an interrupted or failed plan.
	 *
	 * - Resets any `running` steps to `pending` (they were mid-flight when process died)
	 * - Optionally resets `failed` steps to `pending` for retry
	 * - Resets plan-level status to `running`
	 * - Calls run() — the DAG executor skips `done` steps naturally
	 */
	async resume(planId: string, approve: ApprovalFn, opts: ResumeOptions = {}): Promise<PlanResult> {
		const resp = await this.bridge.send<any>({ op: "get_plan", id: planId });
		if (!resp.ok) throw new Error(`get_plan failed: ${resp.error}`);

		const plan = resp.data;
		const steps: PlanStep[] = plan.steps ?? [];

		// Cannot resume a completed plan
		if (plan.status === "completed") {
			return { status: "completed", steps };
		}

		// Reset interrupted steps (were running when process died)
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

		// Reset plan-level status so the executor can re-enter
		await this.bridge.send({ op: "reset_plan", id: planId });

		// Hand off to the normal run loop — done steps are skipped automatically
		return this.run(planId, approve);
	}

	async run(planId: string, approve: ApprovalFn): Promise<PlanResult> {
		// Load the plan (steps come from lookup join in get_plan)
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

		// DAG execution loop
		while (true) {
			const pending = steps.filter((s) => s.status === "pending");
			if (pending.length === 0) break;

			// Find steps whose dependencies are all done
			const ready = pending.filter((s) =>
				s.depends_on.every((dep) => {
					const depStep = steps.find((d) => d.step_id === dep);
					return depStep?.status === "done";
				}),
			);

			if (ready.length === 0) {
				// No step failed but nothing is runnable — dependency cycle in the DAG.
				// Distinguish from a normal failure so callers can tell the difference.
				const planStatus = steps.some((s) => s.status === "failed")
					? "failed"
					: "blocked";
				await this.bridge.send({
					op: "complete_plan",
					id: planId,
					status: planStatus,
				});
				return { status: planStatus, steps };
			}

			// Execute first ready step (sequential)
			const step = ready[0]!;
			step.status = "running";
			await this.bridge.send({
				op: "update_plan_step",
				plan_id: planId,
				step_id: step.step_id,
				status: "running",
				result_json: null,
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
			step.status = stepStatus;
			step.result_json = resultJson;

			await this.bridge.send({
				op: "update_plan_step",
				plan_id: planId,
				step_id: step.step_id,
				status: stepStatus,
				result_json: resultJson,
			});

			// A failed step stops the chain — abort
			if (stepStatus === "failed") {
				await this.bridge.send({
					op: "complete_plan",
					id: planId,
					status: "failed",
				});
				return { status: "failed", steps };
			}
		}

		const finalStatus = steps.every((s) => s.status === "done")
			? "completed"
			: "failed";
		await this.bridge.send({
			op: "complete_plan",
			id: planId,
			status: finalStatus,
		});
		return { status: finalStatus, steps };
	}
}
