import { describe, expect, it } from "bun:test";
import { registerSmartFilesystemTools } from "../tools/smart-fs";
import { ToolRegistry } from "../tools/registry";

// Minimal mock bridge
const mockBridge = {
  send: async (msg: any) => ({ ok: true, data: msg }),
} as any;

describe("registerSmartFilesystemTools", () => {
  it("should register grep_file and get_file_outline", () => {
    const registry = new ToolRegistry();
    registerSmartFilesystemTools(registry, mockBridge);

    const tools = registry.list();
    const names = tools.map((t) => t.name);

    expect(names).toContain("grep_file");
    expect(names).toContain("get_file_outline");
  });

  it("should have correct schema for grep_file", () => {
    const registry = new ToolRegistry();
    registerSmartFilesystemTools(registry, mockBridge);

    const grep = registry.get("grep_file");
    expect(grep).toBeDefined();
    expect(grep!.requiresApproval).toBe(false);
    expect(grep!.input_schema.required).toContain("path");
    expect(grep!.input_schema.required).toContain("pattern");
  });

  it("should have correct schema for get_file_outline", () => {
    const registry = new ToolRegistry();
    registerSmartFilesystemTools(registry, mockBridge);

    const outline = registry.get("get_file_outline");
    expect(outline).toBeDefined();
    expect(outline!.requiresApproval).toBe(false);
    expect(outline!.input_schema.required).toContain("path");
  });
});
