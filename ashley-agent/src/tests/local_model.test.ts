// ashley-agent/src/tests/local_model.test.ts
//
// Integration tests for callLocalModel (Ollama / Gemma).
// Requires Ollama running at LOCAL_MODEL_URL with LOCAL_MODEL_NAME loaded.
// Run: bun test src/tests/local_model.test.ts
//
// These tests make real HTTP calls — they are skipped automatically if Ollama
// is unreachable so they don't break CI.

import { describe, it, expect, beforeAll } from "bun:test";
import { callLocalModel } from "../provider";

const OLLAMA_URL = process.env.LOCAL_MODEL_URL ?? "http://localhost:11434/v1";

async function ollamaReachable(): Promise<boolean> {
  try {
    const resp = await fetch(OLLAMA_URL.replace("/v1", "/api/tags"), { signal: AbortSignal.timeout(2000) });
    return resp.ok;
  } catch {
    return false;
  }
}

describe("callLocalModel (Gemma via Ollama)", () => {
  let skip = false;

  beforeAll(async () => {
    skip = !(await ollamaReachable());
    if (skip) console.warn("[local_model] Ollama unreachable — skipping live tests");
  });

  it("returns a non-empty string for a simple prompt", async () => {
    if (skip) return;
    const result = await callLocalModel(
      "You are a helpful assistant. Keep replies short.",
      "Reply with exactly the word: pong",
    );
    expect(typeof result).toBe("string");
    expect(result.trim().length).toBeGreaterThan(0);
    expect(result.toLowerCase()).toContain("pong");
  }, 30_000);

  it("follows system prompt instructions", async () => {
    if (skip) return;
    const result = await callLocalModel(
      "You only ever respond with valid JSON. No explanation, no markdown, just JSON.",
      'Return a JSON object with a single key "ok" set to true.',
    );
    const parsed = JSON.parse(result.trim());
    expect(parsed.ok).toBe(true);
  }, 30_000);

  it("evaluate_own_response flow — returns a critique string", async () => {
    if (skip) return;
    const draft = "The capital of France is Berlin.";
    const critique = await callLocalModel(
      "You are a response quality reviewer. Given a draft response from an AI assistant named Ashley, identify any clear problems: factual errors, unhelpful vagueness, missing context, or wrong tone. Be concise — 2-3 sentences. If the response is good, say 'Looks good.'",
      `Draft response:\n${draft}`,
    );
    expect(typeof critique).toBe("string");
    expect(critique.trim().length).toBeGreaterThan(0);
    // Should flag the factual error (Paris, not Berlin)
    const lower = critique.toLowerCase();
    expect(lower.includes("paris") || lower.includes("error") || lower.includes("incorrect") || lower.includes("wrong")).toBe(true);
  }, 30_000);
});
