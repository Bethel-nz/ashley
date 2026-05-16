import { For, Show, createMemo } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useTui } from "../../context";
import { padR, truncate } from "../../utils";
import type { PlanRun, PlanStep } from "../../state";
import { EmptyState, SectionTitle, StatusLight, UI } from "../ui";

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
			return UI.good;
		case "done":
			return UI.muted;
		case "failed":
			return UI.bad;
		case "skipped":
			return UI.faint;
		default:
			return UI.faint;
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

type DagLayout = {
	levels: PlanStep[][];
	positions: Map<string, { level: number; index: number; left: number; center: number }>;
	nodeSpan: number;
};

function buildDagLayout(steps: PlanStep[], nodeWidth: number, gap: number): DagLayout {
	const levels = buildDagLevels(steps);
	const positions = new Map<string, { level: number; index: number; left: number; center: number }>();
	const nodeSpan = nodeWidth + gap;
	levels.forEach((level, levelIndex) => {
		level.forEach((step, index) => {
			const left = index * nodeSpan;
			positions.set(step.id, {
				level: levelIndex,
				index,
				left,
				center: left + Math.floor(nodeWidth / 2),
			});
		});
	});
	return { levels, positions, nodeSpan };
}

function DagNode(props: { step: PlanStep; width: number }) {
	const st = props.step;
	return (
		<box
			flexDirection="column"
			width={props.width}
			border
			borderColor={st.status === "running" ? UI.good : UI.border}
			backgroundColor={st.status === "running" ? UI.panelRaised : UI.bg}
			paddingX={1}
		>
			<box flexDirection="row">
				<box flexDirection="row" gap={1}>
					<text fg={statusColor(st.status)}>{statusGlyph(st.status)}</text>
					<text fg={UI.text}>
						<strong>{st.id}</strong>
					</text>
				</box>
				<box flexGrow={1} />
				<Show when={st.ms}>
					<text fg={UI.muted}>{`${st.ms}ms`}</text>
				</Show>
			</box>
			<text fg={UI.text}>
				<strong>{padR(st.tool, props.width - 4)}</strong>
			</text>
			<text fg={st.status === "skipped" ? UI.faint : UI.muted}>
				{padR(st.args, props.width - 4)}
			</text>
			<Show when={st.result}>
				<text fg={st.status === "failed" ? UI.bad : UI.faint}>
					{padR(`=> ${st.result}`, props.width - 4)}
				</text>
			</Show>
			<Show when={st.deps.length > 0} fallback={<text fg={UI.faint}>{"root"}</text>}>
				<text fg={UI.muted}>{`from ${st.deps.join(", ")}`}</text>
			</Show>
		</box>
	);
}

function setAt(chars: string[], index: number, value: string) {
	if (index < 0 || index >= chars.length) return;
	const current = chars[index];
	if (current && current !== " ") {
		if (current === value) return;
		chars[index] = "┼";
		return;
	}
	chars[index] = value;
}

function drawHorizontal(chars: string[], from: number, to: number) {
	const start = Math.min(from, to);
	const end = Math.max(from, to);
	for (let i = start; i <= end; i++) {
		setAt(chars, i, "─");
	}
}

function connectorRows(layout: DagLayout, levelIndex: number): string[] {
	const current = layout.levels[levelIndex] ?? [];
	const next = layout.levels[levelIndex + 1] ?? [];
	if (current.length === 0 || next.length === 0) return [];

	const width = Math.max(
		...layout.levels.map((level) =>
			level.length === 0 ? 0 : (level.length - 1) * layout.nodeSpan + layout.nodeSpan,
		),
		1,
	);
	const down = Array.from({ length: width }, () => " ");
	const bus = Array.from({ length: width }, () => " ");
	const up = Array.from({ length: width }, () => " ");

	for (const child of next) {
		const childPos = layout.positions.get(child.id);
		if (!childPos) continue;
		const parentCenters = child.deps
			.map((dep) => layout.positions.get(dep))
			.filter((pos): pos is { level: number; index: number; left: number; center: number } => !!pos && pos.level <= levelIndex)
			.map((pos) => pos.center);
		if (parentCenters.length === 0) continue;

		for (const parentCenter of parentCenters) {
			setAt(down, parentCenter, "│");
			drawHorizontal(bus, parentCenter, childPos.center);
		}
		setAt(bus, childPos.center, "┬");
		setAt(up, childPos.center, "│");
	}

	const rows = [down.join("").trimEnd(), bus.join("").trimEnd(), up.join("").trimEnd()];
	return rows.some((row) => row.trim().length > 0) ? rows : [];
}

function DagConnectors(props: { layout: DagLayout; levelIndex: number }) {
	const rows = createMemo(() => connectorRows(props.layout, props.levelIndex));
	return (
		<Show when={rows().length > 0}>
			<box flexDirection="column" gap={0}>
				<For each={rows()}>
					{(row) => (
						<text fg={UI.faint}>{row || " "}</text>
					)}
				</For>
			</box>
		</Show>
	);
}

function DagRenderer(props: { steps: PlanStep[]; nodeWidth: number }) {
	const gap = 2;
	const layout = createMemo(() => buildDagLayout(props.steps, props.nodeWidth, gap));

	return (
		<box flexDirection="column" gap={0}>
			<For each={layout().levels}>
				{(level, index) => (
					<box flexDirection="column" gap={0}>
						<box flexDirection="row" gap={gap}>
							<For each={level}>{(step) => <DagNode step={step} width={props.nodeWidth} />}</For>
						</box>
						<Show when={index() < layout().levels.length - 1}>
							<DagConnectors layout={layout()} levelIndex={index()} />
						</Show>
					</box>
				)}
			</For>
		</box>
	);
}

function statusTone(status: string) {
	if (status === "completed" || status === "done") return UI.good;
	if (status === "failed" || status === "blocked" || status === "halted") return UI.bad;
	if (status === "running" || status === "pending") return UI.warn;
	return UI.muted;
}

function historyLabel(run: PlanRun, width: number) {
	const title = run.title || run.name || run.id;
	return truncate(title.replace(/\s+/g, " "), width);
}

export function PlanTab() {
	const { state, actions } = useTui();
	const dims = useTerminalDimensions();
	const compact = () => dims().width < 118;
	const showHistory = () => dims().width >= 92;
	const toolWidth = () => (compact() ? 16 : 22);
	const argsWidth = () => (compact() ? 22 : 32);
	const selectedRun = () =>
		state.selectedPlanId
			? state.planHistory.find((run) => run.id === state.selectedPlanId)
			: undefined;
	const p = () => selectedRun() ?? state.currentPlan;
	const viewingArchive = () => !!state.selectedPlanId;
	const history = () => state.planHistory.filter((run) => run.id !== state.currentPlan.id);

	return (
		<box flexDirection={compact() ? "column" : "row"} gap={compact() ? 1 : 3}>
			<Show when={showHistory()}>
				<box flexDirection="column" width={26}>
					<SectionTitle title="runs" meta={`${state.planHistory.length} stored`} />
					<box
						flexDirection="column"
						paddingX={1}
						backgroundColor={!state.selectedPlanId ? UI.panelRaised : UI.bg}
						onMouseDown={() => actions.selectPlanRun("")}
					>
						<box flexDirection="row" gap={1}>
							<StatusLight active={state.currentPlan.id !== "none" && !state.selectedPlanId} />
							<text fg={UI.text}>{padR("live", 5)}</text>
							<text fg={UI.muted}>{truncate(state.currentPlan.title, 14)}</text>
						</box>
					</box>
					<Show when={history().length === 0}>
						<EmptyState>{"no previous DAGs loaded"}</EmptyState>
					</Show>
					<For each={history()}>
						{(run) => (
							<box
								flexDirection="column"
								paddingX={1}
								backgroundColor={state.selectedPlanId === run.id ? UI.panelRaised : UI.bg}
								onMouseDown={() => actions.selectPlanRun(run.id)}
							>
								<box flexDirection="row" gap={1}>
									<text fg={statusTone(run.status)}>{state.selectedPlanId === run.id ? "●" : "○"}</text>
									<text fg={UI.text}>{historyLabel(run, 18)}</text>
								</box>
								<text fg={UI.faint}>{`${run.status} · ${run.steps.length} steps`}</text>
							</box>
						)}
					</For>
				</box>
			</Show>

			{/* Left Column: Plan Steps */}
			<box flexDirection="column" flexGrow={1}>
				<SectionTitle
					title={`plan ${p().id}`}
					meta={`${viewingArchive() ? "archive" : "live"} · ${p().status} · ${p().title}`}
				/>
				<Show when={p().steps.length === 0}>
					<EmptyState>{viewingArchive() ? "stored plan has no loaded steps" : "no plan running this turn"}</EmptyState>
				</Show>
				<For each={p().steps}>
					{(st) => (
						<box flexDirection="column">
							<box flexDirection="row" gap={1}>
								<text fg={statusColor(st.status)}>
									{statusGlyph(st.status)}
								</text>
								<text fg={st.status === "skipped" ? UI.faint : UI.muted}>
									{padR(st.id, 4)}
								</text>
								<text fg={UI.text}><strong>{padR(st.tool, toolWidth())}</strong></text>
								<text fg={UI.muted}>{padR(st.args, argsWidth())}</text>
								
								<Show when={!compact() && st.deps.length > 0} fallback={!compact() ? <text fg={UI.faint}>{"  (root)"}</text> : null}>
									<text fg={UI.faint}>{`  ← ${st.deps.join(",")}`}</text>
								</Show>

								<Show when={st.ms}>
									<text fg={UI.faint}>{`  ${st.ms}ms`}</text>
								</Show>

								<Show when={st.status === "running"}>
									<StatusLight active />
								</Show>

								<Show when={!compact() && st.status === "skipped"}>
									<text fg={UI.faint}>{` (${st.reason})`}</text>
								</Show>
							</box>
							<Show when={!compact() && st.result}>
								<box paddingLeft={7}>
									<text fg={st.status === "failed" ? UI.bad : UI.faint}>
										{`result ${truncate(st.result ?? "", argsWidth() + toolWidth() + 10)}`}
									</text>
								</box>
							</Show>
						</box>
					)}
				</For>
			</box>

			{/* Right Column: Dynamic boxed DAG */}
			<Show when={!compact() && p().steps.length > 0}>
				<box flexDirection="column" width={58}>
					<SectionTitle title="dag" meta="deps grouped by depth" />
					<DagRenderer steps={p().steps} nodeWidth={24} />
				</box>
			</Show>
		</box>
	);
}
