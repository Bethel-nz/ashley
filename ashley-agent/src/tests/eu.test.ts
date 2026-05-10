import { describe, expect, it, mock } from "bun:test";
import { evaluateUtility, shouldResearch } from "../eu";

function makeBridge(approved: boolean, euScore: number) {
  return {
    send: mock(async () => ({
      ok: true,
      data: {
        eu_score: euScore,
        approved,
        cost_of_interruption: 0.3,
        goal_alignment: 0.8,
        affective_state: { valence: 0.2, arousal: -0.1 },
      },
    })),
  } as any;
}

describe("evaluateUtility", () => {
  it("should approve when Rust returns approved=true", async () => {
    const bridge = makeBridge(true, 0.5);
    const decision = await evaluateUtility(bridge, "research_task", 0.8);
    expect(decision.proceed).toBe(true);
    expect(decision.eu_score).toBe(0.5);
    expect(decision.cost_of_interruption).toBe(0.3);
    expect(decision.goal_alignment).toBe(0.8);
    expect(decision.affective_state).toBeDefined();
  });

  it("should reject when Rust returns approved=false", async () => {
    const bridge = makeBridge(false, -0.2);
    const decision = await evaluateUtility(bridge, "research_task", 0.8);
    expect(decision.proceed).toBe(false);
    expect(decision.eu_score).toBe(-0.2);
    expect(decision.reason).toContain("EU=-0.2");
  });

  it("should fail-open on bridge error", async () => {
    const bridge = {
      send: mock(async () => ({ ok: false, error: "socket disconnected" })),
    } as any;
    const decision = await evaluateUtility(bridge, "browser_task", 0.6);
    expect(decision.proceed).toBe(true);
    expect(decision.reason).toContain("EU calculator error");
  });
});

describe("shouldResearch", () => {
  it("should return an EUDecision shape", async () => {
    const bridge = makeBridge(true, 0.4);
    const decision = await shouldResearch(bridge, "quick");
    expect(decision).toHaveProperty("proceed");
    expect(decision).toHaveProperty("reason");
    expect(decision).toHaveProperty("eu_score");
    expect(decision).toHaveProperty("cost_of_interruption");
    expect(decision).toHaveProperty("goal_alignment");
  });
});
