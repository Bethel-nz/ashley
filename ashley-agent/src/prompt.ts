// ashley-agent/src/prompt.ts
import path from "node:path";

const PROMPT_PATH = path.join(import.meta.dir, "prompts/ashley.md");

export async function loadSystemPrompt(): Promise<string> {
	return Bun.file(PROMPT_PATH).text();
}

interface RecallData {
	facts: { key: string; value: unknown }[];
	episodes: { text: string; session_id: string; timestamp: string }[];
	recent_turns?: { user_msg: string; ashley_msg: string; created_at: string }[];
}

/**
 * Assembles the memory block injected before the user's message.
 * Respects a token budget (approximate: 1 token ≈ 4 characters).
 */
export function buildMemoryBlock(
	recall: RecallData,
	tokenBudget: number,
): string {
	const maxChars = tokenBudget * 4;
	const parts: string[] = [];

	if (recall.facts.length > 0) {
		parts.push("## What I know about you");
		for (const f of recall.facts) {
			parts.push(`- ${f.key}: ${JSON.stringify(f.value)}`);
		}
	}

	if (recall.episodes.length > 0) {
		parts.push("\n## Past conversations (summarised)");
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
 * Builds the full system prompt for a turn, injecting the memory block.
 */
export function buildSystemPrompt(base: string, memoryBlock: string): string {
	if (!memoryBlock.trim()) return base;
	return `${base}\n\n---\n\n${memoryBlock}`;
}
