// ashley-agent/src/provider.ts
//
// Unified LLM provider adapter.
//   dev  (NODE_ENV != "production") → OpenAI-compatible SDK → Groq (or any OpenAI-compatible URL)
//   prod (NODE_ENV == "production") → Anthropic SDK → Claude
//
// Set PROVIDER_SDK=anthropic to force Anthropic regardless of NODE_ENV.

import type { LLMResponse, ToolCall } from "./llm";

const useAnthropic =
  process.env.PROVIDER_SDK === "anthropic" ||
  process.env.NODE_ENV === "production";

// ── OpenAI-compatible (Groq, local models, etc.) ─────────────────────────────

async function callOpenAI(
  systemPrompt: string,
  messages: any[],
  tools: any[],
  onToken?: (t: string) => void
): Promise<LLMResponse> {
  const { default: OpenAI } = await import("openai");
  const client = new OpenAI({
    apiKey:   process.env.PROVIDER_API_KEY ?? "dummy",
    baseURL:  process.env.PROVIDER_BASE_URL ?? "https://api.groq.com/openai/v1",
  });
  const model = process.env.PROVIDER_MODEL ?? "meta-llama/llama-4-scout-17b-16e-instruct";

  const stream = await client.chat.completions.create({
    model,
    max_tokens: 4096,
    messages: [{ role: "system", content: systemPrompt }, ...messages],
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: t.input_schema },
          })),
        }
      : {}),
    stream: true,
  });

  let text = "";
  const rawCalls: any[] = [];

  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta;
    if (delta?.content) {
      text += delta.content;
      onToken?.(delta.content);
    }
    if (delta?.tool_calls) {
      for (const tc of delta.tool_calls) {
        if (!rawCalls[tc.index]) rawCalls[tc.index] = { id: tc.id, name: tc.function?.name, input: "" };
        if (tc.function?.arguments) rawCalls[tc.index].input += tc.function.arguments;
      }
    }
  }

  const toolCalls: ToolCall[] = rawCalls.map((tc) => ({
    id:    tc.id,
    name:  tc.name,
    input: JSON.parse(tc.input || "{}"),
  }));

  return { text, toolCalls, stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn" };
}

// ── Anthropic (Claude) ────────────────────────────────────────────────────────

async function callAnthropic(
  systemPrompt: string,
  messages: any[],
  tools: any[],
  onToken?: (t: string) => void
): Promise<LLMResponse> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic({ apiKey: process.env.PROVIDER_API_KEY });
  const model = process.env.PROVIDER_MODEL ?? "claude-haiku-4-5-20251001";

  // Convert OpenAI-style messages to Anthropic format
  const anthropicMessages = messages
    .filter((m) => m.role !== "system")
    .map((m) => {
      if (m.role === "tool") {
        return {
          role: "user" as const,
          content: [{ type: "tool_result" as const, tool_use_id: m.tool_call_id, content: m.content }],
        };
      }
      if (m.tool_calls) {
        return {
          role: "assistant" as const,
          content: m.tool_calls.map((tc: any) => ({
            type: "tool_use" as const,
            id: tc.id,
            name: tc.function.name,
            input: JSON.parse(tc.function.arguments || "{}"),
          })),
        };
      }
      return { role: m.role as "user" | "assistant", content: m.content };
    });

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
    if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      text += event.delta.text;
      onToken?.(event.delta.text);
    }
  }

  const final = await stream.finalMessage();
  for (const block of final.content) {
    if (block.type === "tool_use") {
      toolCalls.push({ id: block.id, name: block.name, input: block.input as Record<string, unknown> });
    }
  }

  return { text, toolCalls, stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn" };
}

// ── Unified export ────────────────────────────────────────────────────────────

export function callProvider(
  systemPrompt: string,
  messages: any[],
  tools: any[],
  onToken?: (t: string) => void
): Promise<LLMResponse> {
  return useAnthropic
    ? callAnthropic(systemPrompt, messages, tools, onToken)
    : callOpenAI(systemPrompt, messages, tools, onToken);
}
