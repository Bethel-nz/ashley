import { spawn } from "child_process";
import { AshleyBridge } from "./bridge";
import { ToolRegistry } from "./tools/registry";
import { AgentLoop } from "./loop";
import { callLLM } from "./llm";
import { registerBuiltins } from "./tools/builtin";
import { PlanExecutor } from "./executor";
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
    op: "upsert_fact",
    key: "last_session_at",
    value: new Date().toISOString(),
  });

  // 5. Build registry
  const registry = new ToolRegistry();
  const executor = new PlanExecutor(bridge, registry);
  registerBuiltins(registry, bridge, executor);

  // 5. Build loop

  // Delay printing "ASHLEY > " until the first token arrives so that debug
  // lines (which fire before streaming starts) don't appear mid-prefix.
  let prefixPrinted = false;

  // Mutable approval handler — wired to the REPL's pendingApproval state below
  let pendingApproval: ((granted: boolean) => void) | null = null;

  const loop = new AgentLoop({
    bridge,
    registry,
    sessionId: `session-${Date.now()}`,
    callLLM,
    approve: async (name, input) => {
      const fields = Object.entries(input)
        .map(([k, v]) => `  \x1b[36m${k}\x1b[0m: ${JSON.stringify(v)}`)
        .join("\n");
      process.stdout.write(
        `\n\x1b[33m[ASHLEY proposes → ${name}]\x1b[0m\n${fields}\n  Approve? [y/N] `,
      );
      return new Promise<boolean>((resolve) => {
        pendingApproval = resolve;
      });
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

  // 7. Warmup recall — fires a silent recall before the REPL opens so that
  //    memvid loads its BM25 index now, not on the first user turn (which
  //    would block for ~30s+ on cold start and time out the bridge).
  process.stdout.write("Loading memory...");
  await bridge.send({ op: "recall", query: "", top_k: 1 }).catch(() => {});
  process.stdout.write(" ready.\n");

  // 8. REPL — no `output` so readline doesn't fight with our own writes
  const rl = readline.createInterface({ input: process.stdin });

  const prompt = () => process.stdout.write("\nYOU > ");

  // clear the console first
  console.clear();
  console.log("\nAshley is awake. (Ctrl+C to exit)");
  prompt();

  rl.on("line", async (line) => {
    // Approval response takes priority over normal REPL
    if (pendingApproval) {
      const resolve = pendingApproval;
      pendingApproval = null;
      const granted = line.trim().toLowerCase() === "y";
      process.stdout.write(
        granted
          ? "\x1b[32m  ✓ approved\x1b[0m\n"
          : "\x1b[31m  ✗ denied\x1b[0m\n",
      );
      resolve(granted);
      return;
    }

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
