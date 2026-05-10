import { startAshleyRuntime } from "./runtime";
import type { AgentLoop } from "./loop";
import { VoiceSession } from "./voice/voice-session";

interface TurnRequest {
	input?: unknown;
	source?: unknown;
}

interface TurnLoop {
	turn(input: string): Promise<string>;
}

function json(data: unknown, init?: ResponseInit): Response {
	return Response.json(data, init);
}

export async function handleTurnRequest(
	loop: TurnLoop,
	req: Request,
): Promise<Response> {
	if (req.method !== "POST") {
		return json({ error: "method not allowed" }, { status: 405 });
	}

	const body = (await req.json().catch(() => null)) as TurnRequest | null;
	if (!body || typeof body.input !== "string" || body.input.trim() === "") {
		return json({ error: "input is required" }, { status: 400 });
	}

	const source = typeof body.source === "string" ? body.source : "voice";
	const prefix = source === "voice" ? "[SYSTEM: voice_turn] " : "";
	const text = await loop.turn(`${prefix}${body.input}`);
	return json({ text });
}

export function createAshleyHttpServer(loop: AgentLoop) {
	const port = Number(process.env.ASHLEY_AGENT_PORT ?? 4318);

	return Bun.serve({
		port,
		async fetch(req, server) {
			const url = new URL(req.url);
			if (url.pathname === "/turn") {
				return handleTurnRequest(loop, req);
			}
			if (url.pathname === "/voice/realtime") {
				const upgraded = server.upgrade(req, { data: { loop } });
				return upgraded
					? undefined
					: new Response("websocket upgrade failed", { status: 400 });
			}
			return new Response("not found", { status: 404 });
		},
		websocket: {
			async open(ws) {
				const session = new VoiceSession((ws.data as any).loop, {
					onEvent(event) {
						ws.send(JSON.stringify(event));
					},
				});
				(ws.data as any).session = session;
				await session.start();
			},
			async message(ws, message) {
				try {
					await (ws.data as any).session.handleRawMessage(String(message));
				} catch (err: any) {
					ws.send(
						JSON.stringify({
							type: "error",
							message: err?.message ?? String(err),
						}),
					);
				}
			},
			close(ws) {
				(ws.data as any).session?.close();
			},
		},
	});
}

export async function runAgentHttpServer(): Promise<void> {
	const runtime = await startAshleyRuntime({
		approve: async () => false,
	});
	const server = createAshleyHttpServer(runtime.loop);
	console.log(`Ashley agent HTTP server listening on ${server.url}`);

	process.on("SIGINT", () => {
		server.stop();
		runtime.stop();
		process.exit();
	});

	await new Promise(() => {});
}
