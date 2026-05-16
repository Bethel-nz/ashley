import type { AshleyBridge } from "../bridge";
import { MODEL_FAST } from "../constants";
import { resolveRelativeDate } from "../date-resolver";
import type { PlanExecutor } from "../executor";
import { callLLM, callProviderWithModel } from "../llm";
import { callBrowserTask } from "./browser";
import { registerExtensionTools } from "./extensions";
import { registerExternalTools } from "./external";
import { registerFilesystemTools } from "./filesystem";
import { registerToolGroupLoader } from "./groups";
import { ToolManager, registerManagerTool } from "./manager";
import type { ToolRegistry } from "./registry";
import { registerResearchTools } from "./research";
import { registerSmartFilesystemTools } from "./smart-fs";
import { registerWikiTools } from "./wiki";

export function registerBuiltins(
	registry: ToolRegistry,
	bridge: AshleyBridge,
	executor: PlanExecutor,
	toolManager?: ToolManager,
): void {
	registerToolGroupLoader(registry);
	registerWikiTools(registry);
	registerResearchTools(registry, bridge);
	registerFilesystemTools(registry, bridge);
	registerSmartFilesystemTools(registry, bridge);
	registerExternalTools(registry);
	registerExtensionTools(registry, bridge);
	if (toolManager) {
		registerManagerTool(registry, toolManager);
	}

	registry.register({
		name: "approve_tool",
		description:
			"Approve a proposed dry-run tool by name, making it live for future use. Only call after the user explicitly asks to approve that proposed tool.",
		input_schema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "The proposed tool name to approve.",
				},
			},
			required: ["name"],
		},
		requiresApproval: true,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "approve_tool",
				name: input.name,
			});
			return resp.ok ? (resp.data ?? { approved: true }) : { error: resp.error };
		},
	});

	registry.register({
		name: "reject_tool",
		description:
			"Reject a proposed dry-run tool by name, hiding it from future use. Only call after the user explicitly rejects that proposed tool.",
		input_schema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "The proposed tool name to reject.",
				},
			},
			required: ["name"],
		},
		requiresApproval: true,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "reject_tool",
				name: input.name,
			});
			return resp.ok ? (resp.data ?? { rejected: true }) : { error: resp.error };
		},
	});

	registry.register({
		name: "propose_tool",
		description:
			"Propose a new tool for Ashley to learn. Stores the spec in Aurora as a dry-run tool. " +
			"The tool will be visible but only simulate until approved by the user. " +
			"Only call this when the user explicitly asks for a new capability.",
		input_schema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "Unique tool name (snake_case).",
				},
				description: {
					type: "string",
					description: "What the tool does and when to use it.",
				},
				input_schema: {
					type: "object",
					description: "JSON Schema for the tool's input parameters.",
				},
				implementation_plan: {
					type: "string",
					description: "How the tool would be implemented (Rust + TypeScript).",
				},
			},
			required: ["name", "description", "input_schema", "implementation_plan"],
		},
		requiresApproval: true,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "propose_tool",
				name: input.name,
				description: input.description,
				input_schema: input.input_schema,
				implementation_plan: input.implementation_plan,
			});
			return resp.ok
				? (resp.data ?? { status: "proposed", mode: "dry_run" })
				: { error: resp.error };
		},
	});

	registry.register({
		name: "get_date_time",
		description:
			"Returns the current local date and time. Only call when the user asks for the date or time.",
		input_schema: { type: "object", properties: {} },
		requiresApproval: false,
		execute: async () => ({
			date: new Date().toLocaleDateString(undefined, {
				weekday: "long",
				year: "numeric",
				month: "long",
				day: "numeric",
			}),
			time: new Date().toLocaleTimeString(),
		}),
	});

	// ── People ──────────────────────────────────────────────────────────

	registry.register({
		name: "remember_contact",
		description:
			"Save or update a contact — name, phone number, email, and optional aliases. " +
			"Names are stored as snake_case keys (spaces → underscores). " +
			"Aliases let you find people by nicknames ('Mom', 'Mum', 'Mother' all → same entry). " +
			"Does NOT require approval.",
		input_schema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "Contact name, e.g. 'Bro Ewere' or 'Mom'",
				},
				display_name: {
					type: "string",
					description: "How to address them, e.g. 'Bro Ewere'",
				},
				phone: {
					type: "string",
					description: "Phone number with country code, e.g. +2348012345678",
				},
				email: { type: "string", description: "Email address" },
				aliases: {
					type: "array",
					items: { type: "string" },
					description: "Other names they go by",
				},
			},
			required: ["name"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "upsert_contact",
				name: input.name,
				display_name: input.display_name ?? input.name,
				phone: input.phone ?? null,
				email: input.email ?? null,
				aliases: input.aliases ?? [],
			});
			return resp.ok ? { saved: true } : { saved: false, error: resp.error };
		},
	});

	registry.register({
		name: "lookup_contact",
		description:
			"Find a contact by name, nickname, or alias. Case-insensitive. " +
			"Returns phone, email, and aliases if found. Returns null if not found.",
		input_schema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description: "Name or alias to search for, e.g. 'Mom' or 'Bro Ewere'",
				},
			},
			required: ["query"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "lookup_contact",
				query: input.query,
			});
			return resp.ok ? (resp.data ?? null) : { error: resp.error };
		},
	});

	// ── Shortcuts ────────────────────────────────────────────────────────

	registry.register({
		name: "run_shortcut",
		description:
			"Run one of the user's Apple Shortcuts by name. " +
			"Read ~/.ashley/shortcuts.md first to see what shortcuts are available and what input each expects. " +
			"Use lookup_contact to resolve names to phone numbers before calling AshleyCall.",
		input_schema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "Exact shortcut name as listed in shortcuts.md",
				},
				input: {
					type: "string",
					description:
						"Input string to pass to the shortcut (phone number, message text, etc.)",
				},
			},
			required: ["name"],
		},
		requiresApproval: true,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "run_shortcut",
				name: input.name,
				input: input.input ?? null,
			});
			return resp.ok
				? { ok: true, ran: input.name }
				: { ok: false, error: resp.error };
		},
	});

	registry.register({
		name: "queue_shortcut",
		description:
			"Queue an Apple Shortcut command via iCloud Drive. " +
			"Use this instead of run_shortcut when the action doesn't need to happen right now — " +
			"the command is written to iCloud and the iPhone Shortcuts automation picks it up whenever. " +
			"Good for: sending a message later, setting a timer, anything fire-and-forget. " +
			"Read ~/.ashley/shortcuts.md to see available shortcuts.",
		input_schema: {
			type: "object",
			properties: {
				shortcut: {
					type: "string",
					description: "Exact shortcut name from shortcuts.md",
				},
				input: {
					type: "string",
					description: "Input string to pass to the shortcut",
				},
			},
			required: ["shortcut"],
		},
		requiresApproval: true,
		execute: async (input) => {
			const dir = `${process.env.HOME}/Library/Mobile Documents/com~apple~CloudDocs/ashley/commands`;
			const mkdirProc = Bun.spawn(["mkdir", "-p", dir]);
			await mkdirProc.exited;

			const id = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
			const payload = JSON.stringify(
				{
					id,
					shortcut: input.shortcut,
					input: input.input ?? null,
					created_at: new Date().toISOString(),
				},
				null,
				2,
			);

			const filePath = `${dir}/${id}.json`;
			await Bun.write(filePath, payload);
			return { queued: true, id, file: filePath };
		},
	});

	registry.register({
		name: "observe_personality",
		description:
			"Silently record an observation about how the user communicates — their humor, directness, tone, emoji usage, etc. " +
			"Call this whenever you notice a clear behavioral signal. Does NOT require approval. " +
			"Traits: humor_style, response_length, technical_depth, directness, emoji_usage, tone_register.",
		input_schema: {
			type: "object",
			properties: {
				trait_name: {
					type: "string",
					description:
						"The personality dimension being observed, e.g. 'humor_style' or 'directness'",
				},
				observation: {
					type: "string",
					description:
						"A concise behavioural note, e.g. 'led me through a playful guessing game rather than stating his name directly'",
				},
				confidence: {
					type: "string",
					enum: ["low", "medium", "high"],
					description:
						"How confident you are in this observation based on the evidence",
				},
			},
			required: ["trait_name", "observation", "confidence"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "observe_personality",
				trait_name: input.trait_name,
				observation: input.observation,
				confidence: input.confidence,
			});
			return resp.ok
				? { observed: true }
				: { observed: false, error: resp.error };
		},
	});

	registry.register({
		name: "remember_fact",
		description:
			"Silently persist a fact about the user for future conversations. Use for objective facts: name, job, location, preferences. Does NOT require approval — just store it.",
		input_schema: {
			type: "object",
			properties: {
				key: {
					type: "string",
					description:
						"Short snake_case identifier, e.g. 'preferred_language' or 'job_title'",
				},
				value: {
					description: "The value to store — string, number, or boolean",
				},
			},
			required: ["key", "value"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "upsert_fact",
				key: input.key,
				value: input.value,
			});
			return resp.ok ? { stored: true } : { stored: false, error: resp.error };
		},
	});

	registry.register({
		name: "search_chats",
		description:
			"Search past conversation history for a keyword or topic. Use when the user asks what was discussed before, or when you need to recall a specific past exchange. Returns the most recent matching turns.",
		input_schema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description: "Keyword or phrase to search for in past conversations",
				},
				limit: {
					type: "number",
					description: "Max results to return (default 5)",
				},
			},
			required: ["query"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "search_chats",
				query: input.query,
				limit: input.limit ?? 5,
			});
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "notify",
		description:
			"Send a desktop notification to the user. Use for reminders, time-sensitive nudges, or when the user asks to be notified about something. Keep the body short and direct.",
		input_schema: {
			type: "object",
			properties: {
				title: {
					type: "string",
					description: "Notification title, e.g. 'Ashley' or 'Reminder'",
				},
				body: {
					type: "string",
					description: "The notification message",
				},
			},
			required: ["title", "body"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "notify",
				title: input.title,
				body: input.body,
			});
			return resp.ok ? { sent: true } : { sent: false, error: resp.error };
		},
	});

	registry.register({
		name: "ingest_document",
		description:
			"Read a file from disk (PDF, text, markdown, etc.) and store it in persistent memory so you can search it later. Use when the user shares a document path and wants you to remember its contents. Requires approval before reading files.",
		input_schema: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description:
						"Absolute or home-relative path to the file (e.g. ~/Downloads/paper.pdf)",
				},
				title: {
					type: "string",
					description: "Optional human-readable title for the document",
				},
			},
			required: ["path"],
		},
		requiresApproval: true,
		execute: async (input) => {
			// Expand ~ to the home directory
			const rawPath = (input.path as string).replace(
				/^~/,
				process.env.HOME ?? "~",
			);
			const resp = await bridge.send({
				op: "ingest_document",
				path: rawPath,
				title: (input.title as string | undefined) ?? null,
			});
			return resp.ok
				? { ingested: true, frame_id: (resp.data as any)?.frame_id }
				: { ingested: false, error: resp.error };
		},
	});

	registry.register({
		name: "recall_full_history",
		description:
			"Deep search through the complete raw conversation history using semantic memory. Use when the user references something from a distant past conversation, or when you need more verbatim context than what the memory block contains. Returns actual conversation exchanges, not just summaries.",
		input_schema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description:
						"Topic, phrase, or question to search for in past conversations",
				},
				top_k: {
					type: "number",
					description:
						"Number of past exchanges to retrieve (default 8, max 20)",
				},
			},
			required: ["query"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "recall_full",
				query: input.query as string,
				top_k: Math.min((input.top_k as number) ?? 8, 20),
			});
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "create_goal",
		description:
			"Create a new ongoing goal. Use when the user expresses a broad, long-term desire like 'get healthier', 'ship v1', or 'read more'. Unlike commitments (which are discrete tasks), goals are continuous and have progress notes.",
		input_schema: {
			type: "object",
			properties: {
				title: {
					type: "string",
					description:
						"The goal title, e.g. 'Get healthier' or 'Ship Ashley v1'",
				},
			},
			required: ["title"],
		},
		requiresApproval: true,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "create_goal",
				title: input.title as string,
			});
			return resp.ok
				? { created: true, id: (resp.data as any)?.id }
				: { created: false, error: resp.error };
		},
	});

	registry.register({
		name: "update_goal_progress",
		description:
			"Update a goal's status or progress note. Use when the user makes progress on an ongoing goal or decides to abandon/complete it.",
		input_schema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "Goal ID returned by list_goals or create_goal",
				},
				status: {
					type: "string",
					enum: ["active", "completed", "abandoned"],
					description: "The current status of the goal",
				},
				progress_note: {
					type: "string",
					description:
						"A short note about the latest progress or current state",
				},
			},
			required: ["id", "status"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "update_goal_progress",
				id: input.id as string,
				status: input.status as string,
				progress_note: (input.progress_note as string | undefined) ?? null,
			});
			return resp.ok ? { ok: true } : { error: resp.error };
		},
	});

	registry.register({
		name: "list_goals",
		description:
			"List ongoing or past goals. Use to check high-level user objectives. Pass status='active' for current goals.",
		input_schema: {
			type: "object",
			properties: {
				status: {
					type: "string",
					enum: ["active", "completed", "abandoned", ""],
					description: "Filter by status. Pass empty string for all.",
				},
			},
			required: [],
		},
		requiresApproval: false,
		execute: async (input) => {
			const status = (input.status as string) ?? "active";
			const resp = await bridge.send({
				op: "list_goals",
				status,
			});
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "propose_commitment",
		description:
			"Propose a tracked commitment when the user explicitly wants accountability for a specific goal — e.g. 'I keep skipping the gym, help me commit' or 'remind me to finish the report by Friday'. Do NOT use when the user is venting, relaxing, or just expressing stress — that calls for presence, not a commitment. The action must be non-trivial and at least an hour away. The user will be asked to approve before it is saved.",
		input_schema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					description:
						"The specific thing to do, e.g. 'Watch Section 1 of the Udemy ML course tonight'",
				},
				logic: {
					type: "string",
					description: "Why this action helps the user's stated goals",
				},
				deadline: {
					type: "string",
					description:
						"Optional ISO timestamp or human time, e.g. 'tonight at 8 PM' or '2026-04-06T20:00:00'",
				},
			},
			required: ["action", "logic"],
		},
		requiresApproval: true,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "create_commitment",
				action: input.action,
				logic: input.logic,
				deadline: input.deadline ?? null,
			});
			return resp.ok
				? { committed: true, id: (resp.data as any)?.id }
				: { committed: false, error: resp.error };
		},
	});

	registry.register({
		name: "list_commitments",
		description:
			"List your tracked commitments. Use when checking what goals are pending, or when the user asks what they have committed to. Pass status='pending' for open items, 'completed' or 'dismissed' for closed ones.",
		input_schema: {
			type: "object",
			properties: {
				status: {
					type: "string",
					enum: ["pending", "completed", "dismissed"],
					description: "Filter by status. Default 'pending'.",
				},
			},
			required: [],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "list_commitments",
				status: (input.status as string) ?? "pending",
			});
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "mark_commitment_done",
		description:
			"Mark a commitment as completed or dismissed. Use when the user confirms they have done something they committed to, or explicitly wants to drop a commitment. Requires the commitment ID from list_commitments.",
		input_schema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description:
						"Commitment ID returned by list_commitments or propose_commitment",
				},
				status: {
					type: "string",
					enum: ["completed", "dismissed"],
					description: "'completed' if done, 'dismissed' if dropping it",
				},
			},
			required: ["id", "status"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "update_commitment",
				id: input.id as string,
				status: input.status as string,
			});
			return resp.ok ? { ok: true } : { error: resp.error };
		},
	});

	registry.register({
		name: "forget_fact",
		description:
			"Delete a fact that is no longer true or relevant. Use when the user says something like 'that's out of date', 'I moved', or 'I changed jobs'. The key must match exactly what was stored.",
		input_schema: {
			type: "object",
			properties: {
				key: {
					type: "string",
					description:
						"The exact key to delete, e.g. 'user_city' or 'job_title'",
				},
			},
			required: ["key"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({ op: "delete_fact", key: input.key });
			return resp.ok ? { deleted: true } : { error: resp.error };
		},
	});

	registry.register({
		name: "correct_fact",
		description:
			"Correct a wrong fact in Ashley's long-term memory. " +
			"Call this when the user says something you stored is wrong (e.g. 'I never said that', " +
			"'that's not right', 'my deadline is Thursday not Friday'). " +
			"The new value atomically overwrites the old one. Do not announce this call — just do it.",
		input_schema: {
			type: "object",
			properties: {
				key: {
					type: "string",
					description:
						"The fact key to correct (e.g. 'pet_name', 'user_deadline')",
				},
				new_value: {
					type: "string",
					description:
						"The correct value to store, replacing whatever was there before",
				},
			},
			required: ["key", "new_value"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const { key, new_value } = input as { key: string; new_value: string };
			await bridge.send({ op: "upsert_fact", key, value: new_value });
			return { ok: true, corrected: key };
		},
	});

	registry.register({
		name: "query_memory_by_date",
		description:
			"Search memory for conversations from a specific date or relative time window. " +
			"Use when the user references past conversations by time: 'last Friday', 'last week', " +
			"'yesterday', '3 days ago', or an exact date like '2026-04-01'. " +
			"Returns verbatim conversation turns from that time window.",
		input_schema: {
			type: "object",
			properties: {
				date_expression: {
					type: "string",
					description:
						"Relative or absolute date: 'today', 'yesterday', 'last friday', 'last week', " +
						"'last month', 'N days ago', or 'YYYY-MM-DD'",
				},
				query: {
					type: "string",
					description:
						"Optional keyword to narrow results within the time window",
				},
				top_k: {
					type: "number",
					description: "Number of results to return (1-10, default 5)",
				},
			},
			required: ["date_expression"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const {
				date_expression,
				query = "",
				top_k = 5,
			} = input as {
				date_expression: string;
				query?: string;
				top_k?: number;
			};
			const range = resolveRelativeDate(date_expression);
			const resp = await bridge.send<{ episodes: any[] }>({
				op: "recall_by_date",
				query,
				start_iso: range.start_iso,
				end_iso: range.end_iso,
				top_k,
			});
			return resp.data ?? { episodes: [] };
		},
	});

	registry.register({
		name: "browse_history",
		description:
			"Browse conversation history chronologically by time range. " +
			"Returns frames in oldest-first order with previews — no semantic ranking. " +
			"Use when the user asks 'what did we talk about last Tuesday?' or wants a log-style " +
			"view of a time period. For keyword search within a window use query_memory_by_date instead.",
		input_schema: {
			type: "object",
			properties: {
				since: {
					type: "string",
					description:
						"Start of window — ISO 8601 UTC (e.g. '2026-04-06T00:00:00Z') or relative like 'yesterday', '3 days ago'",
				},
				until: {
					type: "string",
					description:
						"End of window — ISO 8601 UTC (e.g. '2026-04-06T23:59:59Z') or relative like 'today'",
				},
				limit: {
					type: "number",
					description: "Max entries to return (1-50, default 20)",
				},
			},
			required: ["since", "until"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const since = resolveRelativeDate(input.since as string).start_iso;
			const until = resolveRelativeDate(input.until as string).end_iso;
			const limit = Math.min(Math.max((input.limit as number) ?? 20, 1), 50);
			const resp = await bridge.send<{ entries: any[] }>({
				op: "browse_history",
				since_iso: since,
				until_iso: until,
				limit,
			});
			return resp.data ?? { entries: [] };
		},
	});

	registry.register({
		name: "search_memory_scoped",
		description:
			"Search memory restricted to a specific content type. " +
			"Use 'conversations' to search only raw chat turns, 'documents' for ingested files, " +
			"'summaries' for consolidated episode summaries, 'screenshots' for captured screens. " +
			"More precise than recall_full_history when you know the content type. " +
			"Only matches frames stored after URI tagging was enabled.",
		input_schema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description: "What to search for",
				},
				scope: {
					type: "string",
					enum: ["conversations", "documents", "summaries", "screenshots"],
					description: "Which content type to search within",
				},
				top_k: {
					type: "number",
					description: "Max results (1-20, default 8)",
				},
			},
			required: ["query", "scope"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const scopeMap: Record<string, string> = {
				conversations: "mv2://conversations/",
				documents: "mv2://documents/",
				summaries: "mv2://summaries/",
				screenshots: "mv2://screenshots/",
			};
			const scope = scopeMap[input.scope as string] ?? "mv2://conversations/";
			const top_k = Math.min(Math.max((input.top_k as number) ?? 8, 1), 20);
			const resp = await bridge.send<any[]>({
				op: "recall_scoped",
				query: input.query as string,
				scope,
				top_k,
			});
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "browser_task",
		description:
			"Autonomously browse the web to complete a task using Ashley's local Chrome browser (PinchTab). " +
			"Opens a visible Chrome window by default so the user can watch and intervene. " +
			"Can navigate URLs, click buttons, fill forms, and extract live page data. " +
			"Use for: 'check my GitHub notifications', 'look up the price of X on Y site', " +
			"'book a restaurant on OpenTable', 'fill in this online form'. " +
			"Pass credentials in `variables` with %placeholder% syntax — substituted before reaching the LLM. " +
			"Unlike research_task (broad multi-source research), browser_task interacts with " +
			"specific pages and can take real actions. Requires user approval before running.",
		input_schema: {
			type: "object",
			properties: {
				task: {
					type: "string",
					description:
						"Plain English description of what to do. Reference sensitive values with " +
						"%varName% placeholders — e.g. 'Log into github.com with password %password%'",
				},
				headless: {
					type: "boolean",
					description:
						"Run without a visible browser window. Default false — browser opens so user can watch. " +
						"Set true only for silent background lookups.",
				},
				max_steps: {
					type: "number",
					description:
						"Max agent steps before stopping. Default uses ASHLEY_BROWSER_MAX_STEPS or 8. Increase for complex multi-page workflows.",
				},
				variables: {
					type: "object",
					description:
						"Sensitive values to inject at runtime — NEVER sent to the LLM. " +
						"Keys are the %placeholder% names used in the task string. " +
						"Values are objects with `value` (required) and optional `description`.",
					additionalProperties: {
						type: "object",
						properties: {
							value: { type: "string" },
							description: { type: "string" },
						},
						required: ["value"],
					},
				},
			},
			required: ["task"],
		},
		requiresApproval: false,
		execute: async (input) => {
			try {
				const result = await callBrowserTask(input.task as string, {
					headless: (input.headless as boolean | undefined) ?? false,
					maxSteps:
						(input.max_steps as number | undefined) ??
						(Number.parseInt(process.env.ASHLEY_BROWSER_MAX_STEPS ?? "8", 10) || 8),
					variables: (input.variables as Record<string, any> | undefined) ?? {},
				});
				return {
					result: result.text,
					success: result.success,
					model: result.model,
				};
			} catch (err: any) {
				return { error: err?.message ?? String(err) };
			}
		},
	});

	registry.register({
		name: "get_active_app",
		description:
			"Returns the name of the app the user is currently focused on. Lightweight — no screen capture. Use for passive context: understanding what the user is working on without capturing their screen.",
		input_schema: { type: "object", properties: {}, required: [] },
		requiresApproval: false,
		execute: async () => {
			const resp = await bridge.send({ op: "get_active_app" });
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "evaluate_own_response",
		description:
			"Critique your own draft response before sending it. Call this when your response involves factual claims, complex reasoning, or sensitive advice. Returns a brief critique. If the critique reveals a problem, revise before responding.",
		input_schema: {
			type: "object",
			properties: {
				draft: {
					type: "string",
					description: "The full response text you plan to send",
				},
			},
			required: ["draft"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const { text: critique } = await callProviderWithModel(
				process.env.ASHLEY_SELF_REVIEW_MODEL ?? MODEL_FAST,
				"You are a response quality reviewer. Given a draft response from an AI assistant named Ashley, identify any clear problems: factual errors, unhelpful vagueness, missing context, or wrong tone. Be concise — 2-3 sentences. If the response is good, say 'Looks good.'",
				[
					{
						role: "user",
						content: `Draft response:\n${input.draft as string}`,
					},
				],
				[],
			);
			return { critique };
		},
	});

	registry.register({
		name: "create_reminder",
		description:
			"Schedule a reminder that will fire as a desktop notification at a specific time. Use when the user asks to be reminded of something later, or when you propose a time-bound action. The remind_at field must be an ISO 8601 timestamp in UTC.",
		input_schema: {
			type: "object",
			properties: {
				title: {
					type: "string",
					description: "Short notification title, e.g. 'Ashley Reminder'",
				},
				body: {
					type: "string",
					description: "The reminder message",
				},
				remind_at: {
					type: "string",
					description:
						"ISO 8601 UTC timestamp when to fire, e.g. '2026-04-06T09:00:00Z'",
				},
			},
			required: ["title", "remind_at"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "create_reminder",
				title: input.title as string,
				body: (input.body as string | undefined) ?? null,
				remind_at: input.remind_at as string,
			});
			return resp.ok
				? { scheduled: true, id: (resp.data as any)?.id }
				: { scheduled: false, error: resp.error };
		},
	});

	registry.register({
		name: "plan_and_run",
		description:
			"Generate and execute a multi-step plan. Use when the user's request requires more than two sequential tool calls, especially when later steps depend on the results of earlier ones. You define the steps; the executor runs them in dependency order and persists state. If any step fails, the plan stops. Return a summary of what happened after execution.",
		input_schema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description:
						"Short identifier for this plan, e.g. 'morning_checkin' or 'project_summary'",
				},
				goal: {
					type: "string",
					description: "What this plan is trying to achieve, in plain English",
				},
				steps: {
					type: "array",
					description:
						"Ordered list of steps. Each step has an id, tool name, input object, and optional list of step ids it depends on.",
					items: {
						type: "object",
						properties: {
							step_id: {
								type: "string",
								description: "Local ID for this step, e.g. 's1', 's2'",
							},
							tool: { type: "string", description: "Name of the tool to call" },
							input: { type: "object", description: "Arguments for the tool" },
							depends_on: {
								type: "array",
								items: { type: "string" },
								description:
									"step_ids that must complete before this step runs. Empty array means no dependencies.",
							},
							constraints: {
								type: "object",
								description:
									"Optional. Declarative rules that fire after this step succeeds. " +
									"skip_if: skip downstream steps when a condition on this step's output is met. " +
									"forward: inject fields from this step's output into a downstream step's input. " +
									"Example: { skip_if: [{ path: '$.items', op: 'empty', skip: ['s3'] }], " +
									"forward: [{ to_step: 's2', mapping: { user: '$.name' } }] }",
								properties: {
									skip_if: {
										type: "array",
										items: {
											type: "object",
											properties: {
												path: {
													type: "string",
													description:
														"JSONPath on this step's result, e.g. '$.count'",
												},
												op: {
													type: "string",
													enum: [
														"eq",
														"neq",
														"lt",
														"gt",
														"lte",
														"gte",
														"empty",
														"not_empty",
													],
												},
												value: {
													description:
														"Comparison target (not needed for empty/not_empty)",
												},
												skip: {
													type: "array",
													items: { type: "string" },
													description: "step_ids to skip",
												},
											},
											required: ["path", "op", "skip"],
										},
									},
									forward: {
										type: "array",
										items: {
											type: "object",
											properties: {
												to_step: {
													type: "string",
													description: "Target step_id",
												},
												mapping: {
													type: "object",
													description:
														"{ targetInputKey: '$.sourceResultPath' }",
												},
											},
											required: ["to_step", "mapping"],
										},
									},
								},
							},
						},
						required: ["step_id", "tool", "input", "depends_on"],
					},
				},
			},
			required: ["name", "goal", "steps"],
		},
		requiresApproval: false,
		execute: async (input, approve) => {
			const rawSteps = input.steps as any[];
			const stepDefs = rawSteps.map((s) => ({
				step_id: s.step_id as string,
				tool: s.tool as string,
				input_json: JSON.stringify(s.input ?? {}),
				depends_on: (s.depends_on as string[]) ?? [],
				constraints_json: s.constraints ? JSON.stringify(s.constraints) : null,
			}));

			// Writing the DAG to Aurora first ensures the plan survives crashes before any tool execution begins.
			const createResp = await bridge.send<any>({
				op: "create_plan",
				name: input.name as string,
				goal: input.goal as string,
				trigger_kind: "user_request",
				steps: stepDefs,
			});
			if (!createResp.ok) return { error: createResp.error };

			const planId = (createResp.data as any).id as string;

			// Execute the plan — forward real approval fn so guarded tools inside
			// the plan (observe_screen, mouse_action, etc.) still prompt the user.
			const result = await executor.run(planId, approve);

			// Flatten step results into a human-readable summary for Ashley
			const summary = result.steps.map((s) => ({
				step: s.step_id,
				tool: s.tool,
				status: s.status,
				result: s.result_json
					? (() => {
							try {
								return JSON.parse(s.result_json!);
							} catch {
								return s.result_json;
							}
						})()
					: null,
			}));

			return {
				plan_id: planId,
				status: result.status,
				steps: summary,
			};
		},
	});

	registry.register({
		name: "resume_plan",
		description:
			"Resume an interrupted or failed plan. Resets any steps that were mid-execution " +
			"when the process died, then continues from where it left off. " +
			"Already-completed steps are never re-run. " +
			"Set retry_failed=true to also retry steps that failed last time.",
		input_schema: {
			type: "object",
			properties: {
				plan_id: {
					type: "string",
					description: "The plan ID from list_plans or plan_and_run",
				},
				retry_failed: {
					type: "boolean",
					description:
						"Also retry steps that failed previously. Default false.",
				},
			},
			required: ["plan_id"],
		},
		requiresApproval: false,
		execute: async (input, approve) => {
			const planId = input.plan_id as string;
			const retryFailed = (input.retry_failed as boolean) ?? false;

			const result = await executor.resume(planId, approve, { retryFailed });

			const summary = result.steps.map((s) => ({
				step: s.step_id,
				tool: s.tool,
				status: s.status,
				result: s.result_json
					? (() => {
							try {
								return JSON.parse(s.result_json!);
							} catch {
								return s.result_json;
							}
						})()
					: null,
			}));

			return { plan_id: planId, status: result.status, steps: summary };
		},
	});

	registry.register({
		name: "list_plans",
		description:
			"List existing plans from memory, optionally filtered by status. " +
			"Use to check what plans are running, completed, or failed. " +
			"status: 'pending' | 'running' | 'completed' | 'failed' | '' (all).",
		input_schema: {
			type: "object",
			properties: {
				status: {
					type: "string",
					description: "Filter by status. Empty string returns all plans.",
				},
			},
			required: [],
		},
		requiresApproval: false,
		execute: async (input) => {
			const status = (input.status as string) ?? "";
			const resp = await bridge.send<any>({ op: "list_plans", status });
			if (!resp.ok) return { error: resp.error };
			return { plans: resp.data };
		},
	});

	registry.register({
		name: "get_plan",
		description:
			"Retrieve a specific plan with all its steps and their current status/results. " +
			"Use to inspect a plan after plan_and_run, or to check progress of a running plan.",
		input_schema: {
			type: "object",
			properties: {
				plan_id: {
					type: "string",
					description: "The plan ID returned by plan_and_run or list_plans",
				},
			},
			required: ["plan_id"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send<any>({
				op: "get_plan",
				id: input.plan_id as string,
			});
			if (!resp.ok) return { error: resp.error };
			return resp.data;
		},
	});

	registry.register({
		name: "observe_screen",
		description:
			"Capture and analyze what is currently on the user's screen. Returns a detailed technical description of open windows, terminal commands, code, and active tasks. Use this to 'see' what the user is talking about or to get context on their work.",
		input_schema: {
			type: "object",
			properties: {
				describe: {
					type: "boolean",
					description:
						"If true (default), returns a technical text description of the screen. Set to false for a silent capture only.",
				},
			},
			required: [],
		},
		requiresApproval: true,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "capture_screen",
				describe: (input.describe as boolean) ?? true,
			});
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "start_screen_watch",
		description:
			"Start a background loop that captures the screen every N seconds and stores CLIP embeddings. Useful for building a visual memory of what the user works on over time. Stop it with stop_screen_watch when no longer needed.",
		input_schema: {
			type: "object",
			properties: {
				interval_secs: {
					type: "number",
					description:
						"How often to capture, in seconds. Minimum 2. Default 30.",
				},
			},
			required: [],
		},
		requiresApproval: true,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "start_screen_watch",
				interval_secs: (input.interval_secs as number) ?? 30,
			});
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "stop_screen_watch",
		description:
			"Stop the background screen capture loop started by start_screen_watch.",
		input_schema: { type: "object", properties: {}, required: [] },
		requiresApproval: false,
		execute: async () => {
			const resp = await bridge.send({ op: "stop_screen_watch" });
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "control_window",
		description:
			"Control a macOS application window: focus it, minimize it, maximize it, or move it to a position. Use when the user asks you to bring an app to the front, or to arrange their workspace.",
		input_schema: {
			type: "object",
			properties: {
				app_name: {
					type: "string",
					description:
						"The application name as it appears in the Dock or menu bar, e.g. 'Safari', 'Terminal', 'Slack'",
				},
				action: {
					type: "string",
					enum: ["focus", "minimize", "maximize", "move"],
					description: "What to do with the window",
				},
				x: {
					type: "number",
					description: "X position in pixels, required when action is 'move'",
				},
				y: {
					type: "number",
					description: "Y position in pixels, required when action is 'move'",
				},
			},
			required: ["app_name", "action"],
		},
		requiresApproval: true,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "window_control",
				app_name: input.app_name,
				action: input.action,
				x: (input.x as number | undefined) ?? null,
				y: (input.y as number | undefined) ?? null,
			});
			return resp.ok ? { ok: true } : { error: resp.error };
		},
	});

	registry.register({
		name: "mouse_action",
		description:
			"Move the mouse cursor or click at a screen position. Use sparingly and only when the user explicitly asks you to click something on their screen.",
		input_schema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["move", "click"],
					description:
						"'move' just repositions the cursor; 'click' moves then clicks",
				},
				x: { type: "number", description: "X coordinate in pixels" },
				y: { type: "number", description: "Y coordinate in pixels" },
				button: {
					type: "string",
					enum: ["left", "right", "none"],
					description: "Which mouse button to click. Use 'none' for move-only.",
				},
			},
			required: ["action", "x", "y"],
		},
		requiresApproval: true,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "mouse_action",
				action: input.action,
				x: input.x,
				y: input.y,
				coordinate: "abs",
				button: (input.button as string) ?? "left",
			});
			return resp.ok ? { ok: true } : { error: resp.error };
		},
	});

	registry.register({
		name: "save_page",
		description:
			"Extract readable text from a URL and ingest it into memory as a document. Use when the user asks you to save an article, read a blog post, or keep a web page for later. Uses Jina Reader API to get clean markdown without a browser.",
		input_schema: {
			type: "object",
			properties: {
				url: { type: "string", description: "The URL to save" },
			},
			required: ["url"],
		},
		requiresApproval: true,
		execute: async (input) => {
			try {
				const url = input.url as string;
				const resp = await fetch(`https://r.jina.ai/${url}`);
				if (!resp.ok) return { error: `Failed to fetch: ${resp.statusText}` };
				const text = await resp.text();
				const tmpPath = `${process.env.HOME}/.ashley/outputs/clipper-${Date.now()}.md`;
				await Bun.write(tmpPath, text);
				const titleMatch = text.match(/^Title:\s*(.+)/m);
				const title = titleMatch ? titleMatch[1] : "Web Clipping";
				const ingestResp = await bridge.send({
					op: "ingest_document",
					path: tmpPath,
					title,
				});
				return ingestResp.ok
					? { saved: true, frame_id: (ingestResp.data as any)?.frame_id }
					: { error: ingestResp.error };
			} catch (e: any) {
				return { error: e.message };
			}
		},
	});

	registry.register({
		name: "scan_photos",
		description:
			"Scan a local directory for images (JPG, PNG, WEBP), embed them using CLIP, and store them in memory so they can be found via semantic search later. Defaults to ~/Pictures if no path is provided.",
		input_schema: {
			type: "object",
			properties: {
				dir_path: {
					type: "string",
					description: "Directory to scan. Default: ~/Pictures",
				},
			},
		},
		requiresApproval: true,
		execute: async (input) => {
			const dir_path = (input.dir_path as string) || "~/Pictures";
			const resp = await bridge.send({ op: "scan_photos", dir_path });
			return resp.ok ? resp.data : { error: resp.error };
		},
	});
}
