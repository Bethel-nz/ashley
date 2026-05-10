import { Show, createMemo } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../context";
import { StateTab } from "./tabs/StateTab";
import { PlanTab } from "./tabs/PlanTab";
import { MemoryTab } from "./tabs/MemoryTab";
import { ToolsTab } from "./tabs/ToolsTab";
import { IdleTab } from "./tabs/IdleTab";
import { PromptTab } from "./tabs/PromptTab";

export const TABS = [
	{ id: "state", label: "state" },
	{ id: "plan", label: "plan" },
	{ id: "memory", label: "memory" },
	{ id: "tools", label: "tools" },
	{ id: "idle", label: "idle" },
	{ id: "prompt", label: "prompt" },
] as const;

export function Inspector() {
	const { state, actions } = useTui();

	const ActiveTab = createMemo(() => {
		switch (state.inspectorTab) {
			case "state": return StateTab;
			case "plan": return PlanTab;
			case "memory": return MemoryTab;
			case "tools": return ToolsTab;
			case "idle": return IdleTab;
			case "prompt": return PromptTab;
			default: return StateTab;
		}
	});

	return (
		<box flexDirection="column" flexGrow={1} backgroundColor="#000000">
			{/* Tab Header */}
			<box flexDirection="row" borderBottom borderColor="#FFFFFF" backgroundColor="#000000">
				{TABS.map((t) => (
					<box
						paddingX={1}
						paddingY={0}
						borderRight
						borderColor="#FFFFFF"
						backgroundColor={state.inspectorTab === t.id ? "#FFFFFF" : "#000000"}
						onClick={() => actions.setInspectorTab(t.id)}
					>
						<text color={state.inspectorTab === t.id ? "#000000" : "#FFFFFF"}>
							<Show when={state.inspectorTab !== t.id}>
								<text color="#64748B" attributes={TextAttributes.DIM}>{`^${t.label[0]} `}</text>
							</Show>
							<b>{t.label}</b>
						</text>
					</box>
				))}
				<box flexGrow={1} />
				<box paddingX={1}>
					<text color="#64748B" attributes={TextAttributes.DIM}>
						<i>{`inspecting ${state.inspectorTab}`}</i>
					</text>
				</box>
			</box>

			{/* Tab Body */}
			<box flexGrow={1} overflow="scroll" padding={1}>
				<ActiveTab />
			</box>
		</box>
	);
}
