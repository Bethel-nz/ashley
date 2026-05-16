import { createSignal, onMount, For } from "solid-js";
import { UI } from "./ui";

export function BlockSpinner(props: { color?: string }) {
	const [frame, setFrame] = createSignal(0);
	const blocks = [" ", "▃", "▄", "▅", "▆", "▇", "█", "▇", "▆", "▅", "▄", "▃"];

	onMount(() => {
		const timer = setInterval(() => {
			setFrame((f) => (f + 1) % blocks.length);
		}, 80);
		return () => clearInterval(timer);
	});

	return (
		<box flexDirection="row" gap={0}>
			<For each={blocks}>
				{(b, index) => (
					<text fg={index() === frame() ? (props.color ?? UI.text) : UI.muted}>
						{b}
					</text>
				)}
			</For>
		</box>
	);
}
