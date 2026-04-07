import path from "node:path";

const PROMPT_PATH = path.join(import.meta.dir, "prompts/ashley.md");

export async function loadSystemPrompt(): Promise<string> {
	return Bun.file(PROMPT_PATH).text();
}

// Keys that are internal housekeeping, not personal identity facts.
const HOUSEKEEPING_KEYS = new Set(["last_session_at"]);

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
	return `## Who you are\n${lines.join("\n")}`;
}

interface RecallData {
	facts: { key: string; value: unknown }[];
	episodes: { text: string; session_id: string; timestamp: string }[];
	recent_turns?: { user_msg: string; ashley_msg: string; created_at: string }[];
	agenda?: { item_type: string; id: string; title: string; date?: string; metadata?: string }[];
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
 * Builds the full system prompt for a turn.
 * Profile block (all identity facts, always present) is injected first,
 * followed by the memory block (semantically-recalled episodes).
 */
export function buildSystemPrompt(
	base: string,
	profileBlock: string,
	memoryBlock: string,
): string {
	const parts = [base];
	if (profileBlock.trim()) parts.push("---", profileBlock);
	if (memoryBlock.trim()) parts.push(memoryBlock);
	return parts.join("\n\n");
}
