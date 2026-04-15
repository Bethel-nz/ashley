import { beforeEach, describe, expect, it, mock } from "bun:test";
import { MODEL_JUDGE } from "../constants";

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
const mockFetch = mock(async (url: string, _options?: any) => {
	if ((url as string).endsWith("/profiles"))
		return { json: async () => [{ id: "p1", name: "ashley" }] };
	if ((url as string).endsWith("/instances"))
		return { json: async () => [] };
	if ((url as string).endsWith("/instances/start"))
		return { json: async () => ({ id: "inst-123", url: "http://127.0.0.1:9870" }) };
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
		expect(result.model).toBe(MODEL_JUDGE);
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
});
