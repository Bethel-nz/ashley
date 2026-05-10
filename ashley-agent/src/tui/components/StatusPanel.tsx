import { Show, For, createSignal, onMount, createEffect } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTimeline } from "@opentui/solid";
import { useTui } from "../context";
import "opentui-spinner/solid";

function AnimatedLogo(props: { mode: string }) {
	const [opacity, setOpacity] = createSignal(1);
	const timeline = useTimeline({
		duration: 1000,
		loop: true,
		autoplay: false,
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

	createEffect(() => {
		if (props.mode === "thinking") {
			timeline.play();
		} else {
			timeline.pause();
			setOpacity(1);
		}
	});

	return (
		<box style={{ opacity: opacity() }}>
			<ascii_font font="tiny" text="ASHLEY" color="#FFFFFF" />
		</box>
	);
}

function StatusBadge(props: { label: string; value: string; color?: string }) {
	return (
		<box flexDirection="column" gap={0}>
			<text color="#64748B" attributes={TextAttributes.DIM}>
				<b>{props.label.toUpperCase()}</b>
			</text>
			<text color={props.color ?? "#F8FAFC"}>{props.value}</text>
		</box>
	);
}

export function StatusPanel() {
	const { state } = useTui();

	return (
		<box
			flexDirection="column"
			backgroundColor="#000000"
			borderLeft
			borderColor="#334155"
			padding={1}
			gap={1}
			width="25%"
			height="100%"
		>
			<AnimatedLogo mode={state.mode} />
			<text color="#64748B">
				<b>{"CORE v1.0"}</b>
			</text>

			<box flexDirection="column" gap={1} marginBottom={1}>
				<box flexDirection="row" gap={1} alignItems="center">
					<Show when={state.mode === "thinking"}>
						<spinner name="dots" color="#FFFFFF" />
					</Show>
					<StatusBadge label="status" value={state.mode} color="#FFFFFF" />
				</box>

				<Show when={state.voiceEnabled}>
					<StatusBadge
						label="voice"
						value={state.voiceState}
						color="#FFFFFF"
					/>
				</Show>
			</box>

			<Show when={state.tools.length > 0}>
				<box flexDirection="column" gap={0} marginBottom={1}>
					<text color="#64748B">
						<b>{"ACTIVE TOOLS"}</b>
					</text>
					<For each={state.tools.slice(-4)}>
						{(tool) => (
							<box flexDirection="row" gap={1} alignItems="center">
								<Show when={tool.status === "running"}>
									<spinner name="dots" color="#FFFFFF" />
								</Show>
								<Show when={tool.status !== "running"}>
									<text color="#FFFFFF">
										{tool.status === "success" ? "◉" : "○"}
									</text>
								</Show>
								<text color="#64748B" flexGrow={1}>
									{tool.name}
								</text>
							</box>
						)}
					</For>
				</box>
			</Show>

			<box flexGrow={1} />

			<box flexDirection="column" gap={0} borderTop borderColor="#334155" paddingTop={1}>
				<box flexDirection="row" gap={1}>
					<text color="#64748B">{"^D"}</text>
					<text color="#FFFFFF">{"debug"}</text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#64748B">{"^C"}</text>
					<text color="#FFFFFF">{"cancel"}</text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#64748B">{"^N"}</text>
					<text color="#FFFFFF">{"reset"}</text>
				</box>
			</box>
		</box>
	);
}

			<box flexDirection="column" gap={1} marginBottom={1}>
				<box flexDirection="row" gap={1} alignItems="center">
					<Show when={state.mode === "thinking"}>
						<spinner name="line" color="#FFFFFF" />
					</Show>
					<StatusBadge label="status" value={state.mode} color="#FFFFFF" />
				</box>

				<Show when={state.voiceEnabled}>
					<StatusBadge
						label="voice"
						value={state.voiceState}
						color="#FFFFFF"
					/>
				</Show>
			</box>

			<Show when={state.tools.length > 0}>
				<box flexDirection="column" gap={0} marginBottom={1}>
					<text color="#64748B">
						<b>{"ACTIVE TOOLS"}</b>
					</text>
					<For each={state.tools.slice(-4)}>
						{(tool) => (
							<box flexDirection="row" gap={1} alignItems="center">
								<Show when={tool.status === "running"}>
									<spinner name="line" color="#FFFFFF" />
								</Show>
								<Show when={tool.status !== "running"}>
									<text color="#FFFFFF">
										{tool.status === "success" ? "◉" : "○"}
									</text>
								</Show>
								<text color="#64748B" flexGrow={1}>
									{tool.name}
								</text>
							</box>
						)}
					</For>
				</box>
			</Show>

			<box flexGrow={1} />

			<box flexDirection="column" gap={0} borderTop borderColor="#334155" paddingTop={1}>
				<box flexDirection="row" gap={1}>
					<text color="#64748B">{"^D"}</text>
					<text color="#FFFFFF">{"debug"}</text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#64748B">{"^C"}</text>
					<text color="#FFFFFF">{"cancel"}</text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#64748B">{"^N"}</text>
					<text color="#FFFFFF">{"reset"}</text>
				</box>
			</box>
		</box>
	);
}
