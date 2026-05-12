import { Switch, Match, For } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../context";
import { StateTab } from "./tabs/StateTab";
import { PlanTab } from "./tabs/PlanTab";
import { MemoryTab } from "./tabs/MemoryTab";
import { ToolsTab } from "./tabs/ToolsTab";
import { IdleTab } from "./tabs/IdleTab";
import { PromptTab } from "./tabs/PromptTab";

export const TABS = [
	{ id: "state", label: "state", key: "s", width: 14 },
	{ id: "plan", label: "plan", key: "p", width: 14 },
	{ id: "memory", label: "memory", key: "m", width: 16 },
	{ id: "tools", label: "tools", key: "t", width: 14 },
	{ id: "idle", label: "idle", key: "i", width: 14 },
	{ id: "prompt", label: "prompt", key: "r", width: 16 },
] as const;

export function Inspector() {
	const { state, actions } = useTui();

	return (
		<box flexDirection="column" flexGrow={1} backgroundColor="#000000">
			{/* Tab header. Compact so it does not steal rows from the inspector body. */}
			<box
				flexDirection="row"
				borderBottom
				borderColor="#202020"
				backgroundColor="#000000"
				height={2}
				alignItems="center"
			>
				<For each={TABS}>
					{(t) => (
						<box
							width={t.width}
							paddingX={1}
							backgroundColor={state.inspectorTab === t.id ? "#202020" : "#000000"}
							onMouseDown={() => actions.setInspectorTab(t.id)}
							borderRight
							borderColor="#202020"
						>
							<text color="#FFFFFF">
								<strong>
									{state.inspectorTab !== t.id ? `^${t.key} ` : ""}
									{t.label}
								</strong>
							</text>
						</box>
					)}
				</For>
				<box flexGrow={1} />
				<box paddingX={2}>
					<text color="#737373" attributes={TextAttributes.DIM}>
						<em>{`inspect ${state.inspectorTab}`}</em>
					</text>
				</box>
			</box>

			{/* Tab body */}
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
					<Match when={state.inspectorTab === "tools"}>
						<ToolsTab />
					</Match>
				</Switch>
			</scrollbox>
		</box>
	);
}
