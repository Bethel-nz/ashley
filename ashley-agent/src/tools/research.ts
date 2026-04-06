// ashley-agent/src/tools/research.ts
//
// Sub-agent research system.
//
// research_task spawns N Scout agents (Llama-4-Scout, parallel tool calls).
// Each scout runs a mini ReAct loop with only web_search + read_url available.
// Scouts write raw findings to wiki/{slug}/scout-{n}-{ts}.md, then return their
// markdown. The caller merges and optionally compiles into index.md.
//
// Scout model: always Llama-4-Scout (parallel tool use).
// Main provider model is NOT used for scouts — scouts are executors, not thinkers.

import OpenAI from "openai";
import { topicSlug, writeScoutFindings } from "./wiki";
import type { ToolRegistry } from "./registry";
import fs from "node:fs";
import path from "node:path";

const SCOUT_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct";
const MAX_SCOUT_ITERATIONS = 6;

// ── Scout tool definitions (passed to Llama as OpenAI function specs) ─────────

const SCOUT_TOOLS: OpenAI.Chat.ChatCompletionTool[] = [
	{
		type: "function",
		function: {
			name: "web_search",
			description:
				"Search the web for information on a topic. Returns top results with title, URL, and snippet.",
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "Search query" },
					n: { type: "number", description: "Number of results (1-10, default 5)" },
				},
				required: ["query"],
				additionalProperties: false,
			},
		},
	},
	{
		type: "function",
		function: {
			name: "read_url",
			description:
				"Fetch and extract the main text content of a URL as markdown. Use to read articles, docs, or threads found via web_search.",
			parameters: {
				type: "object",
				properties: {
					url: { type: "string", description: "The URL to fetch" },
				},
				required: ["url"],
				additionalProperties: false,
			},
		},
	},
];

// ── Tool execution (the actual HTTP calls) ────────────────────────────────────

async function execWebSearch(query: string, n = 5): Promise<string> {
	const apiKey = process.env.BRAVE_SEARCH_API_KEY;
	if (!apiKey) {
		return `[web_search] BRAVE_SEARCH_API_KEY not set — cannot search for: ${query}`;
	}

	const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${n}`;
	const resp = await fetch(url, {
		headers: {
			Accept: "application/json",
			"Accept-Encoding": "gzip",
			"X-Subscription-Token": apiKey,
		},
	});

	if (!resp.ok) {
		return `[web_search] Brave API error ${resp.status}: ${await resp.text()}`;
	}

	const data = await resp.json() as any;
	const results = (data.web?.results ?? []) as any[];
	if (results.length === 0) return `[web_search] No results for: ${query}`;

	return results
		.slice(0, n)
		.map((r: any, i: number) => `${i + 1}. **${r.title}**\n   ${r.url}\n   ${r.description ?? ""}`)
		.join("\n\n");
}

async function execReadUrl(url: string): Promise<string> {
	try {
		const resp = await fetch(url, {
			headers: { "User-Agent": "Ashley-Research-Agent/1.0" },
			signal: AbortSignal.timeout(10_000),
		});
		if (!resp.ok) return `[read_url] HTTP ${resp.status} for ${url}`;
		const html = await resp.text();

		// Strip HTML tags — good enough for most articles/docs
		const text = html
			.replace(/<script[\s\S]*?<\/script>/gi, "")
			.replace(/<style[\s\S]*?<\/style>/gi, "")
			.replace(/<[^>]+>/g, " ")
			.replace(/\s{3,}/g, "\n\n")
			.trim()
			.slice(0, 8_000); // cap at 8K chars to stay within context

		return `[Content from ${url}]\n\n${text}`;
	} catch (e) {
		return `[read_url] Failed to fetch ${url}: ${e}`;
	}
}

async function dispatchScoutTool(name: string, args: Record<string, unknown>): Promise<string> {
	if (name === "web_search") return execWebSearch(args.query as string, (args.n as number) ?? 5);
	if (name === "read_url") return execReadUrl(args.url as string);
	return `[scout] unknown tool: ${name}`;
}

// ── Single scout runner ───────────────────────────────────────────────────────

/**
 * Run one scout agent. Returns its findings as a markdown string.
 *
 * @param topic     Human-readable topic (e.g. "M3 GPU benchmarks")
 * @param angle     What source/angle this scout should focus on (e.g. "Reddit discussions")
 * @param question  The specific question to answer
 */
async function runScout(topic: string, angle: string, question: string): Promise<string> {
	const client = new OpenAI({
		apiKey: process.env.PROVIDER_API_KEY ?? process.env.GROQ_API_KEY ?? "dummy",
		baseURL: process.env.PROVIDER_BASE_URL ?? "https://api.groq.com/openai/v1",
	});

	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{
			role: "system",
			content: `You are a research scout specialising in finding accurate, up-to-date information.
Your assigned source/angle: ${angle}
Topic: ${topic}
Question to answer: ${question}

Search the web, read relevant pages, and compile your findings as clean markdown.
Be concise. Cite your sources with URLs. Stop when you have enough to answer the question.`,
		},
		{
			role: "user",
			content: `Research "${topic}" focusing on ${angle}. Answer: ${question}`,
		},
	];

	for (let i = 0; i < MAX_SCOUT_ITERATIONS; i++) {
		const resp = await client.chat.completions.create({
			model: SCOUT_MODEL,
			messages,
			tools: SCOUT_TOOLS,
			parallel_tool_calls: true,
			max_tokens: 2048,
			stream: false,
		});

		const choice = resp.choices[0];
		if (!choice) break;

		const msg = choice.message;
		messages.push(msg);

		// Done — return text content
		if (choice.finish_reason === "stop" || !msg.tool_calls?.length) {
			return msg.content ?? "(scout returned no content)";
		}

		// Execute tool calls in parallel (Scout supports it, we honour it)
		const toolResults = await Promise.all(
			msg.tool_calls.map(async (tc) => {
				const args = JSON.parse(tc.function.arguments || "{}");
				const result = await dispatchScoutTool(tc.function.name, args);
				return {
					role: "tool" as const,
					tool_call_id: tc.id,
					content: result,
				};
			}),
		);

		messages.push(...toolResults);
	}

	// If we hit the iteration cap, return whatever the last assistant message said
	const last = [...messages].reverse().find((m) => m.role === "assistant");
	return (last as any)?.content ?? "(scout hit iteration limit without concluding)";
}

// ── research_task tool registration ──────────────────────────────────────────

/** Default search angles distributed across N scouts */
function defaultAngles(n: number): string[] {
	const pool = [
		"Reddit discussions and community experiences",
		"GitHub repos, issues, and technical documentation",
		"Hacker News threads and expert commentary",
		"Official documentation and vendor pages",
		"Blog posts and technical write-ups",
	];
	return pool.slice(0, n);
}

export function registerResearchTools(registry: ToolRegistry): void {
	registry.register({
		name: "research_task",
		description:
			"Research a topic using parallel Scout agents (Llama-4-Scout with web search). " +
			"Always call list_wiki first — skip if topic is fresh (< 24h). " +
			"depth='quick': blocks until done (~20-30s, 2-3 scouts). " +
			"depth='deep': more scouts, more thorough (30-60s). " +
			"Returns wiki_path + merged findings.",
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

			// Run all scouts in parallel
			const findings = await Promise.all(
				angles.map((angle, i) => runScout(topic, angle, question).then((md) => ({ i, angle, md }))),
			);

			// Write each scout's findings to disk
			for (const { i, angle, md } of findings) {
				const header = `# Scout ${i + 1}: ${angle}\n**Topic:** ${topic}\n**Question:** ${question}\n\n---\n\n`;
				writeScoutFindings(slug, i + 1, header + md);
			}

			// Merge all findings into one response for Ashley
			const merged = findings
				.map(({ i, angle, md }) => `## Scout ${i + 1} — ${angle}\n\n${md}`)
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
