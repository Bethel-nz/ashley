// ashley-agent/src/llm.ts
import Anthropic from "@anthropic-ai/sdk";

export type Message = { role: "user" | "assistant"; content: string };

export interface LLMResponse {
  text: string;
  toolCalls: ToolCall[];
  stopReason: string;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY || "dummy",
});

const MODEL = process.env.ASHLEY_MODEL ?? "claude-3-5-haiku-20241022";

export function buildMessages(
  window: Message[],
  userMessage: string
): Anthropic.MessageParam[] {
  return [
    ...window.map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: userMessage },
  ];
}

export async function callLLM(
  systemPrompt: string,
  messages: Anthropic.MessageParam[],
  tools: Anthropic.Tool[] = [],
  onToken?: (text: string) => void
): Promise<LLMResponse> {
  const stream = client.messages.stream({
    model: MODEL,
    max_tokens: 4096,
    system: systemPrompt,
    messages,
    ...(tools.length > 0 ? { tools } : {}),
  });

  const chunks: string[] = [];

  for await (const event of stream) {
    if (
      event.type === "content_block_delta" &&
      event.delta.type === "text_delta"
    ) {
      chunks.push(event.delta.text);
      onToken?.(event.delta.text);
    }
  }

  const final = await stream.finalMessage();
  const text = chunks.join("");

  const toolCalls: ToolCall[] = final.content
    .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
    .map((b) => ({ id: b.id, name: b.name, input: b.input as Record<string, unknown> }));

  return { text, toolCalls, stopReason: final.stop_reason ?? "end_turn" };
}
