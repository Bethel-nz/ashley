import { useKeyboard, useTerminalDimensions } from "@opentui/solid";
import { Show, createMemo } from "solid-js";
import { ChatPanel } from "./components/ChatPanel";
import { InputPanel } from "./components/InputPanel";
import { Inspector, TABS } from "./components/Inspector";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { HelpDialog } from "./components/HelpDialog";
import { RendererLiveBadge } from "./components/RendererLiveBadge";
import { StartupHydration } from "./components/StartupHydration";
import { KeyHint, StatPill, StatusLight, UI } from "./components/ui";
import { useTui } from "./context";
import { fmtPct, truncate } from "./utils";

export function App() {
	const { state, actions, startSession } = useTui();
	const dims = useTerminalDimensions();
	const compact = createMemo(() => dims().width < 96);
	const narrow = createMemo(() => dims().width < 72);
	const wideLayout = createMemo(() => dims().width >= 112);
	const inspectorWidth = createMemo(() => {
		const width = dims().width;
		const minChatWidth = 68;
		const availableForInspector = Math.max(40, width - minChatWidth - 1);
		return Math.max(40, Math.min(78, availableForInspector, Math.floor(width * 0.36)));
	});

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
	const hydrationStatus = () => {
		if (state.hydration.status === "ready") return "";
		if (state.hydration.status === "error") return `db ${state.hydration.note}`;
		return `db ${state.hydration.status}`;
	};
	const cyclePanel = (delta: number) => {
		const index = TABS.findIndex((tab) => tab.id === state.inspectorTab);
		const next = TABS[(Math.max(0, index) + delta + TABS.length) % TABS.length];
		if (next) actions.setInspectorTab(next.id as typeof state.inspectorTab);
	};

	useKeyboard((key) => {
		if (key.ctrl && key.name.toLowerCase() === "h") {
			key.preventDefault();
			actions.toggleHelp();
			return;
		}

		if (!key.ctrl && !state.pendingApproval && state.input.length === 0) {
			if (state.helpVisible) return;
			if (key.name === "right") {
				key.preventDefault();
				cyclePanel(1);
				return;
			}
			if (key.name === "left") {
				key.preventDefault();
				cyclePanel(-1);
				return;
			}
		}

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
					<Show when={!compact()}>
						<RendererLiveBadge />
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

			<StartupHydration />

			<Show
				when={wideLayout()}
				fallback={
					<box
						flexDirection="column"
						width="100%"
						flexBasis={0}
						flexGrow={1}
						minHeight={0}
					>
						<Show
							when={state.inspectorVisible}
							fallback={
								<box flexDirection="column" width="100%" flexBasis={0} flexGrow={1} minHeight={0}>
									<ChatPanel />
									<InputPanel />
								</box>
							}
						>
							<box
								flexDirection="column"
								width="100%"
								flexBasis={0}
								flexGrow={1}
								minHeight={0}
							>
								<box flexDirection="column" width="100%" flexBasis={0} flexGrow={6} minHeight={0}>
									<ChatPanel />
									<InputPanel />
								</box>
								<box
									flexDirection="column"
									width="100%"
									flexBasis={0}
									flexGrow={4}
									minHeight={0}
									border
									borderColor={UI.borderSoft}
								>
									<Inspector />
								</box>
							</box>
						</Show>
					</box>
				}
			>
				<box
					flexDirection="row"
					width="100%"
					flexBasis={0}
					flexGrow={1}
					minHeight={0}
				>
					<box flexDirection="column" flexBasis={0} flexGrow={1} minWidth={0} minHeight={0}>
						<ChatPanel />
						<InputPanel />
					</box>
					<Show when={state.inspectorVisible}>
						<box width={1} flexShrink={0} backgroundColor={UI.borderSoft} />
						<box
							flexDirection="column"
							width={inspectorWidth()}
							flexShrink={0}
							minHeight={0}
							border
							borderColor={UI.borderSoft}
							backgroundColor={UI.bg}
						>
							<box
								flexDirection="row"
								height={2}
								alignItems="center"
								paddingX={1}
								backgroundColor={UI.panel}
							>
								<text fg={UI.text}>
									<strong>{"inspector"}</strong>
								</text>
								<text fg={UI.faint}>{` ${state.inspectorTab}`}</text>
								<box flexGrow={1} />
								<box paddingX={1} onMouseDown={() => actions.setInspectorVisible(false)}>
									<text fg={UI.muted}>
										<strong>{"^b close"}</strong>
									</text>
								</box>
							</box>
							<Inspector layout="drawer" />
						</box>
					</Show>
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
					<KeyHint combo="^h" label="help" />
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
					<Show when={!narrow() && state.inspectorVisible && state.inspectorTab === "plan"}>
						<KeyHint combo="↑↓" label="step" />
						<KeyHint combo="[]" label="run" />
					</Show>
					<Show when={!narrow() && state.inspectorVisible}>
						<KeyHint combo="←→" label="panel" />
					</Show>
				</box>
				<box flexGrow={1} />
				<box flexDirection="row" gap={narrow() ? 1 : 2}>
					<Show when={hydrationStatus()}>
						<text fg={state.hydration.status === "error" ? UI.warn : UI.muted}>
							{truncate(hydrationStatus(), narrow() ? 14 : 24)}
						</text>
					</Show>
					<Show when={!narrow()}>
						<text fg={UI.muted}>{`idle ${state.idle.nextFire}`}</text>
					</Show>
					<text fg={UI.muted}>{truncate(planProgress(), narrow() ? 14 : 22)}</text>
					<StatusLight active={state.isGenerating} />
				</box>
			</box>

			<ApprovalDialog />
			<HelpDialog />
		</box>
	);
}
