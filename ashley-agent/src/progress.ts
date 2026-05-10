//
// ProgressGauge — sliding-window progress monitor for plan execution.
//
// Every WINDOW_SIZE completed steps the executor calls evaluate() with:
//   - the plan's original goal string
//   - the last WINDOW_SIZE step summaries (tool + condensed result)
//
// The gauge asks MODEL_FAST one structured question:
//   "Are these results making progress toward the goal, or drifting away?"
//
// Returns a score (0–1) and a drift flag. If score < threshold or drifted,
// the executor halts the plan rather than continuing into useless territory.
//
// This addresses two failure modes:
//   1. Intent drift   — steps are executing but moving away from the goal
//   2. Empty progress — results are all null/empty/skipped, goal unachievable

import { MODEL_FAST } from "./constants";
import { callProviderWithModel } from "./provider";

export interface StepSummary {
	step_id: string;
	tool: string;
	status: string;
	/** Condensed view of result_json — large blobs are trimmed before passing */
	result_snippet: string;
}

export interface ProgressReport {
	score: number;         // 0.0 (no progress) → 1.0 (clear progress)
	drifted: boolean;      // true if steps are semantically off-goal
	reason: string;        // human-readable explanation (logged, not shown to user)
	halted: boolean;       // convenience: score < threshold OR drifted
}

const SYSTEM_PROMPT = `You are a plan execution monitor.
You will be given:
  1. A goal — the original task the plan was created to accomplish
  2. A window of recently completed steps — each with their tool name and result

Your job is to evaluate whether these steps are making meaningful progress toward the goal.

Respond with ONLY valid JSON in this exact shape:
{
  "score": <number 0.0 to 1.0>,
  "drifted": <true|false>,
  "reason": "<one sentence>"
}

Scoring guide:
  1.0 — clear, direct progress toward the goal
  0.5 — some progress but indirect or incomplete
  0.0 — no progress: results are empty, repeated, or unrelated to the goal

drifted: true if the steps are executing actions unrelated to the original goal.
drifted: false even if results are empty — empty results are failure, not drift.

Be strict. Empty arrays, null results, and skipped steps all score 0.`;

/** Condense a raw result_json string to a short snippet for the gauge prompt. */
function condenseResult(resultJson: string | null, maxChars = 300): string {
	if (!resultJson) return "(null)";
	if (resultJson === "[]" || resultJson === "{}") return "(empty)";
	const trimmed = resultJson.length > maxChars
		? resultJson.slice(0, maxChars) + "…"
		: resultJson;
	// Collapse whitespace so the window prompt stays compact
	return trimmed.replace(/\s+/g, " ");
}

export class ProgressGauge {
	constructor(
		private readonly threshold: number = 0.25,
	) {}

	/**
	 * Evaluate the last window of steps against the plan's original goal.
	 * Returns a ProgressReport. Never throws — on any error returns a
	 * neutral passing report so a gauge failure never kills a healthy plan.
	 */
	async evaluate(goal: string, window: StepSummary[]): Promise<ProgressReport> {
		if (window.length === 0) {
			return { score: 1.0, drifted: false, reason: "empty window — no evaluation needed", halted: false };
		}

		const windowText = window
			.map((s) => `  [${s.step_id}] ${s.tool} (${s.status}): ${s.result_snippet}`)
			.join("\n");

		const userMsg = `Goal: ${goal}\n\nRecent steps:\n${windowText}\n\nEvaluate progress.`;

		try {
			const resp = await callProviderWithModel(
				MODEL_FAST,
				SYSTEM_PROMPT,
				[{ role: "user", content: userMsg }],
				[],
			);

			const text = resp.text?.trim() ?? "";
			// Strip markdown code fences if the model wraps the JSON
			const jsonText = text.replace(/^```(?:json)?\n?/, "").replace(/\n?```$/, "").trim();
			const parsed = JSON.parse(jsonText) as {
				score: number;
				drifted: boolean;
				reason: string;
			};

			const score = Math.max(0, Math.min(1, Number(parsed.score) || 0));
			const drifted = Boolean(parsed.drifted);
			const reason = String(parsed.reason ?? "");
			const halted = score < this.threshold || drifted;

			return { score, drifted, reason, halted };
		} catch (e) {
			// Gauge failure is non-fatal — log and pass
			console.error("[progress] gauge error (non-fatal):", e);
			return { score: 1.0, drifted: false, reason: `gauge error: ${e}`, halted: false };
		}
	}
}

/** Build a StepSummary from a completed PlanStep. */
export function stepSummary(step: {
	step_id: string;
	tool: string;
	status: string;
	result_json: string | null;
}): StepSummary {
	return {
		step_id: step.step_id,
		tool: step.tool,
		status: step.status,
		result_snippet: condenseResult(step.result_json),
	};
}
