import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../context";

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
                                        <text color="#475569">
                                                {"..."}
                                        </text>
                                </box>
                        </Show>
                </box>
        );
}
