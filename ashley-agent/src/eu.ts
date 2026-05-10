//
// Expected Utility — now a thin TypeScript wrapper over the Rust EU calculator.
//
// The real math lives in ashley-core (Rust). The agent simply proposes an action
// over the Unix socket, and Rust replies with the mathematical EU score.
//
// This eliminates LLM latency and token cost from the gating decision.
//

import type { AshleyBridge } from "./bridge";

export interface EUDecision {
  proceed: boolean;
  reason: string;
  eu_score: number;
  cost_of_interruption: number;
  goal_alignment: number;
  affective_state?: {
    valence: number;
    arousal: number;
  };
}

export interface ActionEstimate {
  action: string;
  estimatedCostCents: number;
  estimatedTimeMs: number;
  infoGain: "high" | "medium" | "low" | "none";
  confidence: number;
  cheaperAlternative?: string;
}

/**
 * Ask ashley-core (Rust) to calculate the Expected Utility of an action.
 * Returns the deterministic mathematical result in ~5 microseconds.
 */
export async function evaluateUtility(
  bridge: AshleyBridge,
  actionType: string,
  actionBaseUtility: number,
): Promise<EUDecision> {
  const resp = await bridge.send<{
    eu_score: number;
    approved: boolean;
    cost_of_interruption: number;
    goal_alignment: number;
    affective_state: { valence: number; arousal: number };
  }>({
    op: "calculate_expected_utility",
    action_type: actionType,
    action_base_utility: actionBaseUtility,
  });

  if (!resp.ok) {
    // EU failure is non-fatal — default to proceeding
    return {
      proceed: true,
      reason: `EU calculator error: ${resp.error}`,
      eu_score: 0.5,
      cost_of_interruption: 0.0,
      goal_alignment: 0.5,
    };
  }

  const data = resp.data!;
  return {
    proceed: data.approved,
    reason: data.approved
      ? `EU=${data.eu_score.toFixed(3)} > 0 (cost=${data.cost_of_interruption.toFixed(3)}, alignment=${data.goal_alignment.toFixed(3)})`
      : `EU=${data.eu_score.toFixed(3)} ≤ 0 — too expensive now (cost=${data.cost_of_interruption.toFixed(3)})`,
    eu_score: data.eu_score,
    cost_of_interruption: data.cost_of_interruption,
    goal_alignment: data.goal_alignment,
    affective_state: data.affective_state,
  };
}

/**
 * Convenience wrapper: should we run research at this depth?
 */
export async function shouldResearch(
  bridge: AshleyBridge,
  depth: "quick" | "deep",
): Promise<EUDecision> {
  const baseUtility = depth === "deep" ? 0.85 : 0.65;
  return evaluateUtility(bridge, `research_task_${depth}`, baseUtility);
}
