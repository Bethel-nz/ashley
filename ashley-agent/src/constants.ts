// ashley-agent/src/constants.ts
//
// Single source of truth for all model IDs, endpoints, and tunable constants.
// When Groq/Anthropic deprecate or rename a model, change it here — one diff.

// ── Models ────────────────────────────────────────────────────────────────────

/** Main interactive model (Groq / OpenAI-compatible path). */
export const MODEL_MAIN     = "meta-llama/llama-4-scout-17b-16e-instruct";

/** Claude fallback used when PROVIDER_SDK=anthropic or NODE_ENV=production. */
export const MODEL_CLAUDE   = "claude-haiku-4-5-20251001";

/** Cheap/fast model for lightweight background inference (idle engine, etc.). */
export const MODEL_FAST     = "llama-3.1-8b-instant";

/** High-capability judge used for fact-checking and browser automation. */
export const MODEL_JUDGE    = "openai/gpt-oss-120b";

/** External tool calls (weather, papers) — fast and cheap. */
export const MODEL_TOOL     = "openai/gpt-oss-20b";

/** Research scouts — Groq Compound with built-in browser search. */
export const MODEL_RESEARCH = "groq/compound";

/** Local background tasks via Ollama. */
export const MODEL_LOCAL    = "gemma4:e4b";

// ── Endpoints ─────────────────────────────────────────────────────────────────

/** Groq chat completions endpoint (OpenAI-compatible). */
export const GROQ_CHAT_URL      = "https://api.groq.com/openai/v1";

/** Groq Responses API endpoint (used for MCP / browser tools). */
export const GROQ_RESPONSES_URL = "https://api.groq.com/api/openai/v1";

/** Ollama local inference endpoint. */
export const LOCAL_MODEL_URL    = "http://localhost:11434/v1";

// ── Provider ──────────────────────────────────────────────────────────────────

/** Number of 429-retry attempts before surfacing the error. */
export const PROVIDER_MAX_RETRIES = 4;

// ── Agent loop ────────────────────────────────────────────────────────────────

/** Last N user/assistant turn pairs kept in short-term context window. */
export const LOOP_WINDOW_SIZE   = 5;

/** Max tokens budgeted for the memory block injected into each system prompt. */
export const LOOP_MEMORY_BUDGET = 2000;

// ── Idle engine ───────────────────────────────────────────────────────────────

/** Minutes of user silence before idle engine considers firing. */
export const IDLE_BASE_MIN        = 20;

/** ± random minutes added to IDLE_BASE_MIN to avoid robotic regularity. */
export const IDLE_JITTER_MIN      = 8;

/** Minutes to wait after a self-initiated message before firing again. */
export const IDLE_COOLDOWN_MIN    = 10;

/** Stop firing proactively after this many consecutive unresponded messages. */
export const IDLE_MAX_UNRESPONDED = 3;
