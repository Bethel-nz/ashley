// ashley-agent/src/llm.ts
export type Message = {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  tool_calls?: any[];
  tool_call_id?: string;
};

export interface LLMResponse {
  text:       string;
  toolCalls:  ToolCall[];
  stopReason: string;
}

export interface ToolCall {
  id:    string;
  name:  string;
  input: Record<string, unknown>;
}

export function buildMessages(
  window: Message[],
  userMessage: string
): Message[] {
  return [
    ...window,
    { role: "user", content: userMessage },
  ];
}

export { callProvider as callLLM } from "./provider";
export { callLocalModel } from "./provider";
