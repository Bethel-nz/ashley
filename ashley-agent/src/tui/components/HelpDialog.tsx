import { For, Show } from "solid-js";
import { useKeyboard } from "@opentui/solid";
import { useTui } from "../context";
import { UI } from "./ui";

const HELP_CONFIG = [
	{
		title: "global",
		items: [
			{ key: "Ctrl+H", label: "open or close help" },
			{ key: "Ctrl+B", label: "show or hide inspector" },
			{ key: "Left/Right", label: "switch inspector panels" },
			{ key: "Enter", label: "send the current message" },
			{ key: "Esc", label: "close this dialog" },
		],
	},
	{
		title: "panels",
		items: [
			{ key: "Ctrl+S", label: "state" },
			{ key: "Ctrl+P", label: "plan" },
			{ key: "Ctrl+M", label: "memory" },
			{ key: "Ctrl+T", label: "tools" },
			{ key: "Ctrl+I", label: "idle" },
			{ key: "Ctrl+R", label: "prompt" },
		],
	},
	{
		title: "plan",
		items: [
			{ key: "Up/Down", label: "select step" },
			{ key: "[ / ]", label: "previous or next DAG run" },
			{ key: "Click", label: "select a run, step, or DAG node" },
		],
	},
	{
		title: "session",
		items: [
			{ key: "Ctrl+G", label: "start greeting turn" },
			{ key: "Ctrl+N", label: "reset TUI state" },
			{ key: "Y / N", label: "approve or deny guarded tools" },
			{ key: "`", label: "toggle debug console" },
		],
	},
] as const;

export function HelpDialog() {
	const { state, actions } = useTui();

	useKeyboard((key) => {
		if (!state.helpVisible) return;
		if (key.name === "escape") {
			key.preventDefault();
			actions.setHelpVisible(false);
		}
	});

	return (
		<Show when={state.helpVisible}>
			<box
				flexDirection="column"
				border
				borderColor={UI.good}
				padding={1}
				gap={1}
				position="absolute"
				top="15%"
				left="18%"
				right="18%"
				backgroundColor={UI.bg}
			>
				<box flexDirection="row" gap={1}>
					<text fg={UI.good}>
						<strong>{"HELP"}</strong>
					</text>
					<text fg={UI.muted}>{"navigation"}</text>
					<box flexGrow={1} />
					<text fg={UI.faint}>{"Esc closes"}</text>
				</box>
				<For each={HELP_CONFIG}>
					{(section) => (
						<box flexDirection="column" gap={0}>
							<text fg={UI.text}>
								<strong>{section.title}</strong>
							</text>
							<For each={section.items}>
								{(item) => (
									<box flexDirection="row" gap={1} paddingLeft={1}>
										<text fg={UI.good}>{item.key.padEnd(12)}</text>
										<text fg={UI.muted}>{item.label}</text>
									</box>
								)}
							</For>
						</box>
					)}
				</For>
			</box>
		</Show>
	);
}
