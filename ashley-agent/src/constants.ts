// ashley-agent/src/constants.ts
// Single source of truth for all model IDs, endpoints, and tunable constants.
// When Groq/Anthropic deprecate or rename a model, change it here — one diff.

/** Main interactive model (Groq / OpenAI-compatible path). */
export const MODEL_MAIN = "openai/gpt-oss-120b";

/** Claude fallback used when PROVIDER_SDK=anthropic or NODE_ENV=production. */
export const MODEL_CLAUDE = "claude-haiku-4-5-20251001";

/**
 * PLANNER role — decides *what* to do. Decomposes user intent into a typed
 * Plan { steps: [{tool, args, why}] }. Needs strong reasoning, can be slow,
 * runs at most once per turn (only when the query router says "complex").
 */
export const MODEL_PLANNER = "openai/gpt-oss-120b";

/**
 * EXECUTOR role — does *what* the planner decided. Llama-4 Scout: MoE
 * (17B active / 109B total), function-calling is a first-class training
 * objective, 10M ctx. Runs once per ReAct step → reliability matters more
 * than reasoning depth here. Emits exactly one tool_call OR one final
 * message — never narration, never plan restatement.
 */
export const MODEL_EXECUTOR = "meta-llama/llama-4-scout-17b-16e-instruct";

/**
 * Single-shot background generation (idle nudges, short reflections).
 * Upgraded from llama-3.1-8b-instant: the 8b emitted phantom tool-call
 * tokens (Groq "Tool choice is none" 400s) and drifted into third-person
 * voice because it couldn't reliably hold the second-person frame. Scout
 * is gated by EU so cost stays flat.
 */
export const MODEL_FAST = MODEL_EXECUTOR;

/** High-capability judge used for fact-checking and browser automation. */
export const MODEL_JUDGE = "openai/gpt-oss-120b";

/** Cheaper fact checker. Reflection is DB/tool-grounded, so it should not need the main model by default. */
export const MODEL_REFLECTIVE = MODEL_FAST;

/** Larger critic for complex synthesis only. */
export const MODEL_CRITIC = MODEL_JUDGE;

/** External tool calls (weather, papers) and background workers. */
export const MODEL_TOOL = "openai/gpt-oss-120b";

/** Research scouts — Groq Compound with built-in browser search. */
export const MODEL_RESEARCH = "groq/compound";

/** Local background tasks via Ollama. */
export const MODEL_LOCAL = "gemma4:e4b";

/** Groq chat completions endpoint (OpenAI-compatible). */
export const GROQ_CHAT_URL = "https://api.groq.com/openai/v1";

/** Groq Responses API endpoint (used for MCP / browser tools). */
export const GROQ_RESPONSES_URL = "https://api.groq.com/api/openai/v1";

/** Ollama local inference endpoint. */
export const LOCAL_MODEL_URL = "http://localhost:11434/v1";

/** Number of 429-retry attempts before surfacing the error. */
export const PROVIDER_MAX_RETRIES = 4;

/** Last N user/assistant turn pairs kept in short-term context window. */
export const LOOP_WINDOW_SIZE = 5;

/** Max tokens budgeted for the memory block injected into each system prompt. */
export const LOOP_MEMORY_BUDGET = 1200;

function numberEnv(
	name: string,
	fallback: number,
	options: { min?: number; integer?: boolean } = {},
): number {
	const raw = process.env[name];
	if (raw == null || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed)) return fallback;
	const min = options.min ?? Number.NEGATIVE_INFINITY;
	const value = Math.max(min, parsed);
	return options.integer ? Math.round(value) : value;
}

/** Minutes of user silence before idle engine considers firing. */
export const IDLE_BASE_MIN = numberEnv("ASHLEY_IDLE_BASE_MIN", 20, { min: 0.25 });

/** ± random minutes added to IDLE_BASE_MIN to avoid robotic regularity. */
export const IDLE_JITTER_MIN = numberEnv("ASHLEY_IDLE_JITTER_MIN", 8, { min: 0 });

/** Minutes to wait after a self-initiated message before firing again. */
export const IDLE_COOLDOWN_MIN = numberEnv("ASHLEY_IDLE_COOLDOWN_MIN", 10, { min: 0 });

/** Stop firing proactively after this many consecutive unresponded messages. */
export const IDLE_MAX_UNRESPONDED = numberEnv("ASHLEY_IDLE_MAX_UNRESPONDED", 3, {
	min: 1,
	integer: true,
});

/** Minutes of OS-level inactivity before idle assumes the room is actually empty. */
export const IDLE_AWAY_MIN = numberEnv("ASHLEY_IDLE_AWAY_MIN", 45, { min: 1 });
