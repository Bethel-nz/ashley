import { decode, encode } from "@msgpack/msgpack";
import type { Socket } from "bun";
import { Perf } from "./perf";

export interface BridgeResponse<T = unknown> {
	ok: boolean;
	data?: T;
	error?: string;
}

/** Unsolicited push frame from Rust. Discriminated by `push: true`. */
export interface PushEvent {
	push: true;
	op: string;
	data: unknown;
}

type PushHandler = (event: PushEvent) => void;

type PendingEntry = {
	resolve: (v: BridgeResponse<any>) => void;
	reject: (e: Error) => void;
	timer: ReturnType<typeof setTimeout>;
};

export class AshleyBridge {
	private socket: Socket<unknown> | null = null;
	private readBuf = Buffer.alloc(0);
	// FIFO queue — requests are always sequential in a REPL, no need for _seq routing
	private queue: PendingEntry[] = [];
	private pushHandlers: PushHandler[] = [];

	constructor(private readonly socketPath: string) {}

	async connect(): Promise<void> {
		const self = this;
		this.socket = await Bun.connect({
			unix: this.socketPath,
			socket: {
				data(_socket, chunk: Buffer) {
					self.onData(chunk);
				},
				error(_socket, err) {
					console.error("bridge socket error:", err);
				},
				close(_socket) {
					self.socket = null;
				},
			},
		});
	}

	disconnect(): void {
		this.socket?.end();
		this.socket = null;
	}

	/** Register a handler for unsolicited push events from Rust. */
	onPush(handler: PushHandler): void {
		this.pushHandlers.push(handler);
	}

	async send<T = unknown>(request: object): Promise<BridgeResponse<T>> {
		if (!this.socket) throw new Error("bridge not connected");

		// Use the op field as the perf label so we see one row per RPC kind.
		// Falls back to "unknown" for malformed requests (which would error anyway).
		const op = (request as { op?: string }).op ?? "unknown";
		return Perf.time("ipc", op, () => this.sendInner<T>(request));
	}

	private async sendInner<T = unknown>(request: object): Promise<BridgeResponse<T>> {
		const payload = Buffer.from(encode(request));
		const lenBuf = Buffer.allocUnsafe(4);
		lenBuf.writeUInt32BE(payload.length, 0);
		this.socket!.write(Buffer.concat([lenBuf, payload]));

		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = this.queue.findIndex((e) => e.timer === timer);
				if (idx !== -1) this.queue.splice(idx, 1);
				reject(new Error("bridge request timed out after 60s"));
			}, 60_000);

			this.queue.push({ resolve, reject, timer });
		});
	}

	private onData(chunk: Buffer): void {
		this.readBuf = Buffer.concat([this.readBuf, chunk]);

		while (this.readBuf.length >= 4) {
			const len = this.readBuf.readUInt32BE(0);
			if (this.readBuf.length < 4 + len) break;

			const payload = this.readBuf.slice(4, 4 + len);
			this.readBuf = this.readBuf.slice(4 + len);

			let msg: unknown;
			try {
				msg = decode(payload);
			} catch (e) {
				console.error("bridge: failed to decode frame:", e);
				continue;
			}

			// Push event — discriminated by { push: true }. Detects unsolicited server-to-client push events (like background notifications) that bypass the standard request-response cycle.
			if (
				typeof msg === "object" &&
				msg !== null &&
				(msg as any).push === true
			) {
				const event = msg as PushEvent;
				for (const handler of this.pushHandlers) handler(event);
				continue;
			}

			const pending = this.queue.shift();
			if (!pending) {
				console.error("bridge: received response with no pending request");
				continue;
			}

			clearTimeout(pending.timer);
			pending.resolve(msg as BridgeResponse<unknown>);
		}
	}
}
