import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AshleyBridge, BridgeResponse } from "../bridge";
import { PlanExecutor, type PlanStep } from "../executor";
import type { ToolRegistry } from "../tools/registry";

// ── Test doubles ──────────────────────────────────────────────────────────────

type IpcCall = { op: string; [k: string]: unknown };

function makeMockBridge(
	steps: PlanStep[],
	planStatus = "running",
): {
	bridge: AshleyBridge;
	calls: IpcCall[];
} {
	const calls: IpcCall[] = [];
	const stepMap = new Map(steps.map((s) => [s.step_id, { ...s }]));

	const bridge = {
		send: async <T>(req: any): Promise<BridgeResponse<T>> => {
			calls.push(req);
			if (req.op === "get_plan") {
				return {
					ok: true,
					data: {
						id: "plan-1",
						status: planStatus,
						steps: [...stepMap.values()],
					} as any,
				};
			}
			if (req.op === "update_plan_step") {
				const step = stepMap.get(req.step_id);
				if (step) {
					step.status = req.status;
					step.result_json = req.result_json ?? null;
				}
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
			return { ok: false, error: `unknown op: ${req.op}` } as any;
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
		constraints_json: null,
		...overrides[i],
	}));
}

function makeRegistry(
	behavior: Record<string, "ok" | "fail" | "slow">,
): ToolRegistry {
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
	beforeEach(() => {
		delete process.env.ASHLEY_MAX_PLAN_STEPS;
		delete process.env.ASHLEY_MAX_STEP_RETRIES;
		delete process.env.ASHLEY_STEP_TIMEOUT_MS;
	});

	afterEach(() => {
		delete process.env.ASHLEY_MAX_PLAN_STEPS;
		delete process.env.ASHLEY_MAX_STEP_RETRIES;
		delete process.env.ASHLEY_STEP_TIMEOUT_MS;
	});

	// ── Happy path ────────────────────────────────────────────────────────────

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

	it("completes immediately with no steps", async () => {
		const { bridge } = makeMockBridge([]);
		const registry = makeRegistry({});
		const executor = new PlanExecutor(bridge, registry);
		const result = await executor.run("plan-1", approve);
		expect(result.status).toBe("completed");
		expect(result.steps).toHaveLength(0);
	});

	it("runs a single independent step", async () => {
		const steps = makeSteps(1);
		const { bridge } = makeMockBridge(steps);
		const registry = makeRegistry({ tool_1: "ok" });
		const executor = new PlanExecutor(bridge, registry);
		const result = await executor.run("plan-1", approve);
		expect(result.status).toBe("completed");
	});

	it("respects depends_on ordering", async () => {
		const order: string[] = [];
		const steps = makeSteps(2);
		const registry = {
			dispatch: async (name: string) => {
				order.push(name);
				return { done: true };
			},
			toTools: () => [],
			register: () => {},
		} as unknown as ToolRegistry;

		const { bridge } = makeMockBridge(steps);
		const executor = new PlanExecutor(bridge, registry);
		await executor.run("plan-1", approve);
		expect(order).toEqual(["tool_1", "tool_2"]);
	});

	// ── Failure ───────────────────────────────────────────────────────────────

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

	// ── Deadlock ──────────────────────────────────────────────────────────────

	it("detects dependency deadlock and returns blocked", async () => {
		const steps: PlanStep[] = [
			{
				step_id: "s1",
				tool: "t1",
				status: "pending",
				depends_on: ["s2"],
				input_json: "{}",
				result_json: null,
				constraints_json: null,
			},
			{
				step_id: "s2",
				tool: "t2",
				status: "pending",
				depends_on: ["s1"],
				input_json: "{}",
				result_json: null,
				constraints_json: null,
			},
		];
		const { bridge } = makeMockBridge(steps);
		const registry = makeRegistry({ t1: "ok", t2: "ok" });
		const executor = new PlanExecutor(bridge, registry);
		const result = await executor.run("plan-1", approve);
		expect(result.status).toBe("blocked");
	});

	// ── Max steps ─────────────────────────────────────────────────────────────

	it("rejects plans exceeding ASHLEY_MAX_PLAN_STEPS", async () => {
		process.env.ASHLEY_MAX_PLAN_STEPS = "3";
		const steps = makeSteps(4);
		const { bridge } = makeMockBridge(steps);
		const registry = makeRegistry({});
		const executor = new PlanExecutor(bridge, registry);
		const result = await executor.run("plan-1", approve);
		expect(result.status).toBe("failed");
	});

	// ── Retry ─────────────────────────────────────────────────────────────────

	it("retries a failing step up to maxStepRetries and succeeds", async () => {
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
	});

	it("fails the step after exhausting all retries", async () => {
		process.env.ASHLEY_MAX_STEP_RETRIES = "2";
		let attempts = 0;
		const steps = makeSteps(1);
		const { bridge } = makeMockBridge(steps);
		const registry = {
			dispatch: async () => {
				attempts++;
				throw new Error("always fails");
			},
			toTools: () => [],
			register: () => {},
		} as unknown as ToolRegistry;

		const executor = new PlanExecutor(bridge, registry);
		const result = await executor.run("plan-1", approve);
		expect(result.status).toBe("failed");
		expect(attempts).toBe(3); // initial + 2 retries
	});

	// ── Ghost guard ───────────────────────────────────────────────────────────

	it("resume resets running→pending so a step executes exactly once", async () => {
		const steps = makeSteps(2);
		steps[0]!.status = "running"; // simulates process crash mid-step
		const { bridge, calls } = makeMockBridge(steps, "running");
		const registry = makeRegistry({ tool_1: "ok", tool_2: "ok" });
		const executor = new PlanExecutor(bridge, registry);

		const result = await executor.resume("plan-1", approve);
		expect(result.status).toBe("completed");

		// s1 must appear exactly once in "running" updates (reset then re-run)
		const s1RunningUpdates = calls.filter(
			(c) =>
				c.op === "update_plan_step" &&
				c.step_id === "s1" &&
				c.status === "running",
		);
		expect(s1RunningUpdates.length).toBe(1);
	});

	// ── Resume ────────────────────────────────────────────────────────────────

	it("resume skips already-done steps and continues from pending", async () => {
		const steps = makeSteps(3);
		steps[0]!.status = "done"; // completed before crash
		steps[0]!.result_json = '{"done":true}';
		steps[1]!.status = "running"; // was mid-flight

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

	it("resume is a no-op on a completed plan", async () => {
		const steps = makeSteps(2);
		steps.forEach((s) => (s.status = "done"));
		const { bridge, calls } = makeMockBridge(steps, "completed");
		const registry = makeRegistry({});
		const executor = new PlanExecutor(bridge, registry);

		const result = await executor.resume("plan-1", approve);
		expect(result.status).toBe("completed");
		// No update_plan_step calls
		expect(calls.filter((c) => c.op === "update_plan_step").length).toBe(0);
	});

	// ── Constraints ───────────────────────────────────────────────────────────

	it("skips downstream steps when skip_if condition is met", async () => {
		const steps: PlanStep[] = [
			{
				step_id: "s1",
				tool: "tool_1",
				status: "pending",
				depends_on: [],
				input_json: "{}",
				result_json: null,
				constraints_json: JSON.stringify({
					skip_if: [
						{ path: "$.empty_result", op: "eq", value: true, skip: ["s2"] },
					],
				}),
			},
			{
				step_id: "s2",
				tool: "tool_2",
				status: "pending",
				depends_on: ["s1"],
				input_json: "{}",
				result_json: null,
				constraints_json: null,
			},
		];

		const { bridge, calls } = makeMockBridge(steps);
		const registry = {
			dispatch: async (name: string) => {
				if (name === "tool_1") return { empty_result: true };
				return { done: true };
			},
			toTools: () => [],
			register: () => {},
		} as unknown as ToolRegistry;

		const executor = new PlanExecutor(bridge, registry);
		const result = await executor.run("plan-1", approve);

		expect(result.status).toBe("completed");
		// s2 must never have been dispatched
		const dispatched = calls
			.filter((c) => c.op === "update_plan_step" && c.status === "running")
			.map((c) => c.step_id);
		expect(dispatched).not.toContain("s2");
		expect(
			calls.some((c) => c.op === "skip_plan_step" && c.step_id === "s2"),
		).toBe(true);
	});

	it("plan is completed when all steps are done or skipped", async () => {
		const steps: PlanStep[] = [
			{
				step_id: "s1",
				tool: "tool_1",
				status: "pending",
				depends_on: [],
				input_json: "{}",
				result_json: null,
				constraints_json: JSON.stringify({
					skip_if: [
						{ path: "$.skip_rest", op: "eq", value: true, skip: ["s2", "s3"] },
					],
				}),
			},
			{
				step_id: "s2",
				tool: "tool_2",
				status: "pending",
				depends_on: ["s1"],
				input_json: "{}",
				result_json: null,
				constraints_json: null,
			},
			{
				step_id: "s3",
				tool: "tool_3",
				status: "pending",
				depends_on: ["s1"],
				input_json: "{}",
				result_json: null,
				constraints_json: null,
			},
		];

		const { bridge } = makeMockBridge(steps);
		const registry = {
			dispatch: async () => ({ skip_rest: true }),
			toTools: () => [],
			register: () => {},
		} as unknown as ToolRegistry;

		const executor = new PlanExecutor(bridge, registry);
		const result = await executor.run("plan-1", approve);
		expect(result.status).toBe("completed");
	});

	it("forwards step output into a downstream step's input via constraints", async () => {
		const steps: PlanStep[] = [
			{
				step_id: "s1",
				tool: "tool_1",
				status: "pending",
				depends_on: [],
				input_json: "{}",
				result_json: null,
				constraints_json: JSON.stringify({
					forward: [{ to_step: "s2", mapping: { user_name: "$.name" } }],
				}),
			},
			{
				step_id: "s2",
				tool: "tool_2",
				status: "pending",
				depends_on: ["s1"],
				input_json: "{}",
				result_json: null,
				constraints_json: null,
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
			toTools: () => [],
			register: () => {},
		} as unknown as ToolRegistry;

		const executor = new PlanExecutor(bridge, registry);
		await executor.run("plan-1", approve);

		expect((s2ReceivedInput as any).user_name).toBe("Bethel");
		expect(
			calls.some((c) => c.op === "patch_plan_step_input" && c.step_id === "s2"),
		).toBe(true);
	});

	it("skipped steps satisfy dependencies for downstream steps", async () => {
		// s1 → s2 (will be skipped) → s3
		// If s2 is skipped, s3 should still run (s2 counts as satisfied)
		const steps: PlanStep[] = [
			{
				step_id: "s1",
				tool: "tool_1",
				status: "pending",
				depends_on: [],
				input_json: "{}",
				result_json: null,
				constraints_json: JSON.stringify({
					skip_if: [{ path: "$.skip_s2", op: "eq", value: true, skip: ["s2"] }],
				}),
			},
			{
				step_id: "s2",
				tool: "tool_2",
				status: "pending",
				depends_on: ["s1"],
				input_json: "{}",
				result_json: null,
				constraints_json: null,
			},
			{
				step_id: "s3",
				tool: "tool_3",
				status: "pending",
				depends_on: ["s2"],
				input_json: "{}",
				result_json: null,
				constraints_json: null,
			},
		];

		const dispatched: string[] = [];
		const { bridge } = makeMockBridge(steps);
		const registry = {
			dispatch: async (name: string) => {
				dispatched.push(name);
				return { skip_s2: true };
			},
			toTools: () => [],
			register: () => {},
		} as unknown as ToolRegistry;

		const executor = new PlanExecutor(bridge, registry);
		const result = await executor.run("plan-1", approve);

		expect(result.status).toBe("completed");
		expect(dispatched).toContain("tool_1");
		expect(dispatched).not.toContain("tool_2"); // skipped
		expect(dispatched).toContain("tool_3"); // runs because s2 (skipped) satisfies its dep
	});
});
