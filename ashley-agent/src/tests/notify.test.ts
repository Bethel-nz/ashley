import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { AshleyBridge } from "../bridge";
import { ToolRegistry } from "../tools/registry";
import { registerBuiltins } from "../tools/builtin";
import { PlanExecutor } from "../executor";
import net from "net";
import { encode, decode } from "@msgpack/msgpack";
import fs from "fs";

const TEST_SOCKET = "/tmp/ashley-notify-test.sock";

// Mock server that mimics the Rust side's notify handling
function startMockServer(): net.Server {
  const server = net.createServer((sock) => {
    sock.on("data", (data) => {
      let offset = 0;
      while (offset < data.length) {
        const len = data.readUInt32BE(offset);
        const payload = data.slice(offset + 4, offset + 4 + len);
        const req = decode(payload) as any;

        let resp: any;
        if (req.op === "notify") {
          // In a real test we'd check if title and body are present
          resp = { ok: true, data: { sent: true } };
        } else {
          resp = { ok: true, data: {} };
        }

        const respBytes = encode({ ...resp, _seq: req._seq });
        const frame = Buffer.allocUnsafe(4 + respBytes.length);
        frame.writeUInt32BE(respBytes.length, 0);
        Buffer.from(respBytes).copy(frame, 4);
        sock.write(frame);
        
        offset += 4 + len;
      }
    });
  });
  server.listen(TEST_SOCKET);
  return server;
}

describe("Notify Tool (Agent Side)", () => {
  let server: net.Server;
  let bridge: AshleyBridge;
  let registry: ToolRegistry;

  beforeAll(async () => {
    try { fs.unlinkSync(TEST_SOCKET); } catch {}
    server = startMockServer();
    bridge = new AshleyBridge(TEST_SOCKET);
    await bridge.connect();
    registry = new ToolRegistry();
    const executor = new PlanExecutor(bridge, registry);
    registerBuiltins(registry, bridge, async () => ({ text: "", toolCalls: [], stopReason: "end_turn" }), executor);
  });

  afterAll(() => {
    bridge.disconnect();
    server.close();
    try { fs.unlinkSync(TEST_SOCKET); } catch {}
  });

  it("should dispatch notify tool and return sent: true", async () => {
    const result = await registry.dispatch(
      "notify",
      { title: "Test", body: "Hello World" },
      async () => true // auto-approve
    );
    expect(result).toEqual({ sent: true });
  });
});
