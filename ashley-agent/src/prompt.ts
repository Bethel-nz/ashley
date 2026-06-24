import path from "node:path";

const PROMPT_PATH = path.join(import.meta.dir, "prompts/ashley.md");

export async function loadSystemPrompt(): Promise<string> {
  return Bun.file(PROMPT_PATH).text();
}

// Keys that are internal housekeeping, not personal identity facts.
const HOUSEKEEPING_KEYS = new Set(["last_session_at"]);

const PROFILE_TOKEN_BUDGET = 500;     // ~2000 chars
const PERSONALITY_TOKEN_BUDGET = 300; // ~1200 chars
const SYSTEM_PROMPT_HARD_CAP = 3500;  // ~14000 chars

function capBlock(text: string, tokenBudget: number): string {
  const maxChars = tokenBudget * 4;
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + "\n... [truncated for context window]";
}

/**
 * Builds the core profile block injected at the top of every system prompt.
 * Unlike the memory block, this is not query-gated — all facts always appear,
 * so identity facts (name, job, timezone, etc.) are never accidentally omitted
 * because the current query didn't match them semantically.
 */
export function buildCoreProfileBlock(
  facts: { key: string; value: unknown }[],
): string {
  const visible = facts.filter((f) => !HOUSEKEEPING_KEYS.has(f.key));
  if (visible.length === 0) return "";
  const lines = visible.map((f) => `- ${f.key}: ${JSON.stringify(f.value)}`);
  const block = `## What you already know about the user\nThese facts are ALREADY stored in your database — do not call remember_fact for any key listed here. Use correct_fact if a value changed.\n${lines.join("\n")}`;
  return capBlock(block, PROFILE_TOKEN_BUDGET);
}

interface RecallData {
  facts: { key: string; value: unknown }[];
  episodes: { text: string; session_id: string; timestamp: string }[];
  recent_turns?: { user_msg: string; ashley_msg: string; created_at: string }[];
  agenda?: {
    item_type: string;
    id: string;
    title: string;
    date?: string;
    metadata?: string;
  }[];
}

/**
 * Assembles the memory block injected before the user's message.
 * Only includes episodic memory (past conversations) and recent turns —
 * facts are handled separately via buildCoreProfileBlock so the full
 * token budget is available for episodic context.
 * Respects a token budget (approximate: 1 token ≈ 4 characters).
 */
export function buildMemoryBlock(
  recall: RecallData,
  tokenBudget: number,
): string {
  const maxChars = tokenBudget * 4;
  const parts: string[] = [];

  if (recall.agenda && recall.agenda.length > 0) {
    parts.push("## Your Current Agenda");
    for (const item of recall.agenda) {
      const type = item.item_type.toUpperCase();
      const date = item.date ? ` (Date: ${item.date})` : "";
      const meta = item.metadata ? ` - ${item.metadata}` : "";
      parts.push(`[${type}] ${item.title}${date}${meta}`);
    }
  }

  if (recall.episodes.length > 0) {
    parts.push("## Past conversations (summarised)");
    for (const ep of recall.episodes) {
      const date = ep.timestamp.slice(0, 10);
      parts.push(`[${date}] ${ep.text}`);
    }
  }

  if (recall.recent_turns && recall.recent_turns.length > 0) {
    parts.push("\n## Recent conversation");
    for (const t of recall.recent_turns) {
      const date = t.created_at.slice(0, 16).replace("T", " ");
      parts.push(`[${date}]\nYou: ${t.user_msg}\nAshley: ${t.ashley_msg}`);
    }
  }

  const block = parts.join("\n");
  return block.length > maxChars ? `${block.slice(0, maxChars)}...` : block;
}

/**
 * Builds the personality block injected after the core profile.
 * Each entry is the best observed signal for that trait — high-confidence wins.
 * Ashley uses this to calibrate *how* she communicates, not *what* she knows.
 */
export function buildPersonalityBlock(
  observations: { trait: string; observation: string; confidence: string }[],
): string {
  if (observations.length === 0) return "";
  const lines = observations.map(
    (o) => `- ${o.trait}: ${o.observation} [${o.confidence}]`,
  );
  const block = `## How you communicate\n${lines.join("\n")}`;
  return capBlock(block, PERSONALITY_TOKEN_BUDGET);
}

/**
 * Builds the full system prompt for a turn.
 * Profile block (all identity facts, always present) is injected first,
 * followed by the personality block (communication calibration),
 * then the memory block (semantically-recalled episodes).
 * Hard-caps total size to prevent context-window overflows.
 */
export function buildSystemPrompt(
  base: string,
  profileBlock: string,
  personalityBlock: string,
  memoryBlock: string,
): string {
  const now = new Date();
  const timeBlock = `## Current time\n${now.toISOString()} (UTC) · ${now.toLocaleString("en-US", { timeZoneName: "short" })}`;
  const parts = [base, timeBlock];
  if (profileBlock.trim()) parts.push(profileBlock);
  if (personalityBlock.trim()) parts.push(personalityBlock);
  if (memoryBlock.trim()) parts.push(memoryBlock);
  const full = parts.join("\n\n");
  const maxChars = SYSTEM_PROMPT_HARD_CAP * 4;
  if (full.length <= maxChars) return full;
  // If still too long, drop memory first, then personality, keeping base+profile
  const trimmedParts = [base, timeBlock];
  if (profileBlock.trim()) trimmedParts.push(profileBlock);
  if (personalityBlock.trim()) trimmedParts.push(personalityBlock);
  const trimmed = trimmedParts.join("\n\n");
  if (trimmed.length <= maxChars) return trimmed;
  // Last resort: truncate everything
  return trimmed.slice(0, maxChars) + "\n... [system prompt truncated]";
}
