import type { JsonSchema, ToolDefinition } from "./types";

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
			description: t.description,
			input_schema: t.input_schema,
		}));
	}

	async dispatch(
		name: string,
		input: Record<string, unknown>,
		approve: ApprovalFn,
	): Promise<unknown> {
		const tool = this.tools.get(name);
		if (!tool) throw new Error(`Unknown tool: ${name}`);

		if (tool.requiresApproval) {
			const granted = await approve(name, input);
			if (!granted) throw new Error(`Tool "${name}" was denied by user`);
		}

		return tool.execute(input, approve);
	}
}
