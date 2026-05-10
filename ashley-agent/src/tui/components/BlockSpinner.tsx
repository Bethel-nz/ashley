import { For, createSignal, onCleanup, onMount } from "solid-js";

const dotCount = 5;

export function BlockSpinner(props: { color?: string }) {
	const [frame, setFrame] = createSignal(0);
	let timer: Timer | undefined;

	onMount(() => {
		timer = setInterval(() => {
			setFrame((current) => (current + 1) % dotCount);
		}, 140);
	});

	onCleanup(() => {
		if (timer) clearInterval(timer);
	});

	const dots = Array.from({ length: dotCount }, (_, index) => index);

	return (
		<box flexDirection="column" gap={0} alignItems="center">
			<For each={dots}>
				{(index) => (
					<text color={index === frame() ? (props.color ?? "#E5E5E5") : "#404040"}>
						{index === frame() ? "●" : "·"}
					</text>
				)}
			</For>
		</box>
	);
}
