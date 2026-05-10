import { For } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../../context";
import { bar, padR, padL } from "../../utils";

export function PromptTab() {
	const { state } = useTui();
	const p = state.prompt;

	return (
		<box flexDirection="column">
			<text color="#737373" attributes={TextAttributes.DIM}>
				{`system prompt — assembled this turn (${p.total} / ${p.budget} tokens)`}
			</text>

			<For each={p.layers}>
				{(l) => (
					<box flexDirection="row" gap={1}>
						<text color={l.on ? "#FFFFFF" : "#737373"}>{l.on ? "[█]" : "[ ]"}</text>
						<text color={l.on ? "#FFFFFF" : "#737373"}>
							<b>{padR(l.name, 28)}</b>
						</text>
						<text color="#737373" attributes={TextAttributes.DIM}>{padL(l.tokens.toString(), 6)} tok</text>
						<text color="#737373" attributes={TextAttributes.DIM}>{l.note}</text>
					</box>
				)}
			</For>

			<box flexDirection="row" gap={1} marginTop={1}>
				<text color="#737373" attributes={TextAttributes.DIM}>{padR("total", 14)}</text>
				<text color="#FFFFFF">{`[${bar(p.total / p.budget, 30)}]`}</text>
				<text color="#FFFFFF"><b>{p.total}</b></text>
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
