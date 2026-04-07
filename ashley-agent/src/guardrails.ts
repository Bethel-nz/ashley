//
// Central env-configurable guardrails. Every runtime limit reads from here.
// Override in tests by setting process.env before calling getGuardrails().
//
// Env vars:
//   ASHLEY_MAX_REACT_TURNS     — max ReAct tool-call iterations per turn (default 12)
//   ASHLEY_MAX_PLAN_STEPS      — reject plans with more steps than this (default 20)
//   ASHLEY_MAX_STEP_RETRIES    — per-step retry attempts before failing (default 2)
//   ASHLEY_STEP_TIMEOUT_MS     — ms before a step is forcibly timed out (default 30000)
//   ASHLEY_MAX_EVAL_PASSES     — max self-evaluation rounds per turn (default 2)
//   ASHLEY_EVAL_ENABLED        — enable evaluate_own_response (default true)
//   ASHLEY_REFLECTIVE_ENABLED  — enable fact-consistency check (default true)

export interface Guardrails {
	maxReactTurns: number;
	maxPlanSteps: number;
	maxStepRetries: number;
	stepTimeoutMs: number;
	maxEvalPasses: number;
	evalEnabled: boolean;
	reflectiveEnabled: boolean;
}

function envInt(key: string, fallback: number): number {
	const v = process.env[key];
	if (!v) return fallback;
	const n = parseInt(v, 10);
	// Intentional fallback: prevents malformed env vars from injecting NaN and crashing downstream logic.
	return Number.isFinite(n) ? n : fallback;
}

function envBool(key: string, fallback: boolean): boolean {
	const v = process.env[key];
	if (!v) return fallback;
	return v.toLowerCase() !== "false" && v !== "0";
}

// Computed fresh each call so tests can override process.env between imports.
export function getGuardrails(): Guardrails {
	return {
		maxReactTurns: envInt("ASHLEY_MAX_REACT_TURNS", 12),
		maxPlanSteps: envInt("ASHLEY_MAX_PLAN_STEPS", 20),
		maxStepRetries: envInt("ASHLEY_MAX_STEP_RETRIES", 2),
		stepTimeoutMs: envInt("ASHLEY_STEP_TIMEOUT_MS", 30_000),
		maxEvalPasses: envInt("ASHLEY_MAX_EVAL_PASSES", 2),
		evalEnabled: envBool("ASHLEY_EVAL_ENABLED", true),
		reflectiveEnabled: envBool("ASHLEY_REFLECTIVE_ENABLED", true),
	};
}
