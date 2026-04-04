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
});
