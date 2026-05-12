import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../../context";
import { fmtPct, padR } from "../../utils";
import { FrameProgress } from "../FrameProgress";

export function StateTab() {
	const { state } = useTui();
	const s = state.metrics;

	return (
		<box flexDirection="row" gap={4}>
			{/* Left Column: Emotion & EU */}
			<box flexDirection="column" flexBasis="30%">
				<text color="#737373" attributes={TextAttributes.DIM}>{"emotion"}</text>
				<box flexDirection="row" gap={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("valence", 9)}</text>
					<FrameProgress value={s.valence} width={18} signed />
					<text color="#FFFFFF"><strong>{fmtPct(s.valence)}</strong></text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("arousal", 9)}</text>
					<FrameProgress value={s.arousal} width={18} signed />
					<text color="#FFFFFF"><strong>{fmtPct(s.arousal)}</strong></text>
				</box>

				<box flexDirection="column" marginTop={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{"EU gatekeeper"}</text>
					<box flexDirection="row" gap={1}>
						<text color="#737373" attributes={TextAttributes.DIM}>{padR("C_int", 9)}</text>
						<FrameProgress value={s.cInt} width={18} />
						<text color="#FFFFFF"><strong>{s.cInt.toFixed(2)}</strong></text>
					</box>
					<box flexDirection="row" gap={1}>
						<text color="#737373" attributes={TextAttributes.DIM}>{padR("EU(act)", 9)}</text>
						<FrameProgress value={(s.eu + 1) / 2} width={18} />
						<text color="#FFFFFF"><strong>{fmtPct(s.eu)}</strong></text>
						<text color="#737373" attributes={TextAttributes.DIM}>
							<em>{s.eu > 0.15 ? "fire" : "yield"}</em>
						</text>
					</box>
				</box>
			</box>

			{/* Middle Column: Prototypes */}
			<box flexDirection="column" flexBasis="30%">
				<text color="#737373" attributes={TextAttributes.DIM}>{"nearest prototype"}</text>
				<Show when={state.prototypes.length === 0}>
					<text color="#737373" attributes={TextAttributes.DIM}>
						{"no prototype telemetry yet"}
					</text>
				</Show>
				<For each={state.prototypes}>
					{(p) => (
						<box flexDirection="row" gap={1}>
							<text color="#FFFFFF">{padR(p.name, 16)}</text>
							<FrameProgress value={p.sim} width={14} />
							<text color={p.name === state.closestPrototype ? "#FFFFFF" : "#737373"}>
								<strong>{p.sim.toFixed(2)}</strong>
							</text>
						</box>
					)}
				</For>
				<Show when={state.closestPrototype}>
					<box flexDirection="row" gap={1} marginTop={1}>
						<text color="#737373" attributes={TextAttributes.DIM}>{"closest:"}</text>
						<box backgroundColor="#1F1F1F" paddingX={1}>
							<text color="#FFFFFF"><strong>{state.closestPrototype}</strong></text>
						</box>
					</box>
				</Show>
			</box>

			{/* Right Column: Perceptron Features */}
			<box flexDirection="column" flexBasis="40%">
				<text color="#737373" attributes={TextAttributes.DIM}>{"9 perceptron features"}</text>
				<Show when={state.features.length === 0}>
					<text color="#737373" attributes={TextAttributes.DIM}>
						{"no feature telemetry yet"}
					</text>
				</Show>
				<For each={state.features}>
					{(f) => (
						<box flexDirection="row" gap={1}>
							<text color="#FFFFFF">{padR(f.k, 20)}</text>
							<FrameProgress value={Math.abs(f.v)} width={14} />
							<text color="#737373" attributes={TextAttributes.DIM}>{f.v.toFixed(2)}</text>
						</box>
					)}
				</For>
			</box>
		</box>
	);
}
