// ashley-agent/src/tests/prompt.test.ts
import { describe, it, expect } from "bun:test";
import { buildMemoryBlock, loadSystemPrompt } from "../prompt";

describe("buildMemoryBlock", () => {
  it("includes facts and episodes", () => {
    const recall = {
      facts:    [{ key: "user_name", value: "Alice" }],
      episodes: [{ text: "We discussed Project Alpha.", session_id: "s1", timestamp: "2026-04-01T10:00:00Z" }],
    };
    const block = buildMemoryBlock(recall, 2000);
    expect(block).toContain("user_name");
    expect(block).toContain("Project Alpha");
  });

  it("truncates to token budget", () => {
    const bigValue = "x".repeat(10_000);
    const recall = {
      facts:    [{ key: "big", value: bigValue }],
      episodes: [],
    };
    const block = buildMemoryBlock(recall, 100);
    // 100 tokens * 4 chars/token = 400 chars max
    expect(block.length).toBeLessThanOrEqual(404); // +3 for "..."
  });

  it("loads a non-empty system prompt from disk", async () => {
    const prompt = await loadSystemPrompt();
    expect(prompt.length).toBeGreaterThan(50);
  });
});
