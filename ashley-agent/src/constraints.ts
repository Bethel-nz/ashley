// ashley-agent/src/constraints.ts
//
// Pure, synchronous constraint evaluator for the DAG executor.
// No I/O, no async — just data-in, decision-out.
//
// Supported JSONPath subset:
//   $.field         — top-level field
//   $.a.b.c         — nested fields
//   $.arr[0]        — array index
//   $.arr.length    — array or string length

export interface SkipCondition {
  /** JSONPath expression evaluated on the current step's result object. */
  path: string;
  op: "eq" | "neq" | "lt" | "gt" | "lte" | "gte" | "empty" | "not_empty";
  /** Comparison target — not used for "empty" / "not_empty". */
  value?: unknown;
  /** step_ids to mark as skipped if this condition is true. */
  skip: string[];
}

export interface ForwardMapping {
  /** Target step_id to inject data into. */
  to_step: string;
  /**
   * Map of { targetInputKey: "$.sourcePath" }.
   * Each source path is resolved against the current step's result.
   */
  mapping: Record<string, string>;
}

/** Per-step constraint declaration — serialised as JSON in the DB. */
export interface StepConstraints {
  skip_if?: SkipCondition[];
  forward?: ForwardMapping[];
}

/** Output of evaluateConstraints — tells the executor what mutations to apply. */
export interface ConstraintEffect {
  /** step_ids to mark as skipped (must be pending). */
  skip: string[];
  /** Input patches to merge into downstream steps. */
  patches: Array<{ step_id: string; patch: Record<string, unknown> }>;
}

// ── JSONPath resolver ─────────────────────────────────────────────────────────

/**
 * Resolve a minimal JSONPath expression against an object.
 * Supports: $.field, $.a.b, $.arr[0], $.arr.length
 */
export function resolveJsonPath(obj: unknown, path: string): unknown {
  if (!path.startsWith("$.")) return undefined;
  const parts = path.slice(2).split(".");
  let current: unknown = obj;

  for (const part of parts) {
    if (current === null || current === undefined) return undefined;

    // Array index: e.g. items[0]
    const arrMatch = part.match(/^(.+)\[(\d+)\]$/);
    if (arrMatch) {
      const [, key, idxStr] = arrMatch;
      current = (current as Record<string, unknown>)[key!];
      if (Array.isArray(current)) {
        current = current[parseInt(idxStr!, 10)];
      } else {
        return undefined;
      }
      continue;
    }

    // .length shorthand for arrays and strings
    if (part === "length") {
      if (Array.isArray(current) || typeof current === "string") {
        return (current as unknown[]).length;
      }
      return undefined;
    }

    current = (current as Record<string, unknown>)[part];
  }

  return current;
}

// ── Condition evaluator ───────────────────────────────────────────────────────

export function evaluateCondition(
  value: unknown,
  op: SkipCondition["op"],
  target?: unknown,
): boolean {
  switch (op) {
    case "eq":  return value === target;
    case "neq": return value !== target;
    case "lt":  return typeof value === "number" && typeof target === "number" && value < target;
    case "gt":  return typeof value === "number" && typeof target === "number" && value > target;
    case "lte": return typeof value === "number" && typeof target === "number" && value <= target;
    case "gte": return typeof value === "number" && typeof target === "number" && value >= target;
    case "empty":
      return (
        value === null ||
        value === undefined ||
        value === "" ||
        (Array.isArray(value) && value.length === 0)
      );
    case "not_empty":
      return !(
        value === null ||
        value === undefined ||
        value === "" ||
        (Array.isArray(value) && value.length === 0)
      );
    default:
      return false;
  }
}

// ── Constraint evaluator ──────────────────────────────────────────────────────

/**
 * Given a completed step's result and its constraint declaration,
 * returns which downstream steps to skip and which to patch.
 */
export function evaluateConstraints(
  result: unknown,
  constraints: StepConstraints,
): ConstraintEffect {
  const skip: string[] = [];
  const patches: ConstraintEffect["patches"] = [];

  for (const cond of constraints.skip_if ?? []) {
    const value = resolveJsonPath(result, cond.path);
    if (evaluateCondition(value, cond.op, cond.value)) {
      skip.push(...cond.skip);
    }
  }

  for (const fwd of constraints.forward ?? []) {
    const patch: Record<string, unknown> = {};
    for (const [targetKey, sourcePath] of Object.entries(fwd.mapping)) {
      patch[targetKey] = resolveJsonPath(result, sourcePath);
    }
    patches.push({ step_id: fwd.to_step, patch });
  }

  return { skip, patches };
}
