import type { AshleyBridge } from "./bridge";
import { LOOP_MEMORY_BUDGET, LOOP_WINDOW_SIZE } from "./constants";
import { getGuardrails } from "./guardrails";
import type { LLMResponse } from "./llm";
import {
	buildCoreProfileBlock,
	buildMemoryBlock,
	buildPersonalityBlock,
	buildSystemPrompt,
	loadSystemPrompt,
} from "./prompt";
import { ReflectiveModule } from "./reflective";
import type { ApprovalFn, ToolRegistry } from "./tools/registry";

const DEBUG = !!process.env.ASHLEY_DEBUG;

function dbg(label: string, data?: unknown) {
	if (!DEBUG) return;
	const prefix = `\x1b[2m[dbg:${label}]\x1b[0m`;
	if (data === undefined) {
		console.error(prefix);
	} else {
		console.error(prefix, JSON.stringify(data, null, 2));
	}
}

type Message = {
	role: string;
	content: string;
	tool_calls?: any[];
	tool_call_id?: string;
};

interface AgentLoopOptions {
	bridge: AshleyBridge;
	registry: ToolRegistry;
	sessionId: string;
	callLLM: (
		systemPrompt: string,
		messages: any[],
		tools: any[],
		onToken?: (t: string) => void,
	) => Promise<LLMResponse>;
	approve: ApprovalFn;
	onToken?: (text: string) => void;
}

interface TurnOptions {
	/**
	 * When true the turn was initiated by Ashley (e.g. idle engine), not by the
	 * user. The internal system directive is NOT stored as a user_msg — only
	 * Ashley's response is persisted so conversation history stays clean.
	 */
	synthetic?: boolean;
}

export class AgentLoop {
	private window: Message[] = [];
	private basePrompt: string = "";
	private reflective: ReflectiveModule;
	private _busy = false;
	/** Consecutive turns with zero tool calls — escalates to planner at threshold. */
	private _consecutiveFreeformTurns = 0;

	constructor(private opts: AgentLoopOptions) {
		this.reflective = new ReflectiveModule(opts.bridge, (sys, msgs, tools) =>
			opts.callLLM(sys, msgs, tools),
		);
	}

	/** True while a turn is in flight. Callers should skip rather than queue. */
	get isBusy(): boolean {
		return this._busy;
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
			this.window = seedResp.data.flatMap((t) => [
				{ role: "user", content: t.user_msg },
				{ role: "assistant", content: t.ashley_msg },
			]);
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
		const { bridge, registry, sessionId, callLLM, approve, onToken } =
			this.opts;
		const g = getGuardrails();

		// Reset reflective divergence counter for this turn
		this.reflective.newTurn();

		// 1. WAKE — recall episodic context + core profile in parallel.
		//    Recall is semantic (query-dependent); profile is key-based (always complete).
		const [recallResp, profileResp, agendaResp, personalityResp] =
			await Promise.all([
				bridge.send<{ facts: any[]; episodes: any[] }>({
					op: "recall",
					query: userMessage,
					top_k: 8,
				}),
				bridge.send<Array<{ key: string; value: unknown }>>({
					op: "get_core_profile",
				}),
				bridge.send<any[]>({ op: "get_agenda" }),
				bridge.send<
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
		const messages: any[] = [
			...this.window.map((m) => ({
				role: m.role,
				content: m.content,
				...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
				...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
			})),
			{ role: "user", content: userMessage },
		];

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
		const tools = registry.toTools();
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

		// Buffer the initial LLM call. If no tools are triggered, flush the buffer
		// to onToken immediately — this is the final response. If tools ARE triggered,
		// discard the buffer (initial text is an intermediate thought, not the answer)
		// and only emit the final post-tool response via onToken.
		let tokenBuffer = "";
		const bufferingToken = (t: string) => { tokenBuffer += t; };

		let llmResp = await callLLM(systemPrompt, messages, tools, bufferingToken);
		let iterations = 0;
		const toolsUsed = new Set<string>();

		if (llmResp.toolCalls.length === 0) {
			// No tools — this is already the final response. Flush buffer to screen.
			onToken?.(tokenBuffer);
		}

		while (llmResp.toolCalls.length > 0) {
			if (++iterations > g.maxReactTurns) {
				dbg("max_iterations_reached", { iterations });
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
				const next = approvalQueue.then(() => approve(name, input));
				approvalQueue = next.catch(() => false);
				return next;
			};

			const settled = await Promise.all(
				llmResp.toolCalls.map(async (tc) => {
					toolsUsed.add(tc.name);
					let output: any;
					try {
						output = await registry.dispatch(
							tc.name,
							tc.input,
							serializedApprove,
						);
					} catch (e) {
						output = { error: String(e) };
					}
					dbg(`react:observe ${tc.name}`, output);
					return { id: tc.id, output };
				}),
			);

			for (const { id, output } of settled) {
				messages.push({
					role: "tool",
					tool_call_id: id,
					content: JSON.stringify(output),
				});
			}

			// Silent — no onToken. Only the final post-loop response is shown.
			llmResp = await callLLM(systemPrompt, messages, tools);
		}

		// 4b. ENFORCE evaluate_own_response after plan_and_run
		//
		// plan_and_run gives Ashley facts. evaluate_own_response ensures she assembled
		// them correctly before sending. If she used plan_and_run but skipped evaluation,
		// inject a forcing message and run one more LLM+dispatch cycle.
		if (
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
			const evalResp = await callLLM(systemPrompt, messages, tools);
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
				llmResp = await callLLM(systemPrompt, messages, tools);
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

		// 5. REFLECT — verify personal claims before responding.
		// Skip when real-time observation tools were used — those responses are
		// grounded in live tool output, not DB memory, so DB fact-checking is wrong.
		const REALTIME_TOOLS = new Set(["observe_screen", "start_screen_watch", "get_active_app", "read_file", "search_web", "search_papers", "get_weather"]);
		const usedRealtimeTool = [...toolsUsed].some(t => REALTIME_TOOLS.has(t));
		if (g.reflectiveEnabled && llmResp.text && !usedRealtimeTool) {
			const report = await this.reflective.check(llmResp.text);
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
					messages.push({ role: "assistant", content: llmResp.text });
					messages.push({ role: "user", content: correctionMsg });
					const revised = await callLLM(systemPrompt, messages, []);
					if (revised.text) llmResp = revised;
				}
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
			tools_used: llmResp.toolCalls.map((tc) => tc.name),
		});

		return llmResp.text;
	}
}
