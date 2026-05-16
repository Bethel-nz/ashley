import { useKeyboard, useTerminalDimensions } from "@opentui/solid";
import { Show, createMemo } from "solid-js";
import { ChatPanel } from "./components/ChatPanel";
import { InputPanel } from "./components/InputPanel";
import { Inspector, TABS } from "./components/Inspector";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { KeyHint, StatPill, StatusLight, UI } from "./components/ui";
import { useTui } from "./context";
import { fmtPct, truncate } from "./utils";

export function App() {
	const { state, actions, startSession } = useTui();
	const dims = useTerminalDimensions();
	const compact = createMemo(() => dims().width < 96);
	const narrow = createMemo(() => dims().width < 72);

	const model = () => {
		const raw = state.model || "openai/gpt-oss-120b";
		return truncate(raw.replace(/^openai\//, "").replace(/^meta-llama\//, ""), compact() ? 18 : 28);
	};

	const turn = () => state.messages.filter((msg) => msg.role === "user").length;
	const planProgress = () => {
		const steps = state.currentPlan.steps;
		if (steps.length === 0) return "plan: none";
		const done = steps.filter((step) => ["done", "skipped"].includes(step.status)).length;
		return `plan: ${done}/${steps.length}`;
	};

	useKeyboard((key) => {
		if (key.ctrl) {
			const char = key.name.toLowerCase();
			
			// Toggle Inspector with Ctrl+B
			if (char === "b") {
				key.preventDefault();
				actions.toggleInspector();
				return;
			}

			if (char === "g") {
				key.preventDefault();
				void startSession?.();
				return;
			}

			// Switch Tabs with Ctrl+<Letter>
			const tab = TABS.find((t) => t.key === char);
			if (tab) {
				key.preventDefault();
				actions.setInspectorTab(tab.id as any);
				return;
			}
			
			// Reset with Ctrl+N
			if (char === "n") {
				key.preventDefault();
				actions.reset();
				return;
			}
		}
	});

	return (
		<box
			flexDirection="column"
			width="100%"
			height="100%"
			backgroundColor={UI.bg}
			position="relative"
		>
			{/* Top status. Keep borders off height-1 rows; OpenTUI counts borders as real cells. */}
			<box 
				flexDirection="row" 
				paddingX={2}
				backgroundColor={UI.bg}
				height={2}
				alignItems="center"
			>
				<box flexDirection="row" gap={1}>
					<StatusLight active={state.isGenerating} />
					<text fg={UI.text}><strong>{"ASHLEY"}</strong></text>
					<text fg={UI.faint}>{"|"}</text>
					<text fg={UI.text}>{`turn ${turn()}`}</text>
					<Show when={!narrow()}>
						<text fg={UI.faint}>{"|"}</text>
						<text fg={UI.muted}>{model()}</text>
					</Show>
				</box>
				<box flexGrow={1} />
				<box flexDirection="row" gap={1}>
					<StatPill label="EU" value={fmtPct(state.metrics.eu)} tone={state.metrics.eu > 0.15 ? "good" : "normal"} />
					<Show when={!compact()}>
						<StatPill label="val" value={fmtPct(state.metrics.valence)} />
						<StatPill label="aro" value={fmtPct(state.metrics.arousal)} />
					</Show>
					<StatPill label="C" value={state.metrics.cInt.toFixed(2)} />
				</box>
			</box>

			{/* REPL — 7/10 of remaining rows when inspector visible, all of it otherwise.
			    minHeight=0 is critical: without it, the column tries to grow to fit
			    all chat history and steals rows from the inspector + keybar. */}
			<box
				flexDirection="column"
				width="100%"
				flexBasis={0}
				flexGrow={state.inspectorVisible ? 7 : 1}
				minHeight={0}
			>
				<ChatPanel />
				<InputPanel />
			</box>

			{/* Inspector — 3/10 of remaining rows. minHeight=0 lets the inner
			    scrollbox actually scroll instead of inflating its parent. */}
			<Show when={state.inspectorVisible}>
				<box flexDirection="column" flexBasis={0} flexGrow={3} minHeight={0}>
					<Inspector />
				</box>
			</Show>

			{/* Bottom keybar */}
			<box 
				flexDirection="row" 
				paddingX={2} 
				backgroundColor={UI.bg}
				height={2}
				alignItems="center"
			>
				<box flexDirection="row" gap={narrow() ? 1 : 2}>
					<KeyHint combo="^b" label={state.inspectorVisible ? "hide" : "show"} />
					<Show
						when={!compact()}
						fallback={<KeyHint combo={`^${TABS.find((t) => t.id === state.inspectorTab)?.key ?? "s"}`} label={state.inspectorTab} />}
					>
						{TABS.map((t) => (
							<KeyHint combo={`^${t.key}`} label={t.label} />
						))}
					</Show>
					<Show when={!narrow()}>
						<KeyHint combo="^g" label="greet" />
					</Show>
				</box>
				<box flexGrow={1} />
				<box flexDirection="row" gap={narrow() ? 1 : 2}>
					<Show when={!narrow()}>
						<text fg={UI.muted}>{`idle ${state.idle.nextFire}`}</text>
					</Show>
					<text fg={UI.muted}>{truncate(planProgress(), narrow() ? 14 : 22)}</text>
					<StatusLight active={state.isGenerating} />
				</box>
			</box>

			<ApprovalDialog />
		</box>
	);
}
