import { For, Show } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useTui } from "../../context";
import { FrameProgress } from "../FrameProgress";
import { EmptyState, SectionTitle, UI } from "../ui";

function FreshnessBadge(props: { label: string; tone?: "good" | "warn" | "bad" | "muted" }) {
	const color = () => {
		if (props.tone === "good") return UI.good;
		if (props.tone === "warn") return UI.warn;
		if (props.tone === "bad") return UI.bad;
		return UI.muted;
	};
	return (
		<box flexDirection="row" gap={1} paddingX={1} border borderColor={UI.borderSoft}>
			<text fg={color()}>{props.tone === "bad" ? "!" : props.tone === "good" ? "●" : "○"}</text>
			<text fg={UI.muted}>{props.label}</text>
		</box>
	);
}

export function MemoryTab(props: { vertical?: boolean }) {
	const { state } = useTui();
	const dims = useTerminalDimensions();
	const compact = () => props.vertical || dims().width < 108;
	const barWidth = () => (props.vertical ? 8 : compact() ? 10 : 12);
	const recallFreshness = () => {
		if (state.recall.length > 0) return { label: "this turn", tone: "good" as const };
		if (state.isGenerating) return { label: "listening", tone: "warn" as const };
		return { label: "empty", tone: "muted" as const };
	};
	const patternFreshness = () => {
		const status = state.hydration.steps.telemetry;
		if (status === "running" || status === "pending") return { label: "loading", tone: "warn" as const };
		if (status === "error") return { label: "stale", tone: "bad" as const };
		if (state.patterns.length > 0) return { label: "core live", tone: "good" as const };
		return { label: "empty", tone: "muted" as const };
	};

	return (
		<box flexDirection={compact() ? "column" : "row"} gap={1}>
			{/* Left Column: Recall */}
			<box flexDirection="column" flexGrow={compact() ? 0 : 1}>
				<SectionTitle
					title="recall"
					meta="top-K episodes"
					right={<FreshnessBadge {...recallFreshness()} />}
				/>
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
				<SectionTitle
					title="learned patterns"
					meta="aurora"
					right={<FreshnessBadge {...patternFreshness()} />}
				/>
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
