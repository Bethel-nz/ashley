// ashley-agent/src/tools/browser.ts
//
// PinchTab-based browser tool.
// PinchTab runs as a local daemon at localhost:9867.
// Ashley has her own isolated Chrome profile ("ashley").
//
// Uses Groq Responses API + PinchTab's MCP server so the model
// drives the browser via 15 native tools (navigate, snapshot, action, etc.)
//
// Requires: pinchtab installed and running (ashley-core starts it on boot).

import OpenAI from "openai";

export const BROWSER_TASK_MODEL        = "openai/gpt-oss-120b";
const PINCHTAB_BASE                    = "http://127.0.0.1:9867";
const PINCHTAB_MCP_URL                 = `${PINCHTAB_BASE}/mcp`;
export const BROWSER_RESPONSES_BASE_URL = "https://api.groq.com/api/openai/v1";

function pinchtabHeaders(): Record<string, string> {
  const token = process.env.PINCHTAB_TOKEN;
  return token
    ? { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" }
    : { "Content-Type": "application/json" };
}

export interface BrowserTaskResult {
  text:    string;
  model:   string;
  success: boolean;
}

/**
 * Ensure an instance is running for Ashley's profile.
 * Returns the instanceId, or null if PinchTab is unreachable.
 */
async function ensureAshleyInstance(headless: boolean): Promise<string | null> {
  try {
    const headers = pinchtabHeaders();

    // Get ashley profile id
    const profiles = await fetch(`${PINCHTAB_BASE}/profiles`, { headers }).then(r => r.json());
    const profile  = profiles.find((p: any) => p.name === "ashley");
    if (!profile) return null;

    // Check for existing running instance on this profile
    const instances = await fetch(`${PINCHTAB_BASE}/instances`, { headers }).then(r => r.json());
    const existing  = (instances as any[]).find((i: any) =>
      i.profileId === profile.id && i.status === "running"
    );
    if (existing) return existing.id;

    // Start a new one
    const started = await fetch(`${PINCHTAB_BASE}/instances/start`, {
      method:  "POST",
      headers,
      body:    JSON.stringify({ profileId: profile.id, mode: headless ? "headless" : "headed" }),
    }).then(r => r.json());

    return started.id ?? null;
  } catch {
    return null;
  }
}

export async function callBrowserTask(
  task:     string,
  options:  { headless?: boolean; maxSteps?: number; variables?: Record<string, any> } = {},
): Promise<BrowserTaskResult> {
  const { headless = false, maxSteps = 20 } = options;

  const instanceId = await ensureAshleyInstance(headless);

  const apiKey = process.env.PROVIDER_API_KEY ?? process.env.GROQ_API_KEY;
  const client  = new OpenAI({ apiKey: apiKey ?? "dummy", baseURL: BROWSER_RESPONSES_BASE_URL });

  const instructions =
    `You control Ashley's personal Chrome browser via PinchTab tools.\n` +
    `Ashley's browser profile is already authenticated for sites she uses regularly.\n` +
    `Use pinchtab__snapshot to see the page before acting. Use stable element refs (e.g. e5) — not coordinates.\n` +
    (instanceId ? `Active instance ID: ${instanceId}\n` : "") +
    `Complete the task accurately. If login or credentials are needed and unavailable, report clearly.`;

  const response = await (client.responses.create as any)({
    model:        BROWSER_TASK_MODEL,
    input:        task,
    instructions,
    tools: [{
      type:             "mcp",
      server_label:     "pinchtab",
      server_url:       PINCHTAB_MCP_URL,
      require_approval: "never",
    }],
    temperature: 0.3,
    top_p:       0.8,
  });

  const outputText = (response as any).output_text;
  return {
    text:    outputText ?? "(no output)",
    model:   BROWSER_TASK_MODEL,
    success: !!outputText
  };}
