import { Show, For } from "solid-js";
import { useTui } from "../context";
import { useKeyboard } from "@opentui/solid";
import { TextAttributes } from "@opentui/core";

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
				borderColor="#FFFFFF"
				padding={1}
				gap={1}
				position="absolute"
				top="35%"
				left="20%"
				right="20%"
				backgroundColor="#000000"
			>
				<box flexDirection="row" gap={1} alignItems="center">
					<text color="#FFFFFF">
						<strong>{"APPROVAL REQUIRED"}</strong>
					</text>
					<text color="#737373" attributes={TextAttributes.DIM}>
						{state.pendingApproval?.name}
					</text>
				</box>

				<Show when={state.pendingApproval?.input}>
					<box flexDirection="column" gap={0} paddingLeft={2} borderLeft borderColor="#737373">
						<For
							each={Object.entries(state.pendingApproval?.input ?? {})}
						>
							{([key, value]) => (
								<box flexDirection="row" gap={1}>
									<text color="#737373" attributes={TextAttributes.DIM}>{key}:</text>
									<text color="#FFFFFF" wrap="wrap">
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
						backgroundColor="#202020"
						onMouseDown={() => actions.resolveApproval(true)}
					>
						<text color="#FFFFFF"><strong>{"[Y]"}</strong></text>
						<text color="#FFFFFF">{"Approve"}</text>
					</box>
					<box
						focusable
						flexDirection="row"
						gap={1}
						paddingX={1}
						backgroundColor="#202020"
						onMouseDown={() => actions.resolveApproval(false)}
					>
						<text color="#FFFFFF"><strong>{"[N]"}</strong></text>
						<text color="#FFFFFF">{"Deny"}</text>
					</box>
				</box>
			</box>
		</Show>
	);
}
