import { useKeyboard } from "@opentui/solid";
import { Show } from "solid-js";
import { ChatPanel } from "./components/ChatPanel";
import { InputPanel } from "./components/InputPanel";
import { StatusPanel } from "./components/StatusPanel";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { DebugPanel } from "./components/DebugPanel";
import { useTui } from "./context";

export function App() {
	const { state, actions } = useTui();

	useKeyboard((key) => {
		if (key.ctrl && key.name === "d") {
			actions.toggleDebug();
		}
		if (key.ctrl && key.name === "n") {
			actions.reset();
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
