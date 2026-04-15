import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import { decode, encode } from "@msgpack/msgpack";
import type { Socket, UnixSocketListener } from "bun";
import { AshleyBridge } from "../bridge";
import { PlanExecutor } from "../executor";
import { registerBuiltins } from "../tools/builtin";
import { ToolRegistry } from "../tools/registry";

const TEST_SOCKET = "/tmp/ashley-notify-test.sock";

// Mock server that mimics the Rust side's notify handling — uses Bun.listen()
function startMockServer(): UnixSocketListener<{ buf: Buffer }> {
	return Bun.listen<{ buf: Buffer }>({
		unix: TEST_SOCKET,
		socket: {
			open(sock) {
				sock.data = { buf: Buffer.alloc(0) };
			},
			data(sock, chunk) {
				sock.data.buf = Buffer.concat([sock.data.buf, Buffer.from(chunk)]);

				while (sock.data.buf.length >= 4) {
					const len = sock.data.buf.readUInt32BE(0);
					if (sock.data.buf.length < 4 + len) break;

					const payload = sock.data.buf.slice(4, 4 + len);
					sock.data.buf = sock.data.buf.slice(4 + len);

					const req = decode(payload) as any;
					const resp =
						req.op === "notify"
							? { ok: true, data: { sent: true }, _seq: req._seq }
							: { ok: true, data: {}, _seq: req._seq };

					const respBytes = Buffer.from(encode(resp));
					const frame = Buffer.allocUnsafe(4 + respBytes.length);
					frame.writeUInt32BE(respBytes.length, 0);
					respBytes.copy(frame, 4);
					sock.write(frame);
				}
			},
			error(_sock, err) {
				console.error("mock server socket error:", err);
			},
		},
	});
}

describe("Notify Tool (Agent Side)", () => {
	let server: UnixSocketListener<{ buf: Buffer }>;
	let bridge: AshleyBridge;
	let registry: ToolRegistry;

	beforeAll(async () => {
		try {
			fs.unlinkSync(TEST_SOCKET);
		} catch {}
		server = startMockServer();
		bridge = new AshleyBridge(TEST_SOCKET);
		await bridge.connect();
		registry = new ToolRegistry();
		const executor = new PlanExecutor(bridge, registry);
		registerBuiltins(registry, bridge, executor);
	});

	afterAll(() => {
		bridge.disconnect();
		server.stop();
		try {
			fs.unlinkSync(TEST_SOCKET);
		} catch {}
	});

	it("should dispatch notify tool and return sent: true", async () => {
		const result = await registry.dispatch(
			"notify",
			{ title: "Test", body: "Hello World" },
			async () => true, // auto-approve
		);
		expect(result).toEqual({ sent: true });
	});
});
