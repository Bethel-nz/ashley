export type Message = {
	role: "user" | "assistant" | "system" | "tool";
	content: string;
	tool_calls?: any[];
	tool_call_id?: string;
};

export interface TokenUsage {
	prompt: number;
	completion: number;
	total: number;
	/** Subset of `prompt` that hit the provider's prompt cache (billed cheaper). */
	cachedPrompt?: number;
}

export interface LLMResponse {
	text: string;
	toolCalls: ToolCall[];
	stopReason: string;
	usage?: TokenUsage;
}

export interface ToolCall {
	id: string;
	name: string;
	input: Record<string, unknown>;
}

export function buildMessages(
	window: Message[],
	userMessage: string,
): Message[] {
	return [...window, { role: "user", content: userMessage }];
}

export {
	callLocalModel,
	callProvider as callLLM,
	callProviderWithModel,
} from "./provider";
