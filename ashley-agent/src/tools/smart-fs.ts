//
// Smart filesystem readers — avoid dumping entire files into context.
//
// Adds two tools to the registry:
//   - grep_file: regex search inside a file, returns matching lines + context
//   - get_file_outline: returns function/class/struct signatures without bodies
//
// Both run in ashley-core (Rust side) so zero LLM tokens until results return.
//

import type { AshleyBridge } from "../bridge";
import type { ToolRegistry } from "./registry";

export function registerSmartFilesystemTools(
  registry: ToolRegistry,
  bridge: AshleyBridge,
): void {
  // ── grep_file ─────────────────────────────────────────────────────────────
  registry.register({
    name: "grep_file",
    description:
      "Search inside a specific file for a pattern (regex or literal). " +
      "Returns matching lines with surrounding context. " +
      "Use this INSTEAD of read_file when you only need specific sections — " +
      "e.g. 'find the handleAuth function in auth.ts' or 'where is the EU module imported'.",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute path to the file",
        },
        pattern: {
          type: "string",
          description: "Regex or literal string to search for",
        },
        context_lines: {
          type: "number",
          description: "Lines of context above/below each match (0-10, default 3)",
        },
        max_matches: {
          type: "number",
          description: "Max matches to return (1-50, default 10)",
        },
        case_sensitive: {
          type: "boolean",
          description: "Default false (case-insensitive)",
        },
      },
      required: ["path", "pattern"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const resp = await bridge.send({
        op: "grep_file",
        path: input.path as string,
        pattern: input.pattern as string,
        context_lines: Math.min(Math.max((input.context_lines as number) ?? 3, 0), 10),
        max_matches: Math.min(Math.max((input.max_matches as number) ?? 10, 1), 50),
        case_sensitive: (input.case_sensitive as boolean) ?? false,
      });
      return resp.ok ? resp.data : { error: resp.error };
    },
  });

  // ── get_file_outline ──────────────────────────────────────────────────────
  registry.register({
    name: "get_file_outline",
    description:
      "Return the structural outline of a code file — functions, classes, structs, " +
      "imports, exports — without their bodies. " +
      "Use this INSTEAD of read_file when exploring a codebase to understand " +
      "what a file contains before deciding what to read.",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute path to the file",
        },
      },
      required: ["path"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const resp = await bridge.send({
        op: "get_file_outline",
        path: input.path as string,
      });
      return resp.ok ? resp.data : { error: resp.error };
    },
  });
}
