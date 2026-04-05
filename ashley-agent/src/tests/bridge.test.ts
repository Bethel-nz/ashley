// ashley-agent/src/tests/bridge.test.ts
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { AshleyBridge } from "../bridge";
import net from "net";
import { encode, decode } from "@msgpack/msgpack";
import fs from "fs";

const TEST_SOCKET = "/tmp/ashley-test.sock";

function startTestServer(): net.Server {
  const server = net.createServer((sock) => {
    sock.on("data", (raw) => {
      const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as unknown as string);
      // Very simple framing parser for the mock server
      let offset = 0;
      while (offset < data.length) {
        const len = data.readUInt32BE(offset);
        const payload = data.slice(offset + 4, offset + 4 + len);
        const req = decode(payload) as any;

        const resp = encode({ ok: true, data: { echo: req.op }, _seq: req._seq });
        const frame = Buffer.allocUnsafe(4 + resp.length);
        frame.writeUInt32BE(resp.length, 0);
        Buffer.from(resp).copy(frame, 4);
        sock.write(frame);
        
        offset += 4 + len;
      }
    });
  });
  server.listen(TEST_SOCKET);
  return server;
}

let server: net.Server;
let bridge: AshleyBridge;

beforeAll(async () => {
  try { fs.unlinkSync(TEST_SOCKET); } catch {}
  server = startTestServer();
  bridge = new AshleyBridge(TEST_SOCKET);
  await bridge.connect();
});

afterAll(() => {
  bridge.disconnect();
  server.close();
  try { fs.unlinkSync(TEST_SOCKET); } catch {}
});

describe("AshleyBridge", () => {
  it("sends a request and receives a response", async () => {
    const resp = await bridge.send<{ echo: string }>({ op: "recall", query: "test", top_k: 5 });
    expect(resp.ok).toBe(true);
    expect(resp.data?.echo).toBe("recall");
  });
});

import { buildMessages } from "../llm";

describe("buildMessages", () => {
  it("formats conversation window correctly", () => {
    const window = [
      { role: "user" as const,      content: "hi" },
      { role: "assistant" as const, content: "hey" },
    ];
    const msgs = buildMessages(window, "what's up");
    expect(msgs.at(-1)).toEqual({ role: "user", content: "what's up" });
    expect(msgs.length).toBe(3);
  });
});
