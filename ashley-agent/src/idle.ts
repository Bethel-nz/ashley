//
// Idle engine — fires a proactive Ashley turn when the user has been quiet
// for a while. Jitter keeps the timing feeling natural. If Ashley sends a
// self-initiated message and the user doesn't respond within COOLDOWN_MIN,
// the engine backs off and waits for the next cycle rather than spamming.
// After MAX_UNRESPONDED consecutive ignored messages the engine goes quiet
// until the user next speaks.

import type { AshleyBridge } from "./bridge";
import {
  IDLE_BASE_MIN,
  IDLE_COOLDOWN_MIN,
  IDLE_JITTER_MIN,
  IDLE_MAX_UNRESPONDED,
  MODEL_FAST,
} from "./constants";
import { callProviderWithModel } from "./provider";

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

export class IdleEngine {
  private lastUserActivityAt = Date.now();
  private pendingInitiation: { sentAt: number } | null = null;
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
      // Cooldown expired — user didn't respond. Track it and proceed.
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

    // Generate a proactive initiative and fire it.
    try {
      const context = await this.fetchContext();
      const initiative = await this.generateInitiative(context);

      this.pendingInitiation = { sentAt: Date.now() };
      await this.onIdle(initiative);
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
      const goalsText =
        goals.length > 0
          ? `Active Goals:\n${goals.map((g: any) => `- ${g.title} (last updated: ${g.updated_at})`).join("\n")}\n\n`
          : "";

      return goalsText + "Recent context:\n" + turnsText;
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

  private async generateInitiative(context: string): Promise<string> {
    const activity = this.pickActivity();

    const system = [
      "You are Ashley, a personal AI assistant. The user has been quiet for a while.",
      "Reach out naturally with a short proactive message — 1 to 3 sentences maximum.",
      "Do NOT start with 'Hey!' or 'Hi!' — vary your opener.",
      "Do NOT explain that you are reaching out proactively.",
      "Task: " + activity,
    ].join(" ");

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
