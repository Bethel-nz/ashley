import { useKeyboard } from "@opentui/solid";
import { Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { ChatPanel } from "./components/ChatPanel";
import { InputPanel } from "./components/InputPanel";
import { Inspector, TABS } from "./components/Inspector";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { useTui } from "./context";
import { fmtPct } from "./utils";

export function App() {
	const { state, actions, startSession } = useTui();

	const model = () => {
		const raw = state.model || "openai/gpt-oss-120b";
		return raw.replace(/^openai\//, "").replace(/^meta-llama\//, "");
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
			backgroundColor="#000000"
			position="relative"
		>
			{/* Top status. Keep borders off height-1 rows; OpenTUI counts borders as real cells. */}
			<box 
				flexDirection="row" 
				justifyContent="spaceBetween" 
				paddingX={2}
				backgroundColor="#000000"
				height={2}
				alignItems="center"
			>
				<box flexDirection="row" gap={1}>
					<text color="#FFFFFF"><strong>{"ASHLEY"}</strong></text>
					<text color="#737373">{"|"}</text>
					<text color="#FFFFFF">{`turn ${turn()}`}</text>
					<text color="#737373">{"|"}</text>
					<text color="#737373">{model()}</text>
				</box>
				<box flexDirection="row" gap={1}>
					<box flexDirection="row">
						<text color="#737373" attributes={TextAttributes.DIM}>{"EU="}</text>
						<text color="#FFFFFF">{fmtPct(state.metrics.eu)}</text>
					</box>
					<box flexDirection="row">
						<text color="#737373" attributes={TextAttributes.DIM}>{"val="}</text>
						<text color="#FFFFFF">{fmtPct(state.metrics.valence)}</text>
					</box>
					<box flexDirection="row">
						<text color="#737373" attributes={TextAttributes.DIM}>{"aro="}</text>
						<text color="#FFFFFF">{fmtPct(state.metrics.arousal)}</text>
					</box>
					<box flexDirection="row">
						<text color="#737373" attributes={TextAttributes.DIM}>{"C_int="}</text>
						<text color="#FFFFFF">{state.metrics.cInt.toFixed(2)}</text>
					</box>
				</box>
			</box>

			{/* REPL — 7/10 of remaining rows when inspector visible, all of it otherwise.
			    minHeight=0 is critical: without it, the column tries to grow to fit
			    all chat history and steals rows from the inspector + keybar. */}
			<box
				flexDirection="column"
				width="100%"
				flexBasis="0"
				flexGrow={state.inspectorVisible ? 7 : 1}
				minHeight={0}
				borderBottom={state.inspectorVisible ? true : undefined}
				borderColor="#737373"
			>
				<ChatPanel />
				<InputPanel />
			</box>

			{/* Inspector — 3/10 of remaining rows. minHeight=0 lets the inner
			    scrollbox actually scroll instead of inflating its parent. */}
			<Show when={state.inspectorVisible}>
				<box flexDirection="column" flexBasis="0" flexGrow={3} minHeight={0}>
					<Inspector />
				</box>
			</Show>

			{/* Bottom keybar */}
			<box 
				flexDirection="row" 
				justifyContent="spaceBetween" 
				paddingX={2} 
				backgroundColor="#000000"
				height={2}
				alignItems="center"
				borderTop
				borderColor="#202020"
			>
				<box flexDirection="row" gap={2}>
					<box flexDirection="row" gap={1}>
						<text color="#737373" attributes={TextAttributes.DIM}>{"^b"}</text>
						<text color="#FFFFFF">{state.inspectorVisible ? "hide" : "show"}</text>
					</box>
					{TABS.map(t => (
						<box flexDirection="row" gap={1}>
							<text color="#737373" attributes={TextAttributes.DIM}>{`^${t.key}`}</text>
							<text color="#FFFFFF">{t.label}</text>
						</box>
					))}
					<box flexDirection="row" gap={1}>
						<text color="#737373" attributes={TextAttributes.DIM}>{"^g"}</text>
						<text color="#FFFFFF">{"greet"}</text>
					</box>
				</box>
				<box flexDirection="row" gap={2}>
					<text color="#737373">{`idle in ${state.idle.nextFire}`}</text>
					<text color="#737373">{planProgress()}</text>
					<text color="#FFFFFF" attributes={TextAttributes.BLINK}>{"█"}</text>
				</box>
			</box>

			<ApprovalDialog />
		</box>
	);
}
