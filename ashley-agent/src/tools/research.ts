// ashley-agent/src/tools/research.ts
//
// Sub-agent research system using groq/compound.
//
// groq/compound has built-in web search, visit website, and browser automation —
// no Brave API key, no custom tool definitions, no ReAct loop needed.
// Each scout is a single completion call; compound handles all searching internally.
//
// Fan-out: research_task spawns N scouts via Promise.all, each focused on a
// different angle (Reddit, docs, HN, etc.). compound picks the right built-in
// tool per angle automatically.

import OpenAI from "openai";
import { topicSlug, writeScoutFindings } from "./wiki";
import type { ToolRegistry } from "./registry";

const SCOUT_MODEL = "groq/compound";

// ── Single scout runner ───────────────────────────────────────────────────────

async function runScout(topic: string, angle: string, question: string): Promise<string> {
	const client = new OpenAI({
		apiKey: process.env.PROVIDER_API_KEY ?? process.env.GROQ_API_KEY,
		baseURL: process.env.PROVIDER_BASE_URL ?? "https://api.groq.com/openai/v1",
	});

	const resp = await client.chat.completions.create({
		model: SCOUT_MODEL,
		messages: [
			{
				role: "system",
				content:
					`You are a research scout. Search the web focusing on: ${angle}.\n` +
					`Topic: ${topic}\n` +
					`Question: ${question}\n\n` +
					"Compile your findings as clean markdown. Cite sources with URLs. Be thorough but concise.",
			},
			{
				role: "user",
				content: `Research "${topic}" — ${angle}. Answer: ${question}`,
			},
		],
		stream: false,
		max_tokens: 4096,
	});

	return resp.choices[0]?.message?.content ?? "(scout returned no content)";
}

// ── Default angles distributed across N scouts ────────────────────────────────

function defaultAngles(n: number): string[] {
	const pool = [
		"Reddit discussions and community experiences",
		"official documentation and vendor pages",
		"Hacker News threads and expert commentary",
		"GitHub repos, issues, and technical write-ups",
		"blog posts and recent news",
	];
	return pool.slice(0, n);
}

// ── Tool registration ─────────────────────────────────────────────────────────

export function registerResearchTools(registry: ToolRegistry): void {
	registry.register({
		name: "research_task",
		description:
			"Research a topic using parallel Scout agents (groq/compound with built-in web search). " +
			"Always call list_wiki first — skip if topic is fresh (< 24h). " +
			"depth='quick': 2 scouts, ~20s. depth='deep': 4 scouts, ~40s. " +
			"Returns merged findings; scout files also written to wiki/{slug}/.",
		input_schema: {
			type: "object",
			properties: {
				topic: {
					type: "string",
					description: "Human-readable topic name (e.g. 'M3 GPU benchmarks')",
				},
				question: {
					type: "string",
					description: "The specific question the research should answer",
				},
				depth: {
					type: "string",
					enum: ["quick", "deep"],
					description: "quick = 2 scouts, deep = 4 scouts",
				},
			},
			required: ["topic", "question", "depth"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const topic = input.topic as string;
			const question = input.question as string;
			const depth = (input.depth as string) ?? "quick";
			const n = depth === "deep" ? 4 : 2;
			const slug = topicSlug(topic);
			const angles = defaultAngles(n);

			// All scouts run in parallel — compound handles web search internally
			const findings = await Promise.all(
				angles.map((angle, i) =>
					runScout(topic, angle, question).then((md) => ({ i: i + 1, angle, md })),
				),
			);

			// Persist each scout's findings to wiki/{slug}/scout-{n}-{ts}.md
			for (const { i, angle, md } of findings) {
				const header =
					`# Scout ${i}: ${angle}\n` +
					`**Topic:** ${topic}\n` +
					`**Question:** ${question}\n\n---\n\n`;
				writeScoutFindings(slug, i, header + md);
			}

			// Merge for Ashley's immediate use
			const merged = findings
				.map(({ i, angle, md }) => `## Scout ${i} — ${angle}\n\n${md}`)
				.join("\n\n---\n\n");

			return {
				topic,
				slug,
				wiki_path: `wiki/${slug}/`,
				scout_count: n,
				findings: merged,
			};
		},
	});
}
