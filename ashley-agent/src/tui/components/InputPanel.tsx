import { useTui } from "../context";
import { useKeyboard } from "@opentui/solid";

export function InputPanel() {
	const { state, actions, submitMessage } = useTui();

	async function handleSubmit(value: string) {
		if (!value.trim() || state.isGenerating || state.pendingApproval) return;
		actions.setInput("");
		await submitMessage(value.trim());
	}

	return (
		<box
			flexDirection="column"
			borderTop
			borderColor="#FFFFFF"
			paddingX={2}
			paddingY={1}
			gap={0}
			backgroundColor="#000000"
		>
			<box flexDirection="row" gap={1} alignItems="center">
				<text color="#FFFFFF">
					<b>{">"}</b>
				</text>
				<input
					flexGrow={1}
					value={state.input}
					color="#FFFFFF"
					onChange={(value) => actions.setInput(value)}
					onSubmit={handleSubmit}
					placeholder="Speak your intent."
					focused={!state.pendingApproval}
				/>
			</box>
		</box>
	);
}
