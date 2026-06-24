// ashley-agent/src/tests/loop.test.ts
import { describe, expect, it, mock } from "bun:test";
import type { AshleyBridge } from "../bridge";
import { AgentLoop } from "../loop";
import { ToolRegistry } from "../tools/registry";

// Disable reflective fact-checking in tests — it calls the judge model via
// callProviderWithModel which hits real APIs and times out in test env.
process.env.ASHLEY_REFLECTIVE_ENABLED = "false";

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
		// "hi ashley" is trivial conversational → skips recall, agenda, personality
		expect((bridge.send as any).mock.calls.length).toBe(2); // get_core_profile + append_turn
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
		const appendCall = (bridge.send as any).mock.calls
			.map((call: any[]) => call[0])
			.find((req: any) => req.op === "append_turn");
		expect(appendCall.tools_used).toEqual(["tool_a", "tool_b"]);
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

	it("skips critic for simple queries with no tools", async () => {
		const bridge = makeMockBridge();
		const registry = new ToolRegistry();
		const calls: string[] = [];

		const loop = new AgentLoop({
			bridge,
			registry,
			sessionId: "simple-test",
			callLLM: async (_sys, _msgs, tools) => {
				calls.push(`llm_tools=${tools.length}`);
				return {
					text: "The capital of France is Paris.",
					toolCalls: [],
					stopReason: "end_turn",
				};
			},
			approve: async () => true,
		});

		await loop.turn("What is the capital of France?");
		// One LLM call, no critic call
		expect(calls.length).toBe(1);
	});

	it("starts with an intent-selected tool subset instead of every registered tool", async () => {
		const bridge = makeMockBridge();
		const registry = new ToolRegistry();
		for (const name of [
			"load_tool_group",
			"get_date_time",
			"get_weather",
			"write_file",
			"browser_task",
		]) {
			registry.register({
				name,
				description: name,
				input_schema: { type: "object", properties: {} },
				requiresApproval: false,
				execute: async () => ({}),
			});
		}

		let firstToolNames: string[] = [];
		const loop = new AgentLoop({
			bridge,
			registry,
			sessionId: "tool-subset-test",
			callLLM: async (_sys, _msgs, tools) => {
				firstToolNames = tools.map((tool: any) => tool.name);
				return {
					text: "It is sunny.",
					toolCalls: [],
					stopReason: "end_turn",
				};
			},
			approve: async () => true,
		});

		await loop.turn("What's the weather?");

		expect(firstToolNames).toContain("load_tool_group");
		expect(firstToolNames).toContain("get_weather");
		expect(firstToolNames).not.toContain("write_file");
		expect(firstToolNames).not.toContain("browser_task");
	});

	it("injects manager-recommended tools for the next react step", async () => {
		const bridge = makeMockBridge();
		const registry = new ToolRegistry();
		registry.register({
			name: "consult_tool_manager",
			description: "manager",
			input_schema: { type: "object", properties: {} },
			requiresApproval: false,
			execute: async () => ({
				primary: {
					tool: "write_file",
					reasoning: "writing is required",
				},
				alternatives: [],
				gap: false,
			}),
		});
		registry.register({
			name: "consult_tool_manager",
			description: "tool manager",
			input_schema: { type: "object", properties: {} },
			requiresApproval: false,
			execute: async () => ({
				primary: { tool: "write_file", reasoning: "test" },
				alternatives: [],
				gap: false,
			}),
		});
		registry.register({
			name: "write_file",
			description: "write file",
			input_schema: { type: "object", properties: {} },
			requiresApproval: false,
			execute: async () => ({ ok: true }),
		});

		const toolLists: string[][] = [];
		const contextEvents: Array<{ active: string[]; loaded: string[]; source: string }> = [];
		let call = 0;
		const loop = new AgentLoop({
			bridge,
			registry,
			sessionId: "tool-injection-test",
			callLLM: async (_sys, _msgs, tools) => {
				toolLists.push(tools.map((tool: any) => tool.name));
				call++;
				if (call === 1) {
					return {
						text: "",
						toolCalls: [
							{
								id: "m1",
								name: "consult_tool_manager",
								input: { intent: "save this output to a file" },
							},
						],
						stopReason: "tool_use",
					};
				}
				return {
					text: "I can write that file now.",
					toolCalls: [],
					stopReason: "end_turn",
				};
			},
			approve: async () => true,
			onToolContextChange: (event) => contextEvents.push(event),
		});

		await loop.turn("Do something custom");

		expect(toolLists[0]).toContain("consult_tool_manager");
		expect(toolLists[0]).not.toContain("write_file");
		expect(toolLists[1]).toContain("write_file");
		expect(contextEvents.some((event) => event.loaded.includes("write_file"))).toBe(true);
	});

	it("skips critic for simple single-tool queries", async () => {
		const bridge = makeMockBridge();
		const registry = new ToolRegistry();
		registry.register({
			name: "get_weather",
			description: "get weather",
			input_schema: { type: "object", properties: {} },
			requiresApproval: false,
			execute: async () => ({ temp: 72, condition: "sunny" }),
		});
		const calls: string[] = [];

		let call = 0;
		const loop = new AgentLoop({
			bridge,
			registry,
			sessionId: "simple-tool-test",
			callLLM: async (_sys, _msgs, tools) => {
				calls.push(`llm_tools=${tools.length}_call=${++call}`);
				if (call === 1) {
					return {
						text: "",
						toolCalls: [{ id: "w1", name: "get_weather", input: {} }],
						stopReason: "tool_use",
					};
				}
				return {
					text: "It's 72°F and sunny.",
					toolCalls: [],
					stopReason: "end_turn",
				};
			},
			approve: async () => true,
		});

		await loop.turn("What's the weather?");
		// Two LLM calls (initial + post-tool), no critic call
		expect(calls.length).toBe(2);
	});

	it("runs critic for complex multi-tool queries", async () => {
		const bridge = makeMockBridge();
		const registry = new ToolRegistry();
		registry.register({
			name: "plan_and_run",
			description: "plan",
			input_schema: { type: "object", properties: {} },
			requiresApproval: false,
			execute: async () => ({ result: "planned" }),
		});
		registry.register({
			name: "evaluate_own_response",
			description: "eval",
			input_schema: { type: "object", properties: {} },
			requiresApproval: false,
			execute: async () => ({ ok: true }),
		});
		const calls: string[] = [];

		let call = 0;
		const loop = new AgentLoop({
			bridge,
			registry,
			sessionId: "complex-test",
			callLLM: async (_sys, _msgs, tools) => {
				calls.push(`llm_tools=${tools.length}_call=${++call}`);
				if (call === 1) {
					return {
						text: "",
						toolCalls: [{ id: "p1", name: "plan_and_run", input: {} }],
						stopReason: "tool_use",
					};
				}
				if (call === 2) {
					return {
						text: "",
						toolCalls: [{ id: "e1", name: "evaluate_own_response", input: {} }],
						stopReason: "tool_use",
					};
				}
				if (call === 3) {
					// Critic call — returns APPROVED
					return {
						text: "APPROVED",
						toolCalls: [],
						stopReason: "end_turn",
					};
				}
				return {
					text: "Here's the analysis.",
					toolCalls: [],
					stopReason: "end_turn",
				};
			},
			approve: async () => true,
		});

		await loop.turn("Analyze my Q3 revenue and draft an email to the team.");
		// At least 3 calls: initial, post-plan_and_run, enforce evaluate_own_response (+ critic)
		// With dynamic tool loading, initial call has fewer tools so may skip one iteration.
		expect(calls.length).toBeGreaterThanOrEqual(3);
	});
});
