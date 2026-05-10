import { For, Show, createMemo } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../../context";
import { padR } from "../../utils";

function DagRenderer() {
	const { state } = useTui();
	const p = state.currentPlan;

	// This is a simplified dynamic DAG renderer based on the user's requested layout
	return (
		<box flexDirection="column" gap={0}>
			<For each={p.steps}>
				{(st, i) => {
					const hasNext = i() < p.steps.length - 1;
					const glyph = st.status === "done" ? "●" : st.status === "running" ? "◔" : st.status === "skipped" ? "×" : st.status === "failed" ? "!" : "○";
					
					return (
						<box flexDirection="column" gap={0}>
							<box flexDirection="row" gap={1}>
								<text color="#FFFFFF">{st.id}</text>
								<text color="#FFFFFF"><b>{st.tool}</b></text>
							</box>
							<box flexDirection="row" gap={1}>
								<text color="#737373" attributes={TextAttributes.DIM}>{"│ "}</text>
								<text color={st.status === "running" ? "#FFFFFF" : "#737373"}>{glyph}</text>
								<Show when={st.ms}>
									<text color="#737373" attributes={TextAttributes.DIM}>{` ${st.ms}ms`}</text>
								</Show>
								<Show when={st.status === "running"}>
									<text color="#FFFFFF" attributes={TextAttributes.BLINK}>{" streaming…"}</text>
								</Show>
							</box>
							<Show when={hasNext}>
								<text color="#737373" attributes={TextAttributes.DIM}>{"│"}</text>
								<text color="#737373" attributes={TextAttributes.DIM}>{"↓"}</text>
							</Show>
						</box>
					);
				}}
			</For>
		</box>
	);
}

export function PlanTab() {
	const { state } = useTui();
	const p = state.currentPlan;

	const glyph = (st: string) => {
		switch (st) {
			case "done": return "●";
			case "running": return "◔";
			case "skipped": return "×";
			case "failed": return "!";
			default: return "○";
		}
	};

	return (
		<box flexDirection="row" gap={4}>
			{/* Left Column: Plan Steps */}
			<box flexDirection="column" flexBasis="60%">
				<text color="#737373" attributes={TextAttributes.DIM}>
					{`plan ${p.id} · ${p.title}`}
				</text>
				<For each={p.steps}>
					{(st) => (
						<box flexDirection="row" gap={1}>
							<text color={st.status === "running" ? "#FFFFFF" : "#737373"}>
								{glyph(st.status)}
							</text>
							<text color="#737373" attributes={st.status === "skipped" ? TextAttributes.STRIKETHROUGH : TextAttributes.DIM}>
								{padR(st.id, 4)}
							</text>
							<text color="#FFFFFF"><b>{padR(st.tool, 22)}</b></text>
							<text color="#737373" attributes={TextAttributes.DIM}>{padR(st.args, 36)}</text>
							
							<Show when={st.deps.length > 0} fallback={<text color="#404040" attributes={TextAttributes.DIM}>{"  (root)"}</text>}>
								<text color="#404040" attributes={TextAttributes.DIM}>{`  ← ${st.deps.join(",")}`}</text>
							</Show>

							<Show when={st.ms}>
								<text color="#404040" attributes={TextAttributes.DIM}>{`  ${st.ms}ms`}</text>
							</Show>

							<Show when={st.status === "running"}>
								<text color="#FFFFFF" attributes={TextAttributes.BLINK}>{"  █"}</text>
							</Show>

							<Show when={st.status === "skipped"}>
								<text color="#404040" attributes={TextAttributes.DIM}>{` (${st.reason})`}</text>
							</Show>
						</box>
					)}
				</For>
			</box>

			{/* Right Column: Dynamic ASCII DAG */}
			<box flexDirection="column" flexBasis="40%">
				<text color="#737373" attributes={TextAttributes.DIM}>{"dag (top-down)"}</text>
				<DagRenderer />
			</box>
		</box>
	);
}
