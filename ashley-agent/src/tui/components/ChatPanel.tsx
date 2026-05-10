import { For, Show, createSignal, onMount } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTimeline } from "@opentui/solid";
import { useTui } from "../context";

function FadeIn(props: { children: any }) {
	const [opacity, setOpacity] = createSignal(0);
	const [offset, setOffset] = createSignal(1);
	const timeline = useTimeline({
		duration: 300,
		autoplay: true,
	});

	onMount(() => {
		timeline.add(
			{ opacity: 0, offset: 1 },
			{
				opacity: 1,
				offset: 0,
				duration: 300,
				ease: "easeOutQuad",
				onUpdate: (anim) => {
					setOpacity(anim.targets[0].opacity);
					setOffset(Math.round(anim.targets[0].offset));
				},
			}
		);
	});

	return (
		<box style={{ opacity: opacity(), marginTop: offset() }}>
			{props.children}
		</box>
	);
}

function ThinkingShimmer() {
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
				opacity: 0.3,
				duration: 500,
				ease: "easeInOutQuad",
				onUpdate: (anim) => setOpacity(anim.targets[0].opacity),
			}
		);
		timeline.add(
			{ opacity: 0.3 },
			{
				opacity: 1,
				duration: 500,
				ease: "easeInOutQuad",
				onUpdate: (anim) => setOpacity(anim.targets[0].opacity),
			},
			500
		);
	});

	return (
		<text color="#FFFFFF" style={{ opacity: opacity() }}>
			{"..."}
		</text>
	);
}

export function ChatPanel() {
	const { state } = useTui();

	return (
		<box
			flexDirection="column"
			flexGrow={1}
			paddingX={2}
			paddingY={1}
			overflow="scroll"
			gap={1}
		>
			<For each={state.messages}>
				{(msg) => (
					<FadeIn>
						<box flexDirection="column" gap={0}>
							<Show when={msg.role === "system"}>
								<box justifyContent="center" paddingY={0}>
									<text color="#475569" attributes={TextAttributes.DIM}>
										<i>{`— ${msg.content} —`}</i>
									</text>
								</box>
							</Show>

							<Show when={msg.role === "assistant"}>
								<box flexDirection="column" gap={0} paddingRight={4}>
									<box flexDirection="row" gap={1} marginBottom={0}>
										<text color="#FFFFFF">
											<b>{"ashley"}</b>
										</text>
									</box>
									<text color="#FFFFFF" wrap>
										{msg.content}
									</text>
								</box>
							</Show>

							<Show when={msg.role === "user"}>
								<box flexDirection="column" gap={0} paddingLeft={4} alignItems="flex-end">
									<box flexDirection="row" gap={1} marginBottom={0}>
										<text color="#FFFFFF">
											<b>{"you"}</b>
										</text>
									</box>
									<text color="#FFFFFF" align="right" wrap>
										{msg.content}
									</text>
								</box>
							</Show>
						</box>
					</FadeIn>
				)}
			</For>

			<Show
				when={
					state.isGenerating &&
					!state.messages.find((m) => m.role === "assistant" && m.content === "")
				}
			>
				<box flexDirection="row" gap={1}>
					<text color="#FFFFFF">
						<b>{"ashley"}</b>
					</text>
					<ThinkingShimmer />
				</box>
			</Show>
		</box>
	);
}
