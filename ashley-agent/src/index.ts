import { spawn } from "child_process";
import { AshleyBridge } from "./bridge";
import { ToolRegistry } from "./tools/registry";
import { AgentLoop } from "./loop";
import { callLLM } from "./llm";
import { registerBuiltins } from "./tools/builtin";
import readline from "readline";

async function main() {
  const socketPath = process.env.ASHLEY_SOCKET_PATH || "/tmp/ashley.sock";

  // 1. Start ashley-core (Rust)
  console.log("Starting ashley-core...");
  const core = spawn("cargo", ["run", "-p", "ashley-core"], {
    cwd: "..",
    stdio: ["inherit", "pipe", "inherit"],
    env: { ...process.env, ASHLEY_SOCKET_PATH: socketPath },
  });

  // 2. Wait for ASHLEY_READY
  await new Promise<void>((resolve) => {
    core.stdout!.on("data", (data) => {
      const msg = data.toString();
      if (msg.includes("ASHLEY_READY")) {
        console.log("ashley-core is ready.");
        resolve();
      }
      process.stdout.write(msg);
    });
  });

  // 3. Connect bridge
  const bridge = new AshleyBridge(socketPath);
  await bridge.connect();

  // 4. Stamp session start time so Ashley never has to guess when we last spoke
  await bridge.send({
    op:    "upsert_fact",
    key:   "last_session_at",
    value: new Date().toISOString(),
  });

  // 5. Build registry
  const registry = new ToolRegistry();
  registerBuiltins(registry, bridge);

  // 5. Build loop
  // Delay printing "ASHLEY > " until the first token arrives so that debug
  // lines (which fire before streaming starts) don't appear mid-prefix.
  let prefixPrinted = false;

  const loop = new AgentLoop({
    bridge,
    registry,
    sessionId: `session-${Date.now()}`,
    callLLM,
    approve: async (name, input) => {
      process.stderr.write(
        `\n[APPROVAL] Tool: ${name} — ${JSON.stringify(input)}\n`,
      );
      return true;
    },
    onToken: (t) => {
      if (!prefixPrinted) {
        process.stdout.write("ASHLEY > ");
        prefixPrinted = true;
      }
      process.stdout.write(t);
    },
  });
  await loop.init();

  // 6. REPL — no `output` so readline doesn't fight with our own writes
  const rl = readline.createInterface({ input: process.stdin });

  const prompt = () => process.stdout.write("\nYOU > ");

  console.log("\nAshley is awake. (Ctrl+C to exit)");
  prompt();

  rl.on("line", async (line) => {
    if (!line.trim()) {
      prompt();
      return;
    }

    prefixPrinted = false;
    try {
      await loop.turn(line);
    } catch (e) {
      console.error("\nError during turn:", e);
    }
    process.stdout.write("\n");
    prompt();
  });

  process.on("SIGINT", () => {
    core.kill();
    process.exit();
  });
}

main().catch(console.error);
