import type { ToolRegistry } from "./registry";

export const TOOL_GROUPS: Record<string, string[]> = {
	memory: [
		"remember_fact",
		"correct_fact",
		"forget_fact",
		"search_chats",
		"recall_full_history",
		"search_memory_scoped",
		"query_memory_by_date",
	],
	filesystem: [
		"find_file",
		"read_file",
		"write_file",
		"list_edits",
		"revert_edit",
		"grep_file",
		"get_file_outline",
		"index_filesystem",
		"ingest_document",
		"scan_photos",
	],
	web: [
		"search_web",
		"browser_task",
		"research_task",
		"search_papers",
	],
	browser: [
		"browser_task",
		"navigate",
		"back",
		"forward",
		"click",
		"hover",
		"type",
		"scroll",
		"find",
		"tab",
		"snapshot",
		"console_logs",
		"network_requests",
		"save_page",
	],
	system: [
		"get_weather",
		"get_active_app",
		"observe_screen",
		"start_screen_watch",
		"stop_screen_watch",
		"window_control",
		"control_window",
		"mouse_action",
	],
	planning: [
		"plan_and_run",
		"create_goal",
		"list_goals",
		"update_goal_progress",
		"create_reminder",
		"create_commitment",
		"propose_commitment",
		"list_commitments",
		"update_commitment",
		"mark_commitment_done",
		"list_plans",
		"get_plan",
		"resume_plan",
	],
	communication: [
		"notify",
		"run_shortcut",
		"queue_shortcut",
		"remember_contact",
		"lookup_contact",
		"list_contacts",
	],
	meta: [
		"evaluate_own_response",
		"observe_personality",
		"request_user_input",
		"yield_to_human",
		"write_output",
		"propose_tool",
		"approve_tool",
		"reject_tool",
		"consult_tool_manager",
	],
	extensions: ["run_extension", "list_extensions", "save_extension"],
	wiki: ["list_wiki", "read_wiki", "browse_history"],
};

export const TOOL_GROUP_DESCRIPTIONS: Record<string, string> = {
	memory: "Long-term facts, recent chats, scoped memory, and date-based recall.",
	filesystem: "Find, read, write, grep, outline, index, and inspect local files.",
	web: "Web search, research, papers, and high-level browser/research tasks.",
	browser: "Direct browser automation controls for a page/session.",
	system: "Weather, active app, screen observation, windows, and mouse actions.",
	planning: "Plans, goals, reminders, commitments, and resumable task execution.",
	communication: "Notifications, shortcuts, and contacts.",
	meta: "Self-review, personality observation, human handoff, and proposed tools.",
	extensions: "Saved extension discovery, execution, and creation.",
	wiki: "Local wiki/documentation topics and compiled knowledge notes.",
};

export const CORE_TOOLS = new Set([
	"load_tool_group",
	"eject_tool_group",
	"consult_tool_manager",
	"get_date_time",
	"get_weather",
	"get_active_app",
	"remember_fact",
	"search_chats",
	"recall_full_history",
	"list_extensions",
	"run_extension",
]);

export function toolGroupCatalog() {
	return Object.entries(TOOL_GROUPS).map(([name, tools]) => ({
		name,
		description: TOOL_GROUP_DESCRIPTIONS[name] ?? "",
		tools,
	}));
}

export function toolNamesForGroup(groupName: string): string[] {
	return TOOL_GROUPS[groupName] ?? [];
}

/** Reverse map: which group does a given tool belong to? */
export const TOOL_TO_GROUP: Map<string, string> = new Map(
	Object.entries(TOOL_GROUPS).flatMap(([group, tools]) =>
		tools.map((t) => [t, group] as const),
	),
);

export function registerToolGroupLoader(registry: ToolRegistry): void {
	registry.register({
		name: "load_tool_group",
		description:
			"Load a focused group of tools into the current turn. " +
			"Use this before attempting work that needs tools outside the core set. " +
			`Available groups: ${Object.keys(TOOL_GROUPS).join(", ")}. ` +
			"Use group_name='catalog' to list groups without loading anything.",
		input_schema: {
			type: "object",
			properties: {
				group_name: {
					type: "string",
					description: "Tool group to load, or 'catalog' to inspect available groups.",
					enum: ["catalog", ...Object.keys(TOOL_GROUPS)],
				},
				reason: {
					type: "string",
					description: "Short reason this group is needed.",
				},
			},
			required: ["group_name"],
		},
		requiresApproval: false,
		mode: "live",
		isProposed: false,
		execute: async (input) => {
			const groupName = String(input.group_name ?? "");
			if (groupName === "catalog") {
				return { groups: toolGroupCatalog() };
			}
			const tools = toolNamesForGroup(groupName);
			if (tools.length === 0) {
				return {
					error: `Unknown tool group "${groupName}".`,
					groups: toolGroupCatalog(),
				};
			}
			return {
				group: groupName,
				description: TOOL_GROUP_DESCRIPTIONS[groupName] ?? "",
				tools,
				message: `Tool group "${groupName}" is now available for this turn.`,
			};
		},
	});

	registry.register({
		name: "eject_tool_group",
		description:
			"Unload a previously loaded tool group to shrink the context window. " +
			"Call this when you are DONE with a group's tools so the next turn stays lean. " +
			`Ejectable groups: ${Object.keys(TOOL_GROUPS).join(", ")}.`,
		input_schema: {
			type: "object",
			properties: {
				group_name: {
					type: "string",
					description: "Tool group to unload.",
					enum: Object.keys(TOOL_GROUPS),
				},
			},
			required: ["group_name"],
		},
		requiresApproval: false,
		mode: "live",
		isProposed: false,
		execute: async (input) => {
			const groupName = String(input.group_name ?? "");
			const tools = toolNamesForGroup(groupName);
			if (tools.length === 0) {
				return {
					error: `Unknown tool group "${groupName}".`,
					groups: toolGroupCatalog(),
				};
			}
			return {
				group: groupName,
				ejected: tools,
				message: `Tool group "${groupName}" removed from active set.`,
			};
		},
	});
}
