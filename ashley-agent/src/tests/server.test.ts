import { describe, expect, it } from "bun:test";
import { handleTurnRequest } from "../server";

describe("handleTurnRequest", () => {
	it("rejects non-POST requests", async () => {
		const loop = { turn: async () => "unused" };
		const response = await handleTurnRequest(
			loop,
			new Request("http://localhost/turn", { method: "GET" }),
		);

		expect(response.status).toBe(405);
	});

	it("rejects missing input", async () => {
		const loop = { turn: async () => "unused" };
		const response = await handleTurnRequest(
			loop,
			new Request("http://localhost/turn", {
				method: "POST",
				body: JSON.stringify({ source: "voice" }),
			}),
		);

		expect(response.status).toBe(400);
	});

	it("passes voice turns through the agent loop", async () => {
		let received = "";
		const loop = {
			turn: async (input: string) => {
				received = input;
				return "reply";
			},
		};

		const response = await handleTurnRequest(
			loop,
			new Request("http://localhost/turn", {
				method: "POST",
				body: JSON.stringify({ input: "hello", source: "voice" }),
			}),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ text: "reply" });
		expect(received).toBe("[SYSTEM: voice_turn] hello");
	});
});
