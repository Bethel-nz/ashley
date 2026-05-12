import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../../context";
import { FrameProgress } from "../FrameProgress";

export function MemoryTab() {
	const { state } = useTui();

	return (
		<box flexDirection="row" gap={4}>
			{/* Left Column: Recall */}
			<box flexDirection="column" flexBasis="55%">
				<text color="#737373" attributes={TextAttributes.DIM}>{"recall — top-K episodes (memvid)"}</text>
				<Show when={state.recall.length === 0}>
					<text color="#737373" attributes={TextAttributes.DIM}>
						{"no recall results this turn"}
					</text>
				</Show>
				<For each={state.recall}>
					{(r) => (
						<box flexDirection="column" marginBottom={1}>
							<box flexDirection="row" gap={1}>
								<text color="#737373" attributes={TextAttributes.DIM}>{r.id}</text>
								<FrameProgress value={r.score} width={12} />
								<text color="#FFFFFF"><strong>{r.score.toFixed(2)}</strong></text>
								<text color="#737373" attributes={TextAttributes.DIM}>{r.when}</text>
							</box>
							<text color="#737373" attributes={TextAttributes.DIM} paddingLeft={2} wrap="wrap">
								{r.preview}
							</text>
						</box>
					)}
				</For>
			</box>

			{/* Right Column: Learned Patterns */}
			<box flexDirection="column" flexBasis="45%">
				<text color="#737373" attributes={TextAttributes.DIM}>
					{"learned patterns (aurora) — decay 0.95 / 50 inactive turns"}
				</text>
				<Show when={state.patterns.length === 0}>
					<text color="#737373" attributes={TextAttributes.DIM}>
						{"no learned patterns loaded"}
					</text>
				</Show>
				<For each={state.patterns}>
					{(p) => (
						<box flexDirection="column" marginBottom={1}>
							<box flexDirection="row" gap={1}>
								<FrameProgress value={p.weight} width={12} />
								<text color="#FFFFFF"><strong>{p.weight.toFixed(2)}</strong></text>
								<text color="#737373" attributes={TextAttributes.DIM}>
									{`${p.decay} · ep=${p.episodes} · hits=${p.accessed}`}
								</text>
							</box>
							<text 
								color="#737373" 
								attributes={p.decay === "pruning" ? TextAttributes.STRIKETHROUGH : TextAttributes.DIM} 
								paddingLeft={2} 
								wrap="wrap"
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
