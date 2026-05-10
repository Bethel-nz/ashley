import { Show, For } from "solid-js";
import { useTui } from "../context";
import { useKeyboard } from "@opentui/solid";

export function ApprovalDialog() {
	const { state, actions } = useTui();

	useKeyboard((key) => {
		if (!state.pendingApproval) return;
		
		if (key.name === "y") {
			key.preventDefault();
			actions.approveTool();
		} else if (key.name === "n") {
			key.preventDefault();
			actions.denyTool();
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
				bottom={4}
				left="10%"
				right="35%"
				backgroundColor="#000000"
			>
				<box flexDirection="row" gap={1} alignItems="center">
					<text color="#FFFFFF">
						<b>{"APPROVAL REQUIRED"}</b>
					</text>
					<text color="#64748B">
						{state.pendingApproval?.name}
					</text>
				</box>

				<Show when={state.pendingApproval?.input}>
					<box flexDirection="column" gap={0} paddingLeft={2} borderLeft borderColor="#64748B">
						<For
							each={Object.entries(state.pendingApproval?.input ?? {})}
						>
							{([key, value]) => (
								<box flexDirection="row" gap={1}>
									<text color="#64748B">{key}:</text>
									<text color="#FFFFFF" wrap>
										{JSON.stringify(value).slice(0, 100)}
									</text>
								</box>
							)}
						</For>
					</box>
				</Show>

				<box flexDirection="row" gap={2} marginTop={1}>
					<box flexDirection="row" gap={1}>
						<text color="#FFFFFF"><b>{"[Y]"}</b></text>
						<text color="#FFFFFF">{"Approve"}</text>
					</box>
					<box flexDirection="row" gap={1}>
						<text color="#FFFFFF"><b>{"[N]"}</b></text>
						<text color="#FFFFFF">{"Deny"}</text>
					</box>
				</box>
			</box>
		</Show>
	);
}
