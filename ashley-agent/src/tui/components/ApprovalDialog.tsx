import { Show, For } from "solid-js";
import { useTui } from "../context";

export function ApprovalDialog() {
        const { state } = useTui();

        return (
                <Show when={state.pendingApproval}>
                        <box
                                flexDirection="column"
                                border
                                borderColor="#F59E0B"
                                padding={1}
                                gap={1}
                                position="absolute"
                                bottom={4}
                                left={4}
                                right={30}
                                backgroundColor="#1E293B"
                        >
                                <box flexDirection="row" gap={1} alignItems="center">
                                        <text color="#F59E0B" bold>
                                                {"APPROVAL REQUIRED"}
                                        </text>
                                        <text color="#F8FAFC">
                                                {state.pendingApproval?.name}
                                        </text>
                                </box>

                                <Show when={state.pendingApproval?.input}>
                                        <box flexDirection="column" gap={0} paddingLeft={2} borderLeft borderColor="#334155">
                                                <For
                                                        each={Object.entries(state.pendingApproval?.input ?? {})}
                                                >
                                                        {([key, value]) => (
                                                                <box flexDirection="row" gap={1}>
                                                                        <text color="#64748B">{key}:</text>
                                                                        <text color="#94A3B8" wrap>
                                                                                {JSON.stringify(value).slice(0, 100)}
                                                                        </text>
                                                                </box>
                                                        )}
                                                </For>
                                        </box>
                                </Show>

                                <box flexDirection="row" gap={2} marginTop={1}>
                                        <box flexDirection="row" gap={1}>
                                                <text color="#10B981" bold>{"[Y]"}</text>
                                                <text color="#94A3B8">{"Approve"}</text>
                                        </box>
                                        <box flexDirection="row" gap={1}>
                                                <text color="#EF4444" bold>{"[N]"}</text>
                                                <text color="#94A3B8">{"Deny"}</text>
                                        </box>
                                </box>
                        </box>
                </Show>
        );
}
