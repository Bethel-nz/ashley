import { For, Show } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useTui } from "../../context";
import { fmtPct, padR } from "../../utils";
import { FrameProgress } from "../FrameProgress";
import { EmptyState, SectionTitle, UI } from "../ui";

function MetricRow(props: {
	label: string;
	value: number;
	display: string;
	width: number;
	signed?: boolean;
}) {
	return (
		<box flexDirection="row" gap={1}>
			<text fg={UI.muted}>{padR(props.label, 9)}</text>
			<FrameProgress value={props.value} width={props.width} signed={props.signed} />
			<text fg={UI.text}><strong>{props.display}</strong></text>
		</box>
	);
}

export function StateTab(props: { vertical?: boolean }) {
	const { state } = useTui();
	const dims = useTerminalDimensions();
	const compact = () => props.vertical || dims().width < 110;
	const barWidth = () => (props.vertical ? 10 : compact() ? 12 : 18);
	const listBarWidth = () => (props.vertical ? 8 : compact() ? 10 : 14);
	const s = state.metrics;

	return (
		<box flexDirection={compact() ? "column" : "row"} gap={1}>
			{/* Left Column: Emotion & EU */}
			<box flexDirection="column" flexGrow={compact() ? 0 : 1}>
				<SectionTitle title="emotion" />
				<MetricRow label="valence" value={s.valence} display={fmtPct(s.valence)} width={barWidth()} signed />
				<MetricRow label="arousal" value={s.arousal} display={fmtPct(s.arousal)} width={barWidth()} signed />

				<box flexDirection="column" marginTop={1}>
					<SectionTitle title="EU gatekeeper" />
					<MetricRow label="C_int" value={s.cInt} display={s.cInt.toFixed(2)} width={barWidth()} />
					<box flexDirection="row" gap={1}>
						<text fg={UI.muted}>{padR("EU(act)", 9)}</text>
						<FrameProgress value={(s.eu + 1) / 2} width={barWidth()} />
						<text fg={UI.text}><strong>{fmtPct(s.eu)}</strong></text>
						<text fg={s.eu > 0.15 ? UI.good : UI.muted}>
							<em>{s.eu > 0.15 ? "fire" : "yield"}</em>
						</text>
					</box>
				</box>
			</box>

			{/* Middle Column: Prototypes */}
			<box flexDirection="column" flexGrow={compact() ? 0 : 1}>
				<SectionTitle title="nearest prototype" />
				<Show when={state.prototypes.length === 0}>
					<EmptyState>
						{"no prototype telemetry yet"}
					</EmptyState>
				</Show>
				<For each={state.prototypes}>
					{(p) => (
						<box flexDirection="row" gap={1}>
							<text fg={UI.text}>{padR(p.name, compact() ? 14 : 16)}</text>
							<FrameProgress value={p.sim} width={listBarWidth()} />
							<text fg={p.name === state.closestPrototype ? UI.text : UI.muted}>
								<strong>{p.sim.toFixed(2)}</strong>
							</text>
						</box>
					)}
				</For>
				<Show when={state.closestPrototype}>
					<box flexDirection="row" gap={1} marginTop={1}>
						<text fg={UI.muted}>{"closest:"}</text>
						<box backgroundColor={UI.panelRaised} paddingX={1}>
							<text fg={UI.text}><strong>{state.closestPrototype}</strong></text>
						</box>
					</box>
				</Show>
			</box>

			{/* Right Column: Perceptron Features */}
			<box flexDirection="column" flexGrow={compact() ? 0 : 1}>
				<SectionTitle title="perceptron features" />
				<Show when={state.features.length === 0}>
					<EmptyState>
						{"no feature telemetry yet"}
					</EmptyState>
				</Show>
				<For each={state.features}>
					{(f) => (
						<box flexDirection="row" gap={1}>
							<text fg={UI.text}>{padR(f.k, compact() ? 18 : 20)}</text>
							<FrameProgress value={Math.abs(f.v)} width={listBarWidth()} />
							<text fg={UI.muted}>{f.v.toFixed(2)}</text>
						</box>
					)}
				</For>
			</box>
		</box>
	);
}
