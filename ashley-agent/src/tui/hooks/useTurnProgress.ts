// Animated progress signal driven by elapsed time and Perf history.
//
// Approach: when isGenerating flips true, start a timer that bumps a Solid
// signal. Use an asymptotic curve `1 - exp(-t/τ)` so the bar moves quickly at
// first and slows as it approaches 95% — this matches the user's intuition
// that "almost done" should be visible but never claim 100% before completion.
// τ (the time-constant) is the historical p50 of the main LLM call — so the
// bar paces itself based on how slow Ashley's actually been recently.
//
// On completion, snap to 100% briefly, then reset to 0 for the next turn.

import { createSignal, createEffect, onCleanup } from "solid-js";
import { useTui } from "../context";
import { Perf } from "../../perf";

const FALLBACK_TAU_MS = 1500; // Used until we have any LLM call in history
const TICK_MS = 50; // 20 Hz update — plenty smooth at 8× sub-cell precision
const SNAP_HOLD_MS = 200; // Brief hold at 100% before resetting to 0

/** Reads Perf history and returns the median LLM latency (excluding judge). */
function inferTau(): number {
	const stats = Perf.summary(120_000);
	// Pick the longest-running non-judge LLM op. Reflective is intentionally
	// excluded because we want progress to track the user-facing reply, not
	// the post-hoc fact-check pass.
	const candidates = Object.entries(stats)
		.filter(([key]) => key.startsWith("llm:") && !/judge|gpt-oss/i.test(key))
		.map(([, s]) => s.p50);
	if (candidates.length === 0) return FALLBACK_TAU_MS;
	return Math.max(...candidates);
}

export function useTurnProgress() {
	const { state } = useTui();
	const [progress, setProgress] = createSignal(0);

	createEffect(() => {
		// Reactive read. When isGenerating changes, this effect re-runs.
		const generating = state.isGenerating;

		if (!generating) {
			// Snap to 100 briefly so the user sees completion, then fade to 0.
			setProgress(1);
			const reset = setTimeout(() => setProgress(0), SNAP_HOLD_MS);
			onCleanup(() => clearTimeout(reset));
			return;
		}

		const tau = inferTau();
		const start = Date.now();

		const tick = setInterval(() => {
			const elapsed = Date.now() - start;
			// Asymptotic: approaches 0.95 as elapsed → ∞. Never reaches 1.0
			// until the actual completion handler above sets it.
			const p = 0.95 * (1 - Math.exp(-elapsed / tau));
			setProgress(p);
		}, TICK_MS);

		onCleanup(() => clearInterval(tick));
	});

	return progress;
}
