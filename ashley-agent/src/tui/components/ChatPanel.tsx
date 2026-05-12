import { For, Show, createSignal, onMount } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTimeline } from "@opentui/solid";
import { useTui } from "../context";

function AshleyLabel(props: { active?: boolean }) {
	const [phase, setPhase] = createSignal(1);
	const timeline = useTimeline({
		duration: 1200,
		loop: true,
		autoplay: true,
	});

	onMount(() => {
		timeline.add(
			{ phase: 1 },
			{
				phase: 0,
				duration: 600,
				ease: "easeInOutQuad",
				onUpdate: (anim) => setPhase(anim.targets[0].phase),
			},
		);
		timeline.add(
			{ phase: 0 },
			{
				phase: 1,
				duration: 600,
				ease: "easeInOutQuad",
				onUpdate: (anim) => setPhase(anim.targets[0].phase),
			},
			600,
		);
	});

	const color = () => {
		if (!props.active) return "#FFFFFF";
		return phase() > 0.55 ? "#FFFFFF" : "#A3A3A3";
	};

	return (
		<text color={color()}>
			<strong>{"· A.S.H.L.E.Y"}</strong>
		</text>
	);
}

export function ChatPanel() {
	const { state } = useTui();

	return (
		<scrollbox
			flexDirection="column"
			width="100%"
			flexBasis="0"
			flexGrow={1}
			minHeight={0}
			stickyScroll
			stickyStart="bottom"
			viewportCulling={false}
			gap={0}
			backgroundColor="#000000"
			rootOptions={{ backgroundColor: "#000000" }}
			wrapperOptions={{ backgroundColor: "#000000" }}
			viewportOptions={{ backgroundColor: "#000000" }}
			contentOptions={{ backgroundColor: "#000000" }}
		>
			<box height={1} />
			<For each={state.messages}>
				{(msg) => (
					<box
						flexDirection="column"
						gap={0}
						marginBottom={msg.role === "assistant" ? 1 : 0}
						paddingX={3}
					>
						<Show when={msg.role === "system"}>
							<box justifyContent="center" paddingY={0}>
								<text color="#737373" attributes={TextAttributes.DIM}>
									<em>{`— ${msg.content} —`}</em>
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
							<box flexDirection="column" width="100%" gap={0} paddingRight={4}>
								<box flexDirection="row" gap={1}>
									<AshleyLabel active={state.isGenerating} />
								</box>
								<For each={msg.content.split("\n")}>
									{(line) => (
										<box paddingLeft={2} width="100%">
											<text color="#FFFFFF" wrap="wrap">
												{line || " "}
											</text>
										</box>
									)}
								</For>
							</box>
						</Show>

						<Show when={msg.role === "user"}>
							<box flexDirection="row" width="100%" gap={1}>
								<text color="#FFFFFF">
									<strong>{"❯ "}</strong>
								</text>
								<text color="#FFFFFF" wrap="wrap">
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
					state.messages[state.messages.length - 1]?.role !== "assistant"
				}
			>
				<box flexDirection="row" gap={1} marginTop={1} paddingX={3}>
					<AshleyLabel active />
					<text color="#737373" attributes={TextAttributes.DIM}>
						{"thinking"}
					</text>
				</box>
			</Show>
		</scrollbox>
	);
}
