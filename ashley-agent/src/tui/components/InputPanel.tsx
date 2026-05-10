import { useTui } from "../context";

export function InputPanel() {
        const { state, actions, submitMessage } = useTui();

        async function handleSubmit(value: string) {
                if (!value.trim() || state.isGenerating) return;
                actions.setInput("");
                await submitMessage(value.trim());
        }

        return (
                <box
                        flexDirection="column"
                        borderTop
                        borderColor="#1E293B"
                        paddingX={2}
                        paddingY={1}
                        gap={0}
                >
                        <box flexDirection="row" gap={1} alignItems="center">
                                <text color="#06B6D4">
                                        <b>{">"}</b>
                                </text>
                                <input
                                        flexGrow={1}
                                        value={state.input}
                                        color="#F8FAFC"
                                        onChange={(value) => actions.setInput(value)}
                                        onSubmit={handleSubmit}
                                        placeholder="Speak your intent."
                                        focused
                                />
                        </box>
                </box>
        );
}
