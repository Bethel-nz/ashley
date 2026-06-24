import { For, Show } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useTui } from "../../context";
import { padR, padL } from "../../utils";
import { FrameProgress } from "../FrameProgress";
import { EmptyState, SectionTitle, UI } from "../ui";

export function PromptTab(props: { vertical?: boolean }) {
	const { state } = useTui();
	const dims = useTerminalDimensions();
	const p = state.prompt;
	const compact = () => props.vertical || dims().width < 92;
	const nameWidth = () => (props.vertical ? 22 : compact() ? 18 : 28);
	const totalBarWidth = () => (props.vertical ? 14 : compact() ? 18 : 30);

	return (
		<box flexDirection="column">
			<SectionTitle
				title="system prompt"
				meta={`assembled this turn (${p.total} / ${p.budget} tokens)`}
			/>

			<Show when={p.layers.length === 0}>
				<EmptyState>
					{"no prompt layer telemetry yet"}
				</EmptyState>
			</Show>

			<For each={p.layers}>
				{(l) => (
					<Show
						when={props.vertical}
						fallback={
							<box flexDirection="row" gap={1}>
								<text fg={l.on ? UI.good : UI.faint}>{l.on ? "[x]" : "[ ]"}</text>
								<text fg={l.on ? UI.text : UI.muted}>
									<strong>{padR(l.name, nameWidth())}</strong>
								</text>
								<text fg={UI.muted}>{padL(l.tokens.toString(), 6)} tok</text>
								<Show when={!compact()}>
									<text fg={UI.muted}>{l.note}</text>
								</Show>
							</box>
						}
					>
						<box flexDirection="column" marginBottom={1}>
							<box flexDirection="row" gap={1}>
								<text fg={l.on ? UI.good : UI.faint}>{l.on ? "[x]" : "[ ]"}</text>
								<text fg={l.on ? UI.text : UI.muted}>
									<strong>{l.name}</strong>
								</text>
								<box flexGrow={1} />
								<text fg={UI.muted}>{`${l.tokens} tok`}</text>
							</box>
							<text fg={UI.faint}>{l.note}</text>
						</box>
					</Show>
				)}
			</For>

			<box flexDirection="row" gap={1} marginTop={1}>
				<text fg={UI.muted}>{padR("total", compact() ? 8 : 14)}</text>
				<FrameProgress value={p.budget > 0 ? p.total / p.budget : 0} width={totalBarWidth()} />
				<text fg={UI.text}><strong>{p.total}</strong></text>
				<text fg={UI.muted}>{` / ${p.budget}`}</text>
			</box>

			<box flexDirection="column" marginTop={1}>
				<text fg={UI.muted}>
					{"layer order: base → time → who → how → past. profile is never query-gated."}
				</text>
			</box>
		</box>
	);
}
