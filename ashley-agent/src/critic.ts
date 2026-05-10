// ashley-agent/src/critic.ts
//
// Final verification critic — multi-round latent refinement (Round 3).
//
// After ReAct (tools) and REFLECT (fact-check), the critic asks:
// "Does the generated response actually answer the user's original question?
//  Are there loose ends? Did I miss something from the tool results?"
//
// This is entirely internal — the critic prompt and any revision never leaves
// the loop. Only the final polished response reaches the user.

import type { LLMResponse } from "./llm";

export interface CriticResult {
	hasIssues: boolean;
	revisedText?: string;
	reasoning: string;
}

export class CriticModule {
	constructor(
		private callLLM: (
			systemPrompt: string,
			messages: any[],
			tools: any[],
		) => Promise<LLMResponse>,
	) {}

	/**
	 * Run the critic pass on a completed response.
	 *
	 * @param originalUserMessage — what the user actually asked
	 * @param draftResponse — Ashley's current draft (post-ReAct, post-REFLECT)
	 * @param toolResults — summary of what each tool returned
	 */
	async critique(
		originalUserMessage: string,
		draftResponse: string,
		toolResults: Array<{ tool: string; summary: string }>,
	): Promise<CriticResult> {
		const criticPrompt = `You are an internal critic reviewing Ashley's response before it reaches the user.

Your job: verify that the response FULLY and ACCURATELY answers the user's question using only the information from the tool results.

Rules:
1. Check for completeness — did Ashley address every part of the user's request?
2. Check for accuracy — does the response match what the tools actually returned? No confabulation.
3. Check for loose ends — any "I'll check that later" or unfinished thoughts? They must be resolved now.
4. Check for missing tool results — did a tool return something important that Ashley ignored?
5. Do not introduce any new factual claim that is not present in the user's request or tool results.
6. If evidence is insufficient, revise by removing the unsupported claim or making the uncertainty explicit.
7. If the response is good, reply ONLY with: APPROVED
8. If there are issues, reply with:
   ISSUES:
   - <issue 1>
   - <issue 2>
   REVISED:
   <the full corrected response>`;

		const context = `USER ASKED: ${originalUserMessage}

TOOL RESULTS:
${toolResults.map(r => `- ${r.tool}: ${r.summary}`).join("\n")}

ASHLEY'S DRAFT RESPONSE:
${draftResponse}`;

		const messages = [
			{ role: "system", content: criticPrompt },
			{ role: "user", content: context },
		];

		const resp = await this.callLLM("", messages, []);
		const text = resp.text?.trim() ?? "";

		if (text.startsWith("APPROVED")) {
			return { hasIssues: false, reasoning: "Critic approved the response." };
		}

		// Parse ISSUES and REVISED sections
		const issuesMatch = text.match(/ISSUES:\s*([\s\S]*?)(?=REVISED:|$)/);
		const revisedMatch = text.match(/REVISED:\s*([\s\S]*)/);

		if (revisedMatch && revisedMatch[1].trim().length > 0) {
			return {
				hasIssues: true,
				revisedText: revisedMatch[1].trim(),
				reasoning: issuesMatch?.[1]?.trim() ?? "Critic found issues and provided revision.",
			};
		}

		// If the critic returned something unexpected, just pass through
		return { hasIssues: false, reasoning: "Critic response unclear — passing through." };
	}
}
