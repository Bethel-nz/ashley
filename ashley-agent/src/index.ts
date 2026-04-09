import { spawn } from "node:child_process";
import readline from "node:readline";
import { statSync } from "node:fs";
import { AshleyBridge } from "./bridge";
import { PlanExecutor } from "./executor";
import { IdleEngine } from "./idle";
import { callLLM } from "./llm";
import { AgentLoop } from "./loop";
import { registerBuiltins } from "./tools/builtin";
import { ToolRegistry } from "./tools/registry";
import { ensureWikiDirs } from "./tools/wiki";

//  Startup context helpers

interface RecentTurn {
  session_id: string;
  user_msg: string;
  ashley_msg: string;
  created_at: string;
}

/**
 * How many minutes since a given ISO timestamp.
 */
function minutesSince(iso: string): number {
  return (Date.now() - new Date(iso).getTime()) / 60_000;
}

/**
 * Human-readable gap like "2 hours ago", "3 days ago", "just now".
 */
function friendlyGap(minutes: number): string {
  if (minutes < 2) return "just now";
  if (minutes < 60) return `${Math.round(minutes)} minutes ago`;
  const hours = minutes / 60;
  if (hours < 24)
    return `${Math.round(hours)} hour${Math.round(hours) === 1 ? "" : "s"} ago`;
  const days = hours / 24;
  return `${Math.round(days)} day${Math.round(days) === 1 ? "" : "s"} ago`;
}

/**
 * Detect whether this is a brand-new install by checking when the data dir
 * was created. Returns true if it was created within the last 30 minutes.
 */
function isNewInstall(dataDir: string): boolean {
  try {
    const stat = statSync(dataDir);
    return minutesSince(stat.birthtime.toISOString()) < 30;
  } catch {
    return false;
  }
}

// Pool of greeting style directives injected into the startup message.
// ASHLEY_GREETING_STYLE env var pins one; otherwise a random one is picked each session.
const GREETING_STYLES = [
  "Open with a single warm question — skip pleasantries, go straight to genuine curiosity.",
  "Be brief and punchy. One sharp opener, then wait.",
  "Be a little playful — something light before getting to business.",
  "Acknowledge the context naturally, then ask what's on their mind.",
  "Skip the hello — just open with something real and let them respond.",
  "Be calm and present. A short, grounded opener. Less is more.",
  "Match their energy — if it's been a while, note it lightly and re-engage.",
];

function pickGreetingStyle(): string {
  const override = process.env.ASHLEY_GREETING_STYLE;
  if (override?.trim()) return override.trim();
  return GREETING_STYLES[Math.floor(Math.random() * GREETING_STYLES.length)]!;
}

/**
 * Build the synthetic startup message Ashley receives before the user types.
 * She processes this silently and responds with a warm greeting.
 */
function buildStartupMessage(
  recentTurns: RecentTurn[],
  dataDir: string,
): string {
  const style = pickGreetingStyle();
  const isNew = recentTurns.length === 0 && isNewInstall(dataDir);

  if (isNew) {
    return [
      "[SYSTEM: session_start, new_user]",
      "",
      "This is the very first session. You have no prior history with this person.",
      "They just set you up. Welcome them — you're meeting for the first time.",
      "Ask them who they are, what they work on, and what they'd like your help with.",
      "Keep it conversational, not like a form. One or two questions at a time.",
      `Greeting style: ${style}`,
    ].join("\n");
  }

  if (recentTurns.length === 0) {
    return [
      "[SYSTEM: session_start, no_recent_history]",
      "",
      "You're starting fresh — no conversation history was found yet.",
      `Greeting style: ${style}`,
    ].join("\n");
  }

  const lastTurn = recentTurns[recentTurns.length - 1]!;
  const gap = friendlyGap(minutesSince(lastTurn.created_at));
  const date = lastTurn.created_at.slice(0, 10);

  return [
    `[SYSTEM: session_start, returning_user, last_seen=${gap}]`,
    "",
    `Last conversation: ${gap} (${date}).`,
    `Last user message: "${lastTurn.user_msg.slice(0, 120)}${lastTurn.user_msg.length > 120 ? "…" : ""}"`,
    `Your last response: "${lastTurn.ashley_msg.slice(0, 120)}${lastTurn.ashley_msg.length > 120 ? "…" : ""}"`,
    "",
    "Greet them naturally — don't recite these facts verbatim.",
    `Greeting style: ${style}`,
  ].join("\n");
}

// ── Startup health check ──────────────────────────────────────────────────────

/**
 * Verifies the two critical read paths before the first user turn:
 *   1. Facts DB (get_core_profile) — if broken, Ashley starts with no identity context
 *   2. Episodic index (recall)     — primes the Memvid BM25 index as a side effect
 *
 * Uses Promise.allSettled so both checks always complete even if one fails.
 * Results are printed as a single status line; warnings are shown in amber.
 */
async function runHealthCheck(bridge: AshleyBridge): Promise<void> {
  process.stdout.write("Checking memory...");

  const [profileResult, recallResult] = await Promise.allSettled([
    bridge.send<Array<{ key: string; value: unknown }>>({
      op: "get_core_profile",
    }),
    bridge.send({ op: "recall", query: "", top_k: 1 }),
  ]);

  const factsOk =
    profileResult.status === "fulfilled" && profileResult.value.ok;
  const episodicOk = recallResult.status === "fulfilled";

  const factCount =
    factsOk && profileResult.status === "fulfilled"
      ? ((profileResult.value.data as any[]) ?? []).length
      : 0;

  const parts: string[] = [];

  if (factsOk) {
    parts.push(
      factCount > 0
        ? `${factCount} fact${factCount === 1 ? "" : "s"}`
        : "no facts yet",
    );
  } else {
    parts.push(
      "\x1b[33m[!] facts DB unreadable — starting without profile\x1b[0m",
    );
  }

  if (episodicOk) {
    parts.push("episodic index ready");
  } else {
    parts.push("\x1b[33m[!] episodic memory unavailable\x1b[0m");
  }

  process.stdout.write(` ${parts.join(" · ")}\n`);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const socketPath = process.env.ASHLEY_SOCKET_PATH || "/tmp/ashley.sock";
  const dataDir = process.env.ASHLEY_DATA_DIR || `${process.env.HOME}/.ashley`;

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

  // 4. Stamp session start time
  await bridge.send({
    op: "upsert_fact",
    key: "last_session_at",
    value: new Date().toISOString(),
  });

  // 5. Build registry + executor
  ensureWikiDirs();
  const registry = new ToolRegistry();
  const executor = new PlanExecutor(bridge, registry);
  registerBuiltins(registry, bridge, executor);

  // 6. Build agent loop
  let prefixPrinted = false;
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
        process.stdout.write("\nASHLEY > ");
        prefixPrinted = true;
      }
      process.stdout.write(t);
    },
  });
  await loop.init();

  // 7. Health check — verifies critical DB ops and primes the Memvid BM25 index.
  //    Runs both checks in parallel so the warmup adds no extra latency.
  //    Failures are surfaced as visible warnings rather than silently swallowed.
  await runHealthCheck(bridge);

  // 8. Register push handler for due reminders — fires when Rust hooks worker
  //    pushes a "due_reminder" event during an active session. Injects it into
  //    the agent loop so Ashley can decide how to notify with context.
  bridge.onPush(async (event) => {
    if (event.op === "due_reminder") {
      const { title, body } = event.data as {
        id: string;
        title: string;
        body: string;
      };
      process.stdout.write("\n");
      prefixPrinted = false;
      try {
        // Ashley sees the reminder and calls notify with her own wording
        await loop.turn(
          `[SYSTEM: reminder_due] The following reminder just came due. ` +
            `Call the notify tool with a natural, contextual message based on what we've been ` +
            `working on. Reminder: "${title}"${body ? ` — ${body}` : ""}. ` +
            `After notifying, briefly acknowledge it to the user.`,
        );
      } catch (e) {
        // Don't crash the session — fall through silently
        console.error("[reminder hook]", e);
      }
      process.stdout.write("\n");
      prompt();
    }
  });

  // 9. Fetch recent turns and build warm startup greeting
  const recentResp = await bridge
    .send<RecentTurn[]>({ op: "fetch_recent_turns", n: 3 })
    .catch(() => null);
  const recentTurns: RecentTurn[] = recentResp?.ok
    ? (recentResp.data ?? [])
    : [];

  const startupMessage = buildStartupMessage(recentTurns, dataDir);

  // 10. REPL
  const rl = readline.createInterface({ input: process.stdin });

  const prompt = () => process.stdout.write("\nYOU > ");

  console.clear();
  console.log("\nAshley is awake. (Ctrl+C to exit)");

  // Fire the startup turn — Ashley greets proactively before the user types
  prefixPrinted = false;
  try {
    await loop.turn(startupMessage, { synthetic: true });
  } catch (e) {
    console.error("Startup turn failed:", e);
  }
  process.stdout.write("\n");
  prompt();

  // 11. Idle engine — proactively initiates conversation when user is quiet.
  const idle = new IdleEngine(bridge, async (initiative) => {
    // Skip if a real user turn is currently being processed — don't interleave.
    if (loop.isBusy) return;
    process.stdout.write("\n");
    prefixPrinted = false;
    try {
      await loop.turn(
        `[SYSTEM: idle_initiative] You decided on your own to reach out. ` +
          `Deliver this naturally to the user as if you just thought of it: "${initiative}"`,
        { synthetic: true },
      );
    } catch (e) {
      console.error("[idle]", e);
    }
    process.stdout.write("\n");
    prompt();
  });
  idle.start();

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

    idle.noteUserActivity(); // reset idle timer on every user message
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
    idle.stop();
    core.kill();
    process.exit();
  });
}

main().catch(console.error);
