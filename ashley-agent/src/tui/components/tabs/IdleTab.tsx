import { For, Show } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useTui } from "../../context";
import { fmtPct, padR } from "../../utils";
import { EmptyState, SectionTitle, UI } from "../ui";

export function IdleTab(props: { vertical?: boolean }) {
	const { state } = useTui();
	const dims = useTerminalDimensions();
	const i = state.idle;
	const compact = () => props.vertical || dims().width < 104;

	return (
		<box flexDirection={compact() ? "column" : "row"} gap={1}>
			{/* Left Column: Idle Engine */}
			<box flexDirection="column" flexGrow={compact() ? 0 : 1}>
				<SectionTitle title="idle engine" />
				<box flexDirection="row" gap={1}>
					<text fg={UI.muted}>{padR("status", 16)}</text>
					<text fg={i.enabled ? UI.good : UI.muted}>
						<strong>{i.enabled ? "armed" : "off"}</strong>
					</text>
				</box>
				<box flexDirection="row" gap={1}>
					<text fg={UI.muted}>{padR("next fire", 16)}</text>
					<text fg={UI.text}><strong>{i.nextFire}</strong></text>
				</box>
				<box flexDirection="row" gap={1}>
					<text fg={UI.muted}>{padR("cooldown", 16)}</text>
					<text fg={UI.text}><strong>{i.cooldown}</strong></text>
				</box>
				<box flexDirection="row" gap={1}>
					<text fg={UI.muted}>{padR("consec ignored", 16)}</text>
					<text fg={UI.text}><strong>{`${i.consecutiveIgnored} / ${i.maxUnresponded}`}</strong></text>
				</box>
				<box flexDirection="row" gap={1}>
					<text fg={UI.muted}>{padR("shadow mode", 16)}</text>
					<text fg={i.shadowMode ? UI.warn : UI.muted}><strong>{i.shadowMode ? "ON" : "off"}</strong></text>
				</box>

				<box flexDirection="column" marginTop={1}>
					<SectionTitle title="last evaluated" />
					<Show
						when={i.lastInitiative.text}
						fallback={
							<EmptyState>
								{"no idle initiative evaluated yet"}
							</EmptyState>
						}
					>
						<box backgroundColor={UI.panelRaised} paddingX={1} marginBottom={0}>
							<text fg={UI.text}><strong>{i.lastInitiative.kind}</strong></text>
						</box>
						<text fg={UI.muted}><em>{`"${i.lastInitiative.text}"`}</em></text>
						<box flexDirection="row" gap={1}>
							<text fg={UI.text}><strong>{`EU=${fmtPct(i.lastInitiative.eu)}`}</strong></text>
							<text fg={UI.text}>{"→"}</text>
							<text fg={UI.muted}>{i.lastInitiative.action}</text>
						</box>
					</Show>
				</box>
			</box>

			{/* Right Column: History */}
			<box flexDirection="column" flexGrow={compact() ? 0 : 1}>
				<SectionTitle title="history" meta="last 5 cycles" />
				<box flexDirection="row" gap={1}>
					<text fg={UI.muted}>{padR("time", 8)}</text>
					<text fg={UI.muted}>{padR("kind", compact() ? 10 : 14)}</text>
					<text fg={UI.muted}>{padR("eu", 8)}</text>
					<text fg={UI.muted}>{padR("fired", 7)}</text>
					<Show when={!compact()}>
						<text fg={UI.muted}>{padR("response", 12)}</text>
					</Show>
				</box>
				<Show when={i.history.length === 0}>
					<EmptyState>
						{"no idle cycles yet"}
					</EmptyState>
				</Show>
				<For each={i.history}>
					{(h) => (
						<box flexDirection="row" gap={1}>
							<text fg={UI.muted}>{padR(h.t, 8)}</text>
							<text fg={UI.text}>{padR(h.kind, compact() ? 10 : 14)}</text>
							<text fg={h.eu > 0 ? UI.good : UI.muted}><strong>{padR(fmtPct(h.eu), 8)}</strong></text>
							<text fg={h.fired ? UI.good : UI.muted}>{padR(h.fired ? "yes" : "no", 7)}</text>
							<Show when={!compact()}>
								<text fg={h.resp === "rejected" ? UI.bad : UI.muted}>{h.resp}</text>
							</Show>
						</box>
					)}
				</For>
				
				<box flexDirection="column" marginTop={1}>
					<SectionTitle title="bandit rewards" />
					<box flexDirection={props.vertical ? "column" : "row"} gap={props.vertical ? 0 : 1}>
						<text fg={UI.muted}>{"accepted"}</text><text fg={UI.good}>{"+1.0"}</text>
						<text fg={UI.muted}>{"neutral"}</text><text fg={UI.text}>{"+0.1"}</text>
						<text fg={UI.muted}>{"ignored"}</text><text fg={UI.warn}>{"-0.5"}</text>
						<text fg={UI.muted}>{"rejected"}</text><text fg={UI.bad}>{"-1.5"}</text>
					</box>
				</box>
			</box>
		</box>
	);
}
