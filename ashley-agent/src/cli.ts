import readline from "node:readline";
import { IdleEngine } from "./idle";
import { startAshleyRuntime, type AshleyRuntime } from "./runtime";
import { createAshleyHttpServer } from "./server";
import { fetchStartupMessage, runHealthCheck } from "./startup";

interface CliOptions {
	enableHttp?: boolean;
}

function formatApprovalFields(input: Record<string, unknown>): string {
	return Object.entries(input)
		.map(([k, v]) => `  \x1b[36m${k}\x1b[0m: ${JSON.stringify(v)}`)
		.join("\n");
}

function registerReminderPushHandler(
	runtime: AshleyRuntime,
	resetOutputPrefix: () => void,
	prompt: () => void,
) {
	runtime.bridge.onPush(async (event) => {
		if (event.op !== "due_reminder") return;

		const { title, body } = event.data as {
			id: string;
			title: string;
			body: string;
		};
		process.stdout.write("\n");
		resetOutputPrefix();
		try {
			await runtime.loop.turn(
				`[SYSTEM: reminder_due] The following reminder just came due. ` +
					`Call the notify tool with a natural, contextual message based on what we've been ` +
					`working on. Reminder: "${title}"${body ? ` — ${body}` : ""}. ` +
					`After notifying, briefly acknowledge it to the user.`,
			);
		} catch (e) {
			console.error("[reminder hook]", e);
		}
		process.stdout.write("\n");
		prompt();
	});
}

export async function runCli(options: CliOptions = {}) {
	let prefixPrinted = false;
	let pendingApproval: ((granted: boolean) => void) | null = null;
	const prompt = () => process.stdout.write("\nYOU > ");
	const resetOutputPrefix = () => {
		prefixPrinted = false;
	};

	const runtime = await startAshleyRuntime({
		approve: async (name, input) => {
			process.stdout.write(
				`\n\x1b[33m[ASHLEY proposes → ${name}]\x1b[0m\n${formatApprovalFields(input)}\n  Approve? [y/N] `,
			);
			return new Promise<boolean>((resolve) => {
				pendingApproval = resolve;
			});
		},
		onToken: (token) => {
			if (!prefixPrinted) {
				process.stdout.write("\nASHLEY > ");
				prefixPrinted = true;
			}
			process.stdout.write(token);
		},
	});

	const httpServer = options.enableHttp
		? createAshleyHttpServer(runtime.loop)
		: null;
	if (httpServer) {
		console.log(`Ashley agent HTTP server listening on ${httpServer.url}`);
	}

	await runHealthCheck(runtime.bridge);
	registerReminderPushHandler(runtime, resetOutputPrefix, prompt);

	const startupMessage = await fetchStartupMessage(runtime.bridge, runtime.dataDir);
	const rl = readline.createInterface({ input: process.stdin });

	console.clear();
	console.log("\nAshley is awake. (Ctrl+C to exit)");

	resetOutputPrefix();
	try {
		await runtime.loop.turn(startupMessage, { synthetic: true });
	} catch (e) {
		console.error("Startup turn failed:", e);
	}
	process.stdout.write("\n");
	prompt();

	const idle = new IdleEngine(runtime.bridge, async (initiative) => {
		if (runtime.loop.isBusy) return;
		process.stdout.write("\n");
		resetOutputPrefix();
		try {
			await runtime.loop.turn(
				`[SYSTEM: idle_initiative] You decided on your own to reach out. ` +
					`Deliver this naturally to the user as if you just thought of it: "${initiative}"`,
				{ synthetic: true, initiator: "idle" },
			);
		} catch (e) {
			console.error("[idle]", e);
		}
		process.stdout.write("\n");
		prompt();
	});
	idle.start();

	rl.on("line", async (line) => {
		if (pendingApproval) {
			const resolve = pendingApproval;
			pendingApproval = null;
			const granted = line.trim().toLowerCase() === "y";
			process.stdout.write(
				granted
					? "\x1b[32m  ✓ approved\x1b[0m\n"
					: "\x1b[31m  ✗ denied\x1b[0m\n",
			);
			resolve(granted);
			return;
		}

		if (!line.trim()) {
			prompt();
			return;
		}

		idle.noteUserActivity();
		resetOutputPrefix();
		try {
			await runtime.loop.turn(line);
		} catch (e) {
			console.error("\nError during turn:", e);
		}
		process.stdout.write("\n");
		prompt();
	});

	process.on("SIGINT", () => {
		idle.stop();
		httpServer?.stop();
		runtime.stop();
		process.exit();
	});
}
