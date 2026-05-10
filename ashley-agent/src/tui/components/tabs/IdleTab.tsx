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
				<text color="#64748B" attributes={TextAttributes.DIM}>{"idle engine"}</text>
				<box flexDirection="row" gap={1}>
					<text color="#64748B" attributes={TextAttributes.DIM}>{padR("next fire", 16)}</text>
					<text color="#FFFFFF"><b>{i.nextFire}</b></text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#64748B" attributes={TextAttributes.DIM}>{padR("cooldown", 16)}</text>
					<text color="#FFFFFF"><b>{i.cooldown}</b></text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#64748B" attributes={TextAttributes.DIM}>{padR("consec ignored", 16)}</text>
					<text color="#FFFFFF"><b>{`${i.consecutiveIgnored} / 3`}</b></text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#64748B" attributes={TextAttributes.DIM}>{padR("shadow mode", 16)}</text>
					<text color="#FFFFFF"><b>{i.shadowMode ? "ON" : "off"}</b></text>
				</box>

				<box flexDirection="column" marginTop={1}>
					<text color="#64748B" attributes={TextAttributes.DIM}>{"last evaluated"}</text>
					<box backgroundColor="#FFFFFF" paddingX={1} marginBottom={0}>
						<text color="#000000"><b>{i.lastInitiative.kind}</b></text>
					</box>
					<text color="#64748B" attributes={TextAttributes.DIM} italic>{`"${i.lastInitiative.text}"`}</text>
					<box flexDirection="row" gap={1}>
						<text color="#FFFFFF"><b>{`EU=${fmtPct(i.lastInitiative.eu)}`}</b></text>
						<text color="#64748B">{"→"}</text>
						<text color="#64748B" attributes={TextAttributes.DIM}>{i.lastInitiative.action}</text>
					</box>
				</box>
			</box>

			{/* Right Column: History */}
			<box flexDirection="column" flexBasis="60%">
				<text color="#64748B" attributes={TextAttributes.DIM}>{"history — last 5 cycles"}</text>
				<box flexDirection="row" gap={1}>
					<text color="#64748B" attributes={TextAttributes.DIM}>{padR("time", 8)}</text>
					<text color="#64748B" attributes={TextAttributes.DIM}>{padR("kind", 14)}</text>
					<text color="#64748B" attributes={TextAttributes.DIM}>{padR("eu", 8)}</text>
					<text color="#64748B" attributes={TextAttributes.DIM}>{padR("fired", 7)}</text>
					<text color="#64748B" attributes={TextAttributes.DIM}>{padR("response", 12)}</text>
				</box>
				<For each={i.history}>
					{(h) => (
						<box flexDirection="row" gap={1}>
							<text color="#64748B" attributes={TextAttributes.DIM}>{padR(h.t, 8)}</text>
							<text color="#FFFFFF">{padR(h.kind, 14)}</text>
							<text color={h.eu > 0 ? "#FFFFFF" : "#64748B"}><b>{padR(fmtPct(h.eu), 8)}</b></text>
							<text color="#FFFFFF">{padR(h.fired ? "yes" : "no", 7)}</text>
							<text color={h.resp === "rejected" ? "#FFFFFF" : "#475569"} attributes={h.resp === "rejected" ? undefined : TextAttributes.DIM}>
								{h.resp}
							</text>
						</box>
					)}
				</For>
				
				<box flexDirection="column" marginTop={1}>
					<text color="#64748B" attributes={TextAttributes.DIM}>{"bandit reward table"}</text>
					<box flexDirection="row" gap={1}>
						<text color="#64748B" attributes={TextAttributes.DIM}>{"accepted"}</text> <text color="#FFFFFF">{"+1.0"}</text>
						<text color="#64748B" attributes={TextAttributes.DIM}>{"neutral"}</text> <text color="#FFFFFF">{"+0.1"}</text>
						<text color="#64748B" attributes={TextAttributes.DIM}>{"ignored"}</text> <text color="#FFFFFF">{"-0.5"}</text>
						<text color="#64748B" attributes={TextAttributes.DIM}>{"rejected"}</text> <text color="#FFFFFF">{"-1.5"}</text>
					</box>
				</box>
			</box>
		</box>
	);
}
