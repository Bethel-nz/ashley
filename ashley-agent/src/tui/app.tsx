import { useKeyboard, useTimeline } from "@opentui/solid";
import { Show, createSignal, onMount, For } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { ChatPanel } from "./components/ChatPanel";
import { InputPanel } from "./components/InputPanel";
import { Inspector, TABS } from "./components/Inspector";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { useTui } from "./context";
import { fmtPct } from "./utils";

export function App() {
	const { state, actions } = useTui();

	const model = () => {
		const raw = state.model || "openai/gpt-oss-120b";
		return raw.replace(/^openai\//, "").replace(/^meta-llama\//, "");
	};

	const turn = () => state.messages.filter((msg) => msg.role === "user").length;

	useKeyboard((key) => {
		if (key.ctrl) {
			const char = key.name.toLowerCase();
			
			// Toggle Inspector with Ctrl+B
			if (char === "b") {
				key.preventDefault();
				actions.toggleInspector();
				return;
			}

			// Switch Tabs with Ctrl+<Letter>
			const tab = TABS.find((t) => t.label[0] === char);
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
			{/* Top Status Line */}
			<box 
				flexDirection="row" 
				justifyContent="spaceBetween" 
				paddingX={1} 
				backgroundColor="#0A0A0A"
				height={1}
				alignItems="center"
			>
				<box flexDirection="row" gap={1}>
					<text color="#FFFFFF"><b>{"ASHLEY"}</b></text>
					<text color="#404040">{"|"}</text>
					<text color="#FFFFFF">{`turn ${turn()}`}</text>
					<text color="#404040">{"|"}</text>
					<text color="#D4D4D4">{model()}</text>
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

			{/* REPL (Top) */}
			<box 
				flexDirection="column" 
				flexGrow={1} 
				flexBasis="0" 
				border={state.inspectorVisible ? true : undefined} 
				borderColor="#404040"
			>
				<ChatPanel />
				<InputPanel />
			</box>

			{/* Inspector (Bottom) */}
			<Show when={state.inspectorVisible}>
				<box flexDirection="column" flexBasis="50%">
					<Inspector />
				</box>
			</Show>

			{/* Bottom Keybar */}
			<box 
				flexDirection="row" 
				justifyContent="spaceBetween" 
				paddingX={2} 
				backgroundColor="#0A0A0A"
				height={1}
				alignItems="center"
			>
				<box flexDirection="row" gap={2}>
					<box flexDirection="row" gap={1}>
						<text color="#737373" attributes={TextAttributes.DIM}>{"^b"}</text>
						<text color="#FFFFFF">{state.inspectorVisible ? "hide" : "show"}</text>
					</box>
					{TABS.map(t => (
						<box flexDirection="row" gap={1}>
							<text color="#737373" attributes={TextAttributes.DIM}>{`^${t.label[0]}`}</text>
							<text color="#FFFFFF">{t.label}</text>
						</box>
					))}
				</box>
				<box flexDirection="row" gap={2}>
					<text color="#737373">{`idle in ${state.idle.nextFire}`}</text>
					<text color="#737373">{`plan: 4/7`}</text>
					<text color="#FFFFFF" attributes={TextAttributes.BLINK}>{"█"}</text>
				</box>
			</box>

			<ApprovalDialog />
		</box>
	);
}
