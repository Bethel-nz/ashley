import { Switch, Match, For, Show } from "solid-js";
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

export function Inspector(props: { layout?: "full" | "drawer" }) {
	const { state, actions } = useTui();
	const dims = useTerminalDimensions();
	const drawer = () => props.layout === "drawer";
	const compact = () => drawer() || dims().width < 86;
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
							width={drawer() ? undefined : tabWidth() ?? t.width}
							flexBasis={drawer() ? 0 : undefined}
							flexGrow={drawer() ? 1 : 0}
							paddingX={1}
							justifyContent="center"
							backgroundColor={state.inspectorTab === t.id ? UI.panelRaised : drawer() ? UI.panel : UI.bg}
							onMouseDown={() => actions.setInspectorTab(t.id)}
							borderColor={UI.borderSoft}
						>
							<text fg={state.inspectorTab === t.id ? UI.text : UI.muted}>
								<strong>
									{compact() ? (state.inspectorTab === t.id ? t.label.slice(0, drawer() ? 4 : 5) : `^${t.key}`) : `${state.inspectorTab !== t.id ? `^${t.key} ` : ""}${t.label}`}
								</strong>
							</text>
						</box>
					)}
				</For>
				<Show when={!drawer()}>
					<box flexGrow={1} />
					{compact() ? null : (
						<box paddingX={2}>
							<text fg={UI.muted}>
								<em>{`inspect ${state.inspectorTab}`}</em>
							</text>
						</box>
					)}
				</Show>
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
						<StateTab vertical={drawer()} />
					</Match>
					<Match when={state.inspectorTab === "plan"}>
						<PlanTab vertical={drawer()} />
					</Match>
					<Match when={state.inspectorTab === "memory"}>
						<MemoryTab vertical={drawer()} />
					</Match>
					<Match when={state.inspectorTab === "idle"}>
						<IdleTab vertical={drawer()} />
					</Match>
					<Match when={state.inspectorTab === "prompt"}>
						<PromptTab vertical={drawer()} />
					</Match>
					<Match when={state.inspectorTab === "tools"}>
						<ToolsTab vertical={drawer()} />
					</Match>
				</Switch>
			</scrollbox>
		</box>
	);
}
