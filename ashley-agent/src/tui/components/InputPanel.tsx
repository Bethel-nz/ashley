import { useTui } from "../context";
import { UI } from "./ui";

export function InputPanel() {
	const { state, actions, submitMessage } = useTui();
	const disabled = () => state.isGenerating || !!state.pendingApproval;
	const placeholder = () => {
		if (state.pendingApproval) return "approval pending...";
		if (state.isGenerating) return "Ashley is working...";
		return "reply...";
	};

	async function submitValue(value: string) {
		if (!value.trim() || state.isGenerating || state.pendingApproval) return;
		actions.setInput("");
		await submitMessage(value.trim());
	}

	const handleSubmit = ((value: string | SubmitEvent) => {
		if (typeof value === "string") void submitValue(value);
	}) as ((event: SubmitEvent) => void) & ((value: string) => void);

	return (
		<box
			flexDirection="row"
			width="100%"
			height={3}
			paddingX={2}
			gap={1}
			alignItems="center"
			backgroundColor={UI.panel}
		>
			<text fg={disabled() ? UI.muted : UI.text}>
				<strong>{"❯"}</strong>
			</text>
			<input
				flexGrow={1}
				value={state.input}
				textColor={UI.text}
				focusedTextColor={UI.text}
				backgroundColor={UI.panel}
				focusedBackgroundColor={UI.panel}
				placeholderColor={UI.muted}
				cursorColor={UI.text}
				onInput={(value) => actions.setInput(value)}
				onSubmit={handleSubmit as any}
				placeholder={placeholder()}
				focused={!disabled()}
			/>
		</box>
	);
}
