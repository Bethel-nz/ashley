import { describe, expect, it, mock, beforeEach } from "bun:test";
import { GROQ_RESPONSES_URL, MODEL_JUDGE } from "../constants";
import { callBrowserTask } from "../tools/browser";

const BROWSER_TASK_MODEL         = MODEL_JUDGE;
const BROWSER_RESPONSES_BASE_URL = GROQ_RESPONSES_URL;

// Mock the global fetch for PinchTab API calls
const mockFetch = mock(async (url: string, options?: any) => {
  if (url.endsWith("/profiles")) {
    return { json: async () => [{ id: "p1", name: "ashley" }] };
  }
  if (url.endsWith("/instances")) {
    return { json: async () => [] }; // No running instances
  }
  if (url.endsWith("/instances/start")) {
    return { json: async () => ({ id: "inst-123" }) };
  }
  return { json: async () => ({}) };
});

(globalThis as any).fetch = mockFetch;

// Mock OpenAI
const mockCreateResponse = mock(async (params: any) => {
  return {
    output_text: `Result for: ${params.input}`,
  };
});

mock.module("openai", () => {
  return {
    default: class {
      responses = {
        create: mockCreateResponse,
      };
    },
  };
});

describe("callBrowserTask (PinchTab)", () => {
  beforeEach(() => {
    mockFetch.mockClear();
    mockCreateResponse.mockClear();
  });

  it("ensures an Ashley instance is running and calls Responses API", async () => {
    const result = await callBrowserTask("Check my email");

    // Verify PinchTab profile lookup
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("/profiles"),
      expect.anything(),
    );
    // Verify instance start
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("/instances/start"),
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"mode":"headed"'), // Default
      })
    );

    // Verify OpenAI call
    expect(mockCreateResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        model: BROWSER_TASK_MODEL,
        input: "Check my email",
        instructions: expect.stringContaining("Active instance ID: inst-123"),
      })
    );

    expect(result.success).toBe(true);
    expect(result.text).toBe("Result for: Check my email");
  });

  it("passes headless mode correctly to PinchTab", async () => {
    await callBrowserTask("Secret task", { headless: true });

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("/instances/start"),
      expect.objectContaining({
        body: expect.stringContaining('"mode":"headless"'),
      })
    );
  });

  it("returns success: false if no output is returned", async () => {
    mockCreateResponse.mockImplementationOnce(async () => ({}));
    const result = await callBrowserTask("Empty task");
    expect(result.success).toBe(false);
    expect(result.text).toBe("(no output)");
  });
});
