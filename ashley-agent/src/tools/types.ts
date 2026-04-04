// ashley-agent/src/tools/types.ts
import type Anthropic from "@anthropic-ai/sdk";

export interface ToolDefinition {
  name:             string;
  description:      string;
  input_schema:     Anthropic.Tool["input_schema"];
  requiresApproval: boolean;
  execute:          (input: Record<string, any>) => Promise<any>;
}
