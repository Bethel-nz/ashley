//
// Recursive Verifier — post-plan outcome validation.
//
// After a DAG plan completes, the verifier re-examines:
//   1. Did the steps actually produce what the goal asked for?
//   2. Are there gaps or contradictions in the step results?
//   3. Should we re-run any critical step with different parameters?
//
// This is NOT fact-checking (ReflectiveModule does that).
// This is EXECUTION verification — did the plan work?
//

import type { AshleyBridge } from "./bridge";
import { callProviderWithModel } from "./provider";
import { MODEL_FAST, MODEL_JUDGE } from "./constants";

export interface VerificationReport {
  passed: boolean;
  confidence: number; // 0.0–1.0
  gaps: string[];     // what's missing
  reruns: RerunInstruction[];
  summary: string;
}

export interface RerunInstruction {
  step_id: string;
  reason: string;
  suggested_input_patch?: Record<string, unknown>;
}

const VERIFIER_SYSTEM = `You are a plan execution verifier.
You will be given:
  1. The original goal of a plan
  2. The sequence of steps that ran and their results

Your job is to determine whether the plan ACTUALLY achieved the goal, not whether the steps ran without error.

A plan can "succeed" (all steps done) but still FAIL to achieve the goal if:
- Key results are empty (searches returned nothing, files not found)
- Results are incomplete (only partial data gathered)
- A step produced an error that was ignored
- The goal asked for X but the plan only gathered Y

Respond with ONLY valid JSON:
{
  "passed": true|false,
  "confidence": 0.0-1.0,
  "gaps": ["missing item 1", "missing item 2"],
  "reruns": [
    { "step_id": "s2", "reason": "search returned empty — try broader query", "suggested_input_patch": {"query": "auth"} }
  ],
  "summary": "one sentence verdict"
}

Be strict. Empty arrays and "not found" results mean the plan did NOT achieve the goal.`;

/**
 * Verify that a completed plan actually achieved its goal.
 * Runs on MODEL_FAST for speed; escalates to MODEL_JUDGE if ambiguous.
 */
export async function verifyPlanOutcome(
  goal: string,
  steps: Array<{
    step_id: string;
    tool: string;
    status: string;
    result: unknown;
  }>,
): Promise<VerificationReport> {
  const stepText = steps
    .map((s) => {
      const resultStr = JSON.stringify(s.result).slice(0, 400);
      return `[${s.step_id}] ${s.tool} (${s.status}): ${resultStr}`;
    })
    .join("\n");

  const prompt = `Goal: ${goal}\n\nSteps executed:\n${stepText}\n\nDid the plan achieve the goal?`;

  try {
    // Fast pass first
    const fast = await callProviderWithModel(
      MODEL_FAST,
      VERIFIER_SYSTEM,
      [{ role: "user", content: prompt }],
      [],
    );
    const report = parseReport(fast.text);

    // If confidence is low or ambiguous, escalate to judge
    if (report.confidence < 0.6 && report.passed) {
      const judge = await callProviderWithModel(
        MODEL_JUDGE,
        VERIFIER_SYSTEM,
        [{ role: "user", content: prompt }],
        [],
      );
      return parseReport(judge.text);
    }

    return report;
  } catch {
    // Verification failure should not block — default to pass with low confidence
    return {
      passed: true,
      confidence: 0.3,
      gaps: ["verification system error — manual check recommended"],
      reruns: [],
      summary: "Verifier failed, defaulting to pass",
    };
  }
}

export function parseReport(text: string | undefined): VerificationReport {
  if (!text) {
    return { passed: false, confidence: 0, gaps: ["no response"], reruns: [], summary: "empty" };
  }
  const cleaned = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    return {
      passed: Boolean(parsed.passed),
      confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)),
      gaps: Array.isArray(parsed.gaps) ? parsed.gaps.map(String) : [],
      reruns: Array.isArray(parsed.reruns)
        ? parsed.reruns.map((r: any) => ({
            step_id: String(r.step_id),
            reason: String(r.reason),
            suggested_input_patch: r.suggested_input_patch,
          }))
        : [],
      summary: String(parsed.summary ?? "no summary"),
    };
  } catch {
    return { passed: false, confidence: 0, gaps: ["parse error"], reruns: [], summary: "parse failed" };
  }
}

/**
 * Re-run a specific plan step with patched input.
 * Called by the executor when verifier demands reruns.
 */
export async function rerunStep(
  bridge: AshleyBridge,
  planId: string,
  stepId: string,
  patch?: Record<string, unknown>,
): Promise<{ ok: boolean; error?: string }> {
  // Reset step to pending
  const reset = await bridge.send({
    op: "reset_plan_step",
    plan_id: planId,
    step_id: stepId,
    status: "pending",
  });
  if (!reset.ok) return { ok: false, error: `reset failed: ${reset.error}` };

  // Apply input patch if provided
  if (patch) {
    const patchResp = await bridge.send({
      op: "patch_plan_step_input",
      plan_id: planId,
      step_id: stepId,
      patch_json: JSON.stringify(patch),
    });
    if (!patchResp.ok) return { ok: false, error: `patch failed: ${patchResp.error}` };
  }

  return { ok: true };
}
