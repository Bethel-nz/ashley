import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../../context";
import { fmtPct, padR } from "../../utils";

export function IdleTab() {
	const { state } = useTui();
	const i = state.idle;

	return (
		<box flexDirection="row" gap={4}>
			{/* Left Column: Idle Engine */}
			<box flexDirection="column" flexBasis="40%">
				<text color="#737373" attributes={TextAttributes.DIM}>{"idle engine"}</text>
				<box flexDirection="row" gap={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("next fire", 16)}</text>
					<text color="#FFFFFF"><strong>{i.nextFire}</strong></text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("cooldown", 16)}</text>
					<text color="#FFFFFF"><strong>{i.cooldown}</strong></text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("consec ignored", 16)}</text>
					<text color="#FFFFFF"><strong>{`${i.consecutiveIgnored} / 3`}</strong></text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("shadow mode", 16)}</text>
					<text color="#FFFFFF"><strong>{i.shadowMode ? "ON" : "off"}</strong></text>
				</box>

				<box flexDirection="column" marginTop={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{"last evaluated"}</text>
					<Show
						when={i.lastInitiative.text}
						fallback={
							<text color="#737373" attributes={TextAttributes.DIM}>
								{"no idle initiative evaluated yet"}
							</text>
						}
					>
						<box backgroundColor="#1F1F1F" paddingX={1} marginBottom={0}>
							<text color="#FFFFFF"><strong>{i.lastInitiative.kind}</strong></text>
						</box>
						<text color="#737373" attributes={TextAttributes.DIM}><em>{`"${i.lastInitiative.text}"`}</em></text>
						<box flexDirection="row" gap={1}>
							<text color="#FFFFFF"><strong>{`EU=${fmtPct(i.lastInitiative.eu)}`}</strong></text>
							<text color="#FFFFFF">{"→"}</text>
							<text color="#737373" attributes={TextAttributes.DIM}>{i.lastInitiative.action}</text>
						</box>
					</Show>
				</box>
			</box>

			{/* Right Column: History */}
			<box flexDirection="column" flexBasis="60%">
				<text color="#737373" attributes={TextAttributes.DIM}>{"history — last 5 cycles"}</text>
				<box flexDirection="row" gap={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("time", 8)}</text>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("kind", 14)}</text>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("eu", 8)}</text>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("fired", 7)}</text>
					<text color="#737373" attributes={TextAttributes.DIM}>{padR("response", 12)}</text>
				</box>
				<Show when={i.history.length === 0}>
					<text color="#737373" attributes={TextAttributes.DIM}>
						{"no idle cycles yet"}
					</text>
				</Show>
				<For each={i.history}>
					{(h) => (
						<box flexDirection="row" gap={1}>
							<text color="#737373" attributes={TextAttributes.DIM}>{padR(h.t, 8)}</text>
							<text color="#FFFFFF">{padR(h.kind, 14)}</text>
							<text color={h.eu > 0 ? "#FFFFFF" : "#737373"}><strong>{padR(fmtPct(h.eu), 8)}</strong></text>
							<text color="#FFFFFF">{padR(h.fired ? "yes" : "no", 7)}</text>
							<text color={h.resp === "rejected" ? "#FFFFFF" : "#737373"} attributes={h.resp === "rejected" ? undefined : TextAttributes.DIM}>
								{h.resp}
							</text>
						</box>
					)}
				</For>
				
				<box flexDirection="column" marginTop={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>{"bandit reward table"}</text>
					<box flexDirection="row" gap={1}>
						<text color="#737373" attributes={TextAttributes.DIM}>{"accepted"}</text><text color="#FFFFFF">{"+1.0"}</text>
						<text color="#737373" attributes={TextAttributes.DIM}>{"neutral"}</text><text color="#FFFFFF">{"+0.1"}</text>
						<text color="#737373" attributes={TextAttributes.DIM}>{"ignored"}</text><text color="#FFFFFF">{"-0.5"}</text>
						<text color="#737373" attributes={TextAttributes.DIM}>{"rejected"}</text><text color="#FFFFFF">{"-1.5"}</text>
					</box>
				</box>
			</box>
		</box>
	);
}
