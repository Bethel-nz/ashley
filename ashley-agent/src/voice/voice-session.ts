import type { AgentLoop } from "../loop";
import { loadVoiceConfig } from "./config";
import { parseVoiceClientEvent, type VoiceServerEvent } from "./protocol";
import { ElevenLabsRealtimeSttProvider } from "./providers/elevenlabs-stt";
import { ElevenLabsTtsProvider } from "./providers/elevenlabs-tts";
import { SpeechRouter } from "./speech-router";
import { detectWakePhrase } from "./wake";

export interface VoiceSessionOptions {
	onEvent(event: VoiceServerEvent): void;
}

export class VoiceSession {
	private config = loadVoiceConfig();
	private stt = new ElevenLabsRealtimeSttProvider(this.config);
	private tts = new ElevenLabsTtsProvider(this.config);
	private router = new SpeechRouter(this.config.maxSpokenChars);
	private voiceEnabled = true;
	private wakeOpen = !this.config.requireWakePhrase;
	private processing = false;

	constructor(
		private loop: AgentLoop,
		private options: VoiceSessionOptions,
	) {}

	async start() {
		this.emit({ type: "state", value: this.wakeOpen ? "listening" : "idle" });
		this.stt.onTranscript((event) => {
			if (event.type === "partial") this.emit({ type: "stt_partial", text: event.text });
			if (event.type === "final") void this.handleTranscript(event.text);
			if (event.type === "error") this.emit({ type: "error", message: event.message });
		});
	}

	async handleRawMessage(raw: string) {
		const event = parseVoiceClientEvent(raw);

		if (event.type === "start") {
			this.voiceEnabled = event.voice ?? true;
			await this.stt.connect();
			this.emit({ type: "state", value: this.wakeOpen ? "listening" : "idle" });
			return;
		}

		if (event.type === "audio_chunk") {
			await this.stt.connect();
			this.stt.sendAudioChunk(event.audio, event.sampleRate ?? 16000, event.commit ?? false);
			return;
		}

		if (event.type === "transcript_final") {
			await this.handleTranscript(event.text);
			return;
		}

		if (event.type === "commit") {
			this.stt.commit();
			return;
		}

		if (event.type === "barge_in") {
			this.processing = false;
			this.emit({ type: "state", value: "listening" });
			return;
		}

		if (event.type === "stop") {
			this.close();
		}
	}

	close() {
		this.stt.close();
	}

	private async handleTranscript(text: string) {
		const trimmed = text.trim();
		if (!trimmed || this.processing) return;

		this.emit({ type: "stt_final", text: trimmed });

		let userText = trimmed;
		if (this.config.requireWakePhrase && !this.wakeOpen) {
			const wake = detectWakePhrase(trimmed, this.config.wakePhrases);
			if (!wake) return;
			this.wakeOpen = true;
			this.emit({ type: "wake_detected", phrase: wake.phrase });
			this.emit({ type: "state", value: "listening" });
			userText = wake.remainingText;
			if (!userText) return;
		}

		this.processing = true;
		this.emit({ type: "state", value: "thinking" });
		try {
			const reply = await this.loop.turn(`[SYSTEM: voice_turn] ${userText}`);
			this.emit({ type: "assistant_final", text: reply });
			await this.maybeSpeak(reply);
		} catch (err: any) {
			this.emit({ type: "error", message: err?.message ?? String(err) });
		} finally {
			this.processing = false;
			this.wakeOpen = !this.config.requireWakePhrase;
			this.emit({ type: "state", value: this.wakeOpen ? "listening" : "idle" });
		}
	}

	private async maybeSpeak(reply: string) {
		const decision = this.router.decide(reply);
		this.emit({
			type: "speech_decision",
			mode: decision.mode,
			reason: decision.reason,
		});
		if (!this.voiceEnabled || decision.mode !== "speak" || !decision.text) return;

		this.emit({ type: "state", value: "speaking" });
		const bytes = await this.tts.synthesize(decision.text);
		this.emit({
			type: "tts_audio",
			audio: Buffer.from(bytes).toString("base64"),
			format: "mp3",
		});
	}

	private emit(event: VoiceServerEvent) {
		this.options.onEvent(event);
	}
}
