// ashley-agent/src/bridge.ts
import net from "net";
import { encode, decode } from "@msgpack/msgpack";

export interface BridgeResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

export class AshleyBridge {
  private socket: net.Socket | null = null;
  private pending: Map<number, { resolve: (v: BridgeResponse<any>) => void; reject: (e: Error) => void }> = new Map();
  private seq = 0;
  private readBuf = Buffer.alloc(0);

  constructor(private readonly socketPath: string) {}

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket = net.createConnection(this.socketPath);
      this.socket.once("connect", resolve);
      this.socket.once("error", reject);
      this.socket.on("data", (chunk) => this.onData(chunk));
    });
  }

  disconnect(): void {
    this.socket?.destroy();
    this.socket = null;
  }

  async send<T = unknown>(request: object): Promise<BridgeResponse<T>> {
    if (!this.socket) throw new Error("bridge not connected");

    const id = this.seq++;
    const payload = encode({ ...request, _seq: id });
    const frame = Buffer.allocUnsafe(4 + payload.length);
    frame.writeUInt32BE(payload.length, 0);
    Buffer.from(payload).copy(frame, 4);
    this.socket.write(frame);

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: BridgeResponse<any>) => void, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`bridge timeout for seq ${id}`));
        }
      }, 30_000); // 30s timeout
    });
  }

  private onData(chunk: Buffer): void {
    this.readBuf = Buffer.concat([this.readBuf, chunk]);

    while (this.readBuf.length >= 4) {
      const len = this.readBuf.readUInt32BE(0);
      if (this.readBuf.length < 4 + len) break;

      const payload = this.readBuf.slice(4, 4 + len);
      this.readBuf = this.readBuf.slice(4 + len);

      try {
        const resp = decode(payload) as BridgeResponse<any> & { _seq?: number };
        const id = resp._seq ?? 0;
        const pending = this.pending.get(id);
        if (pending) {
          this.pending.delete(id);
          pending.resolve(resp);
        }
      } catch (e) {
        console.error("Failed to decode msgpack frame:", e);
      }
    }
  }
}
