export interface JsonSchema {
  type: string;
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
}

export interface ToolDefinition {
  name:             string;
  description:      string;
  input_schema:     JsonSchema;
  requiresApproval: boolean;
  execute:          (input: Record<string, unknown>) => Promise<unknown>;
}
