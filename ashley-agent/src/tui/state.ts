import { createStore, produce } from "solid-js/store";
import type { PlanExecutorEvent } from "../executor";

export type TuiMessage = {
	id: string;
	role: "user" | "assistant" | "system" | "phase" | "tool";
	content: string;
};

export type ToolStatus = "running" | "success" | "error";

export type TuiTool = {
	name: string;
	status: ToolStatus;
	durationMs?: number;
};

export type ToolContext = {
	source: string;
	loaded: string[];
};

export type PlanStep = {
	id: string;
	tool: string;
	args: string;
	result?: string;
	status: "pending" | "running" | "done" | "skipped" | "failed";
	deps: string[];
	ms?: number;
	reason?: string;
	executedAt?: string;
	inputJson?: string;
	resultJson?: string | null;
};

export type PlanRun = {
	id: string;
	title: string;
	name?: string;
	status: string;
	createdAt: string;
	live: boolean;
	steps: PlanStep[];
};

export type RecallEpisode = {
	id: string;
	score: number;
	when: string;
	preview: string;
};

export type LearnedPattern = {
	id: string;
	weight: number;
	decay: "active" | "aging" | "pruning";
	episodes: number;
	accessed: number;
	desc: string;
};

export type ToolLogEntry = {
	id: string;
	t: string;
	ok: boolean | null;
	tool: string;
	note: string;
	ms?: number;
	input?: string;
};

export type IdleInitiative = {
	kind: string;
	text: string;
	eu: number;
	action: string;
};

export type PromptLayer = {
	name: string;
	on: boolean;
	tokens: number;
	note: string;
};

export type CoreTelemetrySnapshot = {
	metrics?: Partial<TuiState["metrics"]>;
	prototypes?: Array<{ name: string; sim: number }>;
	closest_prototype?: string;
	closestPrototype?: string;
	features?: Array<{ k: string; v: number }>;
	patterns?: LearnedPattern[];
};

export type HydrationStatus = "booting" | "connecting" | "loading" | "ready" | "error";
export type HydrationStepId = "core" | "bridge" | "telemetry" | "plans" | "session";
export type HydrationStepStatus = "pending" | "running" | "done" | "error";
export type HydrationStepPatch = Partial<Record<HydrationStepId, HydrationStepStatus>>;

export type TuiState = {
	mode: "idle" | "listening" | "thinking" | "speaking";
	inspectorTab: "state" | "plan" | "memory" | "tools" | "idle" | "prompt";
	inspectorVisible: boolean;
	helpVisible: boolean;
	messages: TuiMessage[];
	input: string;
	liveTranscript: string;
	tools: TuiTool[];
	activeTools: string[];
	toolContext?: ToolContext;
	voiceEnabled: boolean;
	pendingApproval?: {
		name: string;
		input: Record<string, unknown>;
		resolve: (granted: boolean) => void;
	};
	isGenerating: boolean;
	voiceState: "idle" | "listening" | "thinking" | "speaking";
	hydration: {
		status: HydrationStatus;
		note: string;
		startedAt: number;
		loadedAt?: number;
		steps: Record<HydrationStepId, HydrationStepStatus>;
	};

	// --- V3 Telemetry ---
	turn: number;
	cwd: string;
	socket: string;
	model: string;
	metrics: {
		valence: number;
		arousal: number;
		cInt: number;
		eu: number;
	};
	prototypes: Array<{ name: string; sim: number }>;
	closestPrototype: string;
	features: Array<{ k: string; v: number }>;
	currentPlan: {
		id: string;
		title: string;
		status: string;
		createdAt: string;
		steps: PlanStep[];
		live: boolean;
	};
	planHistory: PlanRun[];
	selectedPlanId: string;
	selectedPlanStepId: string;
	recall: RecallEpisode[];
	patterns: LearnedPattern[];
	toolLog: ToolLogEntry[];
	idle: {
		enabled: boolean;
		nextFire: string;
		cooldown: string;
		consecutiveIgnored: number;
		maxUnresponded: number;
		shadowMode: boolean;
		lastInitiative: IdleInitiative;
		history: Array<{ t: string; kind: string; eu: number; fired: boolean; resp: string }>;
	};
	prompt: {
		total: number;
		budget: number;
		layers: PromptLayer[];
	};
};

const initialState: TuiState = {
	mode: "idle",
	inspectorTab: "state",
	inspectorVisible: false,
	helpVisible: false,
	messages: [],
	input: "",
	liveTranscript: "",
	tools: [],
	activeTools: [],
	voiceEnabled: false,
	isGenerating: false,
	voiceState: "idle",
	hydration: {
		status: "booting",
		note: "starting core",
		startedAt: Date.now(),
		steps: {
			core: "running",
			bridge: "pending",
			telemetry: "pending",
			plans: "pending",
			session: "pending",
		},
	},

	// Runtime telemetry starts empty. Tabs should only show data emitted by the
	// live agent/runtime, never decorative samples.
	turn: 1,
	cwd: "~/dev/ashley",
	socket: "/tmp/ashley.sock",
	model: "gpt-oss-120b",
	metrics: {
		valence: 0,
		arousal: 0,
		cInt: 0,
		eu: 0,
	},
	prototypes: [],
	closestPrototype: "",
	features: [],
	currentPlan: {
		id: "none",
		title: "no plan this turn",
		status: "idle",
		createdAt: "",
		live: true,
		steps: [],
	},
	planHistory: [],
	selectedPlanId: "",
	selectedPlanStepId: "",
	recall: [],
	patterns: [],
	toolLog: [],
	idle: {
		enabled: false,
		nextFire: "off",
		cooldown: "0s",
		consecutiveIgnored: 0,
		maxUnresponded: 3,
		shadowMode: false,
		lastInitiative: {
			kind: "",
			text: "",
			eu: 0,
			action: "",
		},
		history: [],
	},
	prompt: {
		total: 0,
		budget: 128000,
		layers: [],
	},
};

export function createTuiState() {
	const [state, setState] = createStore<TuiState>(initialState);
	const messageContent = (content: unknown): string => {
		if (typeof content === "string") return content;
		if (content == null) return "";
		try {
			return JSON.stringify(content);
		} catch {
			return String(content);
		}
	};

	const actions = {
		setInput(value: string) {
			setState("input", value);
		},

		appendUserMessage(content: string) {
			const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			const safeContent = messageContent(content);
			setState(
				produce((s) => {
					s.messages.push({ id, role: "user", content: safeContent });
				}),
			);
			return id;
		},

		appendAssistantMessage(content: string) {
			const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			const safeContent = messageContent(content);
			setState(
				produce((s) => {
					s.messages.push({ id, role: "assistant", content: safeContent });
				}),
			);
			return id;
		},

		appendSystemMessage(content: string) {
			const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			const safeContent = messageContent(content);
			setState(
				produce((s) => {
					s.messages.push({ id, role: "system", content: safeContent });
				}),
			);
			return id;
		},

		appendPhaseMessage(content: string) {
			const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			const safeContent = messageContent(content);
			setState(
				produce((s) => {
					s.messages.push({ id, role: "phase", content: safeContent });
				}),
			);
			return id;
		},

		appendToolMessage(content: string) {
			const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			const safeContent = messageContent(content);
			setState(
				produce((s) => {
					s.messages.push({ id, role: "tool", content: safeContent });
				}),
			);
			return id;
		},

		updateAssistantMessage(id: string, content: string) {
			const safeContent = messageContent(content);
			setState(
				produce((s) => {
					const msg = s.messages.find((m) => m.id === id);
					if (msg && msg.role === "assistant") {
						msg.content = safeContent;
					}
				}),
			);
		},

		setGenerating(value: boolean) {
			setState("isGenerating", value);
		},

		setMode(mode: TuiState["mode"]) {
			setState("mode", mode);
		},

		setHydration(status: HydrationStatus, note: string, steps?: HydrationStepPatch) {
			setState(
				produce((s) => {
					const movedPhase = s.hydration.status !== status;
					s.hydration.status = status;
					s.hydration.note = note;
					if (movedPhase && (status === "booting" || status === "connecting" || status === "loading")) {
						s.hydration.startedAt = Date.now();
						s.hydration.loadedAt = undefined;
					}
					if (status === "ready" || status === "error") {
						s.hydration.loadedAt = Date.now();
					}
					if (steps) {
						s.hydration.steps = { ...s.hydration.steps, ...steps };
					}
				}),
			);
		},

		setInspectorTab(tab: TuiState["inspectorTab"]) {
			setState("inspectorTab", tab);
			setState("inspectorVisible", true);
		},

		toggleInspector() {
			setState("inspectorVisible", (visible) => !visible);
		},

		setInspectorVisible(visible: boolean) {
			setState("inspectorVisible", visible);
		},

		toggleHelp() {
			setState("helpVisible", (visible) => !visible);
		},

		setHelpVisible(visible: boolean) {
			setState("helpVisible", visible);
		},

		setVoiceState(state: TuiState["voiceState"]) {
			setState("voiceState", state);
		},

		setIdleStatus(patch: Partial<TuiState["idle"]>) {
			setState(
				produce((s) => {
					Object.assign(s.idle, patch);
				}),
			);
		},

		setLiveTranscript(text: string) {
			setState("liveTranscript", text);
		},

		clearLiveTranscript() {
			setState("liveTranscript", "");
		},

		addTool(name: string) {
			setState(
				produce((s) => {
					s.tools.push({ name, status: "running" });
				}),
			);
		},

		updateTool(name: string, status: ToolStatus, durationMs?: number) {
			setState(
				produce((s) => {
					const tool = s.tools.find((t) => t.name === name && t.status === "running");
					if (tool) {
						tool.status = status;
						if (durationMs !== undefined) tool.durationMs = durationMs;
					}
				}),
			);
		},

		clearTools() {
			setState("tools", []);
		},

		clearTurnTelemetry() {
			setState("tools", []);
			setState("toolLog", []);
			setState("toolContext", undefined);
			setState("currentPlan", {
				id: "none",
				title: "no plan this turn",
				status: "idle",
				createdAt: "",
				live: true,
				steps: [],
			});
			setState("selectedPlanId", "");
			setState("selectedPlanStepId", "");
		},

		startToolCall(name: string, input: Record<string, unknown>) {
			const id = `tool-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			const t = new Date().toTimeString().slice(0, 8);
			const inputText = JSON.stringify(input);
			const preview = inputText.length > 80 ? `${inputText.slice(0, 77)}...` : inputText;
			setState(
				produce((s) => {
					s.toolLog.push({
						id,
						t,
						ok: null,
						tool: name,
						note: "running",
						input: preview,
					});
				}),
			);
			return id;
		},

		finishToolCall(id: string, ok: boolean, durationMs: number, note?: string) {
			setState(
				produce((s) => {
					const entry = s.toolLog.find((t) => t.id === id);
					if (!entry) return;
					entry.ok = ok;
					entry.ms = durationMs;
					entry.note = note ?? (ok ? "done" : "error");
				}),
			);
		},

		setCurrentPlanFromInput(input: Record<string, unknown>) {
			const rawSteps = Array.isArray(input.steps) ? input.steps : [];
			setState("currentPlan", {
				id: typeof input.name === "string" ? input.name : "plan",
				title: typeof input.goal === "string" ? input.goal : "running plan",
				status: "pending",
				createdAt: new Date().toISOString(),
				live: true,
				steps: rawSteps.map((raw: any) => ({
					id: String(raw.step_id ?? "?"),
					tool: String(raw.tool ?? "unknown"),
					args: summarizePlanArgs(raw.input),
					inputJson: safeStringify(raw.input),
					status: "pending" as const,
					deps: Array.isArray(raw.depends_on) ? raw.depends_on.map(String) : [],
				})),
			});
			setState("selectedPlanId", "");
			setState("selectedPlanStepId", rawSteps.length > 0 ? String((rawSteps[0] as any).step_id ?? "?") : "");
		},

		updateCurrentPlanFromResult(result: unknown) {
			if (!result || typeof result !== "object") return;
			const data = result as any;
			if (typeof data.plan_id === "string") {
				setState("currentPlan", "id", data.plan_id);
			}
			if (!Array.isArray(data.steps)) return;
			setState(
				produce((s) => {
					for (const step of data.steps) {
						const id = String(step.step ?? step.id ?? step.step_id ?? "?");
						const existing = s.currentPlan.steps.find((item) => item.id === id);
						const status = normalizePlanStatus(step.status);
						if (existing) {
							existing.status = status;
							if (step.tool) existing.tool = String(step.tool);
							existing.result = summarizePlanArgs(step.result);
							existing.resultJson = safeStringify(step.result);
							continue;
						}
						s.currentPlan.steps.push({
							id,
							tool: String(step.tool ?? "unknown"),
							args: summarizePlanArgs(step.result),
							result: summarizePlanArgs(step.result),
							resultJson: safeStringify(step.result),
							status,
							deps: [],
						});
					}
					upsertPlanHistory(s, currentPlanToRun(s.currentPlan));
				}),
			);
		},

		applyPlanExecutorEvent(event: PlanExecutorEvent) {
			if (event.type === "plan_loaded") {
				setState("currentPlan", {
					id: event.planId,
					title: event.goal || "running plan",
					status: "running",
					createdAt: new Date().toISOString(),
					live: true,
					steps: event.steps.map(planStepFromExecutor),
				});
				setState("selectedPlanId", "");
				setState("selectedPlanStepId", event.steps[0]?.step_id ?? "");
				setState(
					produce((s) => {
						upsertPlanHistory(s, currentPlanToRun(s.currentPlan));
					}),
				);
				return;
			}

			if (event.type === "step_status") {
				setState(
					produce((s) => {
						s.currentPlan.id = event.planId;
						s.currentPlan.live = true;
						s.currentPlan.status = "running";
						const existing = s.currentPlan.steps.find((step) => step.id === event.stepId);
						const status = normalizePlanStatus(event.status);
						if (existing) {
							existing.status = status;
							existing.tool = event.tool;
							if (event.durationMs !== undefined) existing.ms = event.durationMs;
							if (event.reason) existing.reason = event.reason;
							if (event.resultJson !== undefined) {
								existing.resultJson = event.resultJson;
								existing.result = summarizePlanArgs(parseMaybeJson(event.resultJson ?? ""));
							}
							upsertPlanHistory(s, currentPlanToRun(s.currentPlan));
							return;
						}
						s.currentPlan.steps.push({
							id: event.stepId,
							tool: event.tool,
							args: summarizePlanArgs(parseMaybeJson(event.resultJson ?? "")),
							result: summarizePlanArgs(parseMaybeJson(event.resultJson ?? "")),
							resultJson: event.resultJson ?? null,
							status,
							deps: [],
							ms: event.durationMs,
							reason: event.reason,
						});
						upsertPlanHistory(s, currentPlanToRun(s.currentPlan));
					}),
				);
				return;
			}

			setState(
				produce((s) => {
					s.currentPlan.id = event.planId;
					s.currentPlan.live = true;
					s.currentPlan.status = event.status;
					for (const step of event.steps) {
						const existing = s.currentPlan.steps.find((item) => item.id === step.step_id);
						const status = normalizePlanStatus(step.status);
						if (existing) {
							existing.status = status;
							existing.resultJson = step.result_json ?? null;
							existing.result = summarizePlanArgs(parseMaybeJson(step.result_json ?? ""));
						} else {
							s.currentPlan.steps.push(planStepFromExecutor(step));
						}
					}
					upsertPlanHistory(s, currentPlanToRun(s.currentPlan));
				}),
			);
		},

		setPlanHistoryFromCore(plans: unknown) {
			if (!Array.isArray(plans)) return;
			const runs = plans
				.map(planRunFromCore)
				.filter((run): run is PlanRun => !!run)
				.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
				.slice(0, 12);
			setState(
				produce((s) => {
					for (const run of runs.reverse()) {
						upsertPlanHistory(s, run);
					}
				}),
			);
		},

		selectPlanRun(id: string) {
			setState("selectedPlanId", id);
			setState("selectedPlanStepId", "");
		},

		selectPlanStep(id: string) {
			setState("selectedPlanStepId", id);
		},

		setVoiceEnabled(value: boolean) {
			setState("voiceEnabled", value);
		},

		requestApproval(name: string, input: Record<string, unknown>, resolve: (granted: boolean) => void) {
			setState("pendingApproval", { name, input, resolve });
		},

		resolveApproval(granted: boolean) {
			setState(
				produce((s) => {
					if (s.pendingApproval) {
						s.pendingApproval.resolve(granted);
						s.pendingApproval = undefined;
					}
				}),
			);
		},

		setActiveTools(names: string[], context?: ToolContext) {
			setState("activeTools", names);
			if (context) setState("toolContext", context);
		},

		updateMetrics(metrics: Partial<TuiState["metrics"]>) {
			setState("metrics", (m) => ({ ...m, ...metrics }));
		},

		applyTelemetrySnapshot(snapshot: unknown) {
			if (!snapshot || typeof snapshot !== "object") return;
			const data = snapshot as CoreTelemetrySnapshot;
			if (data.metrics && typeof data.metrics === "object") {
				const metrics = sanitizeMetrics(data.metrics);
				setState("metrics", (m) => ({ ...m, ...metrics }));
			}
			if (Array.isArray(data.prototypes)) {
				setState("prototypes", data.prototypes.filter(isPrototype).slice(0, 8));
			}
			const closest = data.closestPrototype ?? data.closest_prototype;
			if (typeof closest === "string") {
				setState("closestPrototype", closest);
			}
			if (Array.isArray(data.features)) {
				setState("features", data.features.filter(isFeature).slice(0, 12));
			}
			if (Array.isArray(data.patterns)) {
				setState("patterns", data.patterns.filter(isLearnedPattern).slice(0, 8));
			}
		},

		setRecallTelemetry(recall: unknown) {
			if (!recall || typeof recall !== "object") {
				setState("recall", []);
				return;
			}
			const episodes = Array.isArray((recall as any).episodes)
				? (recall as any).episodes
				: [];
			setState(
				"recall",
				episodes.slice(0, 8).map((episode: any, index: number) => ({
					id: String(episode.session_id ?? `ep-${index + 1}`).slice(0, 10),
					score: finiteNumber(episode.score, 1),
					when: String(episode.timestamp ?? "").slice(0, 10) || "unknown",
					preview: String(episode.text ?? "").replace(/\s+/g, " ").slice(0, 180),
				})),
			);
		},

		setPromptTelemetry(prompt: unknown) {
			if (!prompt || typeof prompt !== "object") return;
			const data = prompt as any;
			setState("prompt", {
				total: finiteNumber(data.total, 0),
				budget: finiteNumber(data.budget, initialState.prompt.budget),
				layers: Array.isArray(data.layers)
					? data.layers.filter(isPromptLayer).slice(0, 12)
					: [],
			});
		},

		setTurn(turn: number) {
			setState("turn", turn);
		},

		reset() {
			setState(initialState);
		},
	};

	return { state, actions };
}

function sanitizeMetrics(metrics: Partial<TuiState["metrics"]>): Partial<TuiState["metrics"]> {
	return {
		...(typeof metrics.valence === "number" ? { valence: clamp(metrics.valence, -1, 1) } : {}),
		...(typeof metrics.arousal === "number" ? { arousal: clamp(metrics.arousal, -1, 1) } : {}),
		...(typeof metrics.cInt === "number" ? { cInt: clamp(metrics.cInt, 0, 1) } : {}),
		...(typeof metrics.eu === "number" ? { eu: clamp(metrics.eu, -1, 1) } : {}),
	};
}

function isPrototype(value: unknown): value is { name: string; sim: number } {
	return (
		!!value &&
		typeof value === "object" &&
		typeof (value as any).name === "string" &&
		typeof (value as any).sim === "number"
	);
}

function isFeature(value: unknown): value is { k: string; v: number } {
	return (
		!!value &&
		typeof value === "object" &&
		typeof (value as any).k === "string" &&
		typeof (value as any).v === "number"
	);
}

function isLearnedPattern(value: unknown): value is LearnedPattern {
	return (
		!!value &&
		typeof value === "object" &&
		typeof (value as any).id === "string" &&
		typeof (value as any).weight === "number" &&
		["active", "aging", "pruning"].includes((value as any).decay) &&
		typeof (value as any).episodes === "number" &&
		typeof (value as any).accessed === "number" &&
		typeof (value as any).desc === "string"
	);
}

function isPromptLayer(value: unknown): value is PromptLayer {
	return (
		!!value &&
		typeof value === "object" &&
		typeof (value as any).name === "string" &&
		typeof (value as any).on === "boolean" &&
		typeof (value as any).tokens === "number" &&
		typeof (value as any).note === "string"
	);
}

function finiteNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, value));
}

export type TuiStore = ReturnType<typeof createTuiState>;

function summarizePlanArgs(value: unknown): string {
	if (value === undefined || value === null) return "";
	try {
		const text = typeof value === "string" ? value : JSON.stringify(value);
		return text.length > 36 ? `${text.slice(0, 33)}...` : text;
	} catch {
		return String(value);
	}
}

function parseMaybeJson(value: unknown): unknown {
	if (typeof value !== "string" || !value) return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

function normalizePlanStatus(status: unknown): PlanStep["status"] {
	if (status === "done" || status === "running" || status === "pending" || status === "skipped" || status === "failed") {
		return status;
	}
	if (status === "completed") return "done";
	return "pending";
}

function normalizePlanRunStatus(status: unknown): string {
	return typeof status === "string" && status ? status : "unknown";
}

function planStepFromExecutor(step: any): PlanStep {
	return {
		id: String(step.step_id ?? "?"),
		tool: String(step.tool ?? "unknown"),
		args: summarizePlanArgs(parseMaybeJson(step.input_json)),
		result: summarizePlanArgs(parseMaybeJson(step.result_json ?? "")),
		status: normalizePlanStatus(step.status),
		deps: Array.isArray(step.depends_on) ? step.depends_on.map(String) : [],
		inputJson: typeof step.input_json === "string" ? step.input_json : safeStringify(step.input_json),
		resultJson: typeof step.result_json === "string" ? step.result_json : step.result_json ?? null,
		executedAt: typeof step.executed_at === "string" ? step.executed_at : undefined,
	};
}

function planRunFromCore(value: unknown): PlanRun | null {
	if (!value || typeof value !== "object") return null;
	const data = value as any;
	const id = typeof data.id === "string" ? data.id : "";
	if (!id) return null;
	return {
		id,
		name: typeof data.name === "string" ? data.name : undefined,
		title: typeof data.goal === "string" && data.goal ? data.goal : typeof data.name === "string" ? data.name : "stored plan",
		status: normalizePlanRunStatus(data.status),
		createdAt: typeof data.created_at === "string" ? data.created_at : "",
		live: false,
		steps: Array.isArray(data.steps) ? data.steps.map(planStepFromExecutor) : [],
	};
}

function currentPlanToRun(plan: TuiState["currentPlan"]): PlanRun {
	return {
		id: plan.id,
		title: plan.title,
		status: plan.status,
		createdAt: plan.createdAt,
		live: plan.live,
		steps: plan.steps.map((step) => ({ ...step })),
	};
}

function upsertPlanHistory(state: TuiState, run: PlanRun) {
	if (!run.id || run.id === "none") return;
	const existing = state.planHistory.findIndex((item) => item.id === run.id);
	if (existing >= 0) {
		state.planHistory[existing] = {
			...state.planHistory[existing],
			...run,
			steps: run.steps,
		};
	} else {
		state.planHistory.unshift(run);
	}
	state.planHistory.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	state.planHistory = state.planHistory.slice(0, 12);
}

function safeStringify(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}
