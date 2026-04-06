// ashley-agent/src/tools/browser.ts
//
// Browser Use integration via Groq Responses API + remote MCP.
//
// Uses openai@6.33.0 client.responses.create — this is the Responses API,
// NOT Chat Completions. Key differences:
//   - Base URL: https://api.groq.com/api/openai/v1  (note /api/openai/v1)
//   - Call:     client.responses.create({ input, instructions, tools })
//   - Result:   response.output_text  (not choices[0].message.content)
//
// The Browser Use MCP server provides tools for autonomous browsing:
// navigate_to_url, interact_with_page, extract_data, browser_task, etc.
//
// Requires:
//   BROWSER_USE_API_KEY  — from browser-use.com
//   PROVIDER_API_KEY     — your Groq API key (same as for chat)

import OpenAI from "openai";

export const BROWSER_TASK_MODEL       = "openai/gpt-oss-120b";
export const BROWSER_RESPONSES_BASE_URL = "https://api.groq.com/api/openai/v1";
const BROWSER_USE_MCP_URL             = "https://api.browser-use.com/mcp/";

export interface BrowserTaskResult {
  /** The model's final synthesised answer after completing the browser task. */
  text:  string;
  model: string;
}

/**
 * Run an autonomous browser task via Browser Use + Groq Responses API.
 *
 * @param task  Plain English task description — e.g. "Check my GitHub notifications"
 *              or "What is the current price of NVDA on Yahoo Finance?"
 */
export async function callBrowserTask(task: string): Promise<BrowserTaskResult> {
  const browserUseKey = process.env.BROWSER_USE_API_KEY;
  if (!browserUseKey) {
    throw new Error(
      "BROWSER_USE_API_KEY is not set. Get a key at browser-use.com and add it to your env.",
    );
  }

  const apiKey = process.env.PROVIDER_API_KEY ?? process.env.GROQ_API_KEY;

  const client = new OpenAI({
    apiKey:  apiKey ?? "dummy",
    baseURL: BROWSER_RESPONSES_BASE_URL,
  });

  const response = await client.responses.create({
    model:        BROWSER_TASK_MODEL,
    input:        task,
    instructions:
      "Use Browser Use tools to complete the task accurately. " +
      "Navigate real websites, interact with page elements, and extract up-to-date information. " +
      "Keep actions focused — avoid unnecessary page navigation. " +
      "If a task requires login or personal credentials, stop and report that clearly.",
    tools: [
      {
        type:             "mcp",
        server_label:     "browseruse",
        server_url:       BROWSER_USE_MCP_URL,
        require_approval: "never",
        headers:          { "X-Browser-Use-API-Key": browserUseKey },
      } as any,
    ],
    temperature: 0.3,
    top_p:       0.8,
  } as any);

  return {
    text:  (response as any).output_text ?? "(browser task returned no output)",
    model: BROWSER_TASK_MODEL,
  };
}