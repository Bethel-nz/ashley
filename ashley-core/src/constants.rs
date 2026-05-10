// ashley-core/src/constants.rs
//
// Single source of truth for model IDs and endpoints on the Rust side.
// Mirrors ashley-agent/src/constants.ts — keep them in sync when updating models.

// ── Models ────────────────────────────────────────────────────────────────────

/// Summarizer + journal worker model.
/// 120B has 250K TPM vs 20B's 8K free-tier limit — journal sends ~10K tokens.
pub const MODEL_SUMMARIZER: &str = "openai/gpt-oss-120b";

// ── Endpoints ─────────────────────────────────────────────────────────────────

/// Groq chat completions endpoint (OpenAI-compatible).
pub const GROQ_CHAT_URL: &str = "https://api.groq.com/openai/v1";
