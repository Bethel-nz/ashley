// Integration tests for research_task + Scout runner.
// Requires: INTEGRATION=1, BRAVE_SEARCH_API_KEY set, Groq API reachable.
//
// Run: INTEGRATION=1 bun test ./src/tests/research.integration.test.ts

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureWikiDirs, topicSlug } from "../tools/wiki";
import { ToolRegistry } from "../tools/registry";
import { registerWikiTools } from "../tools/wiki";
import { registerResearchTools } from "../tools/research";

const INTEGRATION = process.env.INTEGRATION === "1";
const HAS_BRAVE = !!process.env.BRAVE_SEARCH_API_KEY;
const HAS_GROQ = !!process.env.PROVIDER_API_KEY || !!process.env.GROQ_API_KEY;
const skip = !INTEGRATION || !HAS_BRAVE || !HAS_GROQ;

let tmpDir: string;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ashley-research-test-"));
	process.env.ASHLEY_DATA_DIR = tmpDir;
	ensureWikiDirs();
});

afterEach(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
	delete process.env.ASHLEY_DATA_DIR;
});

function makeRegistry(): ToolRegistry {
	const registry = new ToolRegistry();
	registerWikiTools(registry);
	registerResearchTools(registry);
	return registry;
}

const approve = async () => true;

describe("research_task (live scouts)", () => {
	it.skipIf(skip)(
		"quick depth: writes scout files and returns findings",
		async () => {
			const registry = makeRegistry();
			const result = await registry.dispatch(
				"research_task",
				{
					topic: "Bun JavaScript runtime",
					question: "What are the main performance advantages of Bun over Node.js?",
					depth: "quick",
				},
				approve,
			) as any;

			expect(result.scout_count).toBe(2);
			expect(result.slug).toBe("bun-javascript-runtime");
			expect(typeof result.findings).toBe("string");
			expect(result.findings.length).toBeGreaterThan(100);

			// Scout files should be on disk
			const wikiDir = path.join(tmpDir, "wiki", "bun-javascript-runtime");
			expect(fs.existsSync(wikiDir)).toBe(true);
			const files = fs.readdirSync(wikiDir).filter((f) => f.startsWith("scout-"));
			expect(files.length).toBe(2);
		},
		90_000,
	);

	it.skipIf(skip)(
		"read_wiki returns scout content after research_task",
		async () => {
			const registry = makeRegistry();
			await registry.dispatch(
				"research_task",
				{
					topic: "Bun JavaScript runtime",
					question: "What are the main performance advantages of Bun over Node.js?",
					depth: "quick",
				},
				approve,
			);

			const wiki = await registry.dispatch(
				"read_wiki",
				{ topic_slug: "bun-javascript-runtime", include_raw: true },
				approve,
			) as any;

			expect(wiki.found).toBe(true);
			expect(wiki.content).toContain("Scout");
			expect(wiki.content.length).toBeGreaterThan(200);
		},
		90_000,
	);
});
