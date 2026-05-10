import { Show, For, createSignal, onMount, createEffect } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../context";
import "opentui-spinner/solid";

function StatusBadge(props: { label: string; value: string; color?: string }) {
	return (
		<box flexDirection="column" gap={0}>
			<text color="#64748B" attributes={TextAttributes.DIM}>
				<b>{props.label.toUpperCase()}</b>
			</text>
			<text color="#FFFFFF">{props.value}</text>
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
			borderColor="#FFFFFF"
			padding={1}
			gap={1}
			width="25%"
			height="100%"
		>
			<box height={5} justifyContent="center" alignItems="center">
				<ascii_font font="tiny" text="ASHLEY" color="#FFFFFF" />
			</box>
			
			<text color="#64748B">
				<b>{"CORE v1.0"}</b>
			</text>

			<box flexDirection="column" gap={1} marginBottom={1}>
				<box flexDirection="row" gap={1} alignItems="center">
					<Show when={state.mode === "thinking"}>
						<spinner name="dots" color="#FFFFFF" />
					</Show>
					<StatusBadge label="status" value={state.mode} />
				</box>

				<Show when={state.voiceEnabled}>
					<StatusBadge
						label="voice"
						value={state.voiceState}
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

			<box flexDirection="column" gap={0} borderTop borderColor="#FFFFFF" paddingTop={1}>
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
