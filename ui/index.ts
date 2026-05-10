import index from "./src/index.html";
import { AshleyBridge } from "../ashley-agent/src/bridge";
import { ToolRegistry } from "../ashley-agent/src/tools/registry";
import { AgentLoop } from "../ashley-agent/src/loop";
import { PlanExecutor } from "../ashley-agent/src/executor";
import { registerBuiltins } from "../ashley-agent/src/tools/builtin";
import { callLLM } from "../ashley-agent/src/llm";

const PORT     = parseInt(process.env.PORT ?? "7749");
const HOSTNAME = "0.0.0.0";  // bind all interfaces — Tailscale + local

// Map to track agent loops per connection
interface ActiveLoop {
  loop:       AgentLoop;
  setOnToken: (fn: ((text: string) => void) | undefined) => void;
}
const activeLoops = new Map<string, ActiveLoop>();

const server = Bun.serve<{ sessionId: string }>({
  port:     PORT,
  hostname: HOSTNAME,

  routes: {
    "/": index,

    "/ws": (req: Request) => {
      const sessionId = `web-${Math.random().toString(36).slice(2, 9)}`;
      if (server.upgrade(req, { data: { sessionId } })) return;
      return new Response("WebSocket required", { status: 426 });
    },
  },

  websocket: {
    async open(ws) {
      console.log(`[ws] client connected: ${ws.data.sessionId}`);
      
      try {
        const bridge = new AshleyBridge(process.env.ASHLEY_SOCKET_PATH || "/tmp/ashley.sock");
        await bridge.connect();

        const registry = new ToolRegistry();
        const executor = new PlanExecutor(bridge, registry);
        registerBuiltins(registry, bridge, executor);

        // onToken is set per-turn via the ref below so streaming goes to the right WS client
        let currentOnToken: ((text: string) => void) | undefined;

        const loop = new AgentLoop({
          bridge,
          registry,
          sessionId: ws.data.sessionId,
          callLLM,
          approve: async () => true,
          onToken: (token: string) => currentOnToken?.(token),
        });

        activeLoops.set(ws.data.sessionId, { loop, setOnToken: (fn) => { currentOnToken = fn; } });
      } catch (err) {
        console.error("[ws] failed to init agent:", err);
        ws.close();
      }
    },

    async message(ws, msg) {
      const active = activeLoops.get(ws.data.sessionId);
      if (!active) return;

      try {
        const data = JSON.parse(msg as string);
        if (data.type === "message") {
          console.log(`[ws] ${ws.data.sessionId} > ${data.content}`);

          let fullContent = "";
          active.setOnToken((token) => {
            fullContent += token;
            ws.send(JSON.stringify({
              type:      "message",
              id:        data.id,
              content:   fullContent,
              streaming: true,
            }));
          });

          const result = await active.loop.turn(data.content);
          active.setOnToken(undefined);

          // Final frame — use result if onToken never fired (non-streaming model)
          ws.send(JSON.stringify({
            type:      "message",
            id:        data.id,
            content:   fullContent || result,
            streaming: false,
          }));
        }
      } catch (err) {
        console.error("[ws] error processing message:", err);
      }
    },

    close(ws) {
      console.log(`[ws] client disconnected: ${ws.data.sessionId}`);
      activeLoops.delete(ws.data.sessionId);
    },
  },

  development: process.env.NODE_ENV !== "production",
});

const portlessUrl = process.env.PORTLESS_URL;
console.log(`\nAshley UI`);
console.log(`  local  →  http://localhost:${PORT}`);
if (portlessUrl) console.log(`  named  →  ${portlessUrl}`);
console.log(`  api key  →  ${process.env.PROVIDER_API_KEY ? "Present (ends in " + process.env.PROVIDER_API_KEY.slice(-4) + ")" : "MISSING"}`);
console.log(`  base url →  ${process.env.PROVIDER_BASE_URL ?? "Default (Groq)"}`);

// Diagnostic: check if .env exists in CWD or parent
import { existsSync } from "node:fs";
console.log(`  .env in ui/    →  ${existsSync(".env")}`);
console.log(`  .env in root/  →  ${existsSync("../.env")}`);

console.log(`  ctrl+c to stop\n`);
