import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AshleyBridge, BridgeResponse } from "../bridge";
import { ReflectiveModule } from "../reflective";
import type { LLMResponse } from "../llm";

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

// Stub LLM: returns "ok" or "contradiction" based on keyword in user message
async function stubLLM(_sys: string, msgs: any[], _tools: any[]): Promise<LLMResponse> {
	const content = msgs.find((m: any) => m.role === "user")?.content ?? "";
	if (content.includes("CONTRADICT_ME")) {
		return {
			text: JSON.stringify({ ok: false, issues: ["Draft contradicts fact"], correctionHint: "Check your facts" }),
			toolCalls: [],
			stopReason: "end_turn",
		};
	}
	return {
		text: JSON.stringify({ ok: true, issues: [], correctionHint: "" }),
		toolCalls: [],
		stopReason: "end_turn",
	};
}

describe("ReflectiveModule", () => {
	beforeEach(() => {
		delete process.env.ASHLEY_REFLECTIVE_ENABLED;
		delete process.env.ASHLEY_MAX_EVAL_PASSES;
	});

	afterEach(() => {
		delete process.env.ASHLEY_REFLECTIVE_ENABLED;
		delete process.env.ASHLEY_MAX_EVAL_PASSES;
	});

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
		const bridge = makeBridge([{ key: "x", value: "y" }]);
		const module = new ReflectiveModule(bridge, stubLLM as any);
		await module.check("CONTRADICT_ME 1"); // pass 1
		await module.check("CONTRADICT_ME 2"); // pass 2 (exhausted)
		const result = await module.check("CONTRADICT_ME 3"); // pass 3 — should be force-ok
		expect(result.ok).toBe(true);
		expect(result.divergenceCapped).toBe(true);
	});

	it("resets pass count on newTurn()", async () => {
		process.env.ASHLEY_MAX_EVAL_PASSES = "1";
		const bridge = makeBridge([{ key: "x", value: "y" }]);
		const module = new ReflectiveModule(bridge, stubLLM as any);
		await module.check("CONTRADICT_ME"); // exhausts the single pass
		module.newTurn();
		const result = await module.check("CONTRADICT_ME");
		// After reset, one pass is available again — contradiction detected
		expect(result.ok).toBe(false);
	});

	it("is a no-op when ASHLEY_REFLECTIVE_ENABLED=false", async () => {
		process.env.ASHLEY_REFLECTIVE_ENABLED = "false";
		const bridge = makeBridge([]);
		const module = new ReflectiveModule(bridge, stubLLM as any);
		const result = await module.check("CONTRADICT_ME — should be ignored");
		expect(result.ok).toBe(true);
		expect(result.skipped).toBe(true);
	});

	it("skips check and returns ok when no facts are stored", async () => {
		const bridge = makeBridge([]); // empty facts
		const module = new ReflectiveModule(bridge, stubLLM as any);
		const result = await module.check("CONTRADICT_ME — no facts to check against");
		expect(result.ok).toBe(true);
		expect(result.skipped).toBe(true);
	});

	it("returns ok:true if LLM call throws", async () => {
		const bridge = makeBridge([{ key: "k", value: "v" }]);
		const throwingLLM = async () => { throw new Error("LLM unavailable"); };
		const module = new ReflectiveModule(bridge, throwingLLM as any);
		const result = await module.check("any draft");
		expect(result.ok).toBe(true);
		expect(result.skipped).toBe(true);
	});
});
