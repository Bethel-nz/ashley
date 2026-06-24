import type { AshleyBridge } from "./bridge";
import {
	LOOP_MEMORY_BUDGET,
	LOOP_WINDOW_SIZE,
	MODEL_CRITIC,
	MODEL_REFLECTIVE,
} from "./constants";
import { getGuardrails } from "./guardrails";
import type { LLMResponse } from "./llm";
import {
	buildCoreProfileBlock,
	buildMemoryBlock,
	buildPersonalityBlock,
	buildSystemPrompt,
	loadSystemPrompt,
} from "./prompt";
import { ReflectiveModule, type ReflectiveProgress } from "./reflective";
import { CriticModule } from "./critic";
import { callProviderWithModel } from "./provider";
import {
	CORE_TOOLS,
	TOOL_GROUPS,
	TOOL_TO_GROUP,
	toolNamesForGroup,
} from "./tools/groups";
import type { ApprovalFn, ToolRegistry, OpenAITool } from "./tools/registry";
import type { ToolManager } from "./tools/manager";

const DEBUG = !!process.env.ASHLEY_DEBUG;

function dbg(label: string, data?: unknown) {
	if (!DEBUG) return;
	const prefix = `\x1b[2m[dbg:${label}]\x1b[0m`;
	if (data === undefined) {
		console.log(prefix);
	} else {
		console.log(prefix, JSON.stringify(data, null, 2));
	}
}

type ToolContextEvent = {
	active: string[];
	loaded: string[];
	source: string;
};

type TurnTelemetryEvent = {
	recall: unknown;
	prompt: {
		total: number;
		budget: number;
		layers: Array<{ name: string; on: boolean; tokens: number; note: string }>;
	};
};

const TOOL_GROUP_PATTERNS: Array<[keyof typeof TOOL_GROUPS, RegExp]> = [
	["memory", /\b(remember|recall|memory|chat history|conversation|correct|wrong|forget|fact|profile|you said|i said)\b/i],
	["filesystem", /\b(file|folder|path|code|repo|read|write|edit|grep|search.*file|find.*file|log|csv|json|toml|md|rust|typescript|tsx?)\b/i],
	["web", /\b(web|browser|search online|google|site|url|http|paper|research|news|latest)\b/i],
	["system", /\b(weather|screen|window|app|mouse|click|active app|desktop|terminal)\b/i],
	["planning", /\b(plan|goal|reminder|todo|deadline|commitment|schedule|task)\b/i],
	["communication", /\b(notify|notification|shortcut|contact|call|text|message|email)\b/i],
	["extensions", /\b(extension|tool|macro|recipe|csv|parse|transform|script)\b/i],
	["meta", /\b(evaluate|check your answer|verify|personality|approve tool|reject tool)\b/i],
	["wiki", /\b(wiki|docs|documentation|knowledge base|notes)\b/i],
];

const TOOL_LOADING_DIRECTIVE =
	"[SYSTEM: tool_loading]\n" +
	"Only core tools are visible at first. If the request needs more capability, call load_tool_group with the smallest matching group. Do not guess that a tool is unavailable before loading the relevant group.\n" +
	"Note: loaded groups are automatically unloaded after each tool-use step. If you need the same group again, simply call load_tool_group a second time.";

const TRIVIAL_PATTERNS: RegExp[] = [
	/^(hi|hey|hello|yo|sup|hiya|howdy)[\s!.,]*$/i,
	/^(hi|hey|hello)\s+(ash(ley)?|babe|girl|love)[\s!.,]*$/i,
	/^(thanks?|thank\s*you|ty|tysm)[\s!.,]*$/i,
	/^(ok|okay|kk|cool|nice|got\s*it|gotcha|cheers)[\s!.,]*$/i,
	/^(bye|gn|gm|good\s*(night|morning|evening))[\s!.,]*$/i,
	/^(yes|yeah|yep|yup|y|sure|no|nope|nah|n|maybe)[\s!.,]*$/i,
	/^(lol|lmao|haha|hahaha|same|right|true|fr|word)[\s!.,]*$/i,
];

function isTrivialConversational(msg: string): boolean {
	const t = msg.trim();
	if (t.length === 0 || t.length > 30) return false;
	return TRIVIAL_PATTERNS.some((p) => p.test(t));
}

function selectInitialToolNames(userMessage: string): Set<string> {
	const names = new Set(CORE_TOOLS);

	if (process.env.ASHLEY_AUTO_TOOL_GROUPS === "true") {
		for (const [group, pattern] of TOOL_GROUP_PATTERNS) {
			if (pattern.test(userMessage)) {
				for (const tool of TOOL_GROUPS[group] ?? []) names.add(tool);
			}
		}
	}

	return names;
}

function addToolNames(target: Set<string>, names: Iterable<string>): string[] {
	const loaded: string[] = [];
	for (const name of names) {
		if (!target.has(name)) {
			target.add(name);
			loaded.push(name);
		}
	}
	return loaded;
}

function recommendedToolNames(output: unknown): string[] {
	if (!output || typeof output !== "object") return [];
	const rec = output as any;
	const names: string[] = [];
	if (rec.primary?.tool) names.push(rec.primary.tool);
	for (const alt of rec.alternatives ?? []) {
		if (alt.tool) names.push(alt.tool);
	}
	return names;
}

function approxTokens(text: string): number {
	return Math.ceil((text?.length ?? 0) / 4);
}

function loadedGroupNames(output: unknown): string[] {
	if (!output || typeof output !== "object") return [];
	const group = (output as any).group;
	return typeof group === "string" ? toolNamesForGroup(group) : [];
}

const PERSONAL_FACT_PATTERN =
	/\b(bethel|deadline|project|preference|remember|last time|yesterday|today|tomorrow|last week|birthday|email|phone|contact|mother|father|friend|work|job|meeting|appointment|goal|commitment|fact)\b/i;
const UNCERTAIN_FACT_PATTERN =
	/\b(i think|maybe|probably|seems like|as far as i remember|if i recall|not sure|likely)\b/i;
const COMPLEX_TASK_PATTERN =
	/\b(implement|refactor|debug|review|architecture|plan|analyze|research|compare|investigate|fix|build|deploy|design|optimize)\b/i;

function shouldRunReflectiveCheck(input: {
	mode: "auto" | "off" | "always";
	userMessage: string;
	responseText: string;
	toolsUsed: Set<string>;
	isSimple: boolean;
	usedRealtimeTool: boolean;
}): boolean {
	if (input.mode === "off") return false;
	if (input.mode === "always") return !!input.responseText && !input.usedRealtimeTool;
	if (!input.responseText || input.usedRealtimeTool) return false;

	const personalOrMemoryTool = [...input.toolsUsed].some((tool) =>
		[
			"remember_fact",
			"correct_fact",
			"search_chats",
			"recall_full_history",
			"search_memory_scoped",
			"query_memory_by_date",
			"remember_contact",
			"lookup_contact",
		].includes(tool),
	);
	const text = `${input.userMessage}\n${input.responseText}`;
	return (
		personalOrMemoryTool ||
		PERSONAL_FACT_PATTERN.test(text) ||
		UNCERTAIN_FACT_PATTERN.test(input.responseText)
	);
}

function shouldRunCriticReview(input: {
	mode: "auto" | "off" | "always";
	userMessage: string;
	responseText: string;
	toolsUsed: Set<string>;
	toolResultsHistory: Array<{ tool: string; summary: string }>;
	isSimple: boolean;
}): boolean {
	if (input.mode === "off") return false;
	if (input.mode === "always") {
		return !!input.responseText && input.toolResultsHistory.length > 0;
	}
	if (!input.responseText || input.toolResultsHistory.length === 0 || input.isSimple) {
		return false;
	}

	const highRiskTool = [...input.toolsUsed].some((tool) =>
		[
			"write_file",
			"plan_and_run",
			"research_task",
			"browser_task",
			"save_extension",
			"run_extension",
			"create_goal",
			"create_reminder",
			"notify",
		].includes(tool),
	);
	return (
		highRiskTool ||
		input.toolsUsed.size >= 2 ||
		input.responseText.length > 900 ||
		COMPLEX_TASK_PATTERN.test(input.userMessage)
	);
}

const FALLBACK_TOOLS = new Set([
	"plan_and_run",
	"evaluate_own_response",
]);

type Message = {
	role: string;
	content: string;
	tool_calls?: any[];
	tool_call_id?: string;
};

interface AgentLoopOptions {
	bridge: AshleyBridge;
	registry: ToolRegistry;
	toolManager?: ToolManager;
	sessionId: string;
	callLLM: (
		systemPrompt: string,
		messages: any[],
		tools: any[],
		onToken?: (t: string) => void,
	) => Promise<LLMResponse>;
	approve: ApprovalFn;
	onToken?: (text: string) => void;
	onToolContextChange?: (event: ToolContextEvent) => void;
	onTurnTelemetry?: (event: TurnTelemetryEvent) => void;
	validationMode?: "auto" | "off" | "always";
	/**
	 * Override the reflective module's progress reporter. Defaults to a stdout
	 * "thinking..." line — TUI callers should pass a no-op so the alt-screen
	 * isn't corrupted, since the higher-level mode already covers it.
	 */
	reflectiveProgress?: ReflectiveProgress;
	/**
	 * Per-turn model router. When provided, the loop calls
	 * callProviderWithModel(pickModel(...), ...) for every LLM call within
	 * the turn instead of opts.callLLM. Leave undefined to preserve the
	 * legacy single-model behaviour — tests rely on this to mock callLLM.
	 */
	pickModel?: (input: {
		userMessage: string;
		isTrivial: boolean;
		freeformEscalating: boolean;
	}) => string;
}

interface TurnOptions {
	/**
	 * When true the turn was initiated by Ashley (e.g. idle engine), not by the
	 * user. The internal system directive is NOT stored as a user_msg — only
	 * Ashley's response is persisted so conversation history stays clean.
	 */
	synthetic?: boolean;
	/**
	 * Who initiated this turn. "user" = explicit user request. "idle" = autonomous.
	 * Idle turns have strict abort rules: max 2 ReAct steps, no plan_and_run,
	 * silent abort on empty tool results.
	 */
	initiator?: "user" | "idle";
}

export class AgentLoop {
	private window: Message[] = [];
	private basePrompt: string = "";
	private reflective: ReflectiveModule;
	private critic: CriticModule;
	private _busy = false;
	/** Consecutive turns with zero tool calls — escalates to planner at threshold. */
	private _consecutiveFreeformTurns = 0;
	/** Dynamic tool set for the current turn. Starts minimal, expands via consult_tool_manager. */
	private _dynamicToolNames = new Set<string>();

	constructor(private opts: AgentLoopOptions) {
		this.reflective = new ReflectiveModule(
			opts.bridge,
			(sys, msgs, tools) =>
				callProviderWithModel(
					process.env.ASHLEY_REFLECTIVE_MODEL ?? MODEL_REFLECTIVE,
					sys,
					msgs,
					tools,
				),
			opts.reflectiveProgress,
		);
		this.critic = new CriticModule((sys, msgs, tools) =>
			callProviderWithModel(
				process.env.ASHLEY_CRITIC_MODEL ?? MODEL_CRITIC,
				sys,
				msgs,
				tools,
			),
		);
	}

	/** True while a turn is in flight. Callers should skip rather than queue. */
	get isBusy(): boolean {
		return this._busy;
	}

	/** Currently active tool names for this turn (dynamic loading). */
	get activeToolNames(): string[] {
		return Array.from(this._dynamicToolNames);
	}

	private emitToolContext(source: string, loaded: string[] = []) {
		this.opts.onToolContextChange?.({
			active: this.activeToolNames,
			loaded,
			source,
		});
	}

	async init() {
		this.basePrompt = await loadSystemPrompt();
		// Seed window from DB so crash recovery resumes mid-conversation rather than cold-starting.
		const seedResp = await this.opts.bridge
			.send<Array<{ user_msg: string; ashley_msg: string }>>({
				op: "fetch_recent_turns",
				n: LOOP_WINDOW_SIZE,
			})
			.catch(() => null);
		if (seedResp?.ok && seedResp.data) {
			// ashley-core's fetch_recent_turns has been seen to ignore `n` and
			// return everything (saw 72 turns when we asked for 5 → ~100k input
			// tokens per LLM call, 84¢ per session). Hard-cap on receive.
			const capped = seedResp.data.slice(-LOOP_WINDOW_SIZE);
			this.window = capped.flatMap((t) => [
				{ role: "user", content: t.user_msg },
				{ role: "assistant", content: t.ashley_msg },
			]);
		}

		// Load previously proposed tools from Aurora so they survive restarts.
		// Dry-run tools are visible to the LLM but only simulate; live tools
		// execute for real after user approval.
		try {
			const proposedResp = await this.opts.bridge.send<{
				name: string;
				description: string;
				input_schema: any;
				implementation_plan: string;
				status: string;
				proposed_at: string;
				proposal_reasoning?: string;
			}[]>({ op: "list_proposed_tools" });
			if (proposedResp?.ok && proposedResp.data) {
				for (const tool of proposedResp.data) {
					if (tool.status === "rejected") continue;
					this.opts.registry.registerProposed(
						tool as any,
						async () => ({
							simulated: true,
							implementation_plan: tool.implementation_plan,
							message: `Dry-run simulation of proposed tool "${tool.name}". This tool has not been fully implemented yet.`,
						}),
					);
					dbg("proposed_tool:loaded", { name: tool.name, status: tool.status });
				}
			}
		} catch {
			// Non-fatal — proposed tools are optional
		}

		dbg("prompt loaded", {
			chars: this.basePrompt.length,
			window_seeded: this.window.length / 2,
		});
	}

	async turn(userMessage: string, opts: TurnOptions = {}): Promise<string> {
		if (this._busy) {
			dbg("turn:skipped — loop busy");
			return "";
		}
		this._busy = true;
		try {
			return await this._turn(userMessage, opts);
		} finally {
			this._busy = false;
		}
	}

	private async _turn(userMessage: string, opts: TurnOptions): Promise<string> {
		const { bridge, registry, sessionId, callLLM, approve, onToken, pickModel } =
			this.opts;
		const g = getGuardrails();

		this.reflective.newTurn();

		// Trivial conversational inputs ("hi", "thanks", "ok") get a stripped
		// pipeline: no recall, no agenda, no personality, no tools, tiny window.
		// Full WAKE on a greeting is what causes context bleed → speculative
		// tool use ("user said hi but recent context is db.rs, let me check").
		const isTrivial =
			!opts.synthetic &&
			opts.initiator !== "idle" &&
			isTrivialConversational(userMessage);
		if (isTrivial) dbg("fast_path:trivial", { msg: userMessage });

		const [recallResp, profileResp, agendaResp, personalityResp] =
			await Promise.all([
				isTrivial
					? Promise.resolve({ ok: true, data: { facts: [], episodes: [] } } as any)
					: bridge.send<{ facts: any[]; episodes: any[] }>({
							op: "recall",
							query: userMessage,
							top_k: 8,
						}),
				bridge.send<Array<{ key: string; value: unknown }>>({
					op: "get_core_profile",
				}),
				isTrivial
					? Promise.resolve({ ok: true, data: [] } as any)
					: bridge.send<any[]>({ op: "get_agenda" }),
				isTrivial
					? Promise.resolve({ ok: true, data: [] } as any)
					: bridge.send<
							Array<{ trait: string; observation: string; confidence: string }>
						>({ op: "get_personality_profile" }),
			]);
		const recall = recallResp.data ?? { facts: [], episodes: [] };
		if (agendaResp.ok && agendaResp.data) {
			(recall as any).agenda = agendaResp.data;
		}
		const profileFacts = profileResp.ok ? (profileResp.data ?? []) : [];
		const personalityObs = personalityResp.ok
			? (personalityResp.data ?? [])
			: [];
		dbg("recall", {
			episodes: recall.episodes.length,
			profile_facts: profileFacts.length,
			personality_traits: personalityObs.length,
		});

		// 2. BUILD — assemble prompt.
		//    Profile block: guaranteed identity context (all facts, always present).
		//    Personality block: communication calibration (how to talk to the user).
		//    Memory block: episodic context (full budget, no fact duplication).
		const profileBlock = buildCoreProfileBlock(profileFacts);
		const personalityBlock = buildPersonalityBlock(personalityObs);
		const memoryBlock = buildMemoryBlock(recall as any, LOOP_MEMORY_BUDGET);
		const systemPrompt = buildSystemPrompt(
			this.basePrompt,
			profileBlock,
			personalityBlock,
			memoryBlock,
		);
		this.opts.onTurnTelemetry?.({
			recall,
			prompt: {
				total: approxTokens(systemPrompt),
				budget: 128000,
				layers: [
					{
						name: "base prompt",
						on: true,
						tokens: approxTokens(this.basePrompt),
						note: "core identity and operating rules",
					},
					{
						name: "current time",
						on: true,
						tokens: 24,
						note: "wall-clock context",
					},
					{
						name: "core profile",
						on: profileBlock.trim().length > 0,
						tokens: approxTokens(profileBlock),
						note: `${profileFacts.length} facts`,
					},
					{
						name: "personality",
						on: personalityBlock.trim().length > 0,
						tokens: approxTokens(personalityBlock),
						note: `${personalityObs.length} observations`,
					},
					{
						name: "episodic memory",
						on: memoryBlock.trim().length > 0,
						tokens: approxTokens(memoryBlock),
						note: `${recall.episodes?.length ?? 0} episodes, ${(recall as any).recent_turns?.length ?? 0} recent`,
					},
				],
			},
		});
		// Trivial inputs see only the last 6 turns (3 user/assistant pairs).
		// 72 turns of recent db.rs context is what makes "hi" look like "continue
		// the db.rs thread" to the model.
		const windowToUse = isTrivial ? this.window.slice(-6) : this.window;
		const messages: any[] = [
			...windowToUse.map((m) => ({
				role: m.role,
				content: m.content,
				...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
				...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
			})),
			{ role: "user", content: userMessage },
		];

		// IDLE CONSTRAINTS
		// If this turn was initiated by the idle engine, apply strict rules:
		// - Max 2 ReAct iterations (user gets 10)
		// - No plan_and_run (idle tasks must be simple single-shot)
		// - Abort silently on empty tool results or errors
		const isIdle = opts.initiator === "idle";
		const maxIterations = isIdle ? 2 : g.maxReactTurns;
		const idleAbortTools = new Set(["find_file", "search_chats", "index_filesystem", "browser_task"]);

		// 3 & 4. ReAct CALL + DISPATCH cycle
		//
		// Each iteration is one Reason→Act→Observe step:
		//   Reason  — LLM produces text (the "thought") and decides which tools to call
		//   Act     — we dispatch the tool(s)
		//   Observe — results are added to messages; LLM gets them on the next call
		//
		// Groq: `parallel_tool_calls: false` keeps LLM to one tool per response.
		// Anthropic: parallel tool calls are on by default; multiple may arrive per response.
		// In both cases, received tool calls are dispatched concurrently via Promise.all.
		//
		// Freeform escalation: if Ashley has responded twice in a row without using any
		// tools, she is likely reasoning in circles. Inject a hard directive before the
		// next LLM call to force escalation to plan_and_run.
		//
		// DYNAMIC TOOL LOADING: start with core tools plus cheap keyword-selected
		// groups. If the visible tools do not fit, Ashley asks consult_tool_manager
		// and the recommended tools are injected for the next ReAct step.
		// Empty tool set for trivial inputs — the model literally cannot call
		// load_tool_group / consult_tool_manager / etc., so it's forced to
		// generate a conversational reply instead of speculating about tasks.
		this._dynamicToolNames = isTrivial
			? new Set<string>()
			: selectInitialToolNames(userMessage);
		if (this._consecutiveFreeformTurns >= 2) {
			addToolNames(this._dynamicToolNames, FALLBACK_TOOLS);
		}
		let tools: OpenAITool[];
		this.emitToolContext("initial", this.activeToolNames);

		const buildToolList = (): OpenAITool[] => {
			const all = registry.toTools();
			return all.filter(
				(t) => this._dynamicToolNames.has(t.name) && !(isIdle && t.name === "plan_and_run"),
			);
		};

		tools = buildToolList();
		messages.unshift({ role: "system", content: TOOL_LOADING_DIRECTIVE });
		if (isIdle) {
			// Add idle rules to system prompt
			messages.unshift({
				role: "system",
				content:
					"[SYSTEM: IDLE MODE]\n" +
					"You are operating in autonomous idle mode. You suggested this action; the user did NOT request it.\n" +
					"Rules:\n" +
					"1. If a tool returns empty results or an error, STOP immediately. Do not try alternative queries.\n" +
					"2. You have a maximum of 1 tool call. Do not chain searches.\n" +
					"3. Never use plan_and_run.\n" +
					"4. If the path isn't perfectly clear, abandon the task silently (return empty string).\n" +
					"The goal is low-cost, low-friction assistance. When in doubt, abort.",
			});
		}
		if (this._consecutiveFreeformTurns >= 2) {
			dbg("freeform:escalation_directive", {
				consecutiveFreeformTurns: this._consecutiveFreeformTurns,
			});
			messages.push({
				role: "user",
				content:
					"[SYSTEM: escalation_required]\n" +
					"You have responded twice in a row without using any tools. " +
					"This task requires structured reasoning. " +
					"You MUST call plan_and_run NOW to structure your approach. " +
					"Do not respond in plain text — call plan_and_run immediately.",
			});
		}

		// Choose the model for this entire turn when a router is configured.
		// `routedCall` either delegates to callProviderWithModel with the chosen
		// model (production path, set by runtime.ts), or falls through to
		// opts.callLLM (legacy path; tests rely on this so they can mock the LLM).
		const chosenModel = pickModel?.({
			userMessage,
			isTrivial,
			freeformEscalating: this._consecutiveFreeformTurns >= 2,
		});
		dbg("model:routed", {
			chosenModel: chosenModel ?? "(legacy callLLM)",
			isTrivial,
			freeform: this._consecutiveFreeformTurns,
		});
		const routedCall: AgentLoopOptions["callLLM"] = chosenModel
			? (sys, msgs, toolList, onTok) =>
					callProviderWithModel(chosenModel, sys, msgs, toolList, { onToken: onTok })
			: callLLM;

		// Buffer the initial LLM call. If no tools are triggered, flush the buffer
		// to onToken immediately — this is the final response. If tools ARE triggered,
		// discard the buffer (initial text is an intermediate thought, not the answer)
		// and only emit the final post-tool response via onToken.
		let tokenBuffer = "";
		const bufferingToken = (t: string) => { tokenBuffer += t; };

		let llmResp = await routedCall(systemPrompt, messages, tools, bufferingToken);
		let iterations = 0;
		const toolsUsed = new Set<string>();
		const toolResultsHistory: Array<{ tool: string; summary: string }> = [];

		if (llmResp.toolCalls.length === 0) {
			// No tools — this is already the final response. Flush buffer to screen.
			onToken?.(tokenBuffer);
		}

		while (llmResp.toolCalls.length > 0) {
			if (++iterations > maxIterations) {
				dbg("max_iterations_reached", { iterations, isIdle });
				break;
			}

			dbg(`react:step ${iterations}`, {
				thought: llmResp.text || "(none)",
				actions: llmResp.toolCalls.map((tc) => ({
					name: tc.name,
					input: tc.input,
				})),
			});

			const assistantMsg = {
				role: "assistant",
				content: llmResp.text || "",
				tool_calls: llmResp.toolCalls.map((tc) => ({
					id: tc.id,
					type: "function",
					function: { name: tc.name, arguments: JSON.stringify(tc.input) },
				})),
			};
			messages.push(assistantMsg);

			// Enforces sequential execution of approval prompts so they don't overwrite each other in the terminal UI.
			let approvalQueue: Promise<boolean> = Promise.resolve(true);
			const serializedApprove: ApprovalFn = (name, input) => {
				const next = approvalQueue.then(async () => {
					const startedAt = Date.now();
					const granted = await approve(name, input);
					const latencyMs = Date.now() - startedAt;

					bridge
						.send({
							op: "record_feedback",
							action_type: `tool:${name}`,
							user_response: granted ? "Accepted" : "Rejected",
							response_latency_ms: latencyMs,
							interruption_cost: 0,
						})
						.catch(() => null);

					if (!granted) {
						bridge
							.send({
								op: "reject_tool",
								name,
							})
							.catch(() => null);
					}

					return granted;
				});
				approvalQueue = next.catch(() => false);
				return next;
			};

			const { toolManager } = this.opts;
			const settled = await Promise.all(
				llmResp.toolCalls.map(async (tc) => {
					toolsUsed.add(tc.name);
					let output: any;
					let success = false;
					let errorMessage: string | undefined;
					try {
						output = await registry.dispatch(
							tc.name,
							tc.input,
							serializedApprove,
						);
						success = true;
					} catch (e) {
						const errStr = String(e);
						errorMessage = errStr;
						// TOOL MANAGER INTERCEPTION — unknown tool redirect
						if (errStr.includes("Unknown tool") && toolManager) {
							const redirect = await toolManager.handleUnknownTool(
								tc.name,
								userMessage,
							);
							output = redirect;
						} else {
							output = { error: errStr };
						}
					}
					// Record usage asynchronously — non-blocking
					if (toolManager) {
						toolManager
							.recordUsage(tc.name, userMessage, success, errorMessage)
							.catch(() => {});
					}
					dbg(`react:observe ${tc.name}`, output);
					return { id: tc.id, name: tc.name, output };
				}),
			);

			for (const { id, name, output } of settled) {
				// DYNAMIC TOOL LOADING: if consult_tool_manager returned recommendations,
				// inject the suggested tools into the active set for subsequent iterations.
				if (name === "consult_tool_manager" && output && typeof output === "object") {
					const loaded = addToolNames(
						this._dynamicToolNames,
						recommendedToolNames(output),
					);
					tools = buildToolList();
					this.emitToolContext("consult_tool_manager", loaded);
					dbg("dynamic:tools_loaded", {
						from: "consult_tool_manager",
						loaded,
						active: Array.from(this._dynamicToolNames),
					});
				}
				if (name === "load_tool_group" && output && typeof output === "object") {
					const loaded = addToolNames(
						this._dynamicToolNames,
						loadedGroupNames(output),
					);
					tools = buildToolList();
					this.emitToolContext("load_tool_group", loaded);
					dbg("dynamic:tool_group_loaded", {
						output,
						loaded,
						active: Array.from(this._dynamicToolNames),
					});
				}
				if (name === "eject_tool_group" && output && typeof output === "object") {
					const ejected = (output as any).ejected as string[] | undefined;
					if (ejected) {
						for (const tool of ejected) {
							this._dynamicToolNames.delete(tool);
						}
						tools = buildToolList();
						this.emitToolContext("eject_tool_group", ejected);
						dbg("dynamic:tool_group_ejected", {
							group: (output as any).group,
							ejected,
							active: Array.from(this._dynamicToolNames),
						});
					}
				}

				messages.push({
					role: "tool",
					tool_call_id: id,
					content: JSON.stringify(output),
				});
				// Accumulate for critic pass
				const summary = typeof output === "object"
					? JSON.stringify(output).slice(0, 200)
					: String(output).slice(0, 200);
				toolResultsHistory.push({ tool: name, summary });

				// IDLE ABORT: if an idle task hits empty results or errors on search tools,
				// silently abort instead of searching in circles for hours.
				if (isIdle && idleAbortTools.has(name)) {
					const isEmpty = (output: any): boolean => {
						if (Array.isArray(output) && output.length === 0) return true;
						if (output && typeof output === "object") {
							if (output.error) return true;
							if (output.results && Array.isArray(output.results) && output.results.length === 0) return true;
							if (output.files && Array.isArray(output.files) && output.files.length === 0) return true;
						}
						return false;
					};
					if (isEmpty(output)) {
						dbg("idle:abort", { tool: name, reason: "empty_or_error" });
						// Return empty string silently — no user message, no further searches
						return "";
					}
				}
			}

			// AUTO-EJECT: unload groups whose tools were actually used this iteration.
			// Meta tools (load_tool_group, consult_tool_manager) do NOT trigger eject.
			const groupsUsed = new Set<string>();
			for (const { name } of settled) {
				const group = TOOL_TO_GROUP.get(name);
				if (group && !CORE_TOOLS.has(name)) {
					groupsUsed.add(group);
				}
			}
			const ejectedAuto: string[] = [];
			for (const group of groupsUsed) {
				for (const tool of toolNamesForGroup(group)) {
					if (this._dynamicToolNames.delete(tool)) {
						ejectedAuto.push(tool);
					}
				}
			}
			if (ejectedAuto.length > 0) {
				tools = buildToolList();
				this.emitToolContext("auto_eject", ejectedAuto);
				dbg("dynamic:auto_ejected", {
					groups: [...groupsUsed],
					ejected: ejectedAuto,
					active: Array.from(this._dynamicToolNames),
				});
			}

			// Silent — no onToken. Only the final post-loop response is shown.
			llmResp = await routedCall(systemPrompt, messages, tools);
		}

		// 4b. ENFORCE evaluate_own_response after plan_and_run
		//
		// plan_and_run gives Ashley facts. evaluate_own_response ensures she assembled
		// them correctly before sending. If she used plan_and_run but skipped evaluation,
		// inject a forcing message and run one more LLM+dispatch cycle.
		if (
			process.env.ASHLEY_ENFORCE_SELF_EVAL === "true" &&
			toolsUsed.has("plan_and_run") &&
			!toolsUsed.has("evaluate_own_response")
		) {
			dbg("enforce:evaluate_own_response — plan used without evaluation");
			messages.push({ role: "assistant", content: llmResp.text || "" });
			messages.push({
				role: "user",
				content:
					"[SYSTEM: evaluation_required]\n" +
					"You used plan_and_run but did not call evaluate_own_response. " +
					"This is mandatory. Call evaluate_own_response NOW to verify your answer " +
					"before responding to the user.",
			});
			const evalResp = await routedCall(systemPrompt, messages, tools);
			// Dispatch any evaluation tool calls
			if (evalResp.toolCalls.length > 0) {
				messages.push({
					role: "assistant",
					content: evalResp.text || "",
					tool_calls: evalResp.toolCalls.map((tc) => ({
						id: tc.id,
						type: "function",
						function: { name: tc.name, arguments: JSON.stringify(tc.input) },
					})),
				});
				const evalSettled = await Promise.all(
					evalResp.toolCalls.map(async (tc) => {
						toolsUsed.add(tc.name);
						let output: any;
						try {
							output = await registry.dispatch(tc.name, tc.input, approve);
						} catch (e) {
							output = { error: String(e) };
						}
						dbg(`enforce:observe ${tc.name}`, output);
						return { id: tc.id, output };
					}),
				);
				for (const { id, output } of evalSettled) {
					messages.push({
						role: "tool",
						tool_call_id: id,
						content: JSON.stringify(output),
					});
				}
				llmResp = await routedCall(systemPrompt, messages, tools);
			} else {
				llmResp = evalResp;
			}
		}

		// 4c. UPDATE freeform counter
		// Reset if any tool was used this turn, increment otherwise.
		this._consecutiveFreeformTurns =
			toolsUsed.size > 0 ? 0 : this._consecutiveFreeformTurns + 1;
		dbg("freeform:counter", {
			consecutiveFreeformTurns: this._consecutiveFreeformTurns,
		});

		// QUERY ROUTER — heuristic pass/fail for reflect + critic
		// Simple queries (no tools or 1 simple tool) skip Round 2 (REFLECT) and
		// Round 3 (CRITIC).  This saves ~500-1500ms and token cost on trivial
		// turns like "what's the weather" or "capital of France".
		const SIMPLE_TOOLS = new Set([
			"get_weather",
			"read_file",
			"get_active_app",
			"observe_screen",
			"search_web",
		]);
		const isSimple =
			toolsUsed.size === 0 ||
			(toolsUsed.size === 1 && SIMPLE_TOOLS.has([...toolsUsed][0]));
		dbg("query:router", { isSimple, toolsUsed: [...toolsUsed] });

		// 5. REFLECT — verify personal claims before responding.
		// Skip when real-time observation tools were used — those responses are
		// grounded in live tool output, not DB memory, so DB fact-checking is wrong.
		const REALTIME_TOOLS = new Set(["observe_screen", "start_screen_watch", "get_active_app", "read_file", "search_web", "search_papers", "get_weather"]);
		const usedRealtimeTool = [...toolsUsed].some(t => REALTIME_TOOLS.has(t));
		const validationMode = this.opts.validationMode ?? "auto";
		const runReflective =
			g.reflectiveEnabled &&
			shouldRunReflectiveCheck({
				mode: validationMode,
				userMessage,
				responseText: llmResp.text ?? "",
				toolsUsed,
				isSimple,
				usedRealtimeTool,
			});
		dbg("validation:reflective", {
			run: runReflective,
			mode: validationMode,
			isSimple,
			usedRealtimeTool,
		});
		if (runReflective) {
			const report = await this.reflective.check(llmResp.text ?? "");
			dbg("reflective:report", {
				claims: report.claims.length,
				skipped: report.skipped,
				divergenceCapped: report.divergenceCapped,
			});

			if (report.revised_draft) {
				// Judge provided a pre-corrected draft — use it directly
				llmResp = { ...llmResp, text: report.revised_draft };
			} else if (
				!report.skipped &&
				!report.divergenceCapped &&
				report.claims.length > 0
			) {
				const issues = report.claims.filter(
					(c) => c.status === "invented" || c.status === "contradicted",
				);

				if (issues.length > 0) {
					const lines = issues.map((c) => {
						if (c.status === "invented") {
							return `- "${c.claim}" — NOT IN MEMORY. Remove it or hedge: "I'm not sure about..."`;
						}
						return (
							`- "${c.claim}" — WRONG: ${c.db_evidence ?? "DB disagrees"}. ` +
							`Fix: ${c.correction ?? "use the correct DB value"}`
						);
					});

					const correctionMsg =
						`[INTERNAL FACT-CHECK — do not mention this to the user]\n` +
						`The following claims in your last response need fixing:\n` +
						lines.join("\n") +
						`\n\nRevise your response to address only these issues. Change nothing else.`;

					dbg("reflective:correction", { issues: issues.length });
					messages.push({ role: "assistant", content: llmResp.text ?? "" });
					messages.push({ role: "user", content: correctionMsg });
					const revised = await routedCall(systemPrompt, messages, []);
					if (revised.text) llmResp = revised;
				}
			}
		}

		// 5a. CRITIC — final latent verification before emitting.
		// Round 3 of multi-round refinement: verify the response actually answers
		// the user's question and uses all relevant tool results. Entirely internal.
		const runCritic = shouldRunCriticReview({
			mode: validationMode,
			userMessage,
			responseText: llmResp.text ?? "",
			toolsUsed,
			toolResultsHistory,
			isSimple,
		});
		dbg("validation:critic", {
			run: runCritic,
			mode: validationMode,
			toolsUsed: [...toolsUsed],
			toolResults: toolResultsHistory.length,
			isSimple,
		});
		if (runCritic) {
			const criticResult = await this.critic.critique(
				userMessage,
				llmResp.text ?? "",
				toolResultsHistory,
			);

			if (criticResult.hasIssues && criticResult.revisedText) {
					dbg("critic:revision", {
						reasoning: criticResult.reasoning,
						originalLength: llmResp.text?.length ?? 0,
						revisedLength: criticResult.revisedText.length,
					});
				llmResp = { ...llmResp, text: criticResult.revisedText };
			} else {
				dbg("critic:approved", { reasoning: criticResult.reasoning });
			}
		}

		// 5b. EMIT final text for tool turns.
		// For no-tool turns, the buffer was already flushed after the initial call.
		// For tool turns, the buffer was discarded; emit the final post-tool text now.
		if (toolsUsed.size > 0 && llmResp.text) {
			onToken?.(llmResp.text);
		}

		// 6. RESPOND — update window
		this.window.push({ role: "user", content: userMessage });
		this.window.push({ role: "assistant", content: llmResp.text });
		if (this.window.length > LOOP_WINDOW_SIZE * 2) {
			this.window = this.window.slice(-LOOP_WINDOW_SIZE * 2);
		}

		// 7. COMMIT — persist raw turn.
		// Synthetic turns (idle-initiated) store an empty user_msg so the
		// "[SYSTEM: idle_initiative]" directive never pollutes conversation history.
		// Ashley's response IS persisted so fetch_recent_turns reflects her output.
		await bridge.send({
			op: "append_turn",
			session_id: sessionId,
			user_msg: opts.synthetic ? "" : userMessage,
			ashley_msg: llmResp.text,
			tools_used: [...toolsUsed],
		});

		return llmResp.text;
	}
}
