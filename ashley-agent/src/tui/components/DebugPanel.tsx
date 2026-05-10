import { Show, For } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../context";

export function DebugPanel() {
        const { state } = useTui();

        return (
                <Show when={state.debugOpen}>
                        <box
                                flexDirection="column"
                                borderTop
                                borderColor="#1E293B"
                                padding={1}
                                gap={1}
                                height={10}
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
                                </box>				<Show when={state.tools.length > 0}>
					<box flexDirection="column" gap={0}>
						<text color="#555555">{"tools:"}</text>
						<For each={state.tools}>
							{(tool) => (
								<box flexDirection="row" gap={2}>
									<text color="#666666">{tool.name}</text>
									<text
										color={
											tool.status === "success"
												? "#44AA66"
												: tool.status === "error"
													? "#AA4444"
													: "#AA8844"
										}
									>
										{tool.status}
									</text>
									<Show when={tool.durationMs}>
										<text color="#444444">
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
						<text color="#555555">{"tool context:"}</text>
						<text color="#777777" wrap>
							{state.activeTools.join(", ")}
						</text>
					</box>
				</Show>
			</box>
		</Show>
	);
}
