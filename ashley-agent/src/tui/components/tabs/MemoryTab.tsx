import { For, Show } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useTui } from "../../context";
import { FrameProgress } from "../FrameProgress";
import { EmptyState, SectionTitle, UI } from "../ui";

export function MemoryTab() {
	const { state } = useTui();
	const dims = useTerminalDimensions();
	const compact = () => dims().width < 108;
	const barWidth = () => (compact() ? 10 : 12);

	return (
		<box flexDirection={compact() ? "column" : "row"} gap={compact() ? 1 : 4}>
			{/* Left Column: Recall */}
			<box flexDirection="column" flexGrow={compact() ? 0 : 1}>
				<SectionTitle title="recall" meta="top-K episodes (memvid)" />
				<Show when={state.recall.length === 0}>
					<EmptyState>
						{"no recall results this turn"}
					</EmptyState>
				</Show>
				<For each={state.recall}>
					{(r) => (
						<box flexDirection="column" marginBottom={1}>
							<box flexDirection="row" gap={1}>
								<text fg={UI.muted}>{r.id}</text>
								<FrameProgress value={r.score} width={barWidth()} />
								<text fg={UI.text}><strong>{r.score.toFixed(2)}</strong></text>
								<text fg={UI.muted}>{r.when}</text>
							</box>
							<text fg={UI.muted} paddingLeft={2}>
								{r.preview}
							</text>
						</box>
					)}
				</For>
			</box>

			{/* Right Column: Learned Patterns */}
			<box flexDirection="column" flexGrow={compact() ? 0 : 1}>
				<SectionTitle title="learned patterns" meta="aurora decay 0.95 / 50 idle turns" />
				<Show when={state.patterns.length === 0}>
					<EmptyState>
						{"no learned patterns loaded"}
					</EmptyState>
				</Show>
				<For each={state.patterns}>
					{(p) => (
						<box flexDirection="column" marginBottom={1}>
							<box flexDirection="row" gap={1}>
								<FrameProgress value={p.weight} width={barWidth()} />
								<text fg={UI.text}><strong>{p.weight.toFixed(2)}</strong></text>
								<text fg={UI.muted}>
									{`${p.decay} · ep=${p.episodes} · hits=${p.accessed}`}
								</text>
							</box>
							<text 
								fg={p.decay === "pruning" ? UI.faint : UI.muted} 
								paddingLeft={2} 
							>
								{p.decay === "pruning" ? `stale: ${p.desc}` : p.desc}
							</text>
						</box>
					)}
				</For>
			</box>
		</box>
	);
}
