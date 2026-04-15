// ashley-agent/src/tests/prompt.test.ts
import { describe, expect, it } from "bun:test";
import {
	buildCoreProfileBlock,
	buildMemoryBlock,
	loadSystemPrompt,
} from "../prompt";

describe("buildCoreProfileBlock", () => {
	it("renders identity facts", () => {
		const block = buildCoreProfileBlock([{ key: "user_name", value: "Alice" }]);
		expect(block).toContain("user_name");
		expect(block).toContain("Alice");
	});

	it("omits housekeeping keys", () => {
		const block = buildCoreProfileBlock([
			{ key: "last_session_at", value: "2026-04-07T10:00:00Z" },
			{ key: "name", value: "Bob" },
		]);
		expect(block).not.toContain("last_session_at");
		expect(block).toContain("name");
	});

	it("returns empty string when no visible facts", () => {
		expect(buildCoreProfileBlock([])).toBe("");
		expect(
			buildCoreProfileBlock([{ key: "last_session_at", value: "x" }]),
		).toBe("");
	});
});

describe("buildMemoryBlock", () => {
	it("includes episodes (facts now in buildCoreProfileBlock)", () => {
		const recall = {
			facts: [{ key: "user_name", value: "Alice" }],
			episodes: [
				{
					text: "We discussed Project Alpha.",
					session_id: "s1",
					timestamp: "2026-04-01T10:00:00Z",
				},
			],
		};
		const block = buildMemoryBlock(recall, 2000);
		// Facts are no longer in the memory block — they live in buildCoreProfileBlock
		expect(block).not.toContain("user_name");
		expect(block).toContain("Project Alpha");
	});

	it("truncates to token budget", () => {
		const bigText = "x".repeat(10_000);
		const recall = {
			facts: [],
			episodes: [
				{ text: bigText, session_id: "s1", timestamp: "2026-04-01T10:00:00Z" },
			],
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
