import { useKeyboard } from "@opentui/solid";
import { Show } from "solid-js";
import { ChatPanel } from "./components/ChatPanel";
import { InputPanel } from "./components/InputPanel";
import { StatusPanel } from "./components/StatusPanel";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { DebugPanel } from "./components/DebugPanel";
import { useTui } from "./context";
import { Perf } from "../perf";

export function App() {
	const { state, actions } = useTui();

	useKeyboard((key) => {
		// Approval shortcuts take precedence
		if (state.pendingApproval) {
			if (key.name === "y" || key.name === "return") {
				actions.resolveApproval(true);
				return;
			}
			if (key.name === "n" || key.name === "escape") {
				actions.resolveApproval(false);
				return;
			}
		}

		// Global shortcuts. Ctrl+C is intentionally NOT handled here — the
		// renderer's exitOnCtrlC owns it and runs a clean destroy + exit.
		if (key.ctrl) {
			if (key.name === "d") {
				actions.toggleDebug();
				return;
			}
			if (key.name === "n") {
				actions.reset();
				return;
			}
			if (key.name === "v") {
				actions.setVoiceEnabled(!state.voiceEnabled);
				return;
			}
			if (key.name === "p") {
				// Dump perf snapshot for the last 60s into the chat panel.
				// Useful for "is the slow thing the LLM, the bridge, or a tool?"
				actions.appendSystemMessage(Perf.formatSummary(60_000));
				return;
			}
			if (key.name === "r" && key.shift) {
				// Ctrl+Shift+R clears the perf buffer — handy when starting a
				// fresh measurement window after a known event.
				Perf.reset();
				actions.appendSystemMessage("perf: buffer cleared.");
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
		>
			<box flexDirection="row" flexGrow={1} overflow="hidden">
	                        <box flexDirection="column" flexGrow={1}>
	                                <ChatPanel />
	                                <DebugPanel />
	                                <InputPanel />
	                        </box>
	                        <StatusPanel />
	                </box>
	                <ApprovalDialog />
	        </box>
	);
}
