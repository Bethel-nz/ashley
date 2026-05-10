import { describe, expect, it } from "bun:test";
import { verifyPlanOutcome, parseReport } from "../verifier";

// Helper to access the private parseReport for testing
// @ts-ignore
const _parseReport = (text: string) => parseReport(text);

describe("verifyPlanOutcome", () => {
  it("should return a report shape even on empty steps", async () => {
    const report = await verifyPlanOutcome("find my auth module", []);
    expect(report).toHaveProperty("passed");
    expect(report).toHaveProperty("confidence");
    expect(report).toHaveProperty("gaps");
    expect(report).toHaveProperty("reruns");
  });

  it("should flag empty results as not passing", async () => {
    const report = await verifyPlanOutcome(
      "find the auth handler",
      [
        { step_id: "s1", tool: "find_file", status: "done", result: { matches: [] } },
        { step_id: "s2", tool: "read_file", status: "skipped", result: null },
      ],
    );
    // The verifier should notice that s1 returned empty and s2 was skipped
    expect(report.confidence).toBeLessThan(1.0);
    expect(report.gaps.length).toBeGreaterThan(0);
  });

  it("should return a valid report shape regardless of provider state", async () => {
    // When running after browser.test.ts, the provider is mocked to return empty text.
    // When running in isolation, the provider throws (no API key).
    // Either way, we should get a valid VerificationReport.
    const report = await verifyPlanOutcome(
      "get the current time",
      [
        { step_id: "s1", tool: "get_date_time", status: "done", result: { date: "2026-05-09", time: "14:30" } },
      ],
    );
    expect(typeof report.passed).toBe("boolean");
    expect(typeof report.confidence).toBe("number");
    expect(Array.isArray(report.gaps)).toBe(true);
    expect(Array.isArray(report.reruns)).toBe(true);
    expect(typeof report.summary).toBe("string");
    // Confidence should always be in [0, 1]
    expect(report.confidence).toBeGreaterThanOrEqual(0);
    expect(report.confidence).toBeLessThanOrEqual(1);
  });
});

describe("parseReport", () => {
  it("should parse valid JSON report", () => {
    const text = JSON.stringify({
      passed: true,
      confidence: 0.9,
      gaps: [],
      reruns: [],
      summary: "looks good",
    });
    // @ts-ignore
    const report = _parseReport(text);
    expect(report.passed).toBe(true);
    expect(report.confidence).toBe(0.9);
    expect(report.summary).toBe("looks good");
  });

  it("should handle markdown-wrapped JSON", () => {
    const text = "```json\n{\"passed\":false,\"confidence\":0,\"gaps\":[\"missing\"],\"reruns\":[],\"summary\":\"bad\"}\n```";
    // @ts-ignore
    const report = _parseReport(text);
    expect(report.passed).toBe(false);
    expect(report.gaps).toEqual(["missing"]);
  });

  it("should return safe defaults on parse failure", () => {
    // @ts-ignore
    const report = _parseReport("not json");
    expect(report.passed).toBe(false);
    expect(report.confidence).toBe(0);
    expect(report.gaps).toEqual(["parse error"]);
  });

  it("should handle empty text", () => {
    // @ts-ignore
    const report = _parseReport("");
    expect(report.passed).toBe(false);
    expect(report.confidence).toBe(0);
  });
});
