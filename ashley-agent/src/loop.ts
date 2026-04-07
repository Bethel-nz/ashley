import type { AshleyBridge } from "./bridge";
import { LOOP_MEMORY_BUDGET, LOOP_WINDOW_SIZE } from "./constants";
import { getGuardrails } from "./guardrails";
import type { LLMResponse } from "./llm";
import {
	buildCoreProfileBlock,
	buildMemoryBlock,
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
		dbg("prompt loaded", { chars: this.basePrompt.length, window_seeded: this.window.length / 2 });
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
		const [recallResp, profileResp, agendaResp] = await Promise.all([
			bridge.send<{ facts: any[]; episodes: any[] }>({
				op: "recall",
				query: userMessage,
				top_k: 8,
			}),
			bridge.send<Array<{ key: string; value: unknown }>>({ op: "get_core_profile" }),
			bridge.send<any[]>({ op: "get_agenda" }),
		]);
		const recall = recallResp.data ?? { facts: [], episodes: [] };
		if (agendaResp.ok && agendaResp.data) {
			(recall as any).agenda = agendaResp.data;
		}
		const profileFacts = profileResp.ok ? (profileResp.data ?? []) : [];
		dbg("recall", {
			episodes: recall.episodes.length,
			profile_facts: profileFacts.length,
		});

		// 2. BUILD — assemble prompt.
		//    Profile block is always injected first (guaranteed identity context).
		//    Memory block contains only episodic context (full budget, no fact duplication).
		const profileBlock = buildCoreProfileBlock(profileFacts);
		const memoryBlock = buildMemoryBlock(recall as any, LOOP_MEMORY_BUDGET);
		const systemPrompt = buildSystemPrompt(this.basePrompt, profileBlock, memoryBlock);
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
		const tools = registry.toTools();
		let llmResp = await callLLM(systemPrompt, messages, tools, onToken);
		let iterations = 0;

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

			llmResp = await callLLM(systemPrompt, messages, tools, onToken);
		}

		// 5. REFLECT — verify personal claims before responding
		if (g.reflectiveEnabled && llmResp.text) {
			const report = await this.reflective.check(llmResp.text);
			dbg("reflective:report", {
				claims:          report.claims.length,
				skipped:         report.skipped,
				divergenceCapped: report.divergenceCapped,
			});

			if (report.revised_draft) {
				// Judge provided a pre-corrected draft — use it directly
				llmResp = { ...llmResp, text: report.revised_draft };
			} else if (!report.skipped && !report.divergenceCapped && report.claims.length > 0) {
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
					const revised = await callLLM(systemPrompt, messages, [], onToken);
					if (revised.text) llmResp = revised;
				}
			}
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
