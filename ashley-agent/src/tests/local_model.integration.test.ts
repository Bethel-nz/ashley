// ashley-agent/src/tests/local_model.integration.test.ts
//
// Live integration tests for callLocalModel (Ollama / Gemma).
// Only run when INTEGRATION=1 and Ollama is reachable:
//   INTEGRATION=1 bun test ./src/tests/local_model.integration.test.ts

import { describe, it, expect } from "bun:test";
import { callLocalModel } from "../provider";

const OLLAMA_URL = process.env.LOCAL_MODEL_URL ?? "http://localhost:11434/v1";
const INTEGRATION = process.env.INTEGRATION === "1";

async function ollamaReachable(): Promise<boolean> {
  try {
    const resp = await fetch(
      OLLAMA_URL.replace("/v1", "/api/tags"),
      { signal: AbortSignal.timeout(3000) },
    );
    return resp.ok;
  } catch {
    return false;
  }
}

// Skip entirely unless INTEGRATION=1 is set — prevents false failures in
// the full test suite when Ollama is busy or multiple test workers run.
const offline = INTEGRATION ? !(await ollamaReachable()) : true;
if (INTEGRATION && offline) console.warn("[local_model] Ollama unreachable — tests will be skipped");

describe("callLocalModel (Gemma via Ollama)", () => {
  it.skipIf(offline)(
    "returns a non-empty string for a simple prompt",
    async () => {
      const result = await callLocalModel(
        "You are a helpful assistant. Keep replies short.",
        "Reply with exactly the word: pong",
      );
      expect(typeof result).toBe("string");
      expect(result.trim().length).toBeGreaterThan(0);
      expect(result.toLowerCase()).toContain("pong");
    },
    30_000,
  );

  it.skipIf(offline)(
    "follows system prompt instructions",
    async () => {
      const result = await callLocalModel(
        "You only ever respond with valid JSON. No explanation, no markdown, just JSON.",
        'Return a JSON object with a single key "ok" set to true.',
      );
      const parsed = JSON.parse(result.trim());
      expect(parsed.ok).toBe(true);
    },
    30_000,
  );

  it.skipIf(offline)(
    "evaluate_own_response flow — detects factual error",
    async () => {
      const draft = "The capital of France is Berlin.";
      const critique = await callLocalModel(
        "You are a response quality reviewer. Given a draft response from an AI assistant named Ashley, identify any clear problems: factual errors, unhelpful vagueness, missing context, or wrong tone. Be concise — 2-3 sentences. If the response is good, say 'Looks good.'",
        `Draft response:\n${draft}`,
      );
      expect(typeof critique).toBe("string");
      expect(critique.trim().length).toBeGreaterThan(0);
      const lower = critique.toLowerCase();
      expect(
        lower.includes("paris") || lower.includes("error") ||
        lower.includes("incorrect") || lower.includes("wrong")
      ).toBe(true);
    },
    60_000,
  );
});
