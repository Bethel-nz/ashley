import { describe, expect, it, mock } from "bun:test";

describe("correct_fact tool", () => {
  it("calls upsert_fact with the corrected value", async () => {
    const sends: any[] = [];
    const bridge = {
      send: mock(async (req: any) => {
        sends.push(req);
        return { ok: true };
      }),
    } as any;
    const registry = { register: mock() } as any;
    const executor = {} as any;

    const { registerBuiltins } = await import("../tools/builtin");
    registerBuiltins(registry, bridge, executor);

    // Find the correct_fact tool in the registered calls
    let correctFactFn: ((input: any) => Promise<any>) | undefined;
    for (const call of (registry.register as ReturnType<typeof mock>).mock.calls) {
      if ((call[0] as any)?.name === "correct_fact") {
        correctFactFn = (call[0] as any).execute;
        break;
      }
    }

    expect(correctFactFn).toBeDefined();
    await correctFactFn!({ key: "pet_name", new_value: "Max" });

    expect(sends).toHaveLength(1);
    expect(sends[0].op).toBe("upsert_fact");
    expect(sends[0].key).toBe("pet_name");
    expect(sends[0].value).toBe("Max");
  });
});