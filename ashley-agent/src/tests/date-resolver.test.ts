import { describe, expect, it } from "bun:test";
import { resolveRelativeDate } from "../date-resolver";

// Pin "today" to a known Monday so all tests are deterministic
const MOCK_TODAY = new Date("2026-04-06T00:00:00Z");

function resolve(expr: string) {
  return resolveRelativeDate(expr, MOCK_TODAY);
}

describe("resolveRelativeDate", () => {
  it("today", () => {
    const r = resolve("today");
    expect(r.start_iso).toBe("2026-04-06T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-06T23:59:59Z");
  });

  it("yesterday", () => {
    const r = resolve("yesterday");
    expect(r.start_iso).toBe("2026-04-05T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-05T23:59:59Z");
  });

  it("last friday — most recent Friday before Monday 2026-04-06", () => {
    const r = resolve("last friday");
    expect(r.start_iso).toBe("2026-04-03T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-03T23:59:59Z");
  });

  it("last monday — the Monday 7 days before (same weekday goes back a full week)", () => {
    const r = resolve("last monday");
    expect(r.start_iso).toBe("2026-03-30T00:00:00Z");
    expect(r.end_iso).toBe("2026-03-30T23:59:59Z");
  });

  it("3 days ago", () => {
    const r = resolve("3 days ago");
    expect(r.start_iso).toBe("2026-04-03T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-03T23:59:59Z");
  });

  it("1 day ago", () => {
    const r = resolve("1 day ago");
    expect(r.start_iso).toBe("2026-04-05T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-05T23:59:59Z");
  });

  it("last week — Monday through Sunday of the previous week", () => {
    const r = resolve("last week");
    expect(r.start_iso).toBe("2026-03-30T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-05T23:59:59Z");
  });

  it("last month — full calendar month of March 2026", () => {
    const r = resolve("last month");
    expect(r.start_iso).toBe("2026-03-01T00:00:00Z");
    expect(r.end_iso).toBe("2026-03-31T23:59:59Z");
  });

  it("ISO date YYYY-MM-DD", () => {
    const r = resolve("2026-04-01");
    expect(r.start_iso).toBe("2026-04-01T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-01T23:59:59Z");
  });

  it("unknown expression falls back to last 7 days", () => {
    const r = resolve("some random thing");
    expect(r.start_iso).toBe("2026-03-30T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-06T23:59:59Z");
  });
});