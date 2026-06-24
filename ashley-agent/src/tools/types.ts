export interface JsonSchema {
	type: string;
	properties?: Record<string, unknown>;
	required?: string[];
	[key: string]: unknown;
}

// Structural alias — avoids a circular import with registry.ts
type ApproveFn = (
	toolName: string,
	input: Record<string, unknown>,
) => Promise<boolean>;

export type ToolMode = "live" | "dry_run";

export interface ToolDefinition {
	name: string;
	description: string;
	input_schema: JsonSchema;
	requiresApproval: boolean;
	/// "live" = executes normally; "dry_run" = simulates, never mutates state or calls external APIs.
	/// Absent means "live" — only the proposed-tool path sets this.
	mode?: ToolMode;
	/// If true, this tool was proposed by Ashley and is awaiting human approval.
	/// Absent means false (built-in tool).
	isProposed?: boolean;
	// approve is forwarded from the dispatch call; most tools ignore it,
	// but plan_and_run passes it into PlanExecutor so inner steps are also gated.
	execute: (
		input: Record<string, unknown>,
		approve: ApproveFn,
	) => Promise<unknown>;
}

export interface ProposedToolSpec {
	name: string;
	description: string;
	input_schema: JsonSchema;
	implementation_plan: string;
	status: "dry_run" | "live" | "rejected";
	proposed_at: string;
	approved_at?: string;
	proposal_reasoning?: string;
}
