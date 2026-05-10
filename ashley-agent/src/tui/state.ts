import { createStore, produce } from "solid-js/store";

export type TuiMessage = {
	id: string;
	role: "user" | "assistant" | "system";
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

export type TuiState = {
	mode: "idle" | "listening" | "thinking" | "speaking";
	messages: TuiMessage[];
	input: string;
	liveTranscript: string;
	tools: TuiTool[];
	activeTools: string[];
	toolContext?: ToolContext;
	debugOpen: boolean;
	voiceEnabled: boolean;
	pendingApproval?: {
		name: string;
		input: Record<string, unknown>;
		resolve: (granted: boolean) => void;
	};
	isGenerating: boolean;
	voiceState: "idle" | "listening" | "thinking" | "speaking";
};

const initialState: TuiState = {
	mode: "idle",
	messages: [],
	input: "",
	liveTranscript: "",
	tools: [],
	activeTools: [],
	debugOpen: false,
	voiceEnabled: false,
	isGenerating: false,
	voiceState: "idle",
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

		toggleDebug() {
			setState("debugOpen", (d) => !d);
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

		reset() {
			setState(initialState);
		},
	};

	return { state, actions };
}

export type TuiStore = ReturnType<typeof createTuiState>;
