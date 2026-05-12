// ashley-agent/src/provider.ts
//
// Unified LLM provider adapter.
//
// OpenAICompatibleProvider works with Groq, Kimi/Moonshot, Ollama, and any
// provider exposing OpenAI-compatible chat completions.
// AnthropicProvider handles Claude's distinct messages/tool schema.

import {
	GROQ_CHAT_URL,
	LOCAL_MODEL_URL,
	MODEL_CLAUDE,
	MODEL_LOCAL,
	MODEL_MAIN,
	PROVIDER_MAX_RETRIES,
} from "./constants";
import type { LLMResponse, ToolCall } from "./llm";
import { Perf } from "./perf";

type ProviderKind = "openai-compatible" | "anthropic";
type ToolDef = {
	name: string;
	description: string;
	input_schema: Record<string, unknown>;
};

export interface ProviderCall {
	model: string;
	systemPrompt: string;
	messages: any[];
	tools: ToolDef[];
	onToken?: (token: string) => void;
	maxTokens?: number;
	suppressReasoning?: boolean;
}

export interface LLMProvider {
	readonly kind: ProviderKind;
	call(input: ProviderCall): Promise<LLMResponse>;
}

function normalizeAnthropicModel(model: string): string {
	return model.startsWith("anthropic/")
		? model.slice("anthropic/".length)
		: model;
}

function isAnthropicModel(model: string): boolean {
	return normalizeAnthropicModel(model).startsWith("claude-");
}

function defaultAnthropicModel(): string {
	const explicit = process.env.ANTHROPIC_MODEL;
	if (explicit) return normalizeAnthropicModel(explicit);

	const shared = process.env.PROVIDER_MODEL;
	if (shared && isAnthropicModel(shared)) return normalizeAnthropicModel(shared);

	return MODEL_CLAUDE;
}

function resolveProviderModel(kind: ProviderKind, requestedModel: string): string {
	if (kind !== "anthropic") return requestedModel;

	const requested = normalizeAnthropicModel(requestedModel);
	if (isAnthropicModel(requested)) return requested;

	return defaultAnthropicModel();
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
	let lastErr: any;
	for (let attempt = 0; attempt < PROVIDER_MAX_RETRIES; attempt++) {
		try {
			return await fn();
		} catch (err: any) {
			const status = err?.status ?? err?.response?.status;
			if (status !== 429) throw err;

			const retryAfter = Number(
				err?.headers?.["retry-after"] ??
					err?.response?.headers?.["retry-after"] ??
					5,
			);
			const wait = (retryAfter + attempt) * 1000;
			process.stderr.write(
				`[provider] 429 — waiting ${retryAfter}s before retry ${attempt + 1}/${PROVIDER_MAX_RETRIES}\n`,
			);
			await new Promise((r) => setTimeout(r, wait));
			lastErr = err;
		}
	}
	throw lastErr;
}

function shouldUseAnthropic(): boolean {
	return (
		process.env.PROVIDER_SDK === "anthropic" ||
		process.env.NODE_ENV === "production"
	);
}

function openAiTools(tools: ToolDef[]) {
	return tools.map((tool) => ({
		type: "function",
		function: {
			name: tool.name,
			description: tool.description,
			parameters: { ...tool.input_schema, additionalProperties: false },
		},
	}));
}

function parseToolCalls(rawCalls: any[]): ToolCall[] {
	return rawCalls.map((tc) => ({
		id: tc.id,
		name: tc.name,
		input: JSON.parse(tc.input || "{}"),
	}));
}

function shouldSendIncludeReasoning(input: ProviderCall): boolean {
	if (input.suppressReasoning) return false;
	return process.env.ASHLEY_INCLUDE_REASONING === "true";
}

function isIncludeReasoningUnsupported(err: any): boolean {
	const text = String(
		err?.message ?? err?.error?.message ?? err?.response?.data?.error?.message ?? "",
	).toLowerCase();
	return text.includes("include_reasoning") && text.includes("not supported");
}

export class OpenAICompatibleProvider implements LLMProvider {
	readonly kind = "openai-compatible" as const;

	constructor(
		private apiKey = process.env.PROVIDER_API_KEY ?? "dummy",
		private baseURL = process.env.PROVIDER_BASE_URL ?? GROQ_CHAT_URL,
	) {}

	async call(input: ProviderCall): Promise<LLMResponse> {
		const { default: OpenAI } = await import("openai");
		const client = new OpenAI({ apiKey: this.apiKey, baseURL: this.baseURL });

		const makeRequest = async (withTools: boolean, includeReasoning = shouldSendIncludeReasoning(input)) => {
			const params: any = {
				model: input.model,
				max_tokens: input.maxTokens ?? 4096,
				messages: [
					{ role: "system", content: input.systemPrompt },
					...input.messages,
				],
				...(withTools && input.tools.length > 0
					? {
							tools: openAiTools(input.tools),
							parallel_tool_calls: false,
							...(includeReasoning ? { include_reasoning: false } : {}),
						}
					: {}),
				stream: true,
				// Groq + OpenAI return token usage in the final stream chunk
				// when this is set. Cheap; captures cost data per call.
				stream_options: { include_usage: true },
			};

			const streamOrResponse = await (client.chat.completions.create(params) as any);
			let text = "";
			const rawCalls: any[] = [];
			let thinkingActive = false;
			let usage: { prompt: number; completion: number; total: number } | undefined;

			if (!streamOrResponse?.[Symbol.asyncIterator]) {
				const u = streamOrResponse?.usage;
				return {
					text: streamOrResponse?.choices?.[0]?.message?.content ?? "",
					toolCalls: [],
					stopReason: "end_turn",
					usage: u
						? { prompt: u.prompt_tokens ?? 0, completion: u.completion_tokens ?? 0, total: u.total_tokens ?? 0 }
						: undefined,
				};
			}

			for await (const chunk of streamOrResponse) {
				if (chunk.usage) {
					usage = {
						prompt: chunk.usage.prompt_tokens ?? 0,
						completion: chunk.usage.completion_tokens ?? 0,
						total: chunk.usage.total_tokens ?? 0,
					};
				}
				const delta = chunk.choices?.[0]?.delta as any;
				if (delta?.reasoning_content) {
					if (!thinkingActive) {
						input.onToken?.("\x1b[2m[thinking]\x1b[0m ");
						thinkingActive = true;
					}
					continue;
				}
				if (thinkingActive) {
					input.onToken?.("\r\x1b[K");
					thinkingActive = false;
				}
				if (delta?.content) {
					text += delta.content;
					input.onToken?.(delta.content);
				}
				if (delta?.tool_calls) {
					for (const tc of delta.tool_calls) {
						if (!rawCalls[tc.index]) {
							rawCalls[tc.index] = {
								id: tc.id,
								name: tc.function?.name,
								input: "",
							};
						}
						if (tc.function?.arguments) {
							rawCalls[tc.index].input += tc.function.arguments;
						}
					}
				}
			}

			const toolCalls = parseToolCalls(rawCalls);
			return {
				text,
				toolCalls,
				stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
				usage,
			};
		};

		try {
			return await withRetry(() => makeRequest(true));
		} catch (err: any) {
			if (isIncludeReasoningUnsupported(err)) {
				console.error("[provider] include_reasoning unsupported — retrying without reasoning param");
				return await withRetry(() => makeRequest(true, false));
			}
			if (
				err?.code === "tool_use_failed" ||
				err?.error?.code === "tool_use_failed"
			) {
				console.error("[provider] tool_use_failed — retrying without tools");
				return await withRetry(() => makeRequest(false));
			}
			throw err;
		}
	}
}

export class AnthropicProvider implements LLMProvider {
	readonly kind = "anthropic" as const;

	constructor(
		private apiKey = process.env.ANTHROPIC_API_KEY ?? process.env.PROVIDER_API_KEY,
	) {}

	async call(input: ProviderCall): Promise<LLMResponse> {
		if (!this.apiKey) {
			throw new Error(
				"Anthropic provider requires ANTHROPIC_API_KEY or PROVIDER_API_KEY",
			);
		}

		const { default: Anthropic } = await import("@anthropic-ai/sdk");
		const client = new Anthropic({ apiKey: this.apiKey });
		const messages = convertToAnthropicMessages(input.messages);
		const tools = input.tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			input_schema: tool.input_schema,
		}));

		const stream = await client.messages.stream({
			model: input.model,
			max_tokens: input.maxTokens ?? 4096,
			system: input.systemPrompt,
			messages,
			...(tools.length > 0 ? { tools } : {}),
		} as any);

		let text = "";
		const toolCalls: ToolCall[] = [];

		for await (const event of stream) {
			if (
				event.type === "content_block_delta" &&
				event.delta.type === "text_delta"
			) {
				text += event.delta.text;
				input.onToken?.(event.delta.text);
			}
		}

		const final = await stream.finalMessage();
		for (const block of final.content) {
			if (block.type === "tool_use") {
				toolCalls.push({
					id: block.id,
					name: block.name,
					input: block.input as Record<string, unknown>,
				});
			}
		}

		return {
			text,
			toolCalls,
			stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
		};
	}
}

function convertToAnthropicMessages(messages: any[]): any[] {
	const msgsToConvert = messages.filter((message) => message.role !== "system");
	const anthropicMessages: any[] = [];
	let i = 0;

	while (i < msgsToConvert.length) {
		const message = msgsToConvert[i];

		if (message.role === "assistant" && message.tool_calls?.length > 0) {
			const content: any[] = [];
			if (message.content) content.push({ type: "text", text: message.content });
			for (const toolCall of message.tool_calls) {
				content.push({
					type: "tool_use",
					id: toolCall.id,
					name: toolCall.function.name,
					input: JSON.parse(toolCall.function.arguments || "{}"),
				});
			}
			anthropicMessages.push({ role: "assistant", content });
			i++;
		} else if (message.role === "tool") {
			const toolResults: any[] = [];
			while (i < msgsToConvert.length && msgsToConvert[i].role === "tool") {
				toolResults.push({
					type: "tool_result",
					tool_use_id: msgsToConvert[i].tool_call_id,
					content: msgsToConvert[i].content,
				});
				i++;
			}
			anthropicMessages.push({ role: "user", content: toolResults });
		} else {
			anthropicMessages.push({
				role: message.role as "user" | "assistant",
				content: message.content,
			});
			i++;
		}
	}

	return anthropicMessages;
}

export function makeProvider(): LLMProvider {
	return shouldUseAnthropic()
		? new AnthropicProvider()
		: new OpenAICompatibleProvider();
}

export async function callProviderWithModel(
	model: string,
	systemPrompt: string,
	messages: any[],
	tools: any[],
	options: { suppressReasoning?: boolean; maxTokens?: number } = {},
): Promise<LLMResponse> {
	const provider = makeProvider();
	const resolved = resolveProviderModel(provider.kind, model);
	const t0 = performance.now();
	let status: "ok" | "error" = "ok";
	let resp: LLMResponse | undefined;
	try {
		resp = await provider.call({
			model: resolved,
			systemPrompt,
			messages,
			tools,
			maxTokens: options.maxTokens ?? 8192,
			suppressReasoning: options.suppressReasoning,
		});
		return resp;
	} catch (err) {
		status = "error";
		throw err;
	} finally {
		Perf.record("llm", resolved, performance.now() - t0, status, resp?.usage);
	}
}

export async function callLocalModel(
	systemPrompt: string,
	userPrompt: string,
): Promise<string> {
	const provider = new OpenAICompatibleProvider(
		process.env.LOCAL_MODEL_API_KEY ?? "ollama",
		process.env.LOCAL_MODEL_URL ?? LOCAL_MODEL_URL,
	);
	const model = process.env.LOCAL_MODEL_NAME ?? MODEL_LOCAL;
	const resp = await provider.call({
		model,
		systemPrompt,
		messages: [{ role: "user", content: userPrompt }],
		tools: [],
		maxTokens: 4096,
	});

	return resp.text;
}

export async function callProvider(
	systemPrompt: string,
	messages: any[],
	tools: any[],
	onToken?: (token: string) => void,
): Promise<LLMResponse> {
	const provider = makeProvider();
	const requestedModel = process.env.PROVIDER_MODEL ?? MODEL_MAIN;
	const resolved = resolveProviderModel(provider.kind, requestedModel);
	const t0 = performance.now();
	let status: "ok" | "error" = "ok";
	let resp: LLMResponse | undefined;
	try {
		resp = await provider.call({
			model: resolved,
			systemPrompt,
			messages,
			tools,
			onToken,
			maxTokens: 4096,
		});
		return resp;
	} catch (err) {
		status = "error";
		throw err;
	} finally {
		Perf.record("llm", resolved, performance.now() - t0, status, resp?.usage);
	}
}

export const providerInternals = {
	convertToAnthropicMessages,
	openAiTools,
	resolveProviderModel,
	shouldUseAnthropic,
};
