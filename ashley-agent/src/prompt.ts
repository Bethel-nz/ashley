// ashley-agent/src/prompt.ts
import path from "path";

const PROMPT_PATH = path.join(import.meta.dir, "prompts/ashley.md");

export async function loadSystemPrompt(): Promise<string> {
  return Bun.file(PROMPT_PATH).text();
}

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
export function buildSystemPrompt(base: string, memoryBlock: string): string {
  if (!memoryBlock.trim()) return base;
  return `${base}\n\n---\n\n${memoryBlock}`;
}
