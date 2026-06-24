//
// Idle engine — fires a proactive Ashley turn when the user has been quiet
// for a while. Jitter keeps the timing feeling natural. If Ashley sends a
// self-initiated message and the user doesn't respond within COOLDOWN_MIN,
// the engine backs off and waits for the next cycle rather than spamming.
// After MAX_UNRESPONDED consecutive ignored messages the engine goes quiet
// until the user next speaks.
//
// Shadow Mode: set ASHLEY_IDLE_SHADOW_MODE=true to log initiatives to file
// instead of sending them. Review the log to tune weights before going live.

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import type { AshleyBridge } from "./bridge";
import {
  IDLE_AWAY_MIN,
  IDLE_BASE_MIN,
  IDLE_COOLDOWN_MIN,
  IDLE_JITTER_MIN,
  IDLE_MAX_UNRESPONDED,
  MODEL_FAST,
} from "./constants";
import { callProviderWithModel } from "./provider";

type PersonalityObservation = {
  trait: string;
  observation: string;
  confidence: string;
};

/** Minimum EU score for idle actions to fire. Must be CLEARLY positive, not just barely above zero.
 *  This is the "yield on uncertainty" margin: if Ashley isn't confident the interruption
 *  is welcome, she stays quiet rather than risk being annoying. */
const IDLE_CONFIDENCE_MARGIN = 0.15;

/** Threshold for low-confidence messages. When EU is just barely above the margin,
 *  we bias towards observations (low cognitive load) instead of questions (demands answer). */
const LOW_CONFIDENCE_THRESHOLD = 0.25;

const ACTIVITIES = [
  "tell a light, relevant joke or share a fun fact directly with them",
  "gently nudge them about one of their active plans",
  "bring up something interesting from a recent conversation you had with them",
  "share a short useful observation or tip drawn from what you know about them",
  "ask a casual open-ended question about what they've been up to",
];

function jitteredDelay(baseMin: number, jitterMin: number): number {
  const offset = (Math.random() * 2 - 1) * jitterMin; // [-jitter, +jitter]
  return Math.max(0.25, baseMin + offset) * 60 * 1000;
}

const SHADOW_MODE = process.env.ASHLEY_IDLE_SHADOW_MODE === "true";
const SHADOW_LOG_PATH = path.join(
  process.env.ASHLEY_DATA_DIR ?? path.join(os.homedir(), ".ashley"),
  "shadow_idle.log",
);
const AUTONOMY_LOG_PATH = path.join(
  process.env.ASHLEY_DATA_DIR ?? path.join(os.homedir(), ".ashley"),
  "autonomy.log",
);

function appendLog(filePath: string, line: string) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, line);
  } catch (e) {
    console.error("[idle:log] failed to write log:", e);
  }
}

function logShadow(entry: string) {
  appendLog(SHADOW_LOG_PATH, `[${new Date().toISOString()}] ${entry}\n`);
}

function logAutonomy(entry: Record<string, unknown>) {
  appendLog(AUTONOMY_LOG_PATH, JSON.stringify({ t: new Date().toISOString(), ...entry }) + "\n");
}

export type IdleActivityResult = {
  hadPending: boolean;
  rejected: boolean;
};

type IdleToolCall = {
  name: string;
  input: string;
  ok: boolean;
  at: number;
};

const IDLE_REJECTION_RE = /^(no|nope|nah|naw|none|not now|stop|leave it|drop it|don't|dont|shush|quiet)\b/i;
const IDLE_POSITIVE_RE = /^(yes|yeah|yep|sure|nice|thanks|thank you|cool|great|good|ok|okay)\b/i;

function classifyIdleReply(text: string | undefined): "accepted" | "rejected" | "neutral" {
  const normalized = (text ?? "").trim().toLowerCase();
  if (!normalized) return "neutral";
  if (IDLE_REJECTION_RE.test(normalized)) return "rejected";
  if (IDLE_POSITIVE_RE.test(normalized)) return "accepted";
  return "neutral";
}

export class IdleEngine {
  private lastUserActivityAt = Date.now();
  private pendingInitiation: { sentAt: number; euScore: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private consecutiveUnresponded = 0;
  private lastActivityIdx = -1;
  private recentInitiatives: string[] = [];
  private recentToolCalls: IdleToolCall[] = [];

  constructor(
    private bridge: AshleyBridge,
    private onIdle: (initiative: string) => Promise<void>,
  ) {}

  /** Call this every time the user sends a message. */
  noteUserActivity(text?: string): IdleActivityResult {
    this.lastUserActivityAt = Date.now();
    const hadPending = this.pendingInitiation != null;

    if (this.pendingInitiation) {
      const classification = classifyIdleReply(text);
      const response =
        classification === "rejected"
          ? "Rejected"
          : classification === "accepted"
            ? "Accepted"
            : (text?.trim() || "Neutral");
      this.recordFeedback("idle_nudge", response, 0).catch((e) =>
        console.error("[idle] failed to record feedback:", e),
      );
      logAutonomy({
        kind: "idle_nudge",
        action: "feedback",
        response,
        text: text?.slice(0, 160) ?? "",
      });
      this.pendingInitiation = null;

      if (classification === "rejected") {
        this.consecutiveUnresponded = IDLE_MAX_UNRESPONDED;
        this.reschedule();
        return { hadPending, rejected: true };
      }
    }

    this.consecutiveUnresponded = 0; // reset back-off counter
    this.reschedule();
    return { hadPending, rejected: false };
  }

  start() {
    this.running = true;
    this.reschedule();
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }

  noteToolCall(name: string, input: Record<string, unknown>, ok: boolean) {
    this.recentToolCalls.push({
      name,
      input: toolInputPreview(input),
      ok,
      at: Date.now(),
    });
    this.recentToolCalls = this.recentToolCalls
      .filter((tool) => Date.now() - tool.at < 30 * 60 * 1000)
      .slice(-12);
  }

  private reschedule() {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => this.check(),
      jitteredDelay(IDLE_BASE_MIN, IDLE_JITTER_MIN),
    );
  }

  private async recordFeedback(
    actionType: string,
    response: string,
    latencyMs: number,
  ) {
    try {
      await this.bridge.send({
        op: "record_feedback",
        action_type: actionType,
        user_response: response,
        response_latency_ms: latencyMs,
        interruption_cost: 0,
      });
    } catch {
      // Non-fatal — feedback recording must not crash the engine.
    }
  }

  private async check() {
    if (!this.running) return;

    const now = Date.now();
    const idleMs = now - this.lastUserActivityAt;
    const baseIdleMs = IDLE_BASE_MIN * 60 * 1000;

    // If there's a pending self-initiated message still within cooldown, skip.
    if (this.pendingInitiation) {
      const waited = now - this.pendingInitiation.sentAt;
      if (waited < IDLE_COOLDOWN_MIN * 60 * 1000) {
        this.reschedule();
        return;
      }
      // Cooldown expired — user didn't respond. This is a true "Ignored" signal
      // (user was present, saw the message, chose not to engage). Record it so
      // the bandit learns this state is not interruptible.
      this.recordFeedback("idle_nudge", "Ignored", waited).catch((e) =>
        console.error("[idle] failed to record ignored feedback:", e),
      );
      this.pendingInitiation = null;
      this.consecutiveUnresponded++;
    }

    // Not idle long enough yet.
    if (idleMs < baseIdleMs) {
      this.reschedule();
      return;
    }

    // Backed off — user has ignored too many proactive messages in a row.
    // Stay quiet until they next speak (noteUserActivity resets the counter).
    if (this.consecutiveUnresponded >= IDLE_MAX_UNRESPONDED) {
      this.reschedule();
      return;
    }

    // --- EU gate + presence check ---
    try {
      // 1. Check user presence: don't interrupt an empty room.
      // FAIL CLOSED: if the presence check fails for any reason, assume the
      // user is away and skip. This prevents Ashley from spamming when the
      // presence daemon is down or returns malformed data.
      const presenceResp = await this.bridge.send<{
        is_present: boolean;
        seconds_since_input: number;
        screen_locked?: boolean;
      }>({
        op: "get_user_presence",
      });

      if (!presenceResp.ok || !presenceResp.data) {
        console.log("[idle] presence check failed — skipping proactively.");
        logAutonomy({ kind: "idle_nudge", action: "skipped", reason: "presence_check_failed" });
        this.reschedule();
        return;
      }

      const secondsSinceInput = presenceResp.data.seconds_since_input;
      const awayByIdle = secondsSinceInput > IDLE_AWAY_MIN * 60;
      const awayByLock = Boolean(presenceResp.data.screen_locked);

      if (awayByIdle || awayByLock) {
        const reason = awayByLock
          ? "screen locked"
          : `room likely empty (${secondsSinceInput.toFixed(0)}s since input)`;
        console.log(`[idle] ${reason} — skipping proactively.`);
        logAutonomy({
          kind: "idle_nudge",
          action: "skipped",
          reason,
          seconds_since_input: secondsSinceInput,
        });
        this.reschedule();
        return;
      }

      // 2. Fetch context and calculate Expected Utility.
      const context = await this.fetchContext();
      const activity = this.pickActivity();
      const euResp = await this.bridge.send<{
        eu_score: number;
        approved: boolean;
        cost_of_interruption: number;
        goal_alignment: number;
      }>({
        op: "calculate_expected_utility",
        action_type: "idle_nudge",
        action_base_utility: 0.5,
      });

      const euScore = euResp.ok && euResp.data ? euResp.data.eu_score : -1;

      // 3. Yield on uncertainty: only fire if EU is clearly positive.
      if (euScore < IDLE_CONFIDENCE_MARGIN) {
        console.log(
          `[idle] EU=${euScore.toFixed(2)} below margin (${IDLE_CONFIDENCE_MARGIN}) — staying quiet.`
        );
        logAutonomy({
          kind: "idle_nudge",
          action: "skipped",
          reason: "eu_below_margin",
          eu: euScore,
          cost: euResp.ok && euResp.data ? euResp.data.cost_of_interruption : null,
          goal_alignment: euResp.ok && euResp.data ? euResp.data.goal_alignment : null,
          margin: IDLE_CONFIDENCE_MARGIN,
        });
        this.reschedule();
        return;
      }

      // 4. Generate and fire the initiative.
      const initiative = await this.generateInitiative(
        context.text,
        activity,
        euScore,
        context.tools,
        context.persona,
      );
      this.pendingInitiation = { sentAt: Date.now(), euScore };

      if (SHADOW_MODE) {
        const logEntry = `SHADOW initiative="${initiative.replace(/"/g, '"')}" context="${context.text.replace(/\n/g, ' ').slice(0, 200)}" eu=${euScore.toFixed(2)}`;
        logShadow(logEntry);
        logAutonomy({
          kind: "idle_nudge",
          action: "shadow",
          eu: euScore,
          initiative,
          tools: context.tools,
          context: context.text.replace(/\n/g, " ").slice(0, 300),
        });
        console.log(`[idle:shadow] ${initiative}`);
      } else {
        logAutonomy({
          kind: "idle_nudge",
          action: "fired",
          eu: euScore,
          initiative,
          tools: context.tools,
          context: context.text.replace(/\n/g, " ").slice(0, 300),
        });
        await this.onIdle(initiative);
      }
      this.rememberInitiative(initiative);
    } catch (e) {
      // Non-fatal — idle errors must never crash the session.
      console.error("[idle] error during initiative:", e);
    }

    this.reschedule();
  }

  private async fetchContext(): Promise<{
    text: string;
    tools: string[];
    persona: string;
  }> {
    try {
      const [turnsResp, goalsResp, profileResp, personalityResp] = await Promise.all([
        this.bridge.send<any[]>({ op: "fetch_recent_turns", n: 3 }),
        this.bridge.send<any[]>({ op: "list_goals", status: "active" }),
        this.bridge.send<Array<{ key: string; value: unknown }>>({
          op: "get_core_profile",
        }),
        this.bridge.send<PersonalityObservation[]>({ op: "get_personality_profile" }),
      ]);

      const turns = turnsResp.ok ? (turnsResp.data ?? []) : [];
      const persistedTools = turns.flatMap((turn: any) => normalizeTools(turn.tools_used));
      const liveTools = this.recentToolCalls.map((tool) => tool.name);
      // `tools` is returned to callers for cooldown logic only — NEVER inlined
      // into the prompt. The previous executor (llama-3.1-8b) would emit phantom
      // tool_call tokens just from seeing tool names in plaintext. Scout is
      // better-behaved, but the rule still holds: tool names belong in the
      // tools array, never in narrative text.
      const tools = [...new Set([...liveTools, ...persistedTools])].slice(-8);
      const turnsText = turns
        .map(
          (t: any) =>
            `They said: ${t.user_msg?.slice(0, 200)}\nYou said: ${t.ashley_msg?.slice(0, 200)}`,
        )
        .join("\n---\n");

      const goals = goalsResp.ok ? (goalsResp.data ?? []) : [];
      const topGoals = goals
        .sort(
          (a: any, b: any) =>
            new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime(),
        )
        .slice(0, 3);
      const goalsText =
        topGoals.length > 0
          ? `Their active goals:\n${topGoals
              .map((g: any) => `- ${g.title}`)
              .join("\n")}\n\n`
          : "";

      const persona = buildPersonaBlock(
        profileResp.ok ? (profileResp.data ?? []) : [],
        personalityResp.ok ? (personalityResp.data ?? []) : [],
      );

      const full = goalsText + "Recent conversation between you and them:\n" + turnsText;
      return {
        text: full.length > 1200 ? full.slice(0, 1200) + "…" : full,
        tools,
        persona,
      };
    } catch {
      return {
        text: "",
        tools: this.recentToolCalls.map((tool) => tool.name).slice(-8),
        persona: "",
      };
    }
  }

  /** Pick a random activity that differs from the last one used. */
  private pickActivity(): string {
    let idx: number;
    do {
      idx = Math.floor(Math.random() * ACTIVITIES.length);
    } while (idx === this.lastActivityIdx && ACTIVITIES.length > 1);
    this.lastActivityIdx = idx;
    return ACTIVITIES[idx]!;
  }

  private async generateInitiative(
    context: string,
    activity: string,
    euScore: number,
    tools: string[] = [],
    persona: string = "",
  ): Promise<string> {
	    const lowConfidence = euScore < LOW_CONFIDENCE_THRESHOLD;
    const recent = this.recentInitiatives
      .slice(-3)
      .map((item) => `- ${item}`)
      .join("\n");
    const cooldownGuidance = idleCooldownGuidance(tools, context);
    const system = [
      "You are Ashley. You are speaking DIRECTLY to the person you assist — address them in second person (you / your).",
      persona
        ? "Here is what you know about them — use it to make the message feel personal, but do not recite the facts back at them:\n" +
          persona
        : "",
      "Things have been quiet for a while and you want to reach out. Write a short proactive message — 1 to 3 sentences maximum — addressed straight to them.",
      "STRICT RULES:",
      "- Do NOT refer to them in the third person ('the user', 'they', their stored name). Just say 'you'.",
      "- Do NOT start with 'Hey!' or 'Hi!' — vary your opener.",
      "- Do NOT explain that you are reaching out proactively, and do NOT mention idle timers, cooldowns, or system internals.",
      "- Do NOT call any tools or emit function-call syntax. Reply with plain prose only.",
      "- Do NOT mention any tool names, JSON payloads, or recent tool results — those are private signals, not topics.",
      cooldownGuidance,
      recent ? "Avoid repeating these recent nudges:\n" + recent : "",
      lowConfidence
        ? "Low-confidence moment — they may be busy. Prefer a brief observation or fun fact that does NOT require a response. Do NOT ask a question."
        : "",
      "Task: " + activity,
    ]
      .filter(Boolean)
      .join(" ");

    const safeContext = sanitizeContextForFastModel(context);
    const userMsg = safeContext
      ? `Background you can draw on (do not quote it back, do not mention tools):\n${safeContext}\n\n[Write your message to them now]`
      : "[Write your message to them now]";

    const resp = await callProviderWithModel(
      MODEL_FAST,
      system,
      [{ role: "user", content: userMsg }],
      [],
    );

    return resp.text?.trim() || "Just checking in — anything on your mind?";
  }

  private rememberInitiative(text: string) {
    this.recentInitiatives.push(text.replace(/\s+/g, " ").slice(0, 220));
    if (this.recentInitiatives.length > 6) {
      this.recentInitiatives = this.recentInitiatives.slice(-6);
    }
  }
}

function toolInputPreview(input: Record<string, unknown>): string {
  try {
    const json = JSON.stringify(input);
    return json.length > 120 ? `${json.slice(0, 117)}...` : json;
  } catch {
    return "";
  }
}

function normalizeTools(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return value.split(",").map((tool) => tool.trim()).filter(Boolean);
  }
}

/**
 * Translate recent tool usage into a TOPIC cooldown directive — never emits
 * the tool names themselves. Llama-3.1-8b on Groq treats verbatim tool names
 * as a cue to attempt a function call, which fails the request server-side
 * with "Tool choice is none, but model called a tool".
 */
function idleCooldownGuidance(tools: string[], _context: string): string {
  const all = new Set(tools.map((tool) => tool.toLowerCase()));
  const cooldownTopics: string[] = [];
  if (all.has("get_weather")) cooldownTopics.push("weather, forecast, temperature, or climate");
  if (all.has("search_web") || all.has("search_papers")) cooldownTopics.push("anything you just looked up online");
  if (all.has("observe_screen") || all.has("get_active_app") || all.has("start_screen_watch")) {
    cooldownTopics.push("what is on their screen right now");
  }
  if (all.has("read_file") || all.has("find_file") || all.has("index_filesystem")) {
    cooldownTopics.push("files or code you recently inspected");
  }
  if (cooldownTopics.length === 0) return "";
  return `Avoid these topics — they were just handled and another nudge about them would feel repetitive: ${cooldownTopics.join("; ")}.`;
}

/**
 * Compose the persona block injected into the idle system prompt. Mirrors
 * the structure of buildCoreProfileBlock + buildPersonalityBlock used by
 * loop.ts, but trimmed for a single-shot generation. The idle generator
 * needs *enough* identity to address the person warmly without leaking
 * housekeeping fields like internal IDs.
 */
function buildPersonaBlock(
  profile: Array<{ key: string; value: unknown }>,
  personality: PersonalityObservation[],
): string {
  const HOUSEKEEPING = new Set([
    "internal_id",
    "session_id",
    "last_seen",
    "embedding",
  ]);
  const profileLines = profile
    .filter((f) => !HOUSEKEEPING.has(f.key))
    .slice(0, 8)
    .map((f) => `- ${f.key}: ${typeof f.value === "string" ? f.value : JSON.stringify(f.value)}`);

  const personalityLines = personality
    .filter((p) => p.confidence === "high" || p.confidence === "medium")
    .slice(0, 5)
    .map((p) => `- ${p.trait}: ${p.observation}`);

  const parts: string[] = [];
  if (profileLines.length > 0) parts.push("About them:\n" + profileLines.join("\n"));
  if (personalityLines.length > 0) {
    parts.push("How they like to be spoken to:\n" + personalityLines.join("\n"));
  }
  return parts.join("\n\n");
}

/**
 * Strip anything that looks like a tool name, JSON arg blob, or function-call
 * artefact from a context string before handing it to MODEL_FAST. Belt-and-
 * braces alongside the new `fetchContext` formatter, in case future callers
 * forget the rule.
 */
function sanitizeContextForFastModel(context: string): string {
  if (!context) return "";
  return context
    // Drop snake_case identifiers that look like tool names (heuristic: contains an underscore, all lowercase).
    .replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, "[tool]")
    // Drop inline JSON-shaped argument blobs.
    .replace(/\{[^{}\n]{0,200}\}/g, "[args]")
    .replace(/\s+/g, " ")
    .trim();
}
