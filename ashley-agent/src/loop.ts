// ashley-agent/src/loop.ts
import type { AshleyBridge } from "./bridge";
import { getGuardrails } from "./guardrails";
import type { LLMResponse } from "./llm";
import {
	buildMemoryBlock,
	buildSystemPrompt,
	loadSystemPrompt,
} from "./prompt";
import { ReflectiveModule } from "./reflective";
import type { ApprovalFn, ToolRegistry } from "./tools/registry";

const WINDOW_SIZE = 5; // last N turns kept in short-term window
const MEMORY_BUDGET = 2000; // tokens allocated to memory block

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

export class AgentLoop {
	private window: Message[] = [];
	private basePrompt: string = "";
	private reflective: ReflectiveModule;

	constructor(private opts: AgentLoopOptions) {
		this.reflective = new ReflectiveModule(opts.bridge, (sys, msgs, tools) =>
			opts.callLLM(sys, msgs, tools),
		);
	}

	async init() {
		this.basePrompt = await loadSystemPrompt();
		dbg("prompt loaded", { chars: this.basePrompt.length });
	}

	async turn(userMessage: string): Promise<string> {
		const { bridge, registry, sessionId, callLLM, approve, onToken } =
			this.opts;
		const g = getGuardrails();

		// Reset reflective divergence counter for this turn
		this.reflective.newTurn();

		// 1. WAKE — recall context
		const recallResp = await bridge.send<{ facts: any[]; episodes: any[] }>({
			op: "recall",
			query: userMessage,
			top_k: 8,
		});
		const recall = recallResp.data ?? { facts: [], episodes: [] };
		dbg("recall", {
			facts: recall.facts.length,
			episodes: recall.episodes.length,
		});

		// 2. BUILD — assemble prompt
		const memoryBlock = buildMemoryBlock(recall as any, MEMORY_BUDGET);
		const systemPrompt = buildSystemPrompt(this.basePrompt, memoryBlock);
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

			// Serialize approval prompts so they never interleave in the terminal.
			// Tool *execution* runs concurrently; approval *prompts* are queued.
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

		// 5. REFLECT — verify personal claims via the gpt-oss-120b judge before responding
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
		if (this.window.length > WINDOW_SIZE * 2) {
			this.window = this.window.slice(-WINDOW_SIZE * 2);
		}

		// 7. COMMIT — persist raw turn
		await bridge.send({
			op: "append_turn",
			session_id: sessionId,
			user_msg: userMessage,
			ashley_msg: llmResp.text,
			tools_used: llmResp.toolCalls.map((tc) => tc.name),
		});

		return llmResp.text;
	}
}
