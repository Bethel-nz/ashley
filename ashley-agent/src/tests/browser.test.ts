import { beforeEach, describe, expect, it, mock } from "bun:test";
import { MODEL_JUDGE } from "../constants";
import { BROWSER_TASK_MODEL } from "../tools/browser";

// ── Mock ../provider before importing callBrowserTask ─────────────────────────
// Mocking the provider directly is simpler and more stable than mocking the
// openai module and wiring up stream parsing — we're testing callBrowserTask
// behaviour, not the OpenAI client.

const mockCallProvider = mock(async (_model: string, _sys: string, messages: any[], _tools: any[]) => ({
	text: "Task completed.",
	toolCalls: [],
	stopReason: "end_turn" as const,
}));

mock.module("../provider", () => ({
	callProviderWithModel: mockCallProvider,
}));

// ── Mock fetch for PinchTab REST calls ────────────────────────────────────────
let mockSnapshotResponse: any = { elements: [] };

const mockFetch = mock(async (url: string, _options?: any) => {
	if ((url as string).endsWith("/profiles"))
		return { json: async () => [{ id: "p1", name: "ashley" }] };
	if ((url as string).endsWith("/instances"))
		return { json: async () => [] };
	if ((url as string).endsWith("/instances/start"))
		return { json: async () => ({ id: "inst-123", url: "http://127.0.0.1:9870" }) };
	if ((url as string).endsWith("/snapshot"))
		return { json: async () => mockSnapshotResponse };
	return { json: async () => ({ ok: true }) };
});

(globalThis as any).fetch = mockFetch;

// Import after mocks are registered
const { callBrowserTask } = await import("../tools/browser");

// ─────────────────────────────────────────────────────────────────────────────

describe("callBrowserTask (PinchTab)", () => {
	beforeEach(() => {
		mockFetch.mockClear();
		mockCallProvider.mockClear();
		mockSnapshotResponse = { elements: [] };
	});

	it("looks up the ashley profile and starts an instance", async () => {
		await callBrowserTask("Check my email");

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("/profiles"),
			expect.anything(),
		);
		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("/instances/start"),
			expect.objectContaining({
				method: "POST",
				body: expect.stringContaining('"mode":"headed"'),
			}),
		);
	});

	it("passes headless mode correctly to PinchTab", async () => {
		await callBrowserTask("Secret task", { headless: true });

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("/instances/start"),
			expect.objectContaining({
				body: expect.stringContaining('"mode":"headless"'),
			}),
		);
	});

	it("returns the LLM final text as the result", async () => {
		const result = await callBrowserTask("Do something");
		expect(result.success).toBe(true);
		expect(result.text).toBe("Task completed.");
		expect(result.model).toBe(BROWSER_TASK_MODEL);
	});

	it("returns success: false when LLM produces no text", async () => {
		mockCallProvider.mockImplementationOnce(async () => ({
			text: "",
			toolCalls: [],
			stopReason: "end_turn" as const,
		}));
		const result = await callBrowserTask("Empty task");
		expect(result.success).toBe(false);
	});

	it("substitutes %placeholder% variables before sending to LLM", async () => {
		await callBrowserTask("Login with %password%", {
			variables: { password: { value: "hunter2", description: "test password" } },
		});
		const callArgs = mockCallProvider.mock.calls[0];
		// messages arg is index 2: (model, systemPrompt, messages, tools)
		const messages: any[] = callArgs?.[2] ?? [];
		const userMsg = messages.find((m: any) => m.role === "user");
		expect(userMsg?.content).toBe("Login with hunter2");
	});

	it("scrubs PII from DOM snapshots before they reach the LLM", async () => {
		mockSnapshotResponse = {
			elements: [
				{ ref: "e1", text: "Balance: $15,430.50" },
				{ ref: "e2", text: "Contact: john.doe@example.com" },
				{ ref: "e3", text: "SSN: 123-45-6789" },
				{ ref: "e4", text: "Card: 4111-1111-1111-1111" },
				{ ref: "e5", text: "Phone: (555) 123-4567" },
			],
		};

		// Force the LLM to call snapshot then stop
		mockCallProvider.mockImplementationOnce(async () => ({
			text: "I see the page.",
			toolCalls: [{ id: "t1", name: "snapshot", input: {} }],
			stopReason: "tool_use" as const,
		}));
		mockCallProvider.mockImplementationOnce(async () => ({
			text: "Done.",
			toolCalls: [],
			stopReason: "end_turn" as const,
		}));

		const result = await callBrowserTask("Check balance");
		expect(result.success).toBe(true);

		// The second LLM call should receive scrubbed snapshot data
		const secondCall = mockCallProvider.mock.calls[1];
		const msgs: any[] = secondCall?.[2] ?? [];
		const toolMsg = msgs.find((m: any) => m.role === "tool");
		const content = toolMsg?.content ?? "";

		expect(content).toContain("[REDACTED_CURRENCY]");
		expect(content).toContain("[REDACTED_EMAIL]");
		expect(content).toContain("[REDACTED_SSN]");
		expect(content).toContain("[REDACTED_CC]");
		expect(content).toContain("[REDACTED_PHONE]");
		expect(content).not.toContain("$15,430.50");
		expect(content).not.toContain("john.doe@example.com");
		expect(content).not.toContain("123-45-6789");
		expect(content).not.toContain("4111-1111-1111-1111");
		expect(content).not.toContain("(555) 123-4567");
	});

	it("blocks typing into password fields and yields to human", async () => {
		mockSnapshotResponse = {
			elements: [
				{ ref: "e1", type: "text", name: "Username" },
				{ ref: "e2", type: "password", name: "Password" },
			],
		};

		// LLM calls snapshot, then tries to type into e2 (password)
		mockCallProvider.mockImplementationOnce(async () => ({
			text: "I see a login form.",
			toolCalls: [{ id: "t1", name: "snapshot", input: {} }],
			stopReason: "tool_use" as const,
		}));
		mockCallProvider.mockImplementationOnce(async () => ({
			text: "I'll type the password.",
			toolCalls: [{ id: "t2", name: "type", input: { ref: "e2", text: "secret123" } }],
			stopReason: "tool_use" as const,
		}));

		const result = await callBrowserTask("Login to bank");
		expect(result.success).toBe(false);
		expect(result.text).toContain("Security policy prevents typing into password fields");
	});

	it("allows yield_to_human to return a UserInputRequired message", async () => {
		mockCallProvider.mockImplementationOnce(async () => ({
			text: "I see a CAPTCHA.",
			toolCalls: [{ id: "t1", name: "yield_to_human", input: { reason: "CAPTCHA detected" } }],
			stopReason: "tool_use" as const,
		}));

		const result = await callBrowserTask("Solve CAPTCHA");
		expect(result.success).toBe(false);
		expect(result.text).toContain("CAPTCHA detected");
	});
});
