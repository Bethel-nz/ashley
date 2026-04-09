// ashley-agent/src/provider.ts
//
// Unified LLM provider adapter.
//   dev  (NODE_ENV != "production") → OpenAI-compatible SDK → Groq (or any OpenAI-compatible URL)
//   prod (NODE_ENV == "production") → Anthropic SDK → Claude
//
// Set PROVIDER_SDK=anthropic to force Anthropic regardless of NODE_ENV.

import {
	GROQ_CHAT_URL,
	LOCAL_MODEL_URL,
	MODEL_CLAUDE,
	MODEL_LOCAL,
	MODEL_MAIN,
	PROVIDER_MAX_RETRIES,
} from "./constants";
import type { LLMResponse, ToolCall } from "./llm";

// ── Rate-limit retry ──────────────────────────────────────────────────────────
// Groq returns 429 with a `retry-after` header (seconds). We honour it and
// retry up to MAX_RETRIES times before surfacing the error.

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
			const wait = (retryAfter + attempt) * 1000; // small backoff on top
			process.stderr.write(
				`[provider] 429 — waiting ${retryAfter}s before retry ${attempt + 1}/${PROVIDER_MAX_RETRIES}\n`,
			);
			await new Promise((r) => setTimeout(r, wait));
			lastErr = err;
		}
	}
	throw lastErr;
}

const useAnthropic =
	process.env.PROVIDER_SDK === "anthropic" ||
	process.env.NODE_ENV === "production";

// ── OpenAI-compatible (Groq, local models, etc.) ─────────────────────────────

async function callOpenAI(
	systemPrompt: string,
	messages: any[],
	tools: any[],
	onToken?: (t: string) => void,
): Promise<LLMResponse> {
	const { default: OpenAI } = await import("openai");
	const client = new OpenAI({
		apiKey: process.env.PROVIDER_API_KEY ?? "dummy",
		baseURL: process.env.PROVIDER_BASE_URL ?? GROQ_CHAT_URL,
	});
	const model = process.env.PROVIDER_MODEL ?? MODEL_MAIN;

	const makeRequest = async (withTools: boolean) => {
		// include_reasoning: false suppresses reasoning tokens (gpt-oss-120b) when tool-calling.
		// Reasoning + tool_calls in the same chunk can corrupt argument streaming.
		// Non-reasoning models ignore this field.
		const params: any = {
			model,
			max_tokens: 4096,
			messages: [{ role: "system", content: systemPrompt }, ...messages],
			...(withTools && tools.length > 0
				? {
						tools: tools.map((t) => ({
							type: "function",
							function: {
								name: t.name,
								description: t.description,
								parameters: { ...t.input_schema, additionalProperties: false },
							},
						})),
						parallel_tool_calls: false,
						include_reasoning: false,
					}
				: {}),
			stream: true,
		};
		const stream = await (client.chat.completions.create(params) as any);

		let text = "";
		const rawCalls: any[] = [];
		let thinkingActive = false;

		for await (const chunk of stream) {
			const delta = chunk.choices[0]?.delta as any;
			// reasoning_content = thinking tokens (Groq reasoning models, Llama 4, DeepSeek-R1, etc.)
			// Suppress from output but show a dim indicator while they're flowing.
			if (delta?.reasoning_content) {
				if (!thinkingActive) {
					onToken?.("\x1b[2m[thinking]\x1b[0m ");
					thinkingActive = true;
				}
				continue;
			}
			if (thinkingActive) {
				// Erase the [thinking] indicator before the real response begins
				onToken?.("\r\x1b[K");
				thinkingActive = false;
			}
			if (delta?.content) {
				text += delta.content;
				onToken?.(delta.content);
			}
			if (delta?.tool_calls) {
				for (const tc of delta.tool_calls) {
					// Streaming tool calls arrive in chunks; we must reconstruct the JSON arguments across multiple deltas using the index.
					if (!rawCalls[tc.index])
						rawCalls[tc.index] = {
							id: tc.id,
							name: tc.function?.name,
							input: "",
						};
					if (tc.function?.arguments)
						rawCalls[tc.index].input += tc.function.arguments;
				}
			}
		}

		const toolCalls: ToolCall[] = rawCalls.map((tc) => ({
			id: tc.id,
			name: tc.name,
			input: JSON.parse(tc.input || "{}"),
		}));

		return {
			text,
			toolCalls,
			stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
		};
	};

	try {
		return await withRetry(() => makeRequest(true));
	} catch (err: any) {
		// Groq rejects the whole request when the model generates a malformed tool call.
		// Fall back to a plain text call so the turn doesn't die entirely.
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

/**
 * Call any Groq/OpenAI-compatible model by explicit model ID.
 * Always uses the OpenAI-compatible path — never routes to Anthropic.
 * Intended for background inference tasks (e.g. the reflective judge) that
 * need a specific model regardless of PROVIDER_SDK.
 */
export async function callProviderWithModel(
	model: string,
	systemPrompt: string,
	messages: any[],
	tools: any[],
): Promise<LLMResponse> {
	const { default: OpenAI } = await import("openai");
	const client = new OpenAI({
		apiKey: process.env.PROVIDER_API_KEY ?? "dummy",
		baseURL: process.env.PROVIDER_BASE_URL ?? GROQ_CHAT_URL,
	});

	const makeRequest = async (withTools: boolean) => {
		const params: any = {
			model,
			max_tokens: 8192,
			messages: [{ role: "system", content: systemPrompt }, ...messages],
			...(withTools && tools.length > 0
				? {
						tools: tools.map((t) => ({
							type: "function",
							function: {
								name: t.name,
								description: t.description,
								parameters: { ...t.input_schema, additionalProperties: false },
							},
						})),
						parallel_tool_calls: false,
						include_reasoning: false,
					}
				: {}),
			stream: true,
		};
		const stream = await (client.chat.completions.create(params) as any);

		let text = "";
		const rawCalls: any[] = [];

		for await (const chunk of stream) {
			const delta = chunk.choices[0]?.delta as any;
			// Skip reasoning tokens — background judge doesn't need them surfaced
			if (delta?.reasoning_content) continue;
			if (delta?.content) text += delta.content;
			if (delta?.tool_calls) {
				for (const tc of delta.tool_calls) {
					if (!rawCalls[tc.index])
						rawCalls[tc.index] = {
							id: tc.id,
							name: tc.function?.name,
							input: "",
						};
					if (tc.function?.arguments)
						rawCalls[tc.index].input += tc.function.arguments;
				}
			}
		}

		const toolCalls: ToolCall[] = rawCalls.map((tc) => ({
			id: tc.id,
			name: tc.name,
			input: JSON.parse(tc.input || "{}"),
		}));

		return {
			text,
			toolCalls,
			stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
		};
	};

	try {
		return await withRetry(() => makeRequest(true));
	} catch (err: any) {
		if (
			err?.code === "tool_use_failed" ||
			err?.error?.code === "tool_use_failed"
		) {
			return await withRetry(() => makeRequest(false));
		}
		throw err;
	}
}

// ── Anthropic (Claude) ────────────────────────────────────────────────────────

async function callAnthropic(
	systemPrompt: string,
	messages: any[],
	tools: any[],
	onToken?: (t: string) => void,
): Promise<LLMResponse> {
	const { default: Anthropic } = await import("@anthropic-ai/sdk");
	const client = new Anthropic({ apiKey: process.env.PROVIDER_API_KEY });
	const model = process.env.PROVIDER_MODEL ?? MODEL_CLAUDE;

	// Convert OpenAI-style messages to Anthropic format.
	//
	// Two rules Anthropic enforces that OpenAI doesn't:
	//   1. When the assistant produces text AND tool_calls, both must live in the
	//      same content array ([{type:"text",...}, {type:"tool_use",...}]).
	//      Dropping the text breaks multi-step ReAct chains.
	//   2. All tool_result blocks that answer a single assistant turn must be
	//      merged into ONE user turn — consecutive tool messages are invalid.
	const msgsToConvert = messages.filter((m) => m.role !== "system");
	const anthropicMessages: any[] = [];
	let i = 0;
	while (i < msgsToConvert.length) {
		const m = msgsToConvert[i];

		if (m.role === "assistant" && m.tool_calls?.length > 0) {
			// Combine reasoning text + tool_use blocks in one assistant turn
			const content: any[] = [];
			if (m.content) content.push({ type: "text", text: m.content });
			for (const tc of m.tool_calls) {
				content.push({
					type: "tool_use",
					id: tc.id,
					name: tc.function.name,
					input: JSON.parse(tc.function.arguments || "{}"),
				});
			}
			anthropicMessages.push({ role: "assistant", content });
			i++;
		} else if (m.role === "tool") {
			// Merge ALL consecutive tool results into one user turn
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
				role: m.role as "user" | "assistant",
				content: m.content,
			});
			i++;
		}
	}

	const anthropicTools = tools.map((t) => ({
		name: t.name,
		description: t.description,
		input_schema: t.input_schema,
	}));

	const stream = await client.messages.stream({
		model,
		max_tokens: 4096,
		system: systemPrompt,
		messages: anthropicMessages,
		...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
	});

	let text = "";
	const toolCalls: ToolCall[] = [];

	for await (const event of stream) {
		if (
			event.type === "content_block_delta" &&
			event.delta.type === "text_delta"
		) {
			text += event.delta.text;
			onToken?.(event.delta.text);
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

// ── Local model (Ollama / any OpenAI-compatible) ──────────────────────────────
//
// Available for background tasks that should bypass the main provider quota.
// Not currently invoked — wired up when a local model is available.

export async function callLocalModel(
	systemPrompt: string,
	userPrompt: string,
): Promise<string> {
	const { default: OpenAI } = await import("openai");
	const client = new OpenAI({
		apiKey: process.env.LOCAL_MODEL_API_KEY ?? "ollama",
		baseURL: process.env.LOCAL_MODEL_URL ?? LOCAL_MODEL_URL,
	});
	const model = process.env.LOCAL_MODEL_NAME ?? MODEL_LOCAL;

	const resp = await client.chat.completions.create({
		model,
		messages: [
			{ role: "system", content: systemPrompt },
			{ role: "user", content: userPrompt },
		],
		stream: false,
	});

	return resp.choices[0]?.message?.content ?? "";
}

// ── Unified export ────────────────────────────────────────────────────────────

export function callProvider(
	systemPrompt: string,
	messages: any[],
	tools: any[],
	onToken?: (t: string) => void,
): Promise<LLMResponse> {
	return useAnthropic
		? callAnthropic(systemPrompt, messages, tools, onToken)
		: callOpenAI(systemPrompt, messages, tools, onToken);
}
