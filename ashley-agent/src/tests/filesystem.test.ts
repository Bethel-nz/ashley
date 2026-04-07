// ashley-agent/src/tests/filesystem.test.ts
import { describe, expect, it, mock } from "bun:test";
import type { AshleyBridge } from "../bridge";
import { ToolRegistry } from "../tools/registry";
import { registerFilesystemTools } from "../tools/filesystem";

// Minimal bridge mock
function makeBridge(response: any): AshleyBridge {
  return {
    send: mock(async (_req: any) => response),
  } as unknown as AshleyBridge;
}

function makeRegistry(bridge: AshleyBridge): ToolRegistry {
  const registry = new ToolRegistry();
  registerFilesystemTools(registry, bridge);
  return registry;
}

const approve = async () => true;

describe("filesystem tools", () => {
  it("find_file sends correct IPC op", async () => {
    const bridge = makeBridge({ ok: true, data: [] });
    const registry = makeRegistry(bridge);
    const tool = registry.get("find_file");
    expect(tool).toBeDefined();
    await tool!.execute({ query: "login.rs", top_k: 5 }, approve);
    expect(bridge.send).toHaveBeenCalledWith(
      expect.objectContaining({ op: "find_file", query: "login.rs" })
    );
  });

  it("read_file sends correct IPC op", async () => {
    const bridge = makeBridge({ ok: true, data: { content: "fn main() {}", truncated: false } });
    const registry = makeRegistry(bridge);
    const tool = registry.get("read_file");
    await tool!.execute({ path: "/home/user/dev/main.rs" }, approve);
    expect(bridge.send).toHaveBeenCalledWith(
      expect.objectContaining({ op: "read_file", path: "/home/user/dev/main.rs" })
    );
  });

  it("write_file requires approval", async () => {
    const bridge = makeBridge({ ok: true, data: { edit_id: "abc" } });
    const registry = makeRegistry(bridge);
    const tool = registry.get("write_file");
    expect(tool?.requiresApproval).toBe(true);
  });

  it("revert_edit sends correct IPC op", async () => {
    const bridge = makeBridge({ ok: true, data: { reverted: "abc123" } });
    const registry = makeRegistry(bridge);
    const tool = registry.get("revert_edit");
    await tool!.execute({ edit_id: "abc123" }, approve);
    expect(bridge.send).toHaveBeenCalledWith(
      expect.objectContaining({ op: "revert_edit", edit_id: "abc123" })
    );
  });

  it("index_filesystem tool exists", async () => {
    const bridge = makeBridge({ ok: true, data: { indexed: 42 } });
    const registry = makeRegistry(bridge);
    expect(registry.get("index_filesystem")).toBeDefined();
  });
});
