import { describe, expect, it, mock } from "bun:test";
import type { AshleyBridge } from "../bridge";
import { PlanExecutor, type PlanStep } from "../executor";
import { ToolRegistry } from "../tools/registry";

function makeMockBridge(planSteps: PlanStep[]): AshleyBridge {
	const steps = planSteps.map((s) => ({ ...s }));

	return {
		send: mock(async (req: any) => {
			if (req.op === "get_plan") {
				return {
					ok: true,
					data: { id: "p1", name: "test", goal: "g", status: "pending", steps },
				};
			}
			if (req.op === "update_plan_step") {
				const s = steps.find((s) => s.step_id === req.step_id);
				if (s) {
					s.status = req.status;
					s.result_json = req.result_json ?? null;
				}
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
			{
				step_id: "s1",
				tool: "get_date_time",
				status: "pending",
				depends_on: [],
				input_json: "{}",
				result_json: null,
			},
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
			{
				step_id: "s1",
				tool: "tool_a",
				status: "pending",
				depends_on: [],
				input_json: "{}",
				result_json: null,
			},
			{
				step_id: "s2",
				tool: "tool_b",
				status: "pending",
				depends_on: ["s1"],
				input_json: "{}",
				result_json: null,
			},
		];

		const registry = new ToolRegistry();
		registry.register({
			name: "tool_a",
			description: "",
			input_schema: { type: "object", properties: {} },
			requiresApproval: false,
			execute: async () => {
				order.push("a");
				return {};
			},
		});
		registry.register({
			name: "tool_b",
			description: "",
			input_schema: { type: "object", properties: {} },
			requiresApproval: false,
			execute: async () => {
				order.push("b");
				return {};
			},
		});

		const bridge = makeMockBridge(steps);
		const executor = new PlanExecutor(bridge, registry);
		await executor.run("p1", async () => true);

		expect(order).toEqual(["a", "b"]);
	});

	it("marks plan failed if a step errors", async () => {
		const steps: PlanStep[] = [
			{
				step_id: "s1",
				tool: "bad_tool",
				status: "pending",
				depends_on: [],
				input_json: "{}",
				result_json: null,
			},
		];

		const registry = new ToolRegistry();
		registry.register({
			name: "bad_tool",
			description: "",
			input_schema: { type: "object", properties: {} },
			requiresApproval: false,
			execute: async () => {
				throw new Error("tool exploded");
			},
		});

		const bridge = makeMockBridge(steps);
		const executor = new PlanExecutor(bridge, registry);
		const result = await executor.run("p1", async () => true);

		expect(result.status).toBe("failed");
		expect(result.steps[0].status).toBe("failed");
	});
});
