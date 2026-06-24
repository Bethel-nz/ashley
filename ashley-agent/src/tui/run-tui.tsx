import { createCliRenderer } from "@opentui/core";
import { render } from "@opentui/solid";
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AshleyBridge } from "../bridge";
import { PlanExecutor } from "../executor";
import { callLLM } from "../llm";
import { AgentLoop } from "../loop";
import { registerBuiltins } from "../tools/builtin";
import { ToolManager } from "../tools/manager";
import { ToolRegistry, type ApprovalFn } from "../tools/registry";
import { ensureWikiDirs } from "../tools/wiki";
import { IdleEngine } from "../idle";
import {
	IDLE_BASE_MIN,
	IDLE_COOLDOWN_MIN,
	IDLE_JITTER_MIN,
	IDLE_MAX_UNRESPONDED,
} from "../constants";
import { VoiceSession } from "../voice/voice-session";
import { loadVoiceConfig } from "../voice/config";
import { ElevenLabsTtsProvider } from "../voice/providers/elevenlabs-tts";
import { SpeechRouter } from "../voice/speech-router";
import { checkHealth, fetchStartupMessage } from "../startup";
import { attachFileLogger, defaultLogPath } from "../logger";
import { createTuiState } from "./state";
import { TuiContext } from "./context";
import { App } from "./app";

function envFlag(value: string | undefined, fallback: boolean): boolean {
	if (value == null) return fallback;
	const normalized = value.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(normalized)) return true;
	if (["0", "false", "no", "off"].includes(normalized)) return false;
	return fallback;
}

function formatMinutes(value: number): string {
	if (value < 1) return `${Math.round(value * 60)}s`;
	return Number.isInteger(value) ? `${value}m` : `${value.toFixed(1)}m`;
}

function idleWindowLabel(): string {
	const low = Math.max(0.25, IDLE_BASE_MIN - IDLE_JITTER_MIN);
	const high = Math.max(low, IDLE_BASE_MIN + IDLE_JITTER_MIN);
	if (Math.abs(high - low) < Number.EPSILON) return `armed ${formatMinutes(low)}`;
	return `armed ${formatMinutes(low)}-${formatMinutes(high)}`;
}

// Start ashley-core with output suppressed (TUI owns the terminal)
async function startCoreSilent(socketPath: string): Promise<ChildProcess> {
	return new Promise((resolve, reject) => {
		const core = spawn("cargo", ["run", "-p", "ashley-core", "--bin", "ashley-core"], {
			cwd: new URL("../../../", import.meta.url).pathname,
			stdio: ["inherit", "pipe", "pipe"], // capture stdout/stderr
			env: { ...process.env, ASHLEY_SOCKET_PATH: socketPath },
		});

		let ready = false;

		core.stdout?.on("data", (data: Buffer) => {
			const msg = data.toString();
			if (msg.includes("ASHLEY_READY") && !ready) {
				ready = true;
				resolve(core);
			}
			// Suppress all other core output — TUI owns the screen
		});

		core.stderr?.on("data", (data: Buffer) => {
			// Suppress stderr too
			const msg = data.toString();
			if (msg.includes("ASHLEY_READY") && !ready) {
				ready = true;
				resolve(core);
			}
		});

		core.once("error", reject);
		core.once("exit", (code) => {
			if (!ready) {
				reject(new Error(`ashley-core exited before ready with code ${code}`));
			}
		});

		// Timeout: if core doesn't start in 60s, abort
		setTimeout(() => {
			if (!ready) {
				core.kill();
				reject(new Error("ashley-core failed to start within 60s"));
			}
		}, 60_000);
	});
}

export async function runTui() {
	// Resource handles cleaned up by onDestroy. Forward-declared so onDestroy
	// (defined inline below) can close over them as they're assigned.
	let core: ChildProcess | null = null;
	let idle: IdleEngine | null = null;
	let voiceSession: VoiceSession | null = null;
	// Current audio player (afplay) for TTS playback. We track it so:
	//   1. A new utterance can interrupt the previous one (no overlap).
	//   2. Barge-in (voice session flips to "listening") kills playback.
	//   3. TUI shutdown stops any in-flight speech immediately.
	let currentSpeaker: ChildProcess | null = null;
	let speechQueue: Promise<void> = Promise.resolve();
	let speechEpoch = 0;

	const playSpeech = (audioBase64: string, format: "mp3" = "mp3") => {
		// Kill prior playback so a fast follow-up reply doesn't double-talk.
		try { currentSpeaker?.kill(); } catch {}
		const path = join(tmpdir(), `ashley-tts-${Date.now()}.${format}`);
		writeFileSync(path, Buffer.from(audioBase64, "base64"));
		// afplay is the macOS built-in. stdio:"ignore" keeps its output from
		// corrupting the alt-screen if anything ever leaks.
		currentSpeaker = spawn("afplay", [path], { stdio: "ignore" });
		currentSpeaker.once("exit", () => {
			currentSpeaker = null;
		});
	};

	const playSpeechQueued = (audioBase64: string, format: "mp3" = "mp3") =>
		new Promise<void>((resolve) => {
			const path = join(tmpdir(), `ashley-tts-${Date.now()}.${format}`);
			writeFileSync(path, Buffer.from(audioBase64, "base64"));
			currentSpeaker = spawn("afplay", [path], { stdio: "ignore" });
			currentSpeaker.once("exit", () => {
				currentSpeaker = null;
				resolve();
			});
			currentSpeaker.once("error", () => {
				currentSpeaker = null;
				resolve();
			});
		});

	const stopSpeech = () => {
		speechEpoch++;
		speechQueue = Promise.resolve();
		try { currentSpeaker?.kill(); } catch {}
		currentSpeaker = null;
	};

	// TTS-on-typed-input mode. Independent from the full VoiceSession (which
	// handles STT + wake + voice-originated turns). Gated on ASHLEY_TTS=true so
	// you can validate the voice without setting up a microphone.
	//
	// Don't enable both ASHLEY_TTS and ASHLEY_VOICE together — voice-originated
	// turns would synthesize audio twice (once via VoiceSession.maybeSpeak,
	// once via this path).
	const ttsEnabled = process.env.ASHLEY_TTS === "true";
	const voiceConfig = loadVoiceConfig();
	const ttsProvider = ttsEnabled ? new ElevenLabsTtsProvider(voiceConfig) : null;
	const ttsRouter = ttsEnabled ? new SpeechRouter(voiceConfig.maxSpokenChars) : null;
	let ttsChunkBuffer = "";
	let spokenCharsThisTurn = 0;

	const queueSpeechChunk = (raw: string) => {
		if (!ttsProvider) return;
		const text = raw.replace(/\s+/g, " ").trim();
		if (!text) return;
		const remaining = voiceConfig.maxSpokenChars - spokenCharsThisTurn;
		if (remaining <= 0) return;
		const speakable = text.slice(0, remaining);
		spokenCharsThisTurn += speakable.length;
		const epoch = speechEpoch;
		speechQueue = speechQueue
			.then(async () => {
				if (epoch !== speechEpoch) return;
				const bytes = await ttsProvider.synthesize(speakable);
				if (epoch !== speechEpoch) return;
				await playSpeechQueued(Buffer.from(bytes).toString("base64"));
			})
			.catch((e: any) => {
				console.error("[tts]", e?.message ?? String(e));
			});
	};

	const queueTokenForSpeech = (token: string) => {
		if (!ttsEnabled) return;
		ttsChunkBuffer += token;
		const enoughForNaturalChunk = ttsChunkBuffer.length >= 90;
		const ready =
			(enoughForNaturalChunk && /[.!?]\s*$/.test(ttsChunkBuffer)) ||
			(enoughForNaturalChunk && /\n\s*$/.test(ttsChunkBuffer)) ||
			ttsChunkBuffer.length >= 220;
		if (!ready) return;
		queueSpeechChunk(ttsChunkBuffer);
		ttsChunkBuffer = "";
	};

	const flushTokenSpeech = () => {
		if (!ttsChunkBuffer.trim()) return;
		queueSpeechChunk(ttsChunkBuffer);
		ttsChunkBuffer = "";
	};

	const speakReply = async (text: string) => {
		if (!ttsProvider || !ttsRouter) return;
		const decision = ttsRouter.decide(text);
		// "text_only" for empty replies, "speak" otherwise (long replies get
		// clipped at a sentence boundary by the router with "I kept the rest
		// on screen" appended).
		if (decision.mode !== "speak" || !decision.text) return;
		try {
			const bytes = await ttsProvider.synthesize(decision.text);
			playSpeech(Buffer.from(bytes).toString("base64"));
		} catch (e: any) {
			// Don't break the TUI for a TTS failure — surface to the console
			// overlay so it's visible if you press backtick to inspect.
			console.error("[tts]", e?.message ?? String(e));
		}
	};

	// OpenTUI owns the terminal lifecycle:
	//   - exitOnCtrlC: Ctrl+C → renderer.destroy() (clean terminal restore).
	//   - default exitSignals already handles SIGINT/SIGTERM/SIGHUP/etc., so
	//     we don't add duplicate signal handlers (they'd race OpenTUI's own).
	//   - onDestroy runs AFTER OpenTUI restores the terminal — perfect spot
	//     for our app-specific resource teardown.
	const renderer = await createCliRenderer({
		exitOnCtrlC: true,
		// Show debug info (file:line) on captured logs so we can trace render
		// errors. Backtick toggles visibility (wired below).
		consoleOptions: { startInDebugMode: true },
		onDestroy: () => {
			try { idle?.stop(); } catch {}
			try { voiceSession?.close(); } catch {}
			try { stopSpeech(); } catch {}
			try { core?.kill(); } catch {}
		},
	});

	// Diagnostic: backtick toggles OpenTUI's console overlay. While the TUI
	// renders normally, console.error/log messages (including swallowed render
	// errors from Solid) accumulate there. Press ` to inspect.
	renderer.keyInput.on("keypress", (key) => {
		if (key.name === "`" || key.sequence === "`") {
			renderer.console.toggle();
		}
	});

	// File-tee logger. Must be attached AFTER createCliRenderer so OpenTUI's
	// console patch runs first; our wrapper sits on top and writes to disk
	// before delegating to OpenTUI's overlay capture. Override the path with
	// ASHLEY_LOG_FILE; default is ~/.ashley/logs/agent-YYYY-MM-DD.log.
	const logFile = process.env.ASHLEY_LOG_FILE ?? defaultLogPath();
	attachFileLogger(logFile);
	console.log(`[ashley] log file: ${logFile}`);

	// Copy-on-select: OpenTUI's raw mouse mode hijacks the terminal's native
	// click-and-drag selection, so Ctrl+Shift+C / Cmd+C have nothing to copy.
	// Forward the selection to the system clipboard via OSC 52 (works over SSH
	// and through tmux when allowed). Terminals that opt out silently no-op.
	renderer.on("selection", (selection) => {
		const text = selection.getSelectedText();
		if (text && renderer.isOsc52Supported()) {
			renderer.copyToClipboardOSC52(text);
		}
	});
	const store = createTuiState();
	const { state, actions } = store;
	const idleEnabled = envFlag(process.env.ASHLEY_IDLE, true);
	const idleShadowMode = envFlag(process.env.ASHLEY_IDLE_SHADOW_MODE, false);
	actions.setIdleStatus({
		enabled: idleEnabled,
		nextFire: idleEnabled ? idleWindowLabel() : "off",
		cooldown: formatMinutes(IDLE_COOLDOWN_MIN),
		maxUnresponded: IDLE_MAX_UNRESPONDED,
		shadowMode: idleShadowMode,
	});

	// OpenTUI explicitly does NOT auto-handle uncaught errors (see Lifecycle
	// docs). We must — otherwise an unhandled throw bypasses renderer.destroy()
	// and leaves the terminal in raw/alt-screen mode.
	process.on("uncaughtException", (err) => {
		console.error(err);
		process.exitCode = 1;
		renderer.destroy();
	});

	// Rejections are usually recoverable in long-lived async chains (idle,
	// bridge push, fire-and-forget render). Log via the OpenTUI console
	// overlay (which captures console.error) and keep running.
	process.on("unhandledRejection", (err) => {
		console.error("[unhandledRejection]", err);
	});

	let currentAssistantId: string | null = null;
	let toolStartTimes = new Map<string, number>();
	let streamedThisTurn = false;
	let assistantRenderBuffer = "";
	let assistantTokenQueue = "";
	let assistantDrain: Promise<void> | null = null;

	// Single entry point for every loop.turn — owns the isGenerating/mode/tool
	// lifecycle so the user can always see whether work is in flight, including
	// for synthetic turns (startup, idle, reminder) that don't go through the
	// chat input. Returns the assistant reply on success, undefined otherwise.
	const runTurn = async (
		text: string,
		opts?: Parameters<AgentLoop["turn"]>[1],
	): Promise<string | undefined> => {
		if (state.isGenerating) return; // never queue — drop instead
		actions.clearTurnTelemetry();
		actions.setGenerating(true);
		actions.setMode("thinking");
		currentAssistantId = null;
		assistantRenderBuffer = "";
		assistantTokenQueue = "";
		assistantDrain = null;
		streamedThisTurn = false;
		ttsChunkBuffer = "";
		spokenCharsThisTurn = 0;
		try {
			const reply = await loop.turn(text, opts);
			// Fire-and-forget TTS so the text lands in the chat panel
			// immediately and audio follows ~600ms behind. Gated on env
			// flag (see ttsEnabled). Errors surface via console overlay.
			if (reply && !streamedThisTurn) void speakReply(reply);
			return reply;
		} catch (e: any) {
			actions.appendSystemMessage(`Error: ${e?.message ?? String(e)}`);
			return undefined;
		} finally {
			flushTokenSpeech();
			await waitForAssistantDrain();
			actions.setGenerating(false);
			actions.setMode("idle");
			actions.clearTools();
		}
	};

	const submitMessage = async (text: string) => {
		if (!text.trim()) return;
		actions.appendUserMessage(text);
		const idleFeedback = idle?.noteUserActivity(text);
		if (idleFeedback?.rejected && text.trim().split(/\s+/).length <= 4) {
			actions.appendAssistantMessage("Got it — I'll leave that alone.");
			return;
		}
		const reply = await runTurn(text);
		// onToken streams provider chunks when available. Some model/provider
		// paths return only a final string; animate that so the TUI still feels
		// alive instead of dumping a wall of text at once.
		if (typeof reply === "string" && !streamedThisTurn) {
			await emitAssistantText(reply);
		}
	};
	const startSession = async () => {
		if (state.isGenerating) return;
		try {
			const startupMessage = await fetchStartupMessage(bridge, dataDir);
			await runTurn(startupMessage, { synthetic: true });
		} catch {
			actions.appendSystemMessage("Startup greeting failed.");
		}
	};
	// Render immediately — this takes over the terminal
	render(
		() => (
			<TuiContext.Provider value={{ ...store, submitMessage, startSession } as any}>
				<App />
			</TuiContext.Provider>
		),
		renderer,
	);

	// ── 2. Start core (silently) ────────────────────────────────────────────
	const socketPath = process.env.ASHLEY_SOCKET_PATH ?? "/tmp/ashley.sock";
	const dataDir = process.env.ASHLEY_DATA_DIR ?? `${process.env.HOME}/.ashley`;

	actions.setHydration("booting", "starting core", { core: "running" });
	try {
		core = await startCoreSilent(socketPath);
	} catch (e: any) {
		actions.setHydration("error", "core failed", { core: "error" });
		actions.appendSystemMessage(`Core failed: ${e.message}`);
		// renderer.destroy() runs onDestroy (which is a no-op here since core
		// is null and idle/voice haven't been created yet) then restores the
		// terminal. exitCode marks failure without bypassing OpenTUI cleanup.
		process.exitCode = 1;
		renderer.destroy();
		return;
	}

	// ── 3. Connect bridge and build runtime ─────────────────────────────────
	const bridge = new AshleyBridge(socketPath);
	actions.setHydration("connecting", "connecting bridge", { core: "done", bridge: "running" });
	try {
		await bridge.connect();
	} catch (e: any) {
		actions.setHydration("error", "bridge failed", { bridge: "error" });
		actions.appendSystemMessage(`Bridge failed: ${e?.message ?? String(e)}`);
		process.exitCode = 1;
		renderer.destroy();
		return;
	}
	bridge.onPush((event) => {
		if (event.op === "core_telemetry") {
			actions.applyTelemetrySnapshot(event.data);
		}
		if (event.op === "core_telemetry_error" && event.data && typeof event.data === "object") {
			const message = (event.data as any).message;
			if (typeof message === "string") {
				console.error(`[core:telemetry] ${message}`);
			}
		}
	});

	actions.setHydration("loading", "loading memory", {
		bridge: "done",
		telemetry: "running",
		plans: "running",
		session: "running",
	});
	void hydrateInitialData();

	ensureWikiDirs();
	const registry = new ToolRegistry();
	const executor = new PlanExecutor(bridge, registry, (event) => {
		actions.applyPlanExecutorEvent(event);
	});
	const toolManager = new ToolManager(registry, bridge);
	registerBuiltins(registry, bridge, executor, toolManager);
	const sessionId = `session-${Date.now()}`;

	const loop = new AgentLoop({
		bridge,
		registry,
		toolManager,
		sessionId,
		callLLM,
		approve: async (name, input) => {
			if (name === "observe_screen") return true;
			if (
				name === "mouse_action" &&
				((input.action as string) === "move" ||
					(input.button as string | undefined) === "none")
			) {
				return true;
			}
			return new Promise<boolean>((resolve) => {
				actions.requestApproval(name, input, resolve);
			});
		},
		onToken: (token) => {
			streamedThisTurn = true;
			queueTokenForSpeech(token);
			queueAssistantText(token);
		},
		onToolContextChange: (event) => {
			actions.setActiveTools(event.active, {
				source: event.source,
				loaded: event.loaded,
			});
		},
		onTurnTelemetry: (event) => {
			actions.setRecallTelemetry(event.recall);
			actions.setPromptTelemetry(event.prompt);
		},
		// TUI owns the alt-screen — silence the reflective stdout indicator.
		// The whole turn already shows as "thinking" in StatusPanel.
		reflectiveProgress: { onStart() {}, onEnd() {} },
		validationMode:
			process.env.ASHLEY_TUI_VALIDATION === "always"
				? "always"
				: process.env.ASHLEY_TUI_VALIDATION === "off"
					? "off"
					: "auto",
	});
	await loop.init();

	async function emitAssistantText(text: string) {
		if (!text) return;
		queueAssistantText(text);
		await waitForAssistantDrain();
	}

	function queueAssistantText(text: unknown) {
		const normalized = normalizeStreamText(text);
		if (!normalized) return;
		assistantTokenQueue += normalized;
		if (!assistantDrain) {
			startAssistantDrain();
		}
	}

	function normalizeStreamText(value: unknown): string {
		if (typeof value === "string") return value;
		if (value == null) return "";
		if (Array.isArray(value)) {
			return value.map(normalizeStreamText).join("");
		}
		if (typeof value === "object") {
			const data = value as any;
			if (typeof data.text === "string") return data.text;
			if (typeof data.content === "string") return data.content;
			if (typeof data.delta === "string") return data.delta;
			return "";
		}
		return String(value);
	}

	function startAssistantDrain() {
		assistantDrain = drainAssistantText().finally(() => {
			assistantDrain = null;
			if (assistantTokenQueue.length > 0) {
				startAssistantDrain();
			}
		});
	}

	async function waitForAssistantDrain() {
		while (assistantDrain) {
			await assistantDrain;
		}
	}

	async function drainAssistantText() {
		if (!currentAssistantId) {
			currentAssistantId = actions.appendAssistantMessage("");
		}

		while (assistantTokenQueue.length > 0) {
			const char = assistantTokenQueue[0] ?? "";
			assistantTokenQueue = assistantTokenQueue.slice(1);
			assistantRenderBuffer += char;
			actions.updateAssistantMessage(currentAssistantId, assistantRenderBuffer);
			await Bun.sleep(char === "\n" ? 18 : char === " " ? 4 : 8);
		}
	}

	function summarizeToolResult(name: string, result: unknown): string {
		if (name === "load_tool_group" && result && typeof result === "object") {
			const data = result as any;
			return Array.isArray(data.tools)
				? `loaded ${data.group}: ${data.tools.join(", ")}`
				: "group loaded";
		}
		if (name === "plan_and_run" && result && typeof result === "object") {
			const data = result as any;
			const count = Array.isArray(data.steps) ? data.steps.length : 0;
			return `${data.status ?? "done"} · ${count} steps`;
		}
		if (result && typeof result === "object" && "error" in result) {
			return String((result as any).error).slice(0, 90);
		}
		return "done";
	}

	async function hydrateInitialData() {
		const startedAt = Date.now();
		const telemetryLoad = bridge
			.send({ op: "get_core_telemetry" })
			.then((telemetry) => {
				if (telemetry.ok) {
					actions.applyTelemetrySnapshot(telemetry.data);
					actions.setHydration("loading", "telemetry loaded", { telemetry: "done" });
					return true;
				}
				console.error(`[telemetry] initial snapshot failed: ${telemetry.error ?? "unknown error"}`);
				actions.setHydration("loading", "telemetry unavailable", { telemetry: "error" });
				return false;
			})
			.catch((e: any) => {
				console.error(`[telemetry] initial snapshot failed: ${e?.message ?? String(e)}`);
				actions.setHydration("loading", "telemetry unavailable", { telemetry: "error" });
				return false;
			});

		const planLoad = loadPersistedPlanHistory();
		const sessionTouch = bridge
			.send({
				op: "upsert_fact",
				key: "last_session_at",
				value: new Date().toISOString(),
			})
			.then(() => {
				actions.setHydration("loading", "session marked", { session: "done" });
				return true;
			})
			.catch((e: any) => {
				console.error(`[session] failed to update last_session_at: ${e?.message ?? String(e)}`);
				actions.setHydration("loading", "session mark failed", { session: "error" });
				return false;
			});

		const [telemetryOk, plansOk] = await Promise.all([telemetryLoad, planLoad, sessionTouch])
			.then(([telemetryResult, planResult]) => [telemetryResult, planResult] as const)
			.catch((e: any) => {
				console.error(`[hydrate] failed: ${e?.message ?? String(e)}`);
				return [false, false] as const;
			});

		const elapsed = Date.now() - startedAt;
		if (telemetryOk && plansOk) {
			actions.setHydration("ready", `memory ready ${elapsed}ms`);
			return;
		}
		actions.setHydration("error", `partial memory ${elapsed}ms`);
	}

	async function loadPersistedPlanHistory(): Promise<boolean> {
		try {
			const listed = await bridge.send<any>({ op: "list_plans", status: "" });
			if (!listed.ok || !Array.isArray(listed.data)) {
				console.error(`[plans] failed to list history: ${listed.error ?? "invalid response"}`);
				actions.setHydration("loading", "DAG history unavailable", { plans: "error" });
				return false;
			}
			const recent = [...listed.data]
				.sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))
				.slice(0, 10);
			const detailed = await Promise.all(
				recent.map(async (plan: any) => {
					const id = typeof plan.id === "string" ? plan.id : "";
					if (!id) return plan;
					const detail = await bridge.send<any>({ op: "get_plan", id });
					return detail.ok ? detail.data : plan;
				}),
				);
			actions.setPlanHistoryFromCore(detailed);
			actions.setHydration("loading", "DAG history loaded", { plans: "done" });
			return true;
		} catch (e: any) {
			console.error(`[plans] failed to load history: ${e?.message ?? String(e)}`);
			actions.setHydration("loading", "DAG history unavailable", { plans: "error" });
			return false;
		}
	}

	// ── 4. Health check (TUI-safe: returns data, never touches stdout) ──────
	try {
		await checkHealth(bridge);
	} catch {
		// Non-fatal
	}

	// ── 5. Tool tracking wrapper ────────────────────────────────────────────
	const originalDispatch = registry.dispatch.bind(registry);
	registry.dispatch = async function (
		name: string,
		input: Record<string, unknown>,
		approve: any,
	) {
		const logId = actions.startToolCall(name, input);
		if (name === "plan_and_run") {
			actions.setCurrentPlanFromInput(input);
		}
		actions.addTool(name);
		toolStartTimes.set(name, Date.now());
		try {
			const result = await originalDispatch(name, input, approve);
			const duration = Date.now() - (toolStartTimes.get(name) ?? Date.now());
			const ok = !(result && typeof result === "object" && "error" in result);
			idle?.noteToolCall(name, input, ok);
			actions.updateTool(name, ok ? "success" : "error", duration);
			actions.finishToolCall(logId, ok, duration, summarizeToolResult(name, result));
			if (name === "plan_and_run") {
				actions.updateCurrentPlanFromResult(result);
			}
			return result;
		} catch (e) {
			const duration = Date.now() - (toolStartTimes.get(name) ?? Date.now());
			actions.updateTool(name, "error", duration);
			actions.finishToolCall(logId, false, duration, e instanceof Error ? e.message : String(e));
			throw e;
		}
	};

	// ── 6. Idle engine ──────────────────────────────────────────────────────
	// The TUI is Ashley's visualizer, but presence should still be alive by
	// default. Set ASHLEY_IDLE=false to make the session purely reactive.
	if (idleEnabled) {
		idle = new IdleEngine(bridge, async (initiative) => {
			// Do not send idle initiatives through the full chat loop again.
			// IdleEngine already generated the initiative; routing it back into
			// loop.turn double-spends tokens and can fail on long prompts.
			if (loop.isBusy) return;
			actions.appendAssistantMessage(initiative);
			void speakReply(initiative);
			await bridge.send({
				op: "append_turn",
				session_id: sessionId,
				user_msg: "",
				ashley_msg: initiative,
				tools_used: [],
			});
		});
		idle.start();
	}

	// ── 7. Reminder push handler ────────────────────────────────────────────
	bridge.onPush(async (event) => {
		if (event.op !== "due_reminder") return;
		const { title, body } = event.data as { id: string; title: string; body: string };
		actions.appendSystemMessage(`Reminder: ${title}${body ? ` — ${body}` : ""}`);
		await runTurn(
			`[SYSTEM: reminder_due] The following reminder just came due. ` +
				`Call the notify tool with a natural, contextual message. ` +
				`Reminder: "${title}"${body ? ` — ${body}` : ""}. ` +
				`After notifying, briefly acknowledge it to the user.`,
		);
	});

	// ── 8. Voice session (optional) ─────────────────────────────────────────
	if (process.env.ASHLEY_VOICE === "true") {
		voiceSession = new VoiceSession(loop, {
			onEvent(event) {
				if (event.type === "state") {
					actions.setVoiceState(event.value as any);
					// Barge-in: when STT goes back to "listening" while we're
					// still playing the last reply, the user has started
					// talking — cut the audio so they're not heard over.
					if (event.value === "listening") stopSpeech();
				}
				if (event.type === "stt_partial") {
					actions.setLiveTranscript(event.text);
				}
				if (event.type === "stt_final") {
					actions.clearLiveTranscript();
					actions.appendUserMessage(event.text);
					idle?.noteUserActivity(event.text);
				}
				if (event.type === "assistant_final") {
					actions.appendAssistantMessage(event.text);
				}
				if (event.type === "tts_audio") {
					// VoiceSession synthesizes via ELEVENLABS_VOICE_ID and
					// emits base64 MP3 bytes. Pipe straight to afplay.
					playSpeech(event.audio, event.format as "mp3");
				}
			},
		});
		actions.setVoiceEnabled(true);
		await voiceSession.start();
	}

	// ── 9. Startup turn ─────────────────────────────────────────────────────
	if (process.env.ASHLEY_STARTUP_TURN === "true") {
		await startSession();
	}

	// Lifecycle is owned by OpenTUI: signals → renderer.destroy → onDestroy
	// (resource cleanup) → process exit with terminal restored.
}
