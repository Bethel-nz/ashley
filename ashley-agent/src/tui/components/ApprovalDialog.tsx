import { Show, For, createSignal, createEffect } from "solid-js";
import { useTimeline } from "@opentui/solid";
import { useTui } from "../context";

export function ApprovalDialog() {
	const { state } = useTui();
	const [opacity, setOpacity] = createSignal(0);
	const timeline = useTimeline({
		duration: 200,
	});

	createEffect(() => {
		if (state.pendingApproval) {
			timeline.add({ opacity: 0 }, {
				opacity: 1,
				duration: 200,
				ease: "easeOutQuad",
				onUpdate: (anim) => setOpacity(anim.targets[0].opacity),
			});
		} else {
			setOpacity(0);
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
				bottom={2}
				left={4}
				width={60}
				backgroundColor="#000000"
				style={{ opacity: opacity() }}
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
					<box flexDirection="column" gap={0} paddingLeft={2} borderLeft borderColor="#334155">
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
						<text color="#64748B">{"Approve"}</text>
					</box>
					<box flexDirection="row" gap={1}>
						<text color="#FFFFFF"><b>{"[N]"}</b></text>
						<text color="#64748B">{"Deny"}</text>
					</box>
				</box>
			</box>
		</Show>
	);
}
