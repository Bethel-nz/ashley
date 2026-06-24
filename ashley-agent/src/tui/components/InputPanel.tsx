import { Show, createSignal, onCleanup } from "solid-js";
import { useTui } from "../context";
import { UI } from "./ui";

function ThinkingInputState(props: { label: string }) {
	const frames = ["", ".", "..", "..."];
	const [frame, setFrame] = createSignal(0);
	const timer = setInterval(() => {
		setFrame((value) => (value + 1) % frames.length);
	}, 260);
	onCleanup(() => clearInterval(timer));

	return (
		<box flexDirection="row" flexGrow={1} gap={1} alignItems="center">
			<text fg={UI.good}>
				<strong>{"ashley"}</strong>
			</text>
			<text fg={UI.muted}>
				<em>{`${props.label}${frames[frame()]}`}</em>
			</text>
		</box>
	);
}

export function InputPanel() {
	const { state, actions, submitMessage } = useTui();
	const disabled = () => state.isGenerating || !!state.pendingApproval;
	const statusLabel = () => state.pendingApproval ? "approval pending" : "thinking";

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
			backgroundColor={UI.panelRaised}
		>
			<text fg={disabled() ? UI.muted : UI.text}>
				<strong>{"❯"}</strong>
			</text>
			<Show
				when={disabled()}
				fallback={
					<input
						flexGrow={1}
						value={state.input}
						textColor={UI.text}
						focusedTextColor={UI.text}
						backgroundColor={UI.panelRaised}
						focusedBackgroundColor={UI.panelRaised}
						placeholderColor={UI.muted}
						cursorColor={UI.text}
						onInput={(value) => actions.setInput(value)}
						onSubmit={handleSubmit as any}
						placeholder="reply..."
						focused
					/>
				}
			>
				<ThinkingInputState label={statusLabel()} />
			</Show>
		</box>
	);
}
