import { describe, expect, it, mock } from "bun:test";
import { ReflectiveModule } from "../reflective";
import type { FactCheckReport } from "../reflective";
import * as provider from "../provider";

mock.module("../provider", () => ({
  callProviderWithModel: mock(async (model, sys, msgs, tools) => {
    // The mock logic will be provided per test by overriding the mock implementation
    return { text: "", toolCalls: [], stopReason: "end_turn" };
  }),
}));

function makeBridge() {
  return {
    send: mock(async (req: any) => {
      if (req.op === "recall_full")    return { ok: true, data: [] };
      if (req.op === "search_chats")   return { ok: true, data: [] };
      if (req.op === "recall_by_date") return { ok: true, data: { episodes: [] } };
      return { ok: true, data: null };
    }),
  } as any;
}

function mockLLM(text: string, toolCalls: any[] = []) {
  const m = mock(async () => ({ text, toolCalls, stopReason: "end_turn" }));
  (provider.callProviderWithModel as import("bun:test").Mock<any>).mockImplementation(m);
  return m;
}

describe("ReflectiveModule", () => {
  it("returns empty claims when draft has no personal facts", async () => {
    const bridge = makeBridge();
    const llm    = mockLLM(JSON.stringify({ claims: [], revised_draft: null }));
    const mod    = new ReflectiveModule(bridge, llm as any);
    const report = await mod.check("The weather in Lagos is usually warm.");
    expect(report.claims).toHaveLength(0);
    expect(report.skipped).toBeUndefined();
  });

  it("returns skipped when ASHLEY_REFLECTIVE_ENABLED=false", async () => {
    process.env.ASHLEY_REFLECTIVE_ENABLED = "false";
    const mod    = new ReflectiveModule(makeBridge(), mockLLM("") as any);
    const report = await mod.check("some draft");
    expect(report.claims).toHaveLength(0);
    expect(report.skipped).toBe(true);
    delete process.env.ASHLEY_REFLECTIVE_ENABLED;
  });

  it("executes a recall_full tool call made by the judge and returns the verdict", async () => {
    const sends: any[] = [];
    const bridge = {
      send: mock(async (req: any) => {
        sends.push(req);
        return { ok: true, data: [] };
      }),
    } as any;

    let callCount = 0;
    const llm = mock(async () => {
      callCount++;
      if (callCount === 1) {
        // Judge requests recall_full on first call
        return {
          text: "",
          toolCalls: [{ id: "tc1", name: "recall_full", input: { query: "deadline", top_k: 5 } }],
          stopReason: "tool_use",
        };
      }
      // Judge returns JSON report on second call
      return {
        text: JSON.stringify({
          claims: [{ claim: "deadline is Friday", status: "invented", db_evidence: null, correction: null }],
          revised_draft: null,
        }),
        toolCalls: [],
        stopReason: "end_turn",
      };
    });
    (provider.callProviderWithModel as import("bun:test").Mock<any>).mockImplementation(llm);

    const mod    = new ReflectiveModule(bridge, llm as any);
    const report = await mod.check("Your deadline is Friday.");

    expect(sends.some((s: any) => s.op === "recall_full")).toBe(true);
    expect(report.claims).toHaveLength(1);
    expect(report.claims[0]!.status).toBe("invented");
  });

  it("returns divergenceCapped after maxEvalPasses turns", async () => {
    process.env.ASHLEY_MAX_EVAL_PASSES = "1";
    const mod = new ReflectiveModule(makeBridge(), mockLLM(JSON.stringify({ claims: [], revised_draft: null })) as any);
    mod.newTurn();
    await mod.check("first call");            // uses pass 1
    const second = await mod.check("second"); // should hit the cap
    expect(second.divergenceCapped).toBe(true);
    delete process.env.ASHLEY_MAX_EVAL_PASSES;
  });

  it("strips markdown fences from judge output before parsing", async () => {
    const json   = JSON.stringify({ claims: [], revised_draft: null });
    const llm    = mockLLM("```json\n" + json + "\n```");
    const mod    = new ReflectiveModule(makeBridge(), llm as any);
    const report = await mod.check("test draft");
    expect(report.claims).toHaveLength(0);
    expect(report.skipped).toBeUndefined();
  });
});