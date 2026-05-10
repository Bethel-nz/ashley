import { useTui } from "../context";
import { useTimeline } from "@opentui/solid";
import { createSignal, onMount } from "solid-js";
import { TextAttributes } from "@opentui/core";

function Cursor() {
	const [opacity, setOpacity] = createSignal(1);
	const timeline = useTimeline({
		duration: 1000,
		loop: true,
		autoplay: true,
	});

	onMount(() => {
		timeline.add(
			{ opacity: 1 },
			{
				opacity: 0,
				duration: 500,
				ease: "linear",
				onUpdate: (anim) => setOpacity(anim.targets[0].opacity),
			}
		);
		timeline.add(
			{ opacity: 0 },
			{
				opacity: 1,
				duration: 500,
				ease: "linear",
				onUpdate: (anim) => setOpacity(anim.targets[0].opacity),
			},
			500
		);
	});

	return (
		<text color="#FFFFFF" style={{ opacity: opacity() }}>
			<b>{"→"}</b>
		</text>
	);
}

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
				<Cursor />
				<input
					flexGrow={1}
					value={state.input}
					color="#FFFFFF"
					onChange={(value) => actions.setInput(value)}
					onSubmit={handleSubmit}
					placeholder="Ready for instructions..."
					focused={!state.pendingApproval}
				/>
			</box>
		</box>
	);
}
