import { describe, it, expect, mock } from "bun:test";
import { ToolRegistry } from "../tools/registry";
import { registerBuiltins } from "../tools/builtin";
import type { AshleyBridge } from "../bridge";
import { PlanExecutor } from "../executor";

function makeMockBridge(): AshleyBridge {
  return {
    send: mock(async (req: any) => {
      return { ok: true, data: {} };
    }),
    connect:    mock(async () => {}),
    disconnect: mock(() => {}),
  } as unknown as AshleyBridge;
}

describe("ToolRegistry", () => {
  it("list_commitments tool is registered", () => {
    const bridge = makeMockBridge();
    const registry = new ToolRegistry();
    const executor = new PlanExecutor(bridge, registry);
    registerBuiltins(registry, bridge, executor);
    const tools = registry.toTools();
    expect(tools.find(t => t.name === "list_commitments")).toBeDefined();
    expect(tools.find(t => t.name === "mark_commitment_done")).toBeDefined();
    expect(tools.find(t => t.name === "forget_fact")).toBeDefined();
    expect(tools.find(t => t.name === "get_active_app")).toBeDefined();
    expect(tools.find(t => t.name === "create_reminder")).toBeDefined();
    expect(tools.find(t => t.name === "plan_and_run")).toBeDefined();
  });

  it("evaluate_own_response tool is registered", () => {
    const bridge = makeMockBridge();
    const registry = new ToolRegistry();
    const executor = new PlanExecutor(bridge, registry);
    registerBuiltins(registry, bridge, executor);

    const tool = registry.toTools().find(t => t.name === "evaluate_own_response");
    expect(tool).toBeDefined();
    expect(tool?.input_schema.required).toContain("draft");
  });

  it("registers and dispatches a tool", async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: "get_time",
      description: "Returns current time",
      input_schema: { type: "object", properties: {}, required: [] },
      requiresApproval: false,
      execute: async () => ({ time: "12:00" }),
    });

    const result = await reg.dispatch("get_time", {}, () => Promise.resolve(true));
    expect(result).toEqual({ time: "12:00" });
  });

  it("calls approval handler for guarded tools", async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: "delete_file",
      description: "Deletes a file",
      input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      requiresApproval: true,
      execute: async (input) => ({ deleted: (input as any).path }),
    });

    let approved = false;
    const result = await reg.dispatch(
      "delete_file",
      { path: "/tmp/test.txt" },
      async () => { approved = true; return true; }
    );
    expect(approved).toBe(true);
    expect(result).toEqual({ deleted: "/tmp/test.txt" });
  });
});
