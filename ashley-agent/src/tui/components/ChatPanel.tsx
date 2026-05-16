import { For, Show, createSignal, onMount } from "solid-js";
import { useTimeline } from "@opentui/solid";
import { useTui } from "../context";
import { UI } from "./ui";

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
				ease: "inOutQuad",
				onUpdate: (anim) => setPhase(anim.targets[0].phase),
			},
		);
		timeline.add(
			{ phase: 0 },
			{
				phase: 1,
				duration: 600,
				ease: "inOutQuad",
				onUpdate: (anim) => setPhase(anim.targets[0].phase),
			},
			600,
		);
	});

	const color = () => {
		if (!props.active) return UI.text;
		return phase() > 0.55 ? UI.text : UI.muted;
	};

	return (
		<text fg={color()}>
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
			flexBasis={0}
			flexGrow={1}
			minHeight={0}
			stickyScroll
			stickyStart="bottom"
			viewportCulling={false}
			gap={0}
			backgroundColor={UI.bg}
			rootOptions={{ backgroundColor: UI.bg }}
			wrapperOptions={{ backgroundColor: UI.bg }}
			viewportOptions={{ backgroundColor: UI.bg }}
			contentOptions={{ backgroundColor: UI.bg }}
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
								<text fg={UI.muted}>
									<em>{`— ${msg.content} —`}</em>
								</text>
							</box>
						</Show>

						<Show when={msg.role === "phase"}>
							<text fg={UI.muted}>
								{`[${msg.content}]`}
							</text>
						</Show>

						<Show when={msg.role === "tool"}>
							<text fg={UI.muted}>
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
											<text fg={UI.text}>
												{line || " "}
											</text>
										</box>
									)}
								</For>
							</box>
						</Show>

						<Show when={msg.role === "user"}>
							<box flexDirection="row" width="100%" gap={1}>
								<text fg={UI.text}>
									<strong>{"❯ "}</strong>
								</text>
								<text fg={UI.text}>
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
					<text fg={UI.muted}>
						<em>{"thinking"}</em>
					</text>
				</box>
			</Show>
		</scrollbox>
	);
}
