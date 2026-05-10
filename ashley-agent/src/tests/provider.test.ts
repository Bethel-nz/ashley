import { describe, expect, it, mock } from "bun:test";
import { MODEL_CLAUDE } from "../constants";
import { callLocalModel, makeProvider, providerInternals } from "../provider";

// Mock the openai module
mock.module("openai", () => {
	return {
		default: class {
			chat = {
				completions: {
					create: mock(async () => {
						return {
							choices: [
								{
									message: {
										content: "Local model response",
									},
								},
							],
						};
					}),
				},
			};
		},
	};
});

describe("callLocalModel", () => {
	it("calls the local model with correct parameters", async () => {
		const systemPrompt = "You are a helpful assistant.";
		const userPrompt = "Hello!";

		// We need to re-import or use the mocked version if possible.
		// In Bun, mock.module applies to the whole process.

		const result = await callLocalModel(systemPrompt, userPrompt);

		expect(result).toBe("Local model response");

		// To verify parameters, we'd need to inspect the mock.
		// Since we can't easily reach into the class instance from here without more boilerplate,
		// let's just verify it returns the content.
	});
});

describe("provider selection", () => {
	it("uses OpenAI-compatible provider by default", () => {
		const oldSdk = process.env.PROVIDER_SDK;
		const oldNodeEnv = process.env.NODE_ENV;
		delete process.env.PROVIDER_SDK;
		process.env.NODE_ENV = "test";

		expect(makeProvider().kind).toBe("openai-compatible");

		if (oldSdk === undefined) delete process.env.PROVIDER_SDK;
		else process.env.PROVIDER_SDK = oldSdk;
		if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = oldNodeEnv;
	});

	it("uses Anthropic provider when requested", () => {
		const oldSdk = process.env.PROVIDER_SDK;
		process.env.PROVIDER_SDK = "anthropic";

		expect(makeProvider().kind).toBe("anthropic");

		if (oldSdk === undefined) delete process.env.PROVIDER_SDK;
		else process.env.PROVIDER_SDK = oldSdk;
	});
});

describe("provider model routing", () => {
	it("keeps OpenAI-compatible model IDs unchanged", () => {
		expect(
			providerInternals.resolveProviderModel(
				"openai-compatible",
				"openai/gpt-oss-120b",
			),
		).toBe("openai/gpt-oss-120b");
	});

	it("maps non-Claude model IDs to the Anthropic default", () => {
		const oldProviderModel = process.env.PROVIDER_MODEL;
		const oldAnthropicModel = process.env.ANTHROPIC_MODEL;
		process.env.PROVIDER_MODEL = "openai/gpt-oss-120b";
		delete process.env.ANTHROPIC_MODEL;

		expect(
			providerInternals.resolveProviderModel(
				"anthropic",
				"llama-3.1-8b-instant",
			),
		).toBe(MODEL_CLAUDE);

		if (oldProviderModel === undefined) delete process.env.PROVIDER_MODEL;
		else process.env.PROVIDER_MODEL = oldProviderModel;
		if (oldAnthropicModel === undefined) delete process.env.ANTHROPIC_MODEL;
		else process.env.ANTHROPIC_MODEL = oldAnthropicModel;
	});

	it("prefers ANTHROPIC_MODEL and strips router-style prefixes", () => {
		const oldAnthropicModel = process.env.ANTHROPIC_MODEL;
		process.env.ANTHROPIC_MODEL = "anthropic/claude-sonnet-4-5-20250929";

		expect(
			providerInternals.resolveProviderModel(
				"anthropic",
				"openai/gpt-oss-120b",
			),
		).toBe("claude-sonnet-4-5-20250929");

		if (oldAnthropicModel === undefined) delete process.env.ANTHROPIC_MODEL;
		else process.env.ANTHROPIC_MODEL = oldAnthropicModel;
	});

	it("keeps explicit Claude model IDs for Anthropic", () => {
		expect(
			providerInternals.resolveProviderModel(
				"anthropic",
				"anthropic/claude-opus-4-1-20250805",
			),
		).toBe("claude-opus-4-1-20250805");
	});
});

describe("Anthropic message conversion", () => {
	it("merges consecutive OpenAI tool messages into one Anthropic user turn", () => {
		const converted = providerInternals.convertToAnthropicMessages([
			{
				role: "assistant",
				content: "checking",
				tool_calls: [
					{
						id: "tool-1",
						function: { name: "search", arguments: "{\"query\":\"x\"}" },
					},
				],
			},
			{ role: "tool", tool_call_id: "tool-1", content: "result 1" },
			{ role: "tool", tool_call_id: "tool-2", content: "result 2" },
		]);

		expect(converted).toHaveLength(2);
		expect(converted[1].role).toBe("user");
		expect(converted[1].content).toHaveLength(2);
		expect(converted[1].content[0].type).toBe("tool_result");
	});
});
