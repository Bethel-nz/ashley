import { useTui } from "../context";

export function InputPanel() {
	const { state, actions, submitMessage } = useTui();

	async function handleSubmit(value: string) {
		if (!value.trim() || state.isGenerating || state.pendingApproval) return;
		actions.setInput("");
		await submitMessage(value.trim());
	}

	return (
		<box
			flexDirection="row"
			width="100%"
			height={3}
			paddingX={2}
			gap={1}
			alignItems="center"
			backgroundColor="#202020"
		>
			<text color="#FFFFFF">
				<strong>{"❯"}</strong>
			</text>
			<input
				flexGrow={1}
				height={1}
				value={state.input}
				textColor="#FFFFFF"
				focusedTextColor="#FFFFFF"
				backgroundColor="#202020"
				focusedBackgroundColor="#202020"
				placeholderColor="#737373"
				cursorColor="#FFFFFF"
				onInput={(value) => actions.setInput(value)}
				onSubmit={handleSubmit}
				placeholder="reply..."
				focused={!state.pendingApproval}
			/>
		</box>
	);
}
