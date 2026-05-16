import { Show, For } from "solid-js";
import { useTui } from "../context";
import { useKeyboard } from "@opentui/solid";
import { UI } from "./ui";

export function ApprovalDialog() {
	const { state, actions } = useTui();

	useKeyboard((key) => {
		if (!state.pendingApproval) return;
		
		if (key.name === "y") {
			key.preventDefault();
			actions.resolveApproval(true);
		} else if (key.name === "n") {
			key.preventDefault();
			actions.resolveApproval(false);
		}
	});

	return (
		<Show when={state.pendingApproval}>
			<box
				flexDirection="column"
				border
				borderColor={UI.warn}
				padding={1}
				gap={1}
				position="absolute"
				top="35%"
				left="20%"
				right="20%"
				backgroundColor={UI.bg}
			>
				<box flexDirection="row" gap={1} alignItems="center">
					<text fg={UI.warn}>
						<strong>{"APPROVAL REQUIRED"}</strong>
					</text>
					<text fg={UI.muted}>
						{state.pendingApproval?.name}
					</text>
				</box>

				<Show when={state.pendingApproval?.input}>
					<box flexDirection="column" gap={0} paddingLeft={2} borderColor={UI.border}>
						<For
							each={Object.entries(state.pendingApproval?.input ?? {})}
						>
							{([key, value]) => (
								<box flexDirection="row" gap={1}>
									<text fg={UI.muted}>{key}:</text>
									<text fg={UI.text}>
										{JSON.stringify(value).slice(0, 100)}
									</text>
								</box>
							)}
						</For>
					</box>
				</Show>

				<box flexDirection="row" gap={2} marginTop={1}>
					<box
						focusable
						flexDirection="row"
						gap={1}
						paddingX={1}
						backgroundColor={UI.panelRaised}
						onMouseDown={() => actions.resolveApproval(true)}
					>
						<text fg={UI.good}><strong>{"[Y]"}</strong></text>
						<text fg={UI.text}>{"Approve"}</text>
					</box>
					<box
						focusable
						flexDirection="row"
						gap={1}
						paddingX={1}
						backgroundColor={UI.panelRaised}
						onMouseDown={() => actions.resolveApproval(false)}
					>
						<text fg={UI.bad}><strong>{"[N]"}</strong></text>
						<text fg={UI.text}>{"Deny"}</text>
					</box>
				</box>
			</box>
		</Show>
	);
}
