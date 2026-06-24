import type { AshleyBridge } from "./bridge";

export interface UtilityWeights {
	w_speed: number;
	w_thoroughness: number;
	w_risk_aversion: number;
	w_innovation: number;
	competence_estimate: number;
}

export interface SimulatedStep {
	tool: string;
	estimated_cost_ms: number;
	estimated_info_gain: "high" | "medium" | "low";
}

export interface DAGProposal {
	id: string;
	description: string;
	steps: SimulatedStep[];
}

export interface SimulationScore {
	dag_id: string;
	description: string;
	speed_score: number;
	thoroughness_score: number;
	risk_score: number;
	total_score: number;
	recommended: boolean;
	reason: string;
}

function countVerificationSteps(steps: SimulatedStep[]): number {
	return steps.filter((s) =>
		/verify|check|validate|confirm|audit|review|log|inspect|test/i.test(s.tool),
	).length;
}

function countExploratorySteps(steps: SimulatedStep[]): number {
	return steps.filter((s) =>
		/search|explore|browse|research|find|lookup|scout|investigate/i.test(
			s.tool,
		),
	).length;
}

function estimateTotalTime(steps: SimulatedStep[]): number {
	return steps.reduce((sum, s) => sum + s.estimated_cost_ms, 0);
}

export function scoreDAG(
	dag: DAGProposal,
	weights: UtilityWeights,
): SimulationScore {
	const stepCount = dag.steps.length;
	const verificationCount = countVerificationSteps(dag.steps);
	const exploratoryCount = countExploratorySteps(dag.steps);
	const totalTime = estimateTotalTime(dag.steps);

	const maxExpectedTime = 30_000;
	const speedScore = 1.0 - Math.min(totalTime / maxExpectedTime, 1.0);

	const thoroughnessScore = Math.min(
		(verificationCount + exploratoryCount) / Math.max(stepCount, 1),
		1.0,
	);

	const riskScore = Math.min(verificationCount / Math.max(stepCount, 1), 1.0);

	const totalScore =
		speedScore * weights.w_speed +
		thoroughnessScore * weights.w_thoroughness +
		riskScore * weights.w_risk_aversion +
		(speedScore * 0.3 + thoroughnessScore * 0.7) * weights.w_innovation;

	const recommended = totalScore > 0.5;

	let reason: string;
	if (recommended) {
		reason = `Score ${totalScore.toFixed(2)} >= 0.5 threshold. `;
		if (riskScore > 0.3) {
			reason += `Has ${verificationCount} verification step(s) (aligns with risk aversion ${weights.w_risk_aversion.toFixed(2)}). `;
		}
		if (speedScore > 0.6) {
			reason += `Fast execution (${totalTime}ms, aligns with speed weight ${weights.w_speed.toFixed(2)}).`;
		} else {
			reason += `Thorough approach with ${stepCount} steps (aligns with thoroughness weight ${weights.w_thoroughness.toFixed(2)}).`;
		}
	} else {
		reason = `Score ${totalScore.toFixed(2)} below 0.5 threshold. `;
		if (weights.w_speed > 0.7 && speedScore < 0.3) {
			reason += `User prefers speed (${weights.w_speed.toFixed(2)}) but this DAG takes ${totalTime}ms. `;
		}
		if (weights.w_risk_aversion > 0.7 && riskScore < 0.2) {
			reason += `User is risk-averse (${weights.w_risk_aversion.toFixed(2)}) but this DAG has only ${verificationCount} verification steps.`;
		}
	}

	return {
		dag_id: dag.id,
		description: dag.description,
		speed_score: speedScore,
		thoroughness_score: thoroughnessScore,
		risk_score: riskScore,
		total_score: totalScore,
		recommended,
		reason,
	};
}

export async function getUtilityWeights(
	bridge: AshleyBridge,
): Promise<UtilityWeights | null> {
	const resp = await bridge.send<UtilityWeights>({
		op: "get_utility_weights",
	});
	if (!resp.ok || !resp.data) {
		return null;
	}
	return resp.data;
}

export async function setUtilityWeightsFromStereotype(
	bridge: AshleyBridge,
	weights: UtilityWeights,
): Promise<boolean> {
	const resp = await bridge.send({
		op: "set_utility_weights",
		...weights,
	});
	return resp.ok;
}

export function selectBestDAG(
	dags: DAGProposal[],
	weights: UtilityWeights,
): SimulationScore | null {
	if (dags.length === 0) return null;

	const scores = dags.map((dag) => scoreDAG(dag, weights));
	scores.sort((a, b) => b.total_score - a.total_score);
	return scores[0];
}
