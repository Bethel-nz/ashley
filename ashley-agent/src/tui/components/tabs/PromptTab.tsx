import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../../context";
import { padR, padL } from "../../utils";
import { FrameProgress } from "../FrameProgress";

export function PromptTab() {
	const { state } = useTui();
	const p = state.prompt;

	return (
		<box flexDirection="column">
			<text color="#737373" attributes={TextAttributes.DIM}>
				{`system prompt — assembled this turn (${p.total} / ${p.budget} tokens)`}
			</text>

			<Show when={p.layers.length === 0}>
				<text color="#737373" attributes={TextAttributes.DIM}>
					{"no prompt layer telemetry yet"}
				</text>
			</Show>

			<For each={p.layers}>
				{(l) => (
					<box flexDirection="row" gap={1}>
						<text color={l.on ? "#FFFFFF" : "#737373"}>{l.on ? "[█]" : "[ ]"}</text>
						<text color={l.on ? "#FFFFFF" : "#737373"}>
							<strong>{padR(l.name, 28)}</strong>
						</text>
						<text color="#737373" attributes={TextAttributes.DIM}>{padL(l.tokens.toString(), 6)} tok</text>
						<text color="#737373" attributes={TextAttributes.DIM}>{l.note}</text>
					</box>
				)}
			</For>

			<box flexDirection="row" gap={1} marginTop={1}>
				<text color="#737373" attributes={TextAttributes.DIM}>{padR("total", 14)}</text>
				<FrameProgress value={p.budget > 0 ? p.total / p.budget : 0} width={30} />
				<text color="#FFFFFF"><strong>{p.total}</strong></text>
				<text color="#737373" attributes={TextAttributes.DIM}>{` / ${p.budget}`}</text>
			</box>

			<box flexDirection="column" marginTop={1}>
				<text color="#737373" attributes={TextAttributes.DIM}>
					{"layer order: base → time → who → how → past. profile is never query-gated."}
				</text>
			</box>
		</box>
	);
}
