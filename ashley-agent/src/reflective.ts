//
// Fact-grounded response validator.
//
// Uses a cheap fact-check model by default (configurable via ASHLEY_REFLECTIVE_MODEL).
// The judge runs a mini tool-call loop: it may call recall_full, search_chats, and
// query_memory_by_date during its reasoning chain before returning a FactCheckReport.
// Judgment happens after dynamic DB retrieval, not against a static context snapshot.

import type { AshleyBridge } from "./bridge";
import { resolveRelativeDate } from "./date-resolver";
import { getGuardrails } from "./guardrails";
import type { LLMResponse } from "./llm";

// ── Public types ─────────────────────────────────────────────────────────────

export type ClaimStatus = "verified" | "contradicted" | "invented";

export interface ClaimVerdict {
	/** Verbatim claim extracted from the draft, e.g. "your deadline is Friday" */
	claim: string;
	/** "verified" = DB supports it | "contradicted" = DB disagrees | "invented" = no DB record */
	status: ClaimStatus;
	/** Raw DB evidence string — present for CONTRADICTED claims */
	db_evidence?: string | null;
	/** Suggested corrected wording — present for CONTRADICTED claims */
	correction?: string | null;
}

export interface FactCheckReport {
	claims: ClaimVerdict[];
	/** Judge-provided corrected draft, if the model chose to produce one */
	revised_draft?: string | null;
	/** True when check was skipped (disabled, parse failure, or model error) */
	skipped?: boolean;
	/** True when divergence cap was reached — caller should commit as-is */
	divergenceCapped?: boolean;
}

// ── Internal constants ────────────────────────────────────────────────────────

type LLMFn = (sys: string, msgs: any[], tools: any[]) => Promise<LLMResponse>;

/**
 * Progress reporter for the reflective fact-check pass. The default
 * implementation writes a transient "thinking..." line to stdout — fine for
 * CLI use, but corrupts a TUI's alt-screen. TUI callers should pass a no-op
 * (the higher-level `state.mode === "thinking"` already covers the user-visible
 * affordance for the whole turn).
 */
export interface ReflectiveProgress {
	onStart(): void;
	onEnd(): void;
}

const STDOUT_PROGRESS: ReflectiveProgress = {
	onStart() {
		// Show thinking indicator on its own line so clearing it doesn't erase
		// any response text that may be on the current line.
		process.stdout.write("\n\x1b[2m  thinking...\x1b[0m");
	},
	onEnd() {
		// Erase the "thinking..." line (\r = col 0, \x1b[K = clear to end),
		// then step back up one line so the caller's trailing \n lands correctly.
		process.stdout.write("\r\x1b[K\x1b[1A");
	},
};

const MAX_TOOL_ROUNDS = Math.max(
	1,
	Math.min(6, Number.parseInt(process.env.ASHLEY_REFLECTIVE_MAX_ROUNDS ?? "3", 10) || 3),
);

const REFLECTIVE_SYSTEM = `You are a factual consistency judge for Ashley, an AI personal assistant.

Your task: verify every personal claim in Ashley's draft response against the user's actual DB records.

Procedure:
1. Read the draft and identify all personal claims — facts about the user (name, deadlines, projects, pets, relationships, preferences, past conversations).
2. For each claim, call recall_full or search_chats to look it up. Query only the exact claim; avoid broad searches.
3. For temporal claims ("last Friday", "yesterday", "last week"), call query_memory_by_date with the expression.
4. Classify each claim:
   - "verified": DB evidence supports it
   - "contradicted": DB says something different — include exact DB value in db_evidence
   - "invented": no DB record found

Rules:
- Do not use outside knowledge.
- Do not infer facts from tone, style, or likely context.
- If DB evidence is missing, mark the claim "invented".
- If the draft makes no personal factual claims, return an empty claims array without tool calls.
- Prefer the fewest tool calls that can verify the claims.

When done checking all claims, output ONLY raw JSON — no markdown fences, no prose:
{
  "claims": [
    { "claim": "your deadline is Friday", "status": "invented", "db_evidence": null, "correction": null },
    { "claim": "your cat is named Whiskers", "status": "contradicted", "db_evidence": "pet_name: Max", "correction": "your cat is named Max" }
  ],
  "revised_draft": null
}

If there are no personal claims or all are verified: { "claims": [], "revised_draft": null }`;

const REFLECTIVE_TOOLS = [
	{
		name: "recall_full",
		description:
			"Search raw conversation turns and stored facts by semantic similarity. " +
			"Returns verbatim past exchanges and long-term facts. " +
			"Use to verify any personal claim about the user.",
		input_schema: {
			type: "object",
			properties: {
				query: { type: "string", description: "What to look up" },
				top_k: { type: "number", description: "Results count (1-10)" },
			},
			required: ["query"],
		},
	},
	{
		name: "search_chats",
		description:
			"Full-text search across conversation history. " +
			"Use to find specific keywords or phrases from past sessions.",
		input_schema: {
			type: "object",
			properties: {
				query: { type: "string" },
				limit: { type: "number" },
			},
			required: ["query"],
		},
	},
	{
		name: "query_memory_by_date",
		description:
			"Search memory for conversations from a specific time window. " +
			"Use for temporal claims: 'last Friday', 'yesterday', 'last week', '3 days ago'.",
		input_schema: {
			type: "object",
			properties: {
				date_expression: {
					type: "string",
					description:
						"Relative date: 'yesterday', 'last friday', 'last week', 'last month', 'N days ago', or 'YYYY-MM-DD'",
				},
				query: {
					type: "string",
					description: "Optional keyword to narrow results",
				},
				top_k: { type: "number" },
			},
			required: ["date_expression"],
		},
	},
];

export class ReflectiveModule {
	private passCount = 0;

	constructor(
		private bridge: AshleyBridge,
		private callLLM: LLMFn,
		private progress: ReflectiveProgress = STDOUT_PROGRESS,
	) {}

	/** Reset the divergence counter at the start of each new user turn. */
	newTurn(): void {
		this.passCount = 0;
	}

	async check(draft: string): Promise<FactCheckReport> {
		const g = getGuardrails();

		// Disabling the reflective module bypasses the check entirely, acting as an intentional degradation for speed or cost.
		if (!g.reflectiveEnabled) {
			return { claims: [], skipped: true };
		}

		if (this.passCount >= g.maxEvalPasses) {
			return { claims: [], divergenceCapped: true };
		}

		this.passCount++;

		this.progress.onStart();

		try {
			const messages: any[] = [
				{ role: "user", content: `Draft response to fact-check:\n\n${draft}` },
			];

			for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
				let resp: LLMResponse;
				try {
					resp = await this.callLLM(REFLECTIVE_SYSTEM, messages, REFLECTIVE_TOOLS);
				} catch {
					// Judge model call failed — don't block the response
					return { claims: [], skipped: true };
				}

				if (resp.toolCalls.length === 0) {
					// Judge finished — parse the JSON report
					return this.parseReport(resp.text);
				}

				// Record the assistant's tool-use turn so the model sees its own decisions
				messages.push({
					role: "assistant",
					content: resp.text || "",
					tool_calls: resp.toolCalls.map((tc) => ({
						id: tc.id,
						type: "function",
						function: { name: tc.name, arguments: JSON.stringify(tc.input) },
					})),
				});

				// Run each tool and feed results back before the next LLM call
				for (const tc of resp.toolCalls) {
					const result = await this.executeTool(tc.name, tc.input);
					messages.push({ role: "tool", tool_call_id: tc.id, content: result });
				}
			}

			// Exceeded MAX_TOOL_ROUNDS without a terminal response
			return { claims: [], skipped: true };
		} finally {
			this.progress.onEnd();
		}
	}

	private async executeTool(
		name: string,
		input: Record<string, unknown>,
	): Promise<string> {
		switch (name) {
			case "recall_full": {
				const resp = await this.bridge.send({
					op: "recall_full",
					query: (input.query as string) ?? "",
					top_k: (input.top_k as number) ?? 5,
				});
				return JSON.stringify(resp.data ?? []);
			}
			case "search_chats": {
				const resp = await this.bridge.send({
					op: "search_chats",
					query: (input.query as string) ?? "",
					limit: (input.limit as number) ?? 5,
				});
				return JSON.stringify(resp.data ?? []);
			}
			case "query_memory_by_date": {
				const range = resolveRelativeDate(
					(input.date_expression as string) ?? "last week",
				);
				const resp = await this.bridge.send({
					op: "recall_by_date",
					query: (input.query as string) ?? "",
					start_iso: range.start_iso,
					end_iso: range.end_iso,
					top_k: (input.top_k as number) ?? 5,
				});
				return JSON.stringify(resp.data ?? { episodes: [] });
			}
			default:
				return JSON.stringify({ error: `unknown reflective tool: ${name}` });
		}
	}

	private parseReport(text: string): FactCheckReport {
		// Strip markdown fences if the judge added them despite the prompt
		const cleaned = text
			.replace(/^```(?:json)?\s*/i, "")
			.replace(/\s*```$/, "")
			.trim();
		try {
			const parsed = JSON.parse(cleaned) as Partial<FactCheckReport>;
			return {
				claims: Array.isArray(parsed.claims) ? parsed.claims : [],
				revised_draft: parsed.revised_draft ?? null,
			};
		} catch {
			// Parse failure — treat as no issues rather than blocking the response
			return { claims: [], skipped: true };
		}
	}
}
