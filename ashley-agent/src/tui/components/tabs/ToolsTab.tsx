import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../../context";
import { padR, padL } from "../../utils";

export function ToolsTab() {
	const { state } = useTui();

	return (
		<box flexDirection="column">
			<text color="#737373" attributes={TextAttributes.DIM}>
				{`tool calls — turn ${state.turn}`}
			</text>
			
			<box flexDirection="row" gap={1}>
				<text color="#737373" attributes={TextAttributes.DIM}>{padR("time", 10)}</text>
				<text color="#737373" attributes={TextAttributes.DIM}>{padR("ok", 4)}</text>
				<text color="#737373" attributes={TextAttributes.DIM}>{padR("tool", 20)}</text>
				<text color="#737373" attributes={TextAttributes.DIM}>{padR("detail", 44)}</text>
				<text color="#737373" attributes={TextAttributes.DIM}>{padL("ms", 8)}</text>
			</box>

			<For each={state.toolLog}>
				{(t) => (
					<box flexDirection="row" gap={1}>
						<text color="#737373" attributes={TextAttributes.DIM}>{padR(t.t, 10)}</text>
						<text color="#FFFFFF"><strong>{padR(t.ok === true ? "✓" : t.ok === false ? "✗" : "·", 4)}</strong></text>
						<text color="#FFFFFF">{padR(t.tool, 20)}</text>
						<text color="#737373" attributes={TextAttributes.DIM}>{padR(t.note, 44)}</text>
						<Show when={t.ms !== undefined} fallback={<text color="#FFFFFF" attributes={TextAttributes.BLINK}>{padL("█", 8)}</text>}>
							<text color="#737373" attributes={TextAttributes.DIM}>{padL(`${t.ms}ms`, 8)}</text>
						</Show>
					</box>
				)}
			</For>

			<Show when={state.toolLog.length === 0}>
				<box marginTop={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>
						{"no tool calls this turn"}
					</text>
				</box>
			</Show>

			<box flexDirection="column" marginTop={1}>
				<text color="#737373" attributes={TextAttributes.DIM}>{"active tool context"}</text>
				<Show
					when={state.toolContext}
					fallback={<text color="#737373" attributes={TextAttributes.DIM}>{"core tools only"}</text>}
				>
					<box flexDirection="column">
						<text color="#FFFFFF">
							<strong>{state.toolContext?.source}</strong>
						</text>
						<text color="#737373" attributes={TextAttributes.DIM} wrap="wrap">
							{state.toolContext?.loaded.join(", ") || "no new tools loaded"}
						</text>
					</box>
				</Show>
			</box>
		</box>
	);
}
