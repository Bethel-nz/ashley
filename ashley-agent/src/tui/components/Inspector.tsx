import { Switch, Match, For } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useTui } from "../context";
import { UI } from "./ui";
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
	const dims = useTerminalDimensions();
	const compact = () => dims().width < 86;
	const tabWidth = () => (compact() ? 7 : undefined);

	return (
		<box flexDirection="column" flexGrow={1} backgroundColor={UI.bg}>
			{/* Tab header. Compact so it does not steal rows from the inspector body. */}
			<box
				flexDirection="row"
				borderColor={UI.borderSoft}
				backgroundColor={UI.bg}
				height={2}
				alignItems="center"
			>
				<For each={TABS}>
					{(t) => (
						<box
							width={tabWidth() ?? t.width}
							paddingX={1}
							backgroundColor={state.inspectorTab === t.id ? UI.panelRaised : UI.bg}
							onMouseDown={() => actions.setInspectorTab(t.id)}
							borderColor={UI.borderSoft}
						>
							<text fg={state.inspectorTab === t.id ? UI.text : UI.muted}>
								<strong>
									{compact() ? (state.inspectorTab === t.id ? t.label.slice(0, 5) : `^${t.key}`) : `${state.inspectorTab !== t.id ? `^${t.key} ` : ""}${t.label}`}
								</strong>
							</text>
						</box>
					)}
				</For>
				<box flexGrow={1} />
				{compact() ? null : (
					<box paddingX={2}>
						<text fg={UI.muted}>
							<em>{`inspect ${state.inspectorTab}`}</em>
						</text>
					</box>
				)}
			</box>

			{/* Tab body */}
			<scrollbox
				flexGrow={1}
				minHeight={0}
				stickyScroll={false}
				viewportCulling
				backgroundColor={UI.bg}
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
