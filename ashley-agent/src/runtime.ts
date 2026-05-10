import { spawn, type ChildProcess } from "node:child_process";
import { AshleyBridge } from "./bridge";
import { PlanExecutor } from "./executor";
import { callLLM } from "./llm";
import { AgentLoop } from "./loop";
import { registerBuiltins } from "./tools/builtin";
import { ToolManager } from "./tools/manager";
import { ToolRegistry, type ApprovalFn } from "./tools/registry";
import { ensureWikiDirs } from "./tools/wiki";

export interface AshleyRuntime {
	bridge: AshleyBridge;
	core: ChildProcess;
	dataDir: string;
	loop: AgentLoop;
	socketPath: string;
	stop(): void;
}

interface StartRuntimeOptions {
	approve: ApprovalFn;
	onToken?: (text: string) => void;
	sessionId?: string;
	socketPath?: string;
	dataDir?: string;
}

async function startCore(socketPath: string): Promise<ChildProcess> {
	console.log("Starting ashley-core...");
	const core = spawn("cargo", ["run", "-p", "ashley-core", "--bin", "ashley-core"], {
		cwd: "..",
		stdio: ["inherit", "pipe", "inherit"],
		env: { ...process.env, ASHLEY_SOCKET_PATH: socketPath },
	});

	await new Promise<void>((resolve, reject) => {
		const onData = (data: Buffer) => {
			const msg = data.toString();
			if (msg.includes("ASHLEY_READY")) {
				console.log("ashley-core is ready.");
				core.stdout?.off("data", onData);
				resolve();
			}
			process.stdout.write(msg);
		};

		core.stdout?.on("data", onData);
		core.once("error", reject);
		core.once("exit", (code) => {
			reject(new Error(`ashley-core exited before ready with code ${code}`));
		});
	});

	return core;
}

export async function startAshleyRuntime(
	options: StartRuntimeOptions,
): Promise<AshleyRuntime> {
	const socketPath = options.socketPath ?? process.env.ASHLEY_SOCKET_PATH ?? "/tmp/ashley.sock";
	const dataDir = options.dataDir ?? process.env.ASHLEY_DATA_DIR ?? `${process.env.HOME}/.ashley`;
	const core = await startCore(socketPath);

	const bridge = new AshleyBridge(socketPath);
	await bridge.connect();

	await bridge.send({
		op: "upsert_fact",
		key: "last_session_at",
		value: new Date().toISOString(),
	});

	ensureWikiDirs();
	const registry = new ToolRegistry();
	const executor = new PlanExecutor(bridge, registry);
	const toolManager = new ToolManager(registry, bridge);
	registerBuiltins(registry, bridge, executor, toolManager);

	const loop = new AgentLoop({
		bridge,
		registry,
		toolManager,
		sessionId: options.sessionId ?? `session-${Date.now()}`,
		callLLM,
		approve: options.approve,
		onToken: options.onToken,
	});
	await loop.init();

	return {
		bridge,
		core,
		dataDir,
		loop,
		socketPath,
		stop() {
			core.kill();
		},
	};
}
