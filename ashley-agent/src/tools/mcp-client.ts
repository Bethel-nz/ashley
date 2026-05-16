// MCP client wrapper using Smithery for authenticated MCP server access.
// Replaces the broken .run.tools endpoints that required API keys.
//
// Usage:
//   const result = await callMcpTool("https://weathermap.run.tools", "get_forecast", { city: "Lagos" });
//   const result = await callPaperSearch("machine learning", 5);

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createConnection } from "@smithery/api/mcp";

const SMITHERY_API_KEY = process.env.SMITHERY_API_KEY;

if (!SMITHERY_API_KEY) {
	console.warn(
		"[mcp] SMITHERY_API_KEY not set. MCP tools will be unavailable. " +
			"Get a key at https://smithery.ai",
	);
}

/** Active MCP client connections, cached per URL. */
const mcpClients = new Map<string, Client>();

export async function createMcpClient(serverUrl: string): Promise<Client> {
	const cached = mcpClients.get(serverUrl);
	if (cached) return cached;

	const { transport } = await createConnection({
		mcpUrl: serverUrl,
		apiKey: SMITHERY_API_KEY,
		namespace: "ashley-ai",
	});

	const client = new Client({ name: "ashley-agent", version: "0.1.0" });
	await client.connect(transport);

	mcpClients.set(serverUrl, client);
	return client;
}

export async function callMcpTool(
	serverUrl: string,
	toolName: string,
	args: Record<string, unknown>,
): Promise<unknown> {
	const client = await createMcpClient(serverUrl);
	const result = await client.callTool({
		name: toolName,
		arguments: args,
	});
	return result;
}

export async function listMcpTools(serverUrl: string): Promise<Array<{ name: string; description?: string }>> {
	const client = await createMcpClient(serverUrl);
	const { tools } = await client.listTools();
	return tools.map((t: any) => ({
		name: t.name,
		description: t.description,
	}));
}

// ── Weather MCP (weathermap.run.tools) ─────────────────────────────────────

const WEATHER_MCP_URL = "https://weathermap.run.tools";

export async function getWeatherMcp(location: string): Promise<unknown> {
	// Try the dedicated weather endpoint first
	try {
		const result = await callMcpTool(WEATHER_MCP_URL, "get_forecast", { city: location });
		return result;
	} catch {
		// Fallback: try generic search
		const result = await callMcpTool(WEATHER_MCP_URL, "search", { query: `weather ${location}` });
		return result;
	}
}

// ── Paper Search MCP (smithery.ai hosted) ──────────────────────────────────

const PAPER_SEARCH_MCP_URL = "https://server.smithery.ai/TitanSneaker/paper-search-mcp-openai-v2";

export async function searchPapersMcp(query: string, limit = 5): Promise<unknown> {
	const result = await callMcpTool(PAPER_SEARCH_MCP_URL, "search", {
		query,
		limit,
	});
	return result;
}

/** Close all MCP connections. Call on shutdown. */
export async function closeAllMcpClients(): Promise<void> {
	for (const [url, client] of mcpClients) {
		try {
			await client.close();
		} catch {
			// ignore
		}
	}
	mcpClients.clear();
}
