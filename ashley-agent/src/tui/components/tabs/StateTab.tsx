import { For } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../../context";
import { bar, fmtPct, padR } from "../../utils";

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
					<text color="#FFFFFF">{`[${bar(s.valence, 18, { signed: true })}]`}</text>
					<text color="#FFFFFF"><b>{fmtPct(s.valence)}</b></text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("arousal", 9)}</text>
					<text color="#FFFFFF">{`[${bar(s.arousal, 18, { signed: true })}]`}</text>
					<text color="#FFFFFF"><b>{fmtPct(s.arousal)}</b></text>
				</box>

				<box flexDirection="column" marginTop={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{"EU gatekeeper"}</text>
					<box flexDirection="row" gap={1}>
						<text color="#737373" attributes={TextAttributes.DIM}>{padR("C_int", 9)}</text>
						<text color="#FFFFFF">{`[${bar(s.cInt, 18)}]`}</text>
						<text color="#FFFFFF"><b>{s.cInt.toFixed(2)}</b></text>
					</box>
					<box flexDirection="row" gap={1}>
						<text color="#737373" attributes={TextAttributes.DIM}>{padR("EU(act)", 9)}</text>
						<text color="#FFFFFF">{`[${bar((s.eu + 1) / 2, 18)}]`}</text>
						<text color="#FFFFFF"><b>{fmtPct(s.eu)}</b></text>
						<text color="#737373" attributes={TextAttributes.DIM}>
							<i>{s.eu > 0.15 ? "fire" : "yield"}</i>
						</text>
					</box>
				</box>
			</box>

			{/* Middle Column: Prototypes */}
			<box flexDirection="column" flexBasis="30%">
				<text color="#737373" attributes={TextAttributes.DIM}>{"nearest prototype"}</text>
				<For each={state.prototypes}>
					{(p) => (
						<box flexDirection="row" gap={1}>
							<text color="#FFFFFF">{padR(p.name, 16)}</text>
							<text color="#FFFFFF">{`[${bar(p.sim, 14)}]`}</text>
							<text color={p.name === state.closestPrototype ? "#FFFFFF" : "#737373"}>
								<b>{p.sim.toFixed(2)}</b>
							</text>
						</box>
					)}
				</For>
				<box flexDirection="row" gap={1} marginTop={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{"closest:"}</text>
					<box backgroundColor="#FFFFFF" paddingX={1}>
						<text color="#000000"><b>{state.closestPrototype}</b></text>
					</box>
				</box>
			</box>

			{/* Right Column: Perceptron Features */}
			<box flexDirection="column" flexBasis="40%">
				<text color="#737373" attributes={TextAttributes.DIM}>{"9 perceptron features"}</text>
				<For each={state.features}>
					{(f) => (
						<box flexDirection="row" gap={1}>
							<text color="#FFFFFF">{padR(f.k, 20)}</text>
							<text color="#FFFFFF">{`[${bar(Math.abs(f.v), 14)}]`}</text>
							<text color="#737373" attributes={TextAttributes.DIM}>{f.v.toFixed(2)}</text>
						</box>
					)}
				</For>
			</box>
		</box>
	);
}
