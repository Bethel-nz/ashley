// ashley-agent/src/tools/registry.ts
import type { ToolDefinition } from "./types";
import type Anthropic from "@anthropic-ai/sdk";

export type ApprovalFn = (toolName: string, input: Record<string, any>) => Promise<boolean>;

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

  register(def: ToolDefinition): void {
    this.tools.set(def.name, def);
  }

  toAnthropicTools(): Anthropic.Tool[] {
    return [...this.tools.values()].map((t) => ({
      name:         t.name,
      description:  t.description,
      input_schema: t.input_schema,
    }));
  }

  async dispatch(
    name: string,
    input: Record<string, any>,
    approve: ApprovalFn
  ): Promise<any> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);

    if (tool.requiresApproval) {
      const granted = await approve(name, input);
      if (!granted) throw new Error(`Tool "${name}" was denied by user`);
    }

    return tool.execute(input);
  }
}
