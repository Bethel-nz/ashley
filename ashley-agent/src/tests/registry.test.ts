// ashley-agent/src/tests/registry.test.ts
import { describe, it, expect } from "bun:test";
import { ToolRegistry } from "../tools/registry";

describe("ToolRegistry", () => {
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
