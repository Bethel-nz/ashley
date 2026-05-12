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
	status: "pending" | "running" | "done" | "skipped" | "failed";
	deps: string[];
	ms?: number;
	reason?: string;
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

export type TuiState = {
	mode: "idle" | "listening" | "thinking" | "speaking";
	inspectorTab: "state" | "plan" | "memory" | "tools" | "idle" | "prompt";
	inspectorVisible: boolean;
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
		steps: PlanStep[];
		live: boolean;
	};
	recall: RecallEpisode[];
	patterns: LearnedPattern[];
	toolLog: ToolLogEntry[];
	idle: {
		nextFire: string;
		cooldown: string;
		consecutiveIgnored: number;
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
	inspectorVisible: true,
	messages: [],
	input: "",
	liveTranscript: "",
	tools: [],
	activeTools: [],
	voiceEnabled: false,
	isGenerating: false,
	voiceState: "idle",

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
		live: true,
		steps: [],
	},
	recall: [],
	patterns: [],
	toolLog: [],
	idle: {
		nextFire: "off",
		cooldown: "0s",
		consecutiveIgnored: 0,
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

	const actions = {
		setInput(value: string) {
			setState("input", value);
		},

		appendUserMessage(content: string) {
			const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			setState(
				produce((s) => {
					s.messages.push({ id, role: "user", content });
				}),
			);
			return id;
		},

		appendAssistantMessage(content: string) {
			const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			setState(
				produce((s) => {
					s.messages.push({ id, role: "assistant", content });
				}),
			);
			return id;
		},

		appendSystemMessage(content: string) {
			const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			setState(
				produce((s) => {
					s.messages.push({ id, role: "system", content });
				}),
			);
			return id;
		},

		appendPhaseMessage(content: string) {
			const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			setState(
				produce((s) => {
					s.messages.push({ id, role: "phase", content });
				}),
			);
			return id;
		},

		appendToolMessage(content: string) {
			const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			setState(
				produce((s) => {
					s.messages.push({ id, role: "tool", content });
				}),
			);
			return id;
		},

		updateAssistantMessage(id: string, content: string) {
			setState(
				produce((s) => {
					const msg = s.messages.find((m) => m.id === id);
					if (msg && msg.role === "assistant") {
						msg.content = content;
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

		setVoiceState(state: TuiState["voiceState"]) {
			setState("voiceState", state);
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
				live: true,
				steps: [],
			});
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
				live: true,
				steps: rawSteps.map((raw: any) => ({
					id: String(raw.step_id ?? "?"),
					tool: String(raw.tool ?? "unknown"),
					args: summarizePlanArgs(raw.input),
					status: "pending" as const,
					deps: Array.isArray(raw.depends_on) ? raw.depends_on.map(String) : [],
				})),
			});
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
							continue;
						}
						s.currentPlan.steps.push({
							id,
							tool: String(step.tool ?? "unknown"),
							args: summarizePlanArgs(step.result),
							status,
							deps: [],
						});
					}
				}),
			);
		},

		applyPlanExecutorEvent(event: PlanExecutorEvent) {
			if (event.type === "plan_loaded") {
				setState("currentPlan", {
					id: event.planId,
					title: event.goal || "running plan",
					live: true,
					steps: event.steps.map((step) => ({
						id: step.step_id,
						tool: step.tool,
						args: summarizePlanArgs(parseMaybeJson(step.input_json)),
						status: normalizePlanStatus(step.status),
						deps: step.depends_on,
						reason: undefined,
					})),
				});
				return;
			}

			if (event.type === "step_status") {
				setState(
					produce((s) => {
						s.currentPlan.id = event.planId;
						s.currentPlan.live = true;
						const existing = s.currentPlan.steps.find((step) => step.id === event.stepId);
						const status = normalizePlanStatus(event.status);
						if (existing) {
							existing.status = status;
							existing.tool = event.tool;
							if (event.durationMs !== undefined) existing.ms = event.durationMs;
							if (event.reason) existing.reason = event.reason;
							return;
						}
						s.currentPlan.steps.push({
							id: event.stepId,
							tool: event.tool,
							args: summarizePlanArgs(parseMaybeJson(event.resultJson ?? "")),
							status,
							deps: [],
							ms: event.durationMs,
							reason: event.reason,
						});
					}),
				);
				return;
			}

			setState(
				produce((s) => {
					s.currentPlan.id = event.planId;
					s.currentPlan.live = true;
					for (const step of event.steps) {
						const existing = s.currentPlan.steps.find((item) => item.id === step.step_id);
						const status = normalizePlanStatus(step.status);
						if (existing) {
							existing.status = status;
						} else {
							s.currentPlan.steps.push({
								id: step.step_id,
								tool: step.tool,
								args: summarizePlanArgs(parseMaybeJson(step.input_json)),
								status,
								deps: step.depends_on,
							});
						}
					}
				}),
			);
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

		setTurn(turn: number) {
			setState("turn", turn);
		},

		reset() {
			setState(initialState);
		},
	};

	return { state, actions };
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
