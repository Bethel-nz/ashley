import { Show, For, createSignal, createEffect } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTimeline } from "@opentui/solid";
import { useTui } from "../context";

export function DebugPanel() {
	const { state } = useTui();
	const [height, setHeight] = createSignal(0);
	const timeline = useTimeline({
		duration: 300,
	});

	createEffect(() => {
		if (state.debugOpen) {
			timeline.add(
				{ height: height() },
				{
					height: 10,
					duration: 300,
					ease: "easeOutCubic",
					onUpdate: (anim) => setHeight(Math.round(anim.targets[0].height)),
				}
			);
		} else {
			timeline.add(
				{ height: height() },
				{
					height: 0,
					duration: 300,
					ease: "easeInCubic",
					onUpdate: (anim) => setHeight(Math.round(anim.targets[0].height)),
				}
			);
		}
	});

	return (
		<box
			flexDirection="column"
			borderTop={height() > 0}
			borderColor="#1E293B"
			padding={height() > 0 ? 1 : 0}
			gap={1}
			height={height()}
			overflow="hidden"
		>
			<text color="#64748B">
				<b>{"DEBUG"}</b>
			</text>

			<box flexDirection="row" gap={2}>
				<box flexDirection="row" gap={1}>
					<text color="#475569" attributes={TextAttributes.DIM}>{"mode:"}</text>
					<text color="#94A3B8">{state.mode}</text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#475569" attributes={TextAttributes.DIM}>{"voice:"}</text>
					<text color="#94A3B8">{state.voiceEnabled ? "on" : "off"}</text>
				</box>
				<box flexDirection="row" gap={1}>
					<text color="#475569" attributes={TextAttributes.DIM}>{"generating:"}</text>
					<text color="#94A3B8">{state.isGenerating ? "yes" : "no"}</text>
				</box>
			</box>

			<Show when={state.tools.length > 0}>
				<box flexDirection="column" gap={0}>
					<text color="#64748B">{"tools:"}</text>
					<For each={state.tools}>
						{(tool) => (
							<box flexDirection="row" gap={2}>
								<text color="#94A3B8">{tool.name}</text>
								<text
									color={
										tool.status === "success"
											? "#FFFFFF"
											: tool.status === "error"
												? "#64748B"
												: "#94A3B8"
									}
								>
									{tool.status}
								</text>
								<Show when={tool.durationMs}>
									<text color="#475569">
										{`${tool.durationMs}ms`}
									</text>
								</Show>
							</box>
						)}
					</For>
				</box>
			</Show>

			<Show when={state.activeTools.length > 0}>
				<box flexDirection="column" gap={0}>
					<text color="#64748B" attributes={TextAttributes.DIM}>{"tool context:"}</text>
					<text color="#94A3B8" wrap>
						{state.activeTools.join(", ")}
					</text>
				</box>
			</Show>
		</box>
	);
}
