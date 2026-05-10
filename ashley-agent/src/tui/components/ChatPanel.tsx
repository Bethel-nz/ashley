import { For, Show, createSignal, onMount } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTimeline } from "@opentui/solid";
import { useTui } from "../context";

function InlineShimmer(props: { text: string }) {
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
			<b>{props.text}</b>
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
			gap={0}
			backgroundColor="#000000"
		>
			<box marginBottom={1}>
				<text color="#737373" attributes={TextAttributes.DIM}>
					{`connected to ${state.socket} · type / for commands, ctrl-<letter> for tabs`}
				</text>
			</box>

			<For each={state.messages}>
				{(msg) => (
					<box flexDirection="column" gap={0} marginBottom={msg.role === "assistant" ? 1 : 0}>
						<Show when={msg.role === "system"}>
							<box justifyContent="center" paddingY={0}>
								<text color="#737373" attributes={TextAttributes.DIM}>
									<i>{`— ${msg.content} —`}</i>
								</text>
							</box>
						</Show>

						<Show when={msg.role === "phase"}>
							<text color="#737373" attributes={TextAttributes.DIM}>
								{`[${msg.content}]`}
							</text>
						</Show>

						<Show when={msg.role === "tool"}>
							<text color="#737373" attributes={TextAttributes.DIM}>
								{`  ⤷ ${msg.content}`}
							</text>
						</Show>

						<Show when={msg.role === "assistant"}>
							<box flexDirection="column" gap={0} paddingRight={4}>
								<box flexDirection="row" gap={1}>
									<text color="#FFFFFF">
										<b>{"· ashley"}</b>
									</text>
								</box>
								<For each={msg.content.split("\n")}>
									{(line) => (
										<box paddingLeft={2}>
											<text color="#FFFFFF" wrap>
												{line || " "}
											</text>
										</box>
									)}
								</For>
							</box>
						</Show>

						<Show when={msg.role === "user"}>
							<box flexDirection="row" gap={1}>
								<text color="#FFFFFF">
									<b>{"❯ "}</b>
								</text>
								<text color="#FFFFFF" wrap>
									{msg.content}
								</text>
							</box>
						</Show>
					</box>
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
						<b>{"· ashley"}</b>
					</text>
					<InlineShimmer text="thinking..." />
				</box>
			</Show>
		</box>
	);
}
