import { describe, expect, it } from "bun:test";
import {
  evaluateCondition,
  evaluateConstraints,
  resolveJsonPath,
} from "../constraints";
import type { StepConstraints } from "../constraints";

describe("resolveJsonPath", () => {
  const obj = { count: 3, items: ["a", "b", "c"], nested: { value: 42 }, empty: [] };

  it("resolves a top-level field", () => {
    expect(resolveJsonPath(obj, "$.count")).toBe(3);
  });

  it("resolves a nested field", () => {
    expect(resolveJsonPath(obj, "$.nested.value")).toBe(42);
  });

  it("resolves an array index", () => {
    expect(resolveJsonPath(obj, "$.items[0]")).toBe("a");
    expect(resolveJsonPath(obj, "$.items[2]")).toBe("c");
  });

  it("resolves .length of an array", () => {
    expect(resolveJsonPath(obj, "$.items.length")).toBe(3);
    expect(resolveJsonPath(obj, "$.empty.length")).toBe(0);
  });

  it("returns undefined for a missing field", () => {
    expect(resolveJsonPath(obj, "$.missing")).toBeUndefined();
  });

  it("returns undefined when traversing through null", () => {
    expect(resolveJsonPath({ a: null }, "$.a.b")).toBeUndefined();
  });
});

describe("evaluateCondition", () => {
  it("eq: strict equality", () => {
    expect(evaluateCondition(3, "eq", 3)).toBe(true);
    expect(evaluateCondition(3, "eq", 4)).toBe(false);
    expect(evaluateCondition("x", "eq", "x")).toBe(true);
  });

  it("neq: inequality", () => {
    expect(evaluateCondition(3, "neq", 4)).toBe(true);
    expect(evaluateCondition(3, "neq", 3)).toBe(false);
  });

  it("lt / gt: numeric comparison", () => {
    expect(evaluateCondition(2, "lt", 5)).toBe(true);
    expect(evaluateCondition(5, "lt", 2)).toBe(false);
    expect(evaluateCondition(5, "gt", 2)).toBe(true);
  });

  it("lte / gte: inclusive comparison", () => {
    expect(evaluateCondition(5, "lte", 5)).toBe(true);
    expect(evaluateCondition(5, "gte", 5)).toBe(true);
    expect(evaluateCondition(6, "lte", 5)).toBe(false);
  });

  it("empty: null, undefined, empty string, empty array", () => {
    expect(evaluateCondition(null, "empty")).toBe(true);
    expect(evaluateCondition(undefined, "empty")).toBe(true);
    expect(evaluateCondition("", "empty")).toBe(true);
    expect(evaluateCondition([], "empty")).toBe(true);
    expect(evaluateCondition([1], "empty")).toBe(false);
    expect(evaluateCondition("x", "empty")).toBe(false);
  });

  it("not_empty: inverse of empty", () => {
    expect(evaluateCondition([1], "not_empty")).toBe(true);
    expect(evaluateCondition([], "not_empty")).toBe(false);
    expect(evaluateCondition(null, "not_empty")).toBe(false);
  });
});

describe("evaluateConstraints", () => {
  it("returns empty effect when constraints object is empty", () => {
    const effect = evaluateConstraints({ x: 1 }, {});
    expect(effect.skip).toHaveLength(0);
    expect(effect.patches).toHaveLength(0);
  });

  it("fires skip when skip_if condition matches", () => {
    const result = { items: [] };
    const constraints: StepConstraints = {
      skip_if: [{ path: "$.items", op: "empty", skip: ["s3", "s4"] }],
    };
    const effect = evaluateConstraints(result, constraints);
    expect(effect.skip).toEqual(["s3", "s4"]);
    expect(effect.patches).toHaveLength(0);
  });

  it("does not skip when skip_if condition does not match", () => {
    const result = { items: ["x"] };
    const constraints: StepConstraints = {
      skip_if: [{ path: "$.items", op: "empty", skip: ["s3"] }],
    };
    expect(evaluateConstraints(result, constraints).skip).toHaveLength(0);
  });

  it("builds patch from forward mapping", () => {
    const result = { user: "Bethel", score: 95 };
    const constraints: StepConstraints = {
      forward: [{ to_step: "s2", mapping: { name: "$.user", final_score: "$.score" } }],
    };
    const effect = evaluateConstraints(result, constraints);
    expect(effect.patches).toHaveLength(1);
    expect(effect.patches[0]!.step_id).toBe("s2");
    expect(effect.patches[0]!.patch).toEqual({ name: "Bethel", final_score: 95 });
  });

  it("multiple skip_if conditions can each contribute step ids", () => {
    const result = { count: 0, flag: true };
    const constraints: StepConstraints = {
      skip_if: [
        { path: "$.count", op: "eq", value: 0, skip: ["s2"] },
        { path: "$.flag", op: "eq", value: true, skip: ["s3"] },
      ],
    };
    const effect = evaluateConstraints(result, constraints);
    expect(effect.skip).toContain("s2");
    expect(effect.skip).toContain("s3");
  });

  it("forward mapping with missing source path produces undefined value", () => {
    const result = { name: "Bethel" };
    const constraints: StepConstraints = {
      forward: [{ to_step: "s2", mapping: { score: "$.missing_field" } }],
    };
    const effect = evaluateConstraints(result, constraints);
    expect(effect.patches[0]!.patch.score).toBeUndefined();
  });
});
