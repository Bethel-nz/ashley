// ashley-agent/src/index.ts
import { spawn, type ChildProcess } from "child_process";
import { AshleyBridge } from "./bridge";
import { ToolRegistry } from "./tools/registry";
import { AgentLoop } from "./loop";
import { callLLM } from "./llm";
import readline from "readline";

async function main() {
  const socketPath = process.env.ASHLEY_SOCKET_PATH || "/tmp/ashley.sock";
  
  // 1. Start ashley-core (Rust)
  console.log("Starting ashley-core...");
  const core = spawn("cargo", ["run", "-p", "ashley-core"], {
    cwd: "..", // root of workspace
    stdio: ["inherit", "pipe", "inherit"],
    env: { ...process.env, ASHLEY_SOCKET_PATH: socketPath }
  });

  // 2. Wait for ASHLEY_READY
  await new Promise<void>((resolve) => {
    core.stdout.on("data", (data) => {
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

  // 4. Init Loop
  const registry = new ToolRegistry();
  // Register default tools here...
  registry.register({
    name: "get_time",
    description: "Returns the current local time",
    input_schema: { type: "object", properties: {} },
    requiresApproval: false,
    execute: async () => ({ time: new Date().toLocaleTimeString() }),
  });

  const loop = new AgentLoop({
    bridge,
    registry,
    sessionId: `session-${Date.now()}`,
    callLLM,
    approve: async (name, input) => {
      console.log(`\n[APPROVAL] Tool: ${name} with input: ${JSON.stringify(input)}`);
      return true; // Auto-approve for now
    },
    onToken: (t) => process.stdout.write(t),
  });

  // 5. CLI Loop
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "\nYOU > ",
  });

  console.log("\nAshley is awake. (Ctrl+C to exit)");
  rl.prompt();

  rl.on("line", async (line) => {
    if (!line.trim()) {
      rl.prompt();
      return;
    }

    process.stdout.write("ASHLEY > ");
    try {
      await loop.turn(line);
    } catch (e) {
      console.error("\nError during turn:", e);
    }
    process.stdout.write("\n");
    rl.prompt();
  });

  process.on("SIGINT", () => {
    core.kill();
    process.exit();
  });
}

main().catch(console.error);
