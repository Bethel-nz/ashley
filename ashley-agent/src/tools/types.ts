export interface JsonSchema {
  type: string;
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
}

// Structural alias — avoids a circular import with registry.ts
type ApproveFn = (toolName: string, input: Record<string, unknown>) => Promise<boolean>;

export interface ToolDefinition {
  name:             string;
  description:      string;
  input_schema:     JsonSchema;
  requiresApproval: boolean;
  // approve is forwarded from the dispatch call; most tools ignore it,
  // but plan_and_run passes it into PlanExecutor so inner steps are also gated.
  execute:          (input: Record<string, unknown>, approve: ApproveFn) => Promise<unknown>;
}
