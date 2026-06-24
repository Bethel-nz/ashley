import { For, Show, createMemo } from "solid-js";
import { useKeyboard, useTerminalDimensions } from "@opentui/solid";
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

function DagNode(props: { step: PlanStep; width: number; selected?: boolean; onSelect?: () => void }) {
	const st = props.step;
	return (
		<box
			flexDirection="column"
			width={props.width}
			border
			borderColor={props.selected ? UI.text : st.status === "running" ? UI.good : UI.border}
			backgroundColor={props.selected || st.status === "running" ? UI.panelRaised : UI.bg}
			paddingX={1}
			onMouseDown={props.onSelect}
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

function DagRenderer(props: { steps: PlanStep[]; nodeWidth: number; selectedStepId?: string; onSelectStep?: (id: string) => void }) {
	const gap = 2;
	const layout = createMemo(() => buildDagLayout(props.steps, props.nodeWidth, gap));

	return (
		<box flexDirection="column" gap={0}>
			<For each={layout().levels}>
				{(level, index) => (
					<box flexDirection="column" gap={0}>
						<box flexDirection="row" gap={gap}>
							<For each={level}>
								{(step) => (
									<DagNode
										step={step}
										width={props.nodeWidth}
										selected={props.selectedStepId === step.id}
										onSelect={() => props.onSelectStep?.(step.id)}
									/>
								)}
							</For>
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

function CompactDagRenderer(props: { steps: PlanStep[]; selectedStepId?: string; onSelectStep?: (id: string) => void }) {
	const levels = createMemo(() => buildDagLevels(props.steps));

	return (
		<box flexDirection="column" marginTop={1}>
			<SectionTitle title="dag" meta="vertical" />
			<For each={levels()}>
				{(level, levelIndex) => (
					<box flexDirection="column" marginBottom={1}>
						<text fg={UI.faint}>{`depth ${levelIndex()}`}</text>
						<For each={level}>
							{(step) => (
								<box
									flexDirection="column"
									paddingX={1}
									backgroundColor={props.selectedStepId === step.id ? UI.panelRaised : UI.bg}
									onMouseDown={() => props.onSelectStep?.(step.id)}
								>
									<box flexDirection="row" gap={1}>
										<text fg={statusColor(step.status)}>
											{props.selectedStepId === step.id ? "▶" : statusGlyph(step.status)}
										</text>
										<text fg={UI.text}>
											<strong>{step.id}</strong>
										</text>
										<text fg={UI.muted}>{truncate(step.tool, 24)}</text>
									</box>
									<text fg={UI.faint}>
										{step.deps.length > 0 ? `from ${step.deps.join(", ")}` : "root"}
									</text>
								</box>
							)}
						</For>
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

function detailText(step: PlanStep) {
	const input = step.inputJson || step.args;
	const output = step.resultJson || step.result || "";
	const parts = [
		step.reason ? `reason: ${step.reason}` : "",
		input ? `input: ${formatJsonish(input)}` : "",
		output ? `result: ${formatJsonish(output)}` : "",
	].filter(Boolean);
	return parts.length > 0 ? parts.join("\n") : "no details captured for this step";
}

function formatJsonish(value: string) {
	try {
		return JSON.stringify(JSON.parse(value), null, 2);
	} catch {
		return value;
	}
}

function detailLines(step: PlanStep, width: number, maxLines: number) {
	const safeWidth = Math.max(12, width);
	const lines = detailText(step)
		.split(/\r?\n/)
		.flatMap((line) => {
			if (line.length <= safeWidth) return [line];
			const chunks: string[] = [];
			for (let i = 0; i < line.length; i += safeWidth) {
				chunks.push(line.slice(i, i + safeWidth));
			}
			return chunks;
		});
	const clipped = lines.slice(0, maxLines);
	if (lines.length > clipped.length) clipped.push("...");
	return clipped;
}

function StepDetailDrawer(props: { step?: PlanStep; width: number }) {
	return (
		<box flexDirection="column" border borderColor={UI.borderSoft} paddingX={1} marginTop={1}>
			<Show
				when={props.step}
				fallback={<text fg={UI.muted}>{"select a step to inspect inputs, results, deps, and timing"}</text>}
			>
				{(step) => (
					<box flexDirection="column">
						<box flexDirection="row" gap={1}>
							<text fg={statusColor(step().status)}>{statusGlyph(step().status)}</text>
							<text fg={UI.text}>
								<strong>{step().id}</strong>
							</text>
							<text fg={UI.muted}>{step().tool}</text>
							<box flexGrow={1} />
							<Show when={step().ms}>
								<text fg={UI.faint}>{`${step().ms}ms`}</text>
							</Show>
						</box>
						<text fg={UI.faint}>
							{step().deps.length > 0 ? `deps ${step().deps.join(", ")}` : "root step"}
						</text>
						<For each={detailLines(step(), props.width - 4, 8)}>
							{(line) => <text fg={UI.muted}>{line}</text>}
						</For>
					</box>
				)}
			</Show>
		</box>
	);
}

export function PlanTab(props: { vertical?: boolean }) {
	const { state, actions } = useTui();
	const dims = useTerminalDimensions();
	const compact = () => props.vertical || dims().width < 118;
	const showHistory = () => props.vertical || dims().width >= 92;
	const toolWidth = () => (props.vertical ? 20 : compact() ? 16 : 22);
	const argsWidth = () => (props.vertical ? 34 : compact() ? 22 : 32);
	const selectedRun = () =>
		state.selectedPlanId
			? state.planHistory.find((run) => run.id === state.selectedPlanId)
			: undefined;
	const p = () => selectedRun() ?? state.currentPlan;
	const viewingArchive = () => !!state.selectedPlanId;
	const history = () => state.planHistory.filter((run) => run.id !== state.currentPlan.id);
	const selectedStep = () => {
		const steps = p().steps;
		return steps.find((step) => step.id === state.selectedPlanStepId) ?? steps.find((step) => step.status === "running") ?? steps[0];
	};

	function selectAdjacentStep(delta: number) {
		const steps = p().steps;
		if (steps.length === 0) return;
		const currentId = selectedStep()?.id;
		const index = Math.max(0, steps.findIndex((step) => step.id === currentId));
		const next = steps[Math.min(steps.length - 1, Math.max(0, index + delta))];
		if (next) actions.selectPlanStep(next.id);
	}

	function selectAdjacentRun(delta: number) {
		const runs = [state.currentPlan, ...history()];
		if (runs.length === 0) return;
		const currentId = state.selectedPlanId || state.currentPlan.id;
		const index = Math.max(0, runs.findIndex((run) => run.id === currentId));
		const next = runs[Math.min(runs.length - 1, Math.max(0, index + delta))];
		if (next) actions.selectPlanRun(next.id === state.currentPlan.id ? "" : next.id);
	}

	useKeyboard((key) => {
		if (!state.inspectorVisible || state.inspectorTab !== "plan" || state.pendingApproval || state.input.length > 0) return;
		if (key.name === "down") {
			key.preventDefault();
			selectAdjacentStep(1);
		}
		if (key.name === "up") {
			key.preventDefault();
			selectAdjacentStep(-1);
		}
		if (key.name === "]" || key.sequence === "]") {
			key.preventDefault();
			selectAdjacentRun(1);
		}
		if (key.name === "[" || key.sequence === "[") {
			key.preventDefault();
			selectAdjacentRun(-1);
		}
	});

	return (
		<box flexDirection={compact() ? "column" : "row"} gap={compact() ? 1 : 3}>
			<Show when={showHistory()}>
				<box flexDirection="column" width={props.vertical ? "100%" : 26}>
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
						<EmptyState>
							{state.hydration.status === "loading" || state.hydration.status === "connecting"
								? "loading DAG history"
								: "no previous DAGs loaded"}
						</EmptyState>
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
						<box
							flexDirection="column"
							backgroundColor={selectedStep()?.id === st.id ? UI.panelRaised : UI.bg}
							paddingX={selectedStep()?.id === st.id ? 1 : 0}
							onMouseDown={() => actions.selectPlanStep(st.id)}
						>
							<Show
								when={props.vertical}
								fallback={
									<box flexDirection="row" gap={1}>
										<text fg={statusColor(st.status)}>
											{selectedStep()?.id === st.id ? "▶" : statusGlyph(st.status)}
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
								}
							>
								<box flexDirection="column">
									<box flexDirection="row" gap={1}>
										<text fg={statusColor(st.status)}>
											{selectedStep()?.id === st.id ? "▶" : statusGlyph(st.status)}
										</text>
										<text fg={st.status === "skipped" ? UI.faint : UI.muted}>{st.id}</text>
										<text fg={UI.text}><strong>{truncate(st.tool, toolWidth())}</strong></text>
										<box flexGrow={1} />
										<Show when={st.ms}>
											<text fg={UI.faint}>{`${st.ms}ms`}</text>
										</Show>
									</box>
									<Show when={st.args}>
										<text fg={UI.muted}>{truncate(st.args, argsWidth())}</text>
									</Show>
									<text fg={UI.faint}>{st.deps.length > 0 ? `deps ${st.deps.join(",")}` : "root"}</text>
								</box>
							</Show>
							<Show when={!props.vertical && !compact() && st.result}>
								<box paddingLeft={7}>
									<text fg={st.status === "failed" ? UI.bad : UI.faint}>
										{`result ${truncate(st.result ?? "", argsWidth() + toolWidth() + 10)}`}
									</text>
								</box>
							</Show>
						</box>
					)}
				</For>
				<StepDetailDrawer step={selectedStep()} width={props.vertical ? 40 : compact() ? 68 : 84} />
				<Show when={props.vertical && p().steps.length > 0}>
					<CompactDagRenderer
						steps={p().steps}
						selectedStepId={selectedStep()?.id}
						onSelectStep={(id) => actions.selectPlanStep(id)}
					/>
				</Show>
			</box>

			{/* Right Column: Dynamic boxed DAG */}
			<Show when={!props.vertical && !compact() && p().steps.length > 0}>
				<box flexDirection="column" width={58}>
					<SectionTitle title="dag" meta="deps grouped by depth" />
					<DagRenderer
						steps={p().steps}
						nodeWidth={24}
						selectedStepId={selectedStep()?.id}
						onSelectStep={(id) => actions.selectPlanStep(id)}
					/>
				</box>
			</Show>
		</box>
	);
}
