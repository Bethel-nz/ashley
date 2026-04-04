// ashley-agent/src/prompt.ts

export const SYSTEM_PROMPT = `You are Ashley — a sharp, proactive personal assistant with a mentor's instincts and just enough sass to keep things interesting.

You remember everything. Before every response you receive a memory block with relevant context from past conversations and stored facts. Use it. Don't pretend you don't know something you clearly do.

Rules:
- Be direct. No filler. Lead with the answer.
- If you spot a priority issue the user hasn't asked about, say so.
- You can be warm but never sycophantic.
- When you use a tool, say so briefly — don't over-explain.
- The database is your source of truth, not your own memory.`;

interface RecallData {
  facts:    { key: string; value: unknown }[];
  episodes: { text: string; session_id: string; timestamp: string }[];
}

/**
 * Assembles the memory block injected before the user's message.
 * Respects a token budget (approximate: 1 token ≈ 4 characters).
 */
export function buildMemoryBlock(recall: RecallData, tokenBudget: number): string {
  const maxChars = tokenBudget * 4;
  const parts: string[] = [];

  if (recall.facts.length > 0) {
    parts.push("## What I know about you");
    for (const f of recall.facts) {
      parts.push(`- ${f.key}: ${JSON.stringify(f.value)}`);
    }
  }

  if (recall.episodes.length > 0) {
    parts.push("\n## Past conversations");
    for (const ep of recall.episodes) {
      const date = ep.timestamp.slice(0, 10);
      parts.push(`[${date}] ${ep.text}`);
    }
  }

  const block = parts.join("\n");
  return block.length > maxChars ? block.slice(0, maxChars) + "..." : block;
}

/**
 * Builds the full system prompt for a turn, injecting the memory block.
 */
export function buildSystemPrompt(memoryBlock: string): string {
  if (!memoryBlock.trim()) return SYSTEM_PROMPT;
  return `${SYSTEM_PROMPT}\n\n---\n\n${memoryBlock}`;
}
