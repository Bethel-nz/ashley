import { For, Show, createMemo } from "solid-js";
import { useTui } from "../context";
import type { HydrationStepId, HydrationStepStatus } from "../state";
import { truncate } from "../utils";
import { SectionTitle, UI } from "./ui";

const STEPS: Array<{ id: HydrationStepId; label: string }> = [
	{ id: "core", label: "core" },
	{ id: "bridge", label: "bridge" },
	{ id: "telemetry", label: "telemetry" },
	{ id: "plans", label: "DAGs" },
	{ id: "session", label: "session" },
];

function stepGlyph(status: HydrationStepStatus) {
	if (status === "done") return "●";
	if (status === "running") return "◔";
	if (status === "error") return "!";
	return "○";
}

function stepColor(status: HydrationStepStatus) {
	if (status === "done") return UI.good;
	if (status === "running") return UI.warn;
	if (status === "error") return UI.bad;
	return UI.faint;
}

export function StartupHydration() {
	const { state } = useTui();
	const visible = () => state.hydration.status !== "ready";
	const doneCount = createMemo(() => STEPS.filter((step) => state.hydration.steps[step.id] === "done").length);

	return (
		<Show when={visible()}>
			<box
				flexDirection="row"
				border
				borderColor={state.hydration.status === "error" ? UI.bad : UI.borderSoft}
				backgroundColor={UI.bg}
				paddingX={1}
				paddingY={0}
				gap={2}
			>
				<box flexDirection="column" flexGrow={1}>
					<SectionTitle
						title="hydrating"
						meta={`${doneCount()}/${STEPS.length} · ${truncate(state.hydration.note, 36)}`}
					/>
					<box flexDirection="row" gap={2}>
						<For each={STEPS}>
							{(step) => {
								const status = () => state.hydration.steps[step.id];
								return (
									<box flexDirection="row" gap={1}>
										<text fg={stepColor(status())}>{stepGlyph(status())}</text>
										<text fg={status() === "pending" ? UI.faint : UI.text}>{step.label}</text>
									</box>
								);
							}}
						</For>
					</box>
				</box>
			</box>
		</Show>
	);
}
