// ashley-agent/src/tools/external.ts
//
// Lightweight wrappers around HTTP MCP servers via Groq Responses API.
// Each function spins up a single-turn Responses call with the target
// MCP server wired as a tool — the model drives the tool call internally.
//
// Model choice: gpt-oss-20b (fast, cheap) — these are focused single-purpose calls.

import OpenAI from "openai";
import type { ToolRegistry } from "./registry";

const RESPONSES_BASE_URL = "https://api.groq.com/api/openai/v1";
const MODEL              = "openai/gpt-oss-20b";

const PAPER_SEARCH_MCP_URL = "https://paper-search-mcp-openai-v2--titansneaker.run.tools";
const WEATHER_MCP_URL      = "https://mcp_weather_server--isdaniel.run.tools";

function responsesClient(): OpenAI {
  return new OpenAI({
    apiKey:  process.env.PROVIDER_API_KEY ?? process.env.GROQ_API_KEY ?? "dummy",
    baseURL: RESPONSES_BASE_URL,
  });
}

async function callMcp(
  input:      string,
  serverUrl:  string,
  serverLabel: string,
): Promise<string> {
  const client   = responsesClient();
  const response = await (client.responses.create as any)({
    model:  MODEL,
    input,
    tools: [{
      type:             "mcp",
      server_label:     serverLabel,
      server_url:       serverUrl,
      require_approval: "never",
    }],
    temperature: 0.2,
  });
  return (response as any).output_text ?? "(no output)";
}

export function registerExternalTools(registry: ToolRegistry): void {

  registry.register({
    name: "search_papers",
    description:
      "Search academic papers and research. Returns titles, authors, abstracts, and links. " +
      "Use for: 'find papers on X', 'what does the research say about Y', " +
      "'latest studies on Z'. Good for technical and scientific questions.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Research topic or question to search for",
        },
      },
      required: ["query"],
    },
    requiresApproval: false,
    execute: async (input) => {
      try {
        const text = await callMcp(
          input.query as string,
          PAPER_SEARCH_MCP_URL,
          "paper_search",
        );
        return { results: text };
      } catch (err: any) {
        return { error: err?.message ?? String(err) };
      }
    },
  });

  registry.register({
    name: "get_weather",
    description:
      "Get current weather and forecast for any location. " +
      "Use when the user asks about weather, temperature, rain, or conditions.",
    input_schema: {
      type: "object",
      properties: {
        location: {
          type: "string",
          description: "City, region, or coordinates — e.g. 'Lagos', 'London', '40.7,-74.0'",
        },
      },
      required: ["location"],
    },
    requiresApproval: false,
    execute: async (input) => {
      try {
        const text = await callMcp(
          `Get current weather and forecast for: ${input.location}`,
          WEATHER_MCP_URL,
          "weather",
        );
        return { weather: text };
      } catch (err: any) {
        return { error: err?.message ?? String(err) };
      }
    },
  });
}
