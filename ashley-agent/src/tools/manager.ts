// Tool Manager — memory-informed tool routing layer.
//
// When Ashley wants to accomplish a task, the manager tells her:
//   • Which existing tool (or extension) is the best fit
//   • What alternatives exist
//   • When no tool exists — and suggests writing an extension
//
// It learns from usage patterns stored in the dedicated `tool_usage` collection
// and extension capabilities (capability:extension_* facts).

import type { ToolRegistry, OpenAITool } from "./registry";
import type { AshleyBridge } from "../bridge";

export interface ToolUsage {
  tool: string;
  count: number;
  success_count: number;
  failure_count: number;
  errors: Array<{
    error_hash: string;
    message: string;
    count: number;
    first_seen: string;
    last_seen: string;
  }>;
  last_intents: string[];
  last_used: string;
}

export interface ToolRecommendation {
  primary: {
    tool: string;
    args?: Record<string, unknown>;
    reasoning: string;
  };
  alternatives: Array<{ tool: string; reasoning: string }>;
  gap: boolean;
  suggestion?: string;
}

export function registerManagerTool(
  registry: ToolRegistry,
  toolManager: ToolManager,
): void {
  registry.register({
    name: "consult_tool_manager",
    description:
      "Ask the Tool Manager for advice before executing a complex task. " +
      "Describe what you want to accomplish and optionally suggest a tool you were planning to use. " +
      "The manager returns the best available tool (including extensions), alternatives, and " +
      "suggests writing a new extension if nothing fits. Use this when unsure which tool to call " +
      "or when you suspect a saved extension might handle the task better.",
    input_schema: {
      type: "object",
      properties: {
        intent: {
          type: "string",
          description: "Plain English description of what you want to do, e.g. 'parse a CSV file'",
        },
        preferred_tool: {
          type: "string",
          description: "Optional: the tool you were planning to use. The manager will validate it.",
        },
      },
      required: ["intent"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const rec = await toolManager.recommend(
        input.intent as string,
        (input.preferred_tool as string) ?? undefined,
      );
      return rec;
    },
  });
}

export class ToolManager {
  constructor(
    private registry: ToolRegistry,
    private bridge: AshleyBridge,
  ) {}

  /**
   * Recommend the best tool for a given intent.
   * Scores tools by keyword overlap + past success rates + extension capabilities.
   */
  async recommend(intent: string, preferredTool?: string): Promise<ToolRecommendation> {
    const tools = this.registry.toTools();
    const usage = await this._loadUsage();
    const capabilities = await this._loadCapabilities();

    // If user already named a tool, validate it exists
    if (preferredTool) {
      const found = tools.find((t) => t.name === preferredTool);
      if (found) {
        return {
          primary: {
            tool: preferredTool,
            reasoning: `Tool "${preferredTool}" exists and is available.`,
          },
          alternatives: [],
          gap: false,
        };
      }
    }

    // Score all available tools
    const scored = tools
      .map((tool) => ({
        tool,
        score: this._scoreTool(tool, intent, usage, capabilities),
      }))
      .sort((a, b) => b.score - a.score);

    const top = scored[0];
    const gap = !top || top.score < 0.25;

    // Check if a saved extension is a better match than any core tool
    const extCaps = capabilities
      .filter((c) => c.key.startsWith("capability:extension_"))
      .sort(
        (a, b) =>
          this._keywordOverlap(b.value.description, intent) -
          this._keywordOverlap(a.value.description, intent),
      );

    const bestExt = extCaps[0];
    const extScore = bestExt
      ? this._keywordOverlap(bestExt.value.description, intent)
      : 0;

    let primary = {
      tool: top?.tool.name ?? "",
      reasoning: top
        ? `Tool "${top.tool.name}" has the highest relevance (${(top.score * 100).toFixed(0)}%) for this intent.`
        : "No matching tool found.",
    };

    // If an extension outscores the top core tool, recommend run_extension
    if (bestExt && extScore > (top?.score ?? 0)) {
      primary = {
        tool: "run_extension",
        args: { name: bestExt.value.name, args: {} },
        reasoning: `Extension "${bestExt.value.name}" is purpose-built for this: ${bestExt.value.description}`,
      };
    }

    const alternatives = scored
      .slice(1, 4)
      .filter((s) => s.score > 0.1)
      .map((s) => ({
        tool: s.tool.name,
        reasoning: `Relevance: ${(s.score * 100).toFixed(0)}% — ${s.tool.description.slice(0, 80)}`,
      }));

    let suggestion: string | undefined;
    if (gap) {
      suggestion =
        `No existing tool strongly matches "${intent}". ` +
        `Options: (1) Use browser_task to find an online solution, ` +
        `(2) Write a new extension with save_extension, ` +
        `(3) Use plan_and_run to compose existing tools.`;
    }

    return { primary, alternatives, gap, suggestion };
  }

  /**
   * Record a tool execution in the dedicated tool_usage collection.
   * Non-blocking — failures are silently swallowed.
   */
  async recordUsage(
    tool: string,
    intent: string,
    success: boolean,
    errorMessage?: string,
  ): Promise<void> {
    try {
      await this.bridge.send({
        op: "record_tool_usage",
        tool,
        intent,
        success,
        error_message: errorMessage ?? null,
      });
    } catch {
      // Non-fatal — telemetry is advisory
    }
  }

  /**
   * When Ashley tries to call an unknown tool, produce a helpful redirect.
   */
  async handleUnknownTool(
    toolName: string,
    intent: string,
  ): Promise<{ error: string; recommendation: ToolRecommendation }> {
    const rec = await this.recommend(intent, toolName);
    return {
      error: `Unknown tool "${toolName}".`,
      recommendation: rec,
    };
  }

  // ── Internal helpers ────────────────────────────────────────────────────────

  private async _loadUsage(): Promise<Map<string, ToolUsage>> {
    const map = new Map<string, ToolUsage>();
    try {
      const resp = await this.bridge.send<ToolUsage[]>({
        op: "list_tool_usage",
      });
      if (resp.ok && resp.data) {
        for (const item of resp.data) {
          map.set(item.tool, item);
        }
      }
    } catch {
      // Non-fatal
    }
    return map;
  }

  private async _loadCapabilities(): Promise<Array<{ key: string; value: any }>> {
    const caps: Array<{ key: string; value: any }> = [];
    try {
      const resp = await this.bridge.send<Array<{ key: string; value: unknown }>>({
        op: "get_core_profile",
      });
      if (resp.ok && resp.data) {
        for (const item of resp.data) {
          if (item.key.startsWith("capability:")) {
            caps.push(item as any);
          }
        }
      }
    } catch {
      // Non-fatal
    }
    return caps;
  }

  private _scoreTool(
    tool: OpenAITool,
    intent: string,
    usage: Map<string, ToolUsage>,
    capabilities: Array<{ key: string; value: any }>,
  ): number {
    let score = 0;

    // 1. Keyword overlap between intent and tool description
    score += this._keywordOverlap(tool.description, intent) * 0.5;

    // 2. Extension boost — if run_extension, score based on best matching extension
    if (tool.name === "run_extension") {
      const extCaps = capabilities.filter((c) =>
        c.key.startsWith("capability:extension_"),
      );
      const bestExt = extCaps.sort(
        (a, b) =>
          this._keywordOverlap(b.value.description, intent) -
          this._keywordOverlap(a.value.description, intent),
      )[0];
      if (bestExt) {
        score += this._keywordOverlap(bestExt.value.description, intent) * 0.4;
      }
    }

    // 3. Past usage bonus (success rate + recency)
    const u = usage.get(tool.name);
    if (u) {
      const successRate = u.count > 0 ? u.success_count / u.count : 0;
      const failureRate = u.count > 0 ? u.failure_count / u.count : 0;
      score += successRate * 0.2;
      score -= failureRate * 0.15;
      const daysSince = u.last_used
        ? (Date.now() - new Date(u.last_used).getTime()) / 86_400_000
        : 999;
      if (daysSince < 7) score += 0.05;
    }

    return Math.max(0, Math.min(1, score));
  }

  private _keywordOverlap(text: string, intent: string): number {
    const textWords = text
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length > 2);
    const intentWords = intent
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length > 2);
    if (textWords.length === 0) return 0;
    const overlap = textWords.filter((w) => intentWords.includes(w)).length;
    return overlap / textWords.length;
  }
}
