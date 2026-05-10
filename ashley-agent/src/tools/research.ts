//
// Sub-agent research system using groq/compound with browser automation.
//
// groq/compound + compound_custom enables up to 10 parallel browser sessions
// per scout call — no Brave API, no custom tool loop, no BrowserBase account.
// Each scout is a single completion; Groq handles all searching internally.
//
// Fan-out: research_task spawns N scouts via Promise.all, each focused on a
// different angle. compound picks sources and browser sessions automatically.
//
// Response anatomy:
//   message.content        — final synthesised answer
//   message.reasoning      — compound's internal search/browse trace
//   message.executed_tools — per-session browser automation details

import Groq from "groq-sdk";
import { MODEL_RESEARCH } from "../constants";
import type { AshleyBridge } from "../bridge";
import type { ToolRegistry } from "./registry";
import { topicSlug, writeScoutFindings } from "./wiki";
import { shouldResearch } from "../eu";

function makeGroqClient(): Groq {
  return new Groq({
    apiKey: process.env.PROVIDER_API_KEY ?? process.env.GROQ_API_KEY,
    // Groq-Model-Version: latest is required for browser_automation support
    // (compound versions before 2025-07-23 don't have it)
    defaultHeaders: { "Groq-Model-Version": "latest" },
  });
}

// ── Scout result type ─────────────────────────────────────────────────────────

interface ScoutResult {
  angle: string;
  content: string;
  reasoning?: string;
  sources_visited: number;
}

// ── Single scout runner ───────────────────────────────────────────────────────

async function runScout(
  topic: string,
  angle: string,
  question: string,
  url?: string,
): Promise<ScoutResult> {
  const client = makeGroqClient();

  const resp = await client.chat.completions.create({
    model: MODEL_RESEARCH,
    messages: [
      {
        role: "system",
        content:
          (url ? `Start by navigating to this URL: ${url}\n\n` : "") +
          `You are a research scout. Focus your search on: ${angle}.\n` +
          `Topic: ${topic}\n` +
          `Question: ${question}\n\n` +
          "Use web search and browser automation to find accurate, up-to-date information. " +
          "Compile findings as clean markdown. Cite sources with URLs. Be thorough but concise.",
      },
      {
        role: "user",
        content: `Research "${topic}" — specifically from ${angle}. Answer: ${question}`,
      },
    ],
    // Enable both tools — browser_automation requires web_search to also be enabled
    // Note — compound_custom is Groq-specific, not in base OpenAI types
    compound_custom: {
      tools: {
        enabled_tools: ["browser_automation", "web_search"],
      },
    },
    max_tokens: 4096,
    stream: false,
  } as any);

  const msg = resp.choices[0]?.message as any;
  const sourcesVisited = (msg?.executed_tools ?? []).filter(
    (t: any) => t.type === "browser_automation",
  ).length;

  return {
    angle,
    content: msg?.content ?? "(scout returned no content)",
    reasoning: msg?.reasoning ?? undefined,
    sources_visited: sourcesVisited,
  };
}

function defaultAngles(n: number): string[] {
  const pool = [
    "Reddit discussions and community experiences",
    "GitHub repos, issues, and technical documentation",
    "Hacker News threads and expert commentary",
    "official documentation and vendor pages",
    "blog posts and recent news",
  ];
  return pool.slice(0, n);
}

function scoutToMarkdown(
  i: number,
  topic: string,
  question: string,
  result: ScoutResult,
): string {
  const lines = [
    `# Scout ${i}: ${result.angle}`,
    `**Topic:** ${topic}`,
    `**Question:** ${question}`,
    `**Browser sessions:** ${result.sources_visited}`,
    "",
    "",
    "",
    result.content,
  ];
  if (result.reasoning) {
    lines.push("", "", "### Compound reasoning trace", "", result.reasoning);
  }
  return lines.join("\n");
}

// ── Tool registration ─────────────────────────────────────────────────────────

export function registerResearchTools(registry: ToolRegistry, bridge: AshleyBridge): void {
  registry.register({
    name: "research_task",
    description:
      "Research a topic using parallel Scout agents (groq/compound with built-in " +
      "web search + browser automation — up to 10 browsers per scout). " +
      "Always call list_wiki first — skip if topic is fresh (< 24h). " +
      "depth='quick': 2 scouts. depth='deep': 4 scouts. " +
      "Findings written to wiki/{slug}/ and returned merged.",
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
          description: "quick = 2 scouts (~20s), deep = 4 scouts (~40s)",
        },
        url: {
          type: "string",
          description:
            "Optional starting URL. When provided, scouts navigate here before researching. " +
            "Use for targeted research on a specific page (e.g. a GitHub repo, a docs page).",
        },
      },
      required: ["topic", "question", "depth"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const topic = input.topic as string;
      const question = input.question as string;
      const depth = (input.depth as string) ?? "quick";
      const url = input.url as string | undefined;

      // ── EU gate ────────────────────────────────────────────────────────────
      // Ask ashley-core (Rust) to calculate the mathematical EU of this action.
      const decision = await shouldResearch(bridge, depth as "quick" | "deep");
      if (!decision.proceed) {
        return {
          topic,
          skipped: true,
          reason: decision.reason,
          findings: `Research skipped: ${decision.reason}. Try browser_task for a targeted lookup.`,
        };
      }

      const n = depth === "deep" ? 4 : 2;
      const slug = topicSlug(topic);
      const angles = defaultAngles(n);

      // Fan-out: spawns N parallel browser sessions via groq/compound, significantly reducing total wall-clock time.
      const results = await Promise.all(
        angles.map((angle) => runScout(topic, angle, question, url)),
      );
      // Persist each scout's raw findings to wiki/{slug}/scout-{n}-{ts}.md
      await Promise.all(
        results.map((result, i) =>
          writeScoutFindings(
            slug,
            i + 1,
            scoutToMarkdown(i + 1, topic, question, result),
          ),
        ),
      );

      // Merge all findings into a single block for Ashley's immediate response
      const merged = results
        .map((r, i) => `## Scout ${i + 1} — ${r.angle}\n\n${r.content}`)
        .join("\n\n\n\n");

      const totalSessions = results.reduce((s, r) => s + r.sources_visited, 0);

      return {
        topic,
        slug,
        wiki_path: `wiki/${slug}/`,
        scout_count: n,
        browser_sessions_total: totalSessions,
        findings: merged,
      };
    },
  });
}
