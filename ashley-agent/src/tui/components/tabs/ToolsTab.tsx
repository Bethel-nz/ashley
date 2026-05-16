import { For, Show } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useTui } from "../../context";
import { padR, padL } from "../../utils";
import { EmptyState, SectionTitle, StatusLight, UI } from "../ui";

export function ToolsTab() {
	const { state } = useTui();
	const dims = useTerminalDimensions();
	const compact = () => dims().width < 94;
	const toolWidth = () => (compact() ? 16 : 20);
	const noteWidth = () => (compact() ? 26 : 44);

	return (
		<box flexDirection="column">
			<SectionTitle title="tool calls" meta={`turn ${state.turn}`} />
			
			<box flexDirection="row" gap={1}>
				<text fg={UI.muted}>{padR("time", 10)}</text>
				<text fg={UI.muted}>{padR("ok", 4)}</text>
				<text fg={UI.muted}>{padR("tool", toolWidth())}</text>
				<text fg={UI.muted}>{padR("detail", noteWidth())}</text>
				<text fg={UI.muted}>{padL("ms", 8)}</text>
			</box>

			<For each={state.toolLog}>
				{(t) => (
					<box flexDirection="row" gap={1}>
						<text fg={UI.muted}>{padR(t.t, 10)}</text>
						<text fg={t.ok === false ? UI.bad : t.ok === true ? UI.good : UI.text}>
							<strong>{padR(t.ok === true ? "ok" : t.ok === false ? "err" : "..", 4)}</strong>
						</text>
						<text fg={UI.text}>{padR(t.tool, toolWidth())}</text>
						<text fg={UI.muted}>{padR(t.note, noteWidth())}</text>
						<Show when={t.ms !== undefined} fallback={<box width={8}><StatusLight active /></box>}>
							<text fg={UI.muted}>{padL(`${t.ms}ms`, 8)}</text>
						</Show>
					</box>
				)}
			</For>

			<Show when={state.toolLog.length === 0}>
				<box marginTop={1}>
					<EmptyState>
						{"no tool calls this turn"}
					</EmptyState>
				</box>
			</Show>

			<box flexDirection="column" marginTop={1}>
				<SectionTitle title="active tool context" />
				<Show
					when={state.toolContext}
					fallback={<EmptyState>{"core tools only"}</EmptyState>}
				>
					<box flexDirection="column">
						<text fg={UI.text}>
							<strong>{state.toolContext?.source}</strong>
						</text>
						<text fg={UI.muted}>
							{state.toolContext?.loaded.join(", ") || "no new tools loaded"}
						</text>
					</box>
				</Show>
			</box>
		</box>
	);
}
