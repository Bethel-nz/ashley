import { Show, For } from "solid-js";
import { useTui } from "../context";

export function ApprovalDialog() {
	const { state } = useTui();

	return (
		<Show when={state.pendingApproval}>
			<box
				flexDirection="column"
				border
				borderColor="#D4D4D4"
				paddingX={2}
				paddingY={1}
				gap={1}
				position="absolute"
				top="32%"
				left="20%"
				right="20%"
				backgroundColor="#0B0B0B"
			>
				<box flexDirection="row" gap={1} alignItems="center">
					<text color="#F5F5F5">
						<b>{"APPROVAL REQUIRED"}</b>
					</text>
					<text color="#A3A3A3">
						{state.pendingApproval?.name}
					</text>
				</box>

				<Show when={state.pendingApproval?.input}>
					<box
						flexDirection="column"
						gap={0}
						paddingX={1}
						paddingY={1}
						border
						borderColor="#404040"
						backgroundColor="#171717"
					>
						<For
							each={Object.entries(state.pendingApproval?.input ?? {})}
						>
							{([key, value]) => (
								<box flexDirection="row" gap={1}>
									<text color="#737373">{key}:</text>
									<text color="#E5E5E5" wrap>
										{JSON.stringify(value).slice(0, 100)}
									</text>
								</box>
							)}
						</For>
					</box>
				</Show>

				<box flexDirection="row" gap={2} marginTop={1}>
					<box flexDirection="row" gap={1}>
						<text color="#F5F5F5"><b>{"Y"}</b></text>
						<text color="#A3A3A3">{"approve"}</text>
					</box>
					<box flexDirection="row" gap={1}>
						<text color="#F5F5F5"><b>{"N"}</b></text>
						<text color="#A3A3A3">{"deny"}</text>
					</box>
					<box flexDirection="row" gap={1}>
						<text color="#737373">{"Esc"}</text>
						<text color="#737373">{"cancel"}</text>
					</box>
				</box>
			</box>
		</Show>
	);
}
