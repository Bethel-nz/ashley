// ashley-agent/src/tests/loop.test.ts
import { describe, it, expect, mock } from "bun:test";
import { AgentLoop } from "../loop";
import type { AshleyBridge } from "../bridge";
import { ToolRegistry } from "../tools/registry";

function makeMockBridge(): AshleyBridge {
  return {
    send: mock(async (req: any) => {
      if (req.op === "recall")       return { ok: true, data: { facts: [], episodes: [] } };
      if (req.op === "append_turn")  return { ok: true, data: { id: "t1" } };
      return { ok: true, data: {} };
    }),
    connect:    mock(async () => {}),
    disconnect: mock(() => {}),
  } as unknown as AshleyBridge;
}

describe("AgentLoop", () => {
  it("completes a turn without tools", async () => {
    const bridge   = makeMockBridge();
    const registry = new ToolRegistry();

    const loop = new AgentLoop({
      bridge,
      registry,
      sessionId: "test-session",
      callLLM: async () => ({ text: "Hello there!", toolCalls: [], stopReason: "end_turn" }),
      approve: async () => true,
    });

    const result = await loop.turn("hi ashley");
    expect(result).toBe("Hello there!");
    expect((bridge.send as any).mock.calls.length).toBe(2); // recall + append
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
        await new Promise(r => setTimeout(r, 10));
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
        await new Promise(r => setTimeout(r, 5));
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
    expect(callOrder.indexOf("b_start")).toBeLessThan(callOrder.indexOf("a_end"));
  });
});
