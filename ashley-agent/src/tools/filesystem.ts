import type { AshleyBridge } from "../bridge";
import type { ToolRegistry } from "./registry";

export function registerFilesystemTools(
	registry: ToolRegistry,
	bridge: AshleyBridge,
): void {
	registry.register({
		name: "index_filesystem",
		description:
			"Scan Ashley's safe filesystem zones (~/dev, ~/Documents, ~/Downloads, ~/Music) " +
			"and rebuild the searchable shadow index. Run this once at startup or when you need " +
			"to pick up newly created files. Results are used by find_file.",
		input_schema: {
			type: "object",
			properties: {
				force: {
					type: "boolean",
					description: "Always rescan even if recently indexed. Default true.",
				},
			},
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "index_filesystem",
				force: (input.force as boolean | undefined) ?? true,
			});
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "find_file",
		description:
			"Search the shadow index for files by name. Returns the top matching paths. " +
			"Call index_filesystem first if the index might be stale. " +
			"Use when the user says 'find my X file' or 'where is the Y component'. " +
			"After finding a file, prefer get_file_outline to understand its structure before reading it.",
		input_schema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description:
						"Filename fragment to search for — e.g. 'auth', 'LoginComponent', 'main'",
				},
				top_k: {
					type: "number",
					description: "Max results to return (1-20, default 5)",
				},
			},
			required: ["query"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "find_file",
				query: input.query as string,
				top_k: Math.min(
					Math.max((input.top_k as number | undefined) ?? 5, 1),
					20,
				),
			});
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "read_file",
		description:
			"Read the contents of a file from the mapped workspace " +
			"(~/dev, ~/Documents, ~/Downloads, ~/Music). " +
			"Returns up to max_lines lines (default 500). " +
			"If truncated is true in the response, ask if the user wants more. " +
			"IMPORTANT: For large files or when you only need specific sections, " +
			"use grep_file instead. For exploring a file's structure without reading bodies, " +
			"use get_file_outline first.",
		input_schema: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description:
						"Absolute path to the file — obtain via find_file first if unsure",
				},
				max_lines: {
					type: "number",
					description: "Max lines to return (1-2000, default 500)",
				},
			},
			required: ["path"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "read_file",
				path: input.path as string,
				max_lines: input.max_lines as number | undefined,
			});
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "write_file",
		description:
			"Write content to a file in the mapped workspace. " +
			"Automatically snapshots the original before writing — use revert_edit to undo. " +
			"Requires user approval. Always include a summary of what you changed and why.",
		input_schema: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description:
						"Absolute path to write — must be inside ~/dev, ~/Documents, ~/Downloads, or ~/Music",
				},
				content: {
					type: "string",
					description: "Full file content to write",
				},
				summary: {
					type: "string",
					description: "One-sentence explanation of what you changed and why",
				},
			},
			required: ["path", "content"],
		},
		requiresApproval: true,
		execute: async (input) => {
			const filePath = input.path as string;

			// Safety gate: block self-modification of Ashley's source code.
			// Extensions should use save_extension; users should never edit the agent's internals.
			const blockedPatterns = [
				"/ashley/ashley-agent/",
				"/ashley/ashley-core/",
				"/ashley-agent/src/",
				"/ashley-core/src/",
			];
			if (blockedPatterns.some((p) => filePath.includes(p))) {
				return {
					error:
						"Security policy: cannot modify Ashley's own source code. " +
						"Use save_extension to write user-facing utilities, or yield_to_human for source changes.",
				};
			}

			const resp = await bridge.send({
				op: "write_file",
				path: filePath,
				content: input.content as string,
				summary: input.summary as string | undefined,
			});
			return resp.ok
				? { edit_id: (resp.data as any)?.edit_id, path: input.path }
				: { error: resp.error };
		},
	});

	registry.register({
		name: "list_edits",
		description:
			"List recent file edits Ashley has made, newest first. " +
			"Shows file path, summary, and edit ID. Use revert_edit with the ID to undo.",
		input_schema: {
			type: "object",
			properties: {
				limit: {
					type: "number",
					description: "Max edits to return (1-50, default 10)",
				},
			},
		},
		requiresApproval: false,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "list_edits",
				limit: Math.min(
					Math.max((input.limit as number | undefined) ?? 10, 1),
					50,
				),
			});
			return resp.ok ? resp.data : { error: resp.error };
		},
	});

	registry.register({
		name: "revert_edit",
		description:
			"Undo a file edit by restoring the original content from Ashley's snapshot. " +
			"Get the edit_id from list_edits. Cannot be re-reverted — original is restored from backup.",
		input_schema: {
			type: "object",
			properties: {
				edit_id: {
					type: "string",
					description: "The edit ID from write_file or list_edits",
				},
			},
			required: ["edit_id"],
		},
		requiresApproval: true,
		execute: async (input) => {
			const resp = await bridge.send({
				op: "revert_edit",
				edit_id: input.edit_id as string,
			});
			return resp.ok ? { reverted: input.edit_id } : { error: resp.error };
		},
	});
}
