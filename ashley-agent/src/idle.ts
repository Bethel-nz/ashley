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
  IDLE_BASE_MIN,
  IDLE_COOLDOWN_MIN,
  IDLE_JITTER_MIN,
  IDLE_MAX_UNRESPONDED,
  MODEL_FAST,
} from "./constants";
import { callProviderWithModel } from "./provider";

/** Minimum EU score for idle actions to fire. Must be CLEARLY positive, not just barely above zero.
 *  This is the "yield on uncertainty" margin: if Ashley isn't confident the interruption
 *  is welcome, she stays quiet rather than risk being annoying. */
const IDLE_CONFIDENCE_MARGIN = 0.15;

/** Threshold for low-confidence messages. When EU is just barely above the margin,
 *  we bias towards observations (low cognitive load) instead of questions (demands answer). */
const LOW_CONFIDENCE_THRESHOLD = 0.25;

const ACTIVITIES = [
  "tell a light, relevant joke or share a fun fact",
  "briefly check if there are any active plans worth nudging on",
  "recall something interesting from a recent conversation and bring it up naturally",
  "share a short useful observation or tip based on what you know about the user",
  "ask a casual open-ended question about what the user has been up to",
];

function jitteredDelay(baseMin: number, jitterMin: number): number {
  const offset = (Math.random() * 2 - 1) * jitterMin; // [-jitter, +jitter]
  return Math.max(5, baseMin + offset) * 60 * 1000;
}

const SHADOW_MODE = process.env.ASHLEY_IDLE_SHADOW_MODE === "true";
const SHADOW_LOG_PATH = path.join(
  process.env.ASHLEY_DATA_DIR ?? path.join(os.homedir(), ".ashley"),
  "shadow_idle.log",
);

function logShadow(entry: string) {
  const line = `[${new Date().toISOString()}] ${entry}\n`;
  try {
    fs.appendFileSync(SHADOW_LOG_PATH, line);
  } catch (e) {
    console.error("[idle:shadow] failed to write log:", e);
  }
}

export class IdleEngine {
  private lastUserActivityAt = Date.now();
  private pendingInitiation: { sentAt: number; euScore: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private consecutiveUnresponded = 0;
  private lastActivityIdx = -1;

  constructor(
    private bridge: AshleyBridge,
    private onIdle: (initiative: string) => Promise<void>,
  ) {}

  /** Call this every time the user sends a message. */
  noteUserActivity() {
    this.lastUserActivityAt = Date.now();

    // If there was a pending proactive message and the user just spoke,
    // that counts as an implicit acceptance. Record positive feedback
    // so the bandit learns this state was interruptible.
    if (this.pendingInitiation) {
      this.recordFeedback("idle_nudge", "Accepted", 0).catch((e) =>
        console.error("[idle] failed to record accepted feedback:", e),
      );
    }

    // Clears the cooldown block so Ashley can immediately be proactive again if the user just spoke.
    this.pendingInitiation = null;
    this.consecutiveUnresponded = 0; // reset back-off counter
    this.reschedule();
  }

  start() {
    this.running = true;
    this.reschedule();
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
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
      }>({
        op: "get_user_presence",
      });
      const isPresent =
        presenceResp.ok &&
        presenceResp.data &&
        presenceResp.data.is_present;

      if (!isPresent) {
        const reason = presenceResp.ok
          ? `user away (${presenceResp.data?.seconds_since_input.toFixed(0) ?? "?"}s idle)`
          : "presence check failed — assuming away";
        console.log(`[idle] ${reason} — skipping proactively.`);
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
        this.reschedule();
        return;
      }

      // 4. Generate and fire the initiative.
      const initiative = await this.generateInitiative(context, activity, euScore);
      this.pendingInitiation = { sentAt: Date.now(), euScore };

      if (SHADOW_MODE) {
        const logEntry = `SHADOW initiative="${initiative.replace(/"/g, '"')}" context="${context.replace(/\n/g, ' ').slice(0, 200)}" eu=${euScore.toFixed(2)}`;
        logShadow(logEntry);
        console.log(`[idle:shadow] ${initiative}`);
      } else {
        await this.onIdle(initiative);
      }
    } catch (e) {
      // Non-fatal — idle errors must never crash the session.
      console.error("[idle] error during initiative:", e);
    }

    this.reschedule();
  }

  private async fetchContext(): Promise<string> {
    try {
      const turnsResp = await this.bridge.send<any[]>({
        op: "fetch_recent_turns",
        n: 3,
      });
      const turns = turnsResp.ok ? (turnsResp.data ?? []) : [];
      const turnsText = turns
        .map(
          (t: any) =>
            `User: ${t.user_msg?.slice(0, 200)}\nAshley: ${t.ashley_msg?.slice(0, 200)}`,
        )
        .join("\n---\n");

      const goalsResp = await this.bridge.send<any[]>({
        op: "list_goals",
        status: "active",
      });
      const goals = goalsResp.ok ? (goalsResp.data ?? []) : [];
      // Cap goals to top 3 most recently updated to keep context lean for MODEL_FAST
      const topGoals = goals
        .sort(
          (a: any, b: any) =>
            new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime(),
        )
        .slice(0, 3);
      const goalsText =
        topGoals.length > 0
          ? `Active Goals:\n${topGoals
              .map((g: any) => `- ${g.title}`)
              .join("\n")}\n\n`
          : "";

      const full = goalsText + "Recent context:\n" + turnsText;
      // Hard cap total context at 800 chars — MODEL_FAST doesn't need a novel.
      return full.length > 800 ? full.slice(0, 800) + "…" : full;
    } catch {
      return "";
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
  ): Promise<string> {
    const lowConfidence = euScore < LOW_CONFIDENCE_THRESHOLD;
    const system = [
      "You are Ashley, a personal AI assistant. The user has been quiet for a while.",
      "Reach out naturally with a short proactive message — 1 to 3 sentences maximum.",
      "Do NOT start with 'Hey!' or 'Hi!' — vary your opener.",
      "Do NOT explain that you are reaching out proactively.",
      lowConfidence
        ? "This is a low-confidence interruption — the user may be busy. " +
          "Prefer a brief observation or fun fact that does NOT require a response. " +
          "Do NOT ask a question."
        : "",
      "Task: " + activity,
    ]
      .filter(Boolean)
      .join(" ");

    const userMsg = context
      ? `Recent context:\n${context}\n\n[Generate your proactive message now]`
      : "[Generate your proactive message now]";

    const resp = await callProviderWithModel(
      MODEL_FAST,
      system,
      [{ role: "user", content: userMsg }],
      [],
    );

    return resp.text?.trim() || "Just checking in — anything on your mind?";
  }
}
