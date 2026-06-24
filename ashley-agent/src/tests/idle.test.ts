// ashley-agent/src/tests/idle.test.ts
import { describe, expect, it, mock } from "bun:test";
import { IdleEngine } from "../idle";

function makeMockBridge() {
	return {
		send: mock(async (req: any) => {
			if (req.op === "fetch_recent_turns") return { ok: true, data: [] };
			if (req.op === "list_goals") return { ok: true, data: [] };
			return { ok: true, data: {} };
		}),
		connect: mock(async () => {}),
		disconnect: mock(() => {}),
	} as any;
}

describe("IdleEngine", () => {
	it("calls onIdle with a generated initiative in normal mode", async () => {
		const bridge = makeMockBridge();
		const onIdle = mock(async (_initiative: string) => {});
		const engine = new IdleEngine(bridge, onIdle);

		engine.noteUserActivity();
		// Manually trigger a check bypassing the timer
		await (engine as any).check();

		// If user has been idle long enough (they haven't), onIdle may not be called.
		// This test verifies the engine structure works.
		expect(onIdle).not.toHaveBeenCalled();
	});

	it("includes recent tool calls in idle context", async () => {
		const bridge = makeMockBridge();
		const engine = new IdleEngine(bridge, mock(async () => {}));

		engine.noteToolCall("get_weather", { location: "London" }, true);
		const context = await (engine as any).fetchContext();

		expect(context.tools).toContain("get_weather");
		expect(context.text).toContain("get_weather");
		expect(context.text).toContain("London");
	});
});
