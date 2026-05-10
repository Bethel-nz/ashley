import { createStore, produce } from "solid-js/store";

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
	t: string;
	ok: boolean | null;
	tool: string;
	note: string;
	ms?: number;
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

	// --- V3 Initial / Mock Data ---
	turn: 1,
	cwd: "~/dev/ashley",
	socket: "/tmp/ashley.sock",
	model: "gpt-oss-120b",
	metrics: {
		valence: 0.15,
		arousal: 0.42,
		cInt: 0.08,
		eu: 0.65,
	},
	prototypes: [
		{ name: "curiosity", sim: 0.82 },
		{ name: "admiration", sim: 0.45 },
		{ name: "joy", sim: 0.31 },
	],
	closestPrototype: "curiosity",
	features: [
		{ k: "user_latency", v: 0.45 },
		{ k: "message_count", v: 1.0 },
		{ k: "caps_ratio", v: 0.0 },
		{ k: "punctuation", v: 0.8 },
		{ k: "complexity", v: 0.32 },
		{ k: "sentiment", v: 0.15 },
		{ k: "urgency", v: 0.05 },
		{ k: "interruption", v: 0.1 },
		{ k: "novelty", v: 0.6 },
	],
	currentPlan: {
		id: "p1",
		title: "Fix broken database connection",
		steps: [
			{ id: "s1", tool: "find_file", args: "query: 'db.rs'", status: "done", deps: [], ms: 120 },
			{ id: "s2", tool: "read_file", args: "path: 'src/db.rs'", status: "done", deps: ["s1"], ms: 46 },
			{ id: "s3", tool: "search_chats", args: "query: 'db auth'", status: "done", deps: [], ms: 310 },
			{ id: "s4", tool: "read_file", args: "path: 'config.env'", status: "running", deps: ["s2", "s3"] },
			{ id: "s5", tool: "evaluate", args: "focus: 'auth'", status: "pending", deps: ["s4"] },
			{ id: "s6", tool: "write_file", args: "path: 'src/db.rs'", status: "pending", deps: ["s5"] },
			{ id: "s7", tool: "notify", args: "msg: 'fixed'", status: "skipped", deps: ["s6"], reason: "no user alert needed" },
		],
	},
	recall: [
		{ id: "ep_42", score: 0.89, when: "2h ago", preview: "Discussing the new vector index schema for Aurora DB..." },
		{ id: "ep_39", score: 0.75, when: "Yesterday", preview: "User requested a strict monochrome theme for the TUI." },
		{ id: "ep_31", score: 0.62, when: "3d ago", preview: "Initial research into BGE embeddings and GoEmotions taxonomy." },
	],
	patterns: [
		{ id: "pat_1", weight: 0.95, decay: "active", episodes: 142, accessed: 850, desc: "User prefers concise technical responses during peak working hours." },
		{ id: "pat_2", weight: 0.72, decay: "aging", episodes: 24, accessed: 120, desc: "User often asks for layout changes in the late afternoon." },
		{ id: "pat_3", weight: 0.15, decay: "pruning", episodes: 3, accessed: 5, desc: "Experimental tool suggestion: browser-use integration." },
	],
	toolLog: [
		{ t: "12:04:15", ok: true, tool: "find_file", note: "found src/db.rs", ms: 120 },
		{ t: "12:04:16", ok: true, tool: "read_file", note: "read 150 lines", ms: 46 },
		{ t: "12:04:18", ok: true, tool: "search_chats", note: "found 7 episodes", ms: 310 },
		{ t: "12:04:22", ok: null, tool: "read_file", note: "streaming config.env..." },
	],
	idle: {
		nextFire: "2m 15s",
		cooldown: "0s",
		consecutiveIgnored: 0,
		shadowMode: true,
		lastInitiative: {
			kind: "proactive_fix",
			text: "I noticed the tests are failing on the master branch. Should I investigate?",
			eu: 0.68,
			action: "investigate_test_failure",
		},
		history: [
			{ t: "11:45", kind: "reminder", eu: 0.42, fired: true, resp: "accepted" },
			{ t: "11:52", kind: "suggestion", eu: 0.12, fired: false, resp: "ignored" },
			{ t: "12:01", kind: "proactive_fix", eu: 0.68, fired: true, resp: "neutral" },
		],
	},
	prompt: {
		total: 8420,
		budget: 128000,
		layers: [
			{ name: "base_instructions", on: true, tokens: 2150, note: "Core identity and ethics" },
			{ name: "temporal_context", on: true, tokens: 420, note: "Current date, time, and session metadata" },
			{ name: "personality_profile", on: true, tokens: 850, note: "Learned communication patterns" },
			{ name: "short_term_memory", on: true, tokens: 3200, note: "Recent conversation turns" },
			{ name: "episodic_recall", on: true, tokens: 1800, note: "Top-K relevant episodes from Memvid" },
		],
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
