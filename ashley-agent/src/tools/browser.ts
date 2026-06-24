//
// PinchTab-based browser tool.
// PinchTab runs as a local daemon at localhost:9867 (server) with per-instance
// REST APIs at their own ports (e.g. localhost:9870 for the "ashley" profile).
//
// Architecture: PinchTab REST API (per-instance) → local ReAct loop
// (callProviderWithModel) → LLM drives browser via tool calls → REST calls back
// to instance.
//
// We do NOT use MCP here: PinchTab's MCP transport is stdio-only, not HTTP.
//
// Security layers:
//   1. Password Gate — hard block on typing into <input type="password">
//   2. yield_to_human — explicit surrender for CAPTCHAs, 2FA, OTPs, and sensitive fields

import { MODEL_FAST } from "../constants";
import { callProviderWithModel } from "../provider";

export const BROWSER_TASK_MODEL = process.env.ASHLEY_BROWSER_MODEL ?? MODEL_FAST;
const PINCHTAB_BASE = "http://127.0.0.1:9867";

function pinchtabHeaders(): Record<string, string> {
	const token = process.env.PINCHTAB_TOKEN;
	return token
		? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
		: { "Content-Type": "application/json" };
}

export interface BrowserTaskResult {
	text: string;
	model: string;
	success: boolean;
}

// ── PinchTab instance REST client ─────────────────────────────────────────────

class PinchTabInstance {
	/** Cached last snapshot for password-field gating. */
	private lastSnapshot: unknown = null;

	constructor(
		private baseUrl: string,
		private headers: Record<string, string>,
	) {}

	private async get(path: string): Promise<unknown> {
		const resp = await fetch(`${this.baseUrl}${path}`, { headers: this.headers });
		return resp.json();
	}

	private async post(path: string, body: unknown): Promise<unknown> {
		const resp = await fetch(`${this.baseUrl}${path}`, {
			method: "POST",
			headers: this.headers,
			body: JSON.stringify(body),
		});
		return resp.json();
	}

	async snapshot(): Promise<unknown> {
		const raw = await this.get("/snapshot");
		this.lastSnapshot = raw;
		return raw;
	}

	async navigate(url: string): Promise<unknown> {
		return this.post("/navigate", { url });
	}

	async find(query: string): Promise<unknown> {
		return this.post("/find", { query });
	}

	async action(ref: string, kind: string, extras: Record<string, unknown> = {}): Promise<unknown> {
		return this.post("/action", { ref, kind, ...extras });
	}

	async tab(action: "new" | "close" | "focus", tabId?: string): Promise<unknown> {
		return this.post("/tab", { action, ...(tabId ? { tabId } : {}) });
	}

	async back(): Promise<unknown> { return this.get("/back"); }
	async forward(): Promise<unknown> { return this.get("/forward"); }
	async console(): Promise<unknown> { return this.get("/console"); }
	async network(): Promise<unknown> { return this.get("/network"); }

	/** Check whether the given ref in the last snapshot is a password field. */
	isPasswordField(ref: string): boolean {
		return findElementType(this.lastSnapshot, ref) === "password";
	}
}

/** Walk a PinchTab snapshot to find the input type for a given ref. */
function findElementType(snapshot: unknown, ref: string): string | null {
	if (typeof snapshot !== "object" || snapshot === null) return null;
	// Typical PinchTab snapshot shape: { elements: [{ ref, type, ... }] }
	if ("elements" in snapshot && Array.isArray((snapshot as any).elements)) {
		for (const el of (snapshot as any).elements) {
			if (el?.ref === ref) {
				return el?.type ?? el?.inputType ?? el?.attributes?.type ?? null;
			}
			// Recurse into children if present
			const childResult = findElementType(el, ref);
			if (childResult) return childResult;
		}
	}
	return null;
}

// ── Instance management ───────────────────────────────────────────────────────

async function getAshleyInstance(headless: boolean): Promise<{ id: string; url: string } | null> {
	try {
		const headers = pinchtabHeaders();

		const profiles: any[] = await fetch(`${PINCHTAB_BASE}/profiles`, { headers }).then((r) => r.json());
		const profile = profiles.find((p: any) => p.name === "ashley");
		if (!profile) return null;

		const instances: any[] = await fetch(`${PINCHTAB_BASE}/instances`, { headers }).then((r) => r.json());
		const existing = instances.find((i: any) => i.profileId === profile.id && i.status === "running");
		// If an existing instance is running but in the wrong mode, stop it so we
		// can start a new one with the requested visibility.
		if (existing) {
			const wantsHeadless = headless;
			const isHeadless = !!existing.headless;
			if (wantsHeadless === isHeadless) {
				return { id: existing.id, url: existing.url };
			}
			await fetch(`${PINCHTAB_BASE}/instances/${existing.id}/stop`, { method: "POST", headers });
		}

		const started: any = await fetch(`${PINCHTAB_BASE}/instances/start`, {
			method: "POST",
			headers,
			body: JSON.stringify({ profileId: profile.id, mode: headless ? "headless" : "headed" }),
		}).then((r) => r.json());

		return started.id ? { id: started.id, url: started.url } : null;
	} catch {
		return null;
	}
}

// ── User input interrupt ──────────────────────────────────────────────────────
// Thrown by dispatchBrowserTool when the agent calls request_user_input.
// callBrowserTask catches it and returns early — Chrome stays open on the
// current page so the user can respond and the next call continues from there.

class UserInputRequired extends Error {
	constructor(public readonly question: string) {
		super(question);
	}
}

// ── Tool definitions for the LLM ─────────────────────────────────────────────

const BROWSER_TOOLS = [
	{
		name: "snapshot",
		description: "Get the current page's accessibility tree — shows all interactive elements with their ref IDs. Always snapshot before acting.",
		input_schema: { type: "object", properties: {}, required: [] },
	},
	{
		name: "navigate",
		description: "Navigate to a URL.",
		input_schema: {
			type: "object",
			properties: { url: { type: "string", description: "Full URL to navigate to" } },
			required: ["url"],
		},
	},
	{
		name: "find",
		description: "Find an element on the page by natural language description. Returns the best matching ref ID.",
		input_schema: {
			type: "object",
			properties: { query: { type: "string", description: "Natural language description of the element" } },
			required: ["query"],
		},
	},
	{
		name: "click",
		description: "Click an element by its ref ID from snapshot.",
		input_schema: {
			type: "object",
			properties: { ref: { type: "string", description: "Element ref from snapshot (e.g. 'e5')" } },
			required: ["ref"],
		},
	},
	{
		name: "type",
		description: "Type text into a focused/focusable input element.",
		input_schema: {
			type: "object",
			properties: {
				ref: { type: "string", description: "Element ref to type into" },
				text: { type: "string", description: "Text to type" },
			},
			required: ["ref", "text"],
		},
	},
	{
		name: "hover",
		description: "Hover over an element.",
		input_schema: {
			type: "object",
			properties: { ref: { type: "string", description: "Element ref to hover" } },
			required: ["ref"],
		},
	},
	{
		name: "scroll",
		description: "Scroll the page or an element.",
		input_schema: {
			type: "object",
			properties: {
				ref: { type: "string", description: "Element ref to scroll (use 'e0' for page)" },
				direction: { type: "string", enum: ["up", "down", "left", "right"] },
			},
			required: ["ref", "direction"],
		},
	},
	{
		name: "tab",
		description: "Manage browser tabs — open a new tab, close current tab, or focus a tab by ID.",
		input_schema: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["new", "close", "focus"] },
				tabId: { type: "string", description: "Tab ID for focus/close (optional)" },
			},
			required: ["action"],
		},
	},
	{
		name: "back",
		description: "Go back in browser history.",
		input_schema: { type: "object", properties: {}, required: [] },
	},
	{
		name: "forward",
		description: "Go forward in browser history.",
		input_schema: { type: "object", properties: {}, required: [] },
	},
	{
		name: "console_logs",
		description: "Get browser console logs.",
		input_schema: { type: "object", properties: {}, required: [] },
	},
	{
		name: "network_requests",
		description: "Get recent network requests.",
		input_schema: { type: "object", properties: {}, required: [] },
	},
	{
		name: "yield_to_human",
		description:
			"Surrender control to the human operator. Use this when you encounter: " +
			"(1) a password field (<input type='password'>), " +
			"(2) a CAPTCHA or human-verification challenge, " +
			"(3) a sensitive financial form, or " +
			"(4) any situation where typing could cause irreversible harm. " +
			"The browser window stays open. The user will complete the step and say 'done' to resume.",
		input_schema: {
			type: "object",
			properties: {
				reason: {
					type: "string",
					description: "Why you are yielding, e.g. 'Password field detected on login page.'",
				},
				selector: {
					type: "string",
					description: "CSS selector or ref of the sensitive element, if known.",
				},
			},
			required: ["reason"],
		},
	},
	{
		name: "request_user_input",
		description:
			"Pause the browser task and ask the user for input or clarification. Use whenever you " +
			"are blocked, uncertain, or need something only the user can provide — an OTP, a " +
			"CAPTCHA, a decision between options, a missing piece of information, or anything you " +
			"should not guess. The browser window stays open exactly where it is. Once the user " +
			"responds, a new browser_task call will resume from the current page.",
		input_schema: {
			type: "object",
			properties: {
				question: {
					type: "string",
					description: "The question to ask the user, e.g. 'Please enter the OTP sent to your phone.'",
				},
			},
			required: ["question"],
		},
	},
];

// ── Tool dispatcher ───────────────────────────────────────────────────────────

async function dispatchBrowserTool(
	name: string,
	input: Record<string, any>,
	instance: PinchTabInstance,
): Promise<string> {
	let result: unknown;

	switch (name) {
		case "snapshot":       result = await instance.snapshot(); break;
		case "navigate":       result = await instance.navigate(input.url); break;
		case "find":           result = await instance.find(input.query); break;
		case "click":          result = await instance.action(input.ref, "click"); break;
		case "type": {
			// HARD GATE: never type into a password field. If the LLM attempts it,
			// override with yield_to_human so the user types it themselves.
			if (instance.isPasswordField(input.ref as string)) {
				throw new UserInputRequired(
					`Security policy prevents typing into password fields. ` +
					`Please type your password in the active Chrome window and say "done" when finished.`
				);
			}
			result = await instance.action(input.ref, "type", { text: input.text });
			break;
		}
		case "hover":          result = await instance.action(input.ref, "hover"); break;
		case "scroll":         result = await instance.action(input.ref, "scroll", { direction: input.direction }); break;
		case "tab":            result = await instance.tab(input.action, input.tabId); break;
		case "back":           result = await instance.back(); break;
		case "forward":        result = await instance.forward(); break;
		case "console_logs":   result = await instance.console(); break;
		case "network_requests":   result = await instance.network(); break;
		case "yield_to_human":
		case "request_user_input": throw new UserInputRequired(
			(input.question ?? input.reason) as string
		);
		default:                   result = { error: `Unknown browser tool: ${name}` };
	}

	return JSON.stringify(result);
}

// ── Main entry point ──────────────────────────────────────────────────────────

export async function callBrowserTask(
	task: string,
	options: {
		headless?: boolean;
		maxSteps?: number;
		variables?: Record<string, { value: string; description?: string }>;
	} = {},
): Promise<BrowserTaskResult> {
	const { headless = false, maxSteps = 20, variables = {} } = options;

	// Substitute %placeholder% values before the task reaches the LLM.
	// This keeps sensitive values (passwords, tokens) out of the model context.
	const resolvedTask = Object.entries(variables).reduce(
		(t, [key, v]) => t.replaceAll(`%${key}%`, v.value),
		task,
	);

	const inst = await getAshleyInstance(headless);
	if (!inst) {
		return { text: "Could not start or find the Ashley browser instance.", model: BROWSER_TASK_MODEL, success: false };
	}

	const instance = new PinchTabInstance(inst.url, pinchtabHeaders());

	const systemPrompt =
		`You control Ashley's personal Chrome browser via PinchTab's REST API.\n` +
		`Ashley's browser profile is already authenticated for sites she uses regularly.\n` +
		`Always call snapshot first to see the current page state before acting.\n` +
		`Use element refs from snapshot (e.g. "e5") when clicking or typing — never guess refs.\n` +
		`If you need to find an element, use the find tool.\n` +
		`\n` +
		`OUTPUT FORMAT (STRICT — never deviate):\n` +
		`You MUST respond with a valid JSON tool_call block. Do NOT output XML, HTML, markdown, or any other format.\n` +
		`Correct: {"name": "navigate", "arguments": {"url": "https://example.com"}}\n` +
		`Wrong: <navigate> or <function=navigate/> or any tag-like syntax.\n` +
		`\n` +
		`SECURITY RULES (hard-coded — you cannot override these):\n` +
		`1. NEVER type text into a password field (<input type="password">). ` +
		`   If you see one, call yield_to_human immediately.\n` +
		`2. NEVER type credit card numbers, SSNs, or other sensitive data.\n` +
		`3. If you encounter a CAPTCHA, reCAPTCHA, "I'm not a robot" checkbox, 2FA/OTP screen, ` +
		`   or any human-verification challenge, call yield_to_human immediately.\n` +
		`4. If you encounter a sensitive financial form or anything where a mistake could cause ` +
		`   irreversible harm, call yield_to_human immediately.\n` +
		`\n` +
		`PINCHTAB REST API REFERENCE (know these routes so you can pick the right tool):\n` +
		`Navigation & Page State:\n` +
		`  POST /navigate  → {url, timeout?, blockImages?, newTab?}\n` +
		`  GET  /snapshot  → accessibility tree; add ?filter=interactive for buttons/links/inputs only\n` +
		`                  add ?format=compact for token-efficient one-line-per-node (recommended)\n` +
		`                  add ?selector=main to scope to main content\n` +
		`                  add ?maxTokens=2000 to cap output length\n` +
		`                  add ?diff=true to see only changes since last snapshot\n` +
		`  POST /wait     → {selector?, url?, load?, fn?, timeout?}  wait for text, URL, networkidle, or JS condition\n` +
		`  POST /actions  → {actions:[{kind,ref?,...}], stopOnError?} batch multiple actions in sequence\n` +
		`\n` +
		`Element Actions (POST /action):\n` +
		`  {kind:"click", ref}           {kind:"type", ref, text}       {kind:"press", key}\n` +
		`  {kind:"focus", ref}           {kind:"fill", selector, text}  {kind:"hover", ref}\n` +
		`  {kind:"select", ref, value}   {kind:"scroll", ref|scrollY}   {kind:"mouse-wheel", ref|x|y, deltaY}\n` +
		`  click can pass waitNav:true to wait for navigation\n` +
		`\n` +
		`Content Extraction (cheaper than snapshot for reading):\n` +
		`  GET /text          → {url, title, text} readability-stripped article text (~1K tokens)\n` +
		`  GET /text?mode=raw → full innerText\n` +
		`  GET /screenshot?raw=true → raw JPEG/PNG of page\n` +
		`  GET /tabs/TAB_ID/pdf?raw=true → PDF export\n` +
		`\n` +
		`Tab Management:\n` +
		`  GET  /tabs                    → list all tabs\n` +
		`  POST /tab   → {action:"new", url?}  open new tab\n` +
		`  POST /close → {tabId?}           close tab (omit = current)\n` +
		`  RULE: Reuse the current active tab for navigation unless the user explicitly asks for a new tab.\n` +
		`        Only open a new tab when the task genuinely requires two pages side by side.\n` +
		`        Omitting tabId always resolves to the current tab — this is the preferred default.\n` +
		`  All endpoints also support /tabs/TAB_ID/... scoped variants\n` +
		`\n` +
		`Downloads & Uploads:\n` +
		`  GET  /download?url=...&raw=true → download via browser session (uses cookies)\n` +
		`  POST /upload → {selector, paths:["..."]}  set files on <input type=file>\n` +
		`\n` +
		`Challenges & Stealth:\n` +
		`  POST /solve → {maxAttempts?, timeout?, solver?} auto-detect and solve CAPTCHA/Cloudflare\n` +
		`  GET  /stealth/status → check stealth fingerprint score\n` +
		`\n` +
		`Instance ID: ${inst.id}`;

	const messages: any[] = [{ role: "user", content: resolvedTask }];

	for (let step = 0; step < maxSteps; step++) {
		const resp = await callProviderWithModel(
			BROWSER_TASK_MODEL,
			systemPrompt,
			messages,
			BROWSER_TOOLS,
			{ suppressReasoning: true },
		);

		if (resp.toolCalls.length === 0) {
			return { text: resp.text ?? "(no output)", model: BROWSER_TASK_MODEL, success: !!resp.text };
		}

		messages.push({
			role: "assistant",
			content: resp.text || "",
			tool_calls: resp.toolCalls.map((tc) => ({
				id: tc.id,
				type: "function",
				function: { name: tc.name, arguments: JSON.stringify(tc.input) },
			})),
		});

		for (const tc of resp.toolCalls) {
			let output: string;
			try {
				output = await dispatchBrowserTool(tc.name, tc.input as Record<string, any>, instance);
			} catch (e) {
				if (e instanceof UserInputRequired) {
					// Return the question to the outer agent — Chrome stays open on the current page.
					// The user responds, Ashley calls browser_task again, and the agent resumes by
					// snapshotting the page it left open.
					return { text: e.question, model: BROWSER_TASK_MODEL, success: false };
				}
				output = JSON.stringify({ error: String(e) });
			}
			messages.push({ role: "tool", tool_call_id: tc.id, content: output });
		}
	}

	return { text: "Max steps reached without a final answer.", model: BROWSER_TASK_MODEL, success: false };
}
