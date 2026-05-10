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
			flexDirection="column"
			paddingX={2}
			paddingY={1}
			gap={0}
			backgroundColor="#1F1F1F"
		>
			<box flexDirection="row" gap={1} alignItems="center">
				<text color={state.pendingApproval ? "#525252" : "#E5E5E5"}>
					<b>{">"}</b>
				</text>
				<input
					flexGrow={1}
					value={state.input}
					textColor="#F5F5F5"
					cursorColor="#F5F5F5"
					backgroundColor="#1F1F1F"
					focusedBackgroundColor="#1F1F1F"
					placeholderColor="#737373"
					onInput={(value) => actions.setInput(value)}
					onSubmit={handleSubmit}
					placeholder={
						state.pendingApproval
							? "Resolve approval first: Y / N"
							: "reply..."
					}
					focused={!state.pendingApproval}
				/>
			</box>
		</box>
	);
}
