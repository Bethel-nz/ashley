import { Perf } from "../perf";
import type { JsonSchema, ToolDefinition, ToolMode, ProposedToolSpec } from "./types";

export type ApprovalFn = (
	toolName: string,
	input: Record<string, unknown>,
) => Promise<boolean>;

export interface OpenAITool {
	name: string;
	description: string;
	input_schema: JsonSchema;
}

export class ToolRegistry {
	private tools = new Map<string, ToolDefinition>();

	register(def: ToolDefinition): void {
		this.tools.set(def.name, def);
	}

	get(name: string): ToolDefinition | undefined {
		return this.tools.get(name);
	}

	toTools(): OpenAITool[] {
		return [...this.tools.values()].map((t) => ({
			name: t.name,
			description: t.description + (t.mode === "dry_run" ? " [DRY RUN — simulates only, no real effects]" : ""),
			input_schema: t.input_schema,
		}));
	}

	list(): ToolDefinition[] {
		return [...this.tools.values()];
	}

	/// Register a proposed tool as a dry-run entry.
	/// The tool is visible to the LLM but can only simulate — it cannot mutate state.
	registerProposed(spec: ProposedToolSpec, simulateFn: (input: Record<string, unknown>) => Promise<unknown>): void {
		this.register({
			name: spec.name,
			description: spec.description + `\n[PROPOSED TOOL — proposed at ${spec.proposed_at}. Status: ${spec.status}. ${spec.proposal_reasoning ? `Reasoning: ${spec.proposal_reasoning}` : ""}]`,
			input_schema: spec.input_schema as JsonSchema,
			requiresApproval: true, // All proposed tools require explicit approval
			mode: spec.status === "live" ? "live" : "dry_run",
			isProposed: true,
			execute: async (input, approve) => {
				const tool = this.tools.get(spec.name);
				if (!tool) throw new Error(`Proposed tool ${spec.name} not found`);

				if (tool.mode === "dry_run") {
					// In dry-run mode, we simulate the execution but never actually do it.
					// We log what WOULD have happened and return a mock result.
					console.log(`[DRY RUN] Tool "${spec.name}" would execute with:`, JSON.stringify(input, null, 2));
					console.log(`[DRY RUN] Implementation plan: ${spec.implementation_plan}`);
					const result = await simulateFn(input);
					console.log(`[DRY RUN] Simulated result:`, JSON.stringify(result, null, 2));
					return {
						...result,
						_dry_run: true,
						_message: `This was a dry-run simulation. The tool "${spec.name}" has not been approved yet. Use "approve_tool" to make it live.`,
					};
				}

				// Live mode — require approval and execute
				if (tool.requiresApproval) {
					const granted = await approve(spec.name, input);
					if (!granted) throw new Error(`Tool "${spec.name}" was denied by user`);
				}

				return simulateFn(input);
			},
		});
	}

	async dispatch(
		name: string,
		input: Record<string, unknown>,
		approve: ApprovalFn,
	): Promise<unknown> {
		const tool = this.tools.get(name);
		if (!tool) throw new Error(`Unknown tool: ${name}`);

		// Wrap execution in Perf so we see one row per tool. Approval prompts
		// are intentionally inside the timing window — slow approvals show up
		// as "tool latency" because they ARE part of the user-visible delay.
		return Perf.time("tool", name, async () => {
			if (tool.mode === "dry_run") {
				// Dry-run tools bypass approval — they only simulate anyway
				return tool.execute(input, approve);
			}

			if (tool.requiresApproval) {
				const granted = await approve(name, input);
				if (!granted) throw new Error(`Tool "${name}" was denied by user`);
			}

			return tool.execute(input, approve);
		});
	}
}
