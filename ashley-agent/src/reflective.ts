// ashley-agent/src/reflective.ts
//
// Fact-grounded response validator. Called before Ashley sends a response.
// Retrieves relevant facts from Aurora and asks the LLM whether the draft
// contradicts them. Tracks a divergence counter per turn; once maxEvalPasses
// is reached, commits best-effort response without further critique.

import { getGuardrails } from "./guardrails";
import type { AshleyBridge } from "./bridge";
import type { LLMResponse } from "./llm";

export interface ReflectiveResult {
	ok: boolean;
	issues: string[];
	correctionHint: string;
	/** True when divergence cap was hit — caller should commit as-is. */
	divergenceCapped?: boolean;
	/** True when reflective check was skipped (disabled or no facts). */
	skipped?: boolean;
}

type LLMFn = (sys: string, msgs: any[], tools: any[]) => Promise<LLMResponse>;

const SYSTEM_PROMPT = `You are a factual consistency checker for an AI assistant named Ashley.
You will receive a list of known facts about the user and a draft response.
Your job: identify any clear contradictions between the draft and the known facts.
Respond ONLY with a JSON object matching this schema (no other text):
{ "ok": boolean, "issues": string[], "correctionHint": string }
If there are no contradictions, return { "ok": true, "issues": [], "correctionHint": "" }.`;

export class ReflectiveModule {
	private passCount = 0;

	constructor(
		private bridge: AshleyBridge,
		private callLLM: LLMFn,
	) {}

	/** Call at the start of each new user turn to reset the divergence counter. */
	newTurn(): void {
		this.passCount = 0;
	}

	async check(draft: string): Promise<ReflectiveResult> {
		const g = getGuardrails();

		if (!g.reflectiveEnabled) {
			return { ok: true, issues: [], correctionHint: "", skipped: true };
		}

		// Divergence cap — commit best effort rather than infinite critique
		if (this.passCount >= g.maxEvalPasses) {
			return { ok: true, issues: [], correctionHint: "", divergenceCapped: true };
		}

		this.passCount++;

		// Retrieve facts relevant to the draft
		const recallResp = await this.bridge.send<any>({ op: "recall", query: draft, top_k: 8 });
		const facts: Array<{ key: string; value: unknown }> = recallResp.data?.facts ?? [];

		if (facts.length === 0) {
			return { ok: true, issues: [], correctionHint: "", skipped: true };
		}

		const factsText = facts.map((f) => `- ${f.key}: ${JSON.stringify(f.value)}`).join("\n");
		const userMsg = `Known facts about the user:\n${factsText}\n\nDraft response to check:\n${draft}`;

		let resp: LLMResponse;
		try {
			resp = await this.callLLM(SYSTEM_PROMPT, [{ role: "user", content: userMsg }], []);
		} catch {
			// If the LLM call fails, don't block the response
			return { ok: true, issues: [], correctionHint: "", skipped: true };
		}

		try {
			const parsed = JSON.parse(resp.text) as ReflectiveResult;
			return {
				ok: parsed.ok,
				issues: parsed.issues ?? [],
				correctionHint: parsed.correctionHint ?? "",
			};
		} catch {
			return { ok: true, issues: [], correctionHint: "", skipped: true };
		}
	}
}
