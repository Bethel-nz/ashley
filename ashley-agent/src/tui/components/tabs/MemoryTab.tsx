import { For } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../../context";
import { bar } from "../../utils";

export function MemoryTab() {
	const { state } = useTui();

	return (
		<box flexDirection="row" gap={4}>
			{/* Left Column: Recall */}
			<box flexDirection="column" flexBasis="55%">
				<text color="#64748B" attributes={TextAttributes.DIM}>{"recall — top-K episodes (memvid)"}</text>
				<For each={state.recall}>
					{(r) => (
						<box flexDirection="column" marginBottom={1}>
							<box flexDirection="row" gap={1}>
								<text color="#64748B" attributes={TextAttributes.DIM}>{r.id}</text>
								<text color="#FFFFFF">{`[${bar(r.score, 12)}]`}</text>
								<text color="#FFFFFF"><b>{r.score.toFixed(2)}</b></text>
								<text color="#475569" attributes={TextAttributes.DIM}>{r.when}</text>
							</box>
							<text color="#64748B" attributes={TextAttributes.DIM} paddingLeft={2} wrap>
								{r.preview}
							</text>
						</box>
					)}
				</For>
			</box>

			{/* Right Column: Learned Patterns */}
			<box flexDirection="column" flexBasis="45%">
				<text color="#64748B" attributes={TextAttributes.DIM}>
					{"learned patterns (aurora) — decay 0.95 / 50 inactive turns"}
				</text>
				<For each={state.patterns}>
					{(p) => (
						<box flexDirection="column" marginBottom={1}>
							<box flexDirection="row" gap={1}>
								<text color="#FFFFFF">{`[${bar(p.weight, 12)}]`}</text>
								<text color="#FFFFFF"><b>{p.weight.toFixed(2)}</b></text>
								<text color="#475569" attributes={TextAttributes.DIM}>
									{`${p.decay} · ep=${p.episodes} · hits=${p.accessed}`}
								</text>
							</box>
							<text 
								color="#64748B" 
								attributes={p.decay === "pruning" ? TextAttributes.STRIKETHROUGH : TextAttributes.DIM} 
								paddingLeft={2} 
								wrap
							>
								{p.desc}
							</text>
						</box>
					)}
				</For>
			</box>
		</box>
	);
}
