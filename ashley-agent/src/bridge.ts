import net from "net";
import { encode, decode } from "@msgpack/msgpack";

export interface BridgeResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

type PendingEntry = {
  resolve: (v: BridgeResponse<any>) => void;
  reject:  (e: Error) => void;
  timer:   ReturnType<typeof setTimeout>;
};

export class AshleyBridge {
  private socket:   net.Socket | null = null;
  private readBuf = Buffer.alloc(0);
  // FIFO queue — requests are always sequential in a REPL, no need for _seq routing
  private queue:   PendingEntry[] = [];

  constructor(private readonly socketPath: string) {}

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket = net.createConnection(this.socketPath);
      this.socket.once("connect", resolve);
      this.socket.once("error", reject);
      this.socket.on("data", (chunk) => this.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as unknown as string)));
    });
  }

  disconnect(): void {
    this.socket?.destroy();
    this.socket = null;
  }

  async send<T = unknown>(request: object): Promise<BridgeResponse<T>> {
    if (!this.socket) throw new Error("bridge not connected");

    const payload = Buffer.from(encode(request));
    const lenBuf  = Buffer.allocUnsafe(4);
    lenBuf.writeUInt32BE(payload.length, 0);
    this.socket.write(Buffer.concat([lenBuf, payload]));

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

      const payload  = this.readBuf.slice(4, 4 + len);
      this.readBuf   = this.readBuf.slice(4 + len);

      const pending = this.queue.shift();
      if (!pending) {
        console.error("bridge: received response with no pending request");
        continue;
      }

      clearTimeout(pending.timer);

      try {
        const resp = decode(payload) as BridgeResponse<unknown>;
        pending.resolve(resp);
      } catch (e) {
        pending.reject(new Error(`bridge: failed to decode response: ${e}`));
      }
    }
  }
}
