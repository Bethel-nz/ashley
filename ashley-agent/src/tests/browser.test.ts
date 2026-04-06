import { describe, expect, it } from "bun:test";

describe("callBrowserTask", () => {
  it("throws when BROWSER_USE_API_KEY is not set", async () => {
    const saved = process.env.BROWSER_USE_API_KEY;
    delete process.env.BROWSER_USE_API_KEY;

    // Re-import to get fresh module (Bun caches modules, so isolation matters)
    const mod = await import("../tools/browser?test-no-key=" + Date.now());
    await expect(mod.callBrowserTask("test task")).rejects.toThrow(
      "BROWSER_USE_API_KEY",
    );

    if (saved !== undefined) process.env.BROWSER_USE_API_KEY = saved;
  });

  it("uses the Responses API base URL (api.groq.com/api/openai/v1)", async () => {
    // Verify the module exports callBrowserTask and BROWSER_USE_BASE_URL constant
    const mod = await import("../tools/browser");
    expect(typeof mod.callBrowserTask).toBe("function");
    expect(mod.BROWSER_RESPONSES_BASE_URL).toBe(
      "https://api.groq.com/api/openai/v1",
    );
  });

  it("uses openai/gpt-oss-120b as the model", async () => {
    const mod = await import("../tools/browser");
    expect(mod.BROWSER_TASK_MODEL).toBe("openai/gpt-oss-120b");
  });
});