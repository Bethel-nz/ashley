import { Switch, Match } from "solid-js";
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
							<b>
								{state.inspectorTab !== t.id ? `^${t.label[0]} ` : ""}
								{t.label}
							</b>
						</text>
					</box>
				))}
				<box flexGrow={1} />
				<box paddingX={1}>
					<text color="#737373" attributes={TextAttributes.DIM}>
						<i>{`inspecting ${state.inspectorTab}`}</i>
					</text>
				</box>
			</box>

			{/* Tab Body */}
			<scrollbox
				flexGrow={1}
				minHeight={0}
				stickyScroll={false}
				viewportCulling
				backgroundColor="#000000"
				padding={1}
			>
				<Switch>
					<Match when={state.inspectorTab === "state"}>
						<StateTab />
					</Match>
					<Match when={state.inspectorTab === "plan"}>
						<PlanTab />
					</Match>
					<Match when={state.inspectorTab === "memory"}>
						<MemoryTab />
					</Match>
					<Match when={state.inspectorTab === "idle"}>
						<IdleTab />
					</Match>
					<Match when={state.inspectorTab === "prompt"}>
						<PromptTab />
					</Match>
					<Match when={true}>
						<ToolsTab />
					</Match>
				</Switch>
			</scrollbox>
		</box>
	);
}
