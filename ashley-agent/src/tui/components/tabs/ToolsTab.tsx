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
				<text color="#737373" attributes={TextAttributes.DIM}>{padR("detail", 32)}</text>
				<text color="#737373" attributes={TextAttributes.DIM}>{padL("ms", 8)}</text>
			</box>

			<For each={state.toolLog}>
				{(t) => (
					<box flexDirection="row" gap={1}>
						<text color="#737373" attributes={TextAttributes.DIM}>{padR(t.t, 10)}</text>
						<text color="#FFFFFF"><b>{padR(t.ok === true ? "✓" : t.ok === false ? "✗" : "·", 4)}</b></text>
						<text color="#FFFFFF">{padR(t.tool, 20)}</text>
						<text color="#737373" attributes={TextAttributes.DIM}>{padR(t.note, 32)}</text>
						<Show when={t.ms !== undefined} fallback={<text color="#FFFFFF" attributes={TextAttributes.BLINK}>{padL("█", 8)}</text>}>
							<text color="#737373" attributes={TextAttributes.DIM}>{padL(`${t.ms}ms`, 8)}</text>
						</Show>
					</box>
				)}
			</For>

			<box flexDirection="column" marginTop={1}>
				<text color="#737373" attributes={TextAttributes.DIM}>{"tool manager — top recommendations for next call"}</text>
				<box flexDirection="row" gap={1}>
					<text color="#FFFFFF"><b>{"read_file"}</b></text>
					<text color="#737373" attributes={TextAttributes.DIM}>{"success 142/142 · last used 0.04s ago"}</text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#FFFFFF"><b>{"evaluate_own_response"}</b></text>
					<text color="#737373" attributes={TextAttributes.DIM}>{"required after plan_and_run"}</text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#FFFFFF"><b>{"run_extension"}</b></text>
					<text color="#737373" attributes={TextAttributes.DIM}>{"capability: csv_reader (n/a here)"}</text>
				</box>
			</box>
		</box>
	);
}
