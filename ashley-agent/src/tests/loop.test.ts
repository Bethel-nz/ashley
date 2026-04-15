// ashley-agent/src/tests/loop.test.ts
import { describe, expect, it, mock } from "bun:test";
import type { AshleyBridge } from "../bridge";
import { AgentLoop } from "../loop";
import { ToolRegistry } from "../tools/registry";

function makeMockBridge(): AshleyBridge {
	return {
		send: mock(async (req: any) => {
			if (req.op === "recall")
				return { ok: true, data: { facts: [], episodes: [] } };
			if (req.op === "get_core_profile") return { ok: true, data: [] };
			if (req.op === "get_personality_profile") return { ok: true, data: [] };
			if (req.op === "get_agenda") return { ok: true, data: [] };
			if (req.op === "append_turn") return { ok: true, data: { id: "t1" } };
			if (req.op === "fetch_recent_turns") return { ok: true, data: [] };
			return { ok: true, data: {} };
		}),
		connect: mock(async () => {}),
		disconnect: mock(() => {}),
	} as unknown as AshleyBridge;
}

describe("AgentLoop", () => {
	it("completes a turn without tools", async () => {
		const bridge = makeMockBridge();
		const registry = new ToolRegistry();

		const loop = new AgentLoop({
			bridge,
			registry,
			sessionId: "test-session",
			callLLM: async () => ({
				text: "Hello there!",
				toolCalls: [],
				stopReason: "end_turn",
			}),
			approve: async () => true,
		});

		const result = await loop.turn("hi ashley");
		expect(result).toBe("Hello there!");
		expect((bridge.send as any).mock.calls.length).toBe(5); // recall + get_core_profile + get_agenda + get_personality_profile + append_turn
	});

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
				await new Promise((r) => setTimeout(r, 10));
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
				await new Promise((r) => setTimeout(r, 5));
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
		expect(callOrder.indexOf("b_start")).toBeLessThan(
			callOrder.indexOf("a_end"),
		);
	});

	it("executes correct_fact when the LLM issues a correction", async () => {
		const bridge = makeMockBridge();
		const registry = new ToolRegistry();

		// Register a dummy correct_fact tool
		let correctedKey = "";
		let correctedValue = "";
		registry.register({
			name: "correct_fact",
			description: "correct a fact",
			input_schema: { type: "object", properties: {} },
			requiresApproval: false,
			execute: async (input) => {
				correctedKey = input.key as string;
				correctedValue = input.new_value as string;
				return { ok: true };
			},
		});

		let call = 0;
		const loop = new AgentLoop({
			bridge,
			registry,
			sessionId: "correction-test",
			callLLM: async (sys, msgs) => {
				call++;
				if (call === 1) {
					return {
						text: "Got it, updating your deadline.",
						toolCalls: [
							{
								id: "c1",
								name: "correct_fact",
								input: { key: "deadline", new_value: "Thursday" },
							},
						],
						stopReason: "tool_use",
					};
				}
				return {
					text: "I've updated your deadline to Thursday.",
					toolCalls: [],
					stopReason: "end_turn",
				};
			},
			approve: async () => true,
		});

		const result = await loop.turn("No, my deadline is Thursday, not Friday.");
		expect(result).toBe("I've updated your deadline to Thursday.");
		expect(correctedKey).toBe("deadline");
		expect(correctedValue).toBe("Thursday");
	});
});
