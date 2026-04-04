// ashley-agent/src/loop.ts
import type { AshleyBridge } from "./bridge";
import type { ToolRegistry, ApprovalFn } from "./tools/registry";
import type { LLMResponse } from "./llm";
import { buildMemoryBlock, buildSystemPrompt } from "./prompt";
import type Anthropic from "@anthropic-ai/sdk";

const WINDOW_SIZE    = 5;   // last N turns kept in short-term window
const MEMORY_BUDGET  = 2000; // tokens allocated to memory block

type Message = { role: "user" | "assistant"; content: string };

interface AgentLoopOptions {
  bridge:    AshleyBridge;
  registry:  ToolRegistry;
  sessionId: string;
  callLLM:   (
    systemPrompt: string,
    messages: Anthropic.MessageParam[],
    tools: Anthropic.Tool[],
    onToken?: (t: string) => void
  ) => Promise<LLMResponse>;
  approve:   ApprovalFn;
  onToken?:  (text: string) => void;
}

export class AgentLoop {
  private window: Message[] = [];

  constructor(private opts: AgentLoopOptions) {}

  async turn(userMessage: string): Promise<string> {
    const { bridge, registry, sessionId, callLLM, approve, onToken } = this.opts;

    // 1. WAKE — recall context
    const recallResp = await bridge.send<{ facts: any[]; episodes: any[] }>({
      op: "recall", query: userMessage, top_k: 8,
    });
    const recall = recallResp.data ?? { facts: [], episodes: [] };

    // 2. BUILD — assemble prompt
    const memoryBlock  = buildMemoryBlock(recall as any, MEMORY_BUDGET);
    const systemPrompt = buildSystemPrompt(memoryBlock);
    const messages: Anthropic.MessageParam[] = [
      ...this.window.map((m) => ({ role: m.role, content: m.content })),
      { role: "user", content: userMessage },
    ];

    // 3 & 4. CALL + DISPATCH (tool loop)
    const tools = registry.toAnthropicTools();
    let llmResp = await callLLM(systemPrompt, messages, tools, onToken);

    while (llmResp.toolCalls.length > 0) {
      const toolResults: Anthropic.MessageParam = {
        role: "user",
        content: await Promise.all(llmResp.toolCalls.map(async (tc) => {
          let output: any;
          try {
            output = await registry.dispatch(tc.name, tc.input, approve);
          } catch (e) {
            output = { error: String(e) };
          }
          return {
            type: "tool_result" as const,
            tool_use_id: tc.id,
            content: JSON.stringify(output),
          };
        })),
      };

      messages.push({ role: "assistant", content: llmResp.text || "(tool call)" });
      messages.push(toolResults as any);
      llmResp = await callLLM(systemPrompt, messages, tools, onToken);
    }

    // 5. RESPOND — update window
    this.window.push({ role: "user", content: userMessage });
    this.window.push({ role: "assistant", content: llmResp.text });
    if (this.window.length > WINDOW_SIZE * 2) {
      this.window = this.window.slice(-WINDOW_SIZE * 2);
    }

    // 6. COMMIT — persist raw turn
    await bridge.send({
      op:          "append_turn",
      session_id:  sessionId,
      user_msg:    userMessage,
      ashley_msg:  llmResp.text,
      tools_used:  [], // could be populated from toolCalls
    });

    return llmResp.text;
  }
}
