import { For, Show } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useTui } from "../../context";
import { padR, padL } from "../../utils";
import { EmptyState, SectionTitle, StatusLight, UI } from "../ui";

export function ToolsTab(props: { vertical?: boolean }) {
	const { state } = useTui();
	const dims = useTerminalDimensions();
	const compact = () => props.vertical || dims().width < 94;
	const toolWidth = () => (props.vertical ? 18 : compact() ? 16 : 20);
	const noteWidth = () => (props.vertical ? 34 : compact() ? 26 : 44);

	return (
		<box flexDirection="column">
			<SectionTitle title="tool calls" meta={`turn ${state.turn}`} />
			
			<Show when={!props.vertical}>
				<box flexDirection="row" gap={1}>
					<text fg={UI.muted}>{padR("time", 10)}</text>
					<text fg={UI.muted}>{padR("ok", 4)}</text>
					<text fg={UI.muted}>{padR("tool", toolWidth())}</text>
					<text fg={UI.muted}>{padR("detail", noteWidth())}</text>
					<text fg={UI.muted}>{padL("ms", 8)}</text>
				</box>
			</Show>

			<For each={state.toolLog}>
				{(t) => (
					<Show
						when={props.vertical}
						fallback={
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
						}
					>
						<box flexDirection="column" paddingX={1} marginBottom={1} backgroundColor={UI.panelRaised}>
							<box flexDirection="row" gap={1}>
								<text fg={t.ok === false ? UI.bad : t.ok === true ? UI.good : UI.text}>
									<strong>{t.ok === true ? "ok" : t.ok === false ? "err" : ".."}</strong>
								</text>
								<text fg={UI.text}>{t.tool}</text>
								<box flexGrow={1} />
								<Show when={t.ms !== undefined} fallback={<StatusLight active />}>
									<text fg={UI.muted}>{`${t.ms}ms`}</text>
								</Show>
							</box>
							<text fg={UI.faint}>{t.t}</text>
							<text fg={UI.muted}>{t.note}</text>
						</box>
					</Show>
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
