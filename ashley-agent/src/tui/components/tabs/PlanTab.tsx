import { For, Show, createMemo } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../../context";
import { padR } from "../../utils";
import type { PlanStep } from "../../state";

function statusGlyph(status: PlanStep["status"]) {
	switch (status) {
		case "done":
			return "●";
		case "running":
			return "◔";
		case "skipped":
			return "×";
		case "failed":
			return "!";
		default:
			return "○";
	}
}

function statusColor(status: PlanStep["status"]) {
	switch (status) {
		case "running":
			return "#FFFFFF";
		case "done":
			return "#A3A3A3";
		case "failed":
			return "#FFFFFF";
		case "skipped":
			return "#737373";
		default:
			return "#525252";
	}
}

function buildDagLevels(steps: PlanStep[]) {
	const byId = new Map(steps.map((step) => [step.id, step]));
	const levelCache = new Map<string, number>();

	const levelOf = (step: PlanStep): number => {
		const cached = levelCache.get(step.id);
		if (cached !== undefined) return cached;
		const depLevels = step.deps
			.map((dep) => byId.get(dep))
			.filter((dep): dep is PlanStep => !!dep)
			.map((dep) => levelOf(dep));
		const level = depLevels.length ? Math.max(...depLevels) + 1 : 0;
		levelCache.set(step.id, level);
		return level;
	};

	const levels: PlanStep[][] = [];
	for (const step of steps) {
		const level = levelOf(step);
		levels[level] ??= [];
		levels[level].push(step);
	}
	return levels;
}

function DagNode(props: { step: PlanStep }) {
	const st = props.step;
	const dimSkipped = st.status === "skipped" ? TextAttributes.STRIKETHROUGH : TextAttributes.DIM;
	return (
		<box
			flexDirection="column"
			width={24}
			border
			borderColor={st.status === "running" ? "#FFFFFF" : "#333333"}
			backgroundColor={st.status === "running" ? "#202020" : "#000000"}
			paddingX={1}
		>
			<box flexDirection="row" justifyContent="spaceBetween">
				<box flexDirection="row" gap={1}>
					<text color={statusColor(st.status)}>{statusGlyph(st.status)}</text>
					<text color="#FFFFFF">
						<strong>{st.id}</strong>
					</text>
				</box>
				<Show when={st.ms}>
					<text color="#737373" attributes={TextAttributes.DIM}>{`${st.ms}ms`}</text>
				</Show>
			</box>
			<text color="#FFFFFF">
				<strong>{st.tool}</strong>
			</text>
			<text color="#737373" attributes={st.status === "skipped" ? dimSkipped : TextAttributes.DIM}>
				{st.args}
			</text>
			<Show when={st.deps.length > 0} fallback={<text color="#404040" attributes={TextAttributes.DIM}>{"root"}</text>}>
				<text color="#737373" attributes={TextAttributes.DIM}>{`from ${st.deps.join(", ")}`}</text>
			</Show>
		</box>
	);
}

function DagRenderer(props: { steps: PlanStep[] }) {
	const levels = createMemo(() => buildDagLevels(props.steps));

	return (
		<box flexDirection="column" gap={0}>
			<For each={levels()}>
				{(level, index) => (
					<box flexDirection="column" gap={0}>
						<box flexDirection="row" gap={2}>
							<For each={level}>{(step) => <DagNode step={step} />}</For>
						</box>
						<Show when={index() < levels().length - 1}>
							<box paddingLeft={11}>
								<text color="#404040" attributes={TextAttributes.DIM}>{"│"}</text>
							</box>
							<box paddingLeft={11}>
								<text color="#404040" attributes={TextAttributes.DIM}>{"↓"}</text>
							</box>
						</Show>
					</box>
				)}
			</For>
		</box>
	);
}

export function PlanTab() {
	const { state } = useTui();
	const p = state.currentPlan;

	return (
		<box flexDirection="row" gap={3}>
			{/* Left Column: Plan Steps */}
			<box flexDirection="column" flexGrow={1}>
				<box flexDirection="row" gap={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>
						{`plan ${p.id} · ${p.title}`}
					</text>
					<text color="#404040" attributes={TextAttributes.DIM}>{p.live ? "live" : "sample"}</text>
				</box>
				<For each={p.steps}>
					{(st) => (
						<box flexDirection="row" gap={1}>
							<text color={st.status === "running" ? "#FFFFFF" : "#737373"}>
								{statusGlyph(st.status)}
							</text>
							<text color="#737373" attributes={st.status === "skipped" ? TextAttributes.STRIKETHROUGH : TextAttributes.DIM}>
								{padR(st.id, 4)}
							</text>
							<text color="#FFFFFF"><strong>{padR(st.tool, 22)}</strong></text>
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

			{/* Right Column: Dynamic boxed DAG */}
			<box flexDirection="column" width={58}>
				<box flexDirection="row" gap={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{"dag"}</text>
					<text color="#404040" attributes={TextAttributes.DIM}>{"deps grouped by depth"}</text>
				</box>
				<DagRenderer steps={p.steps} />
			</box>
		</box>
	);
}
