import type { VoiceConfig } from "../config";

export type TranscriptEvent =
	| { type: "partial"; text: string }
	| { type: "final"; text: string }
	| { type: "error"; message: string };

type TranscriptHandler = (event: TranscriptEvent) => void;

export class ElevenLabsRealtimeSttProvider {
	private socket: WebSocket | null = null;
	private handlers = new Set<TranscriptHandler>();

	constructor(private config: VoiceConfig) {}

	onTranscript(handler: TranscriptHandler) {
		this.handlers.add(handler);
		return () => this.handlers.delete(handler);
	}

	async connect(): Promise<void> {
		if (!this.config.elevenlabsApiKey) {
			throw new Error("ELEVENLABS_API_KEY is required for realtime STT");
		}
		if (this.socket?.readyState === WebSocket.OPEN) return;

		const url = new URL("wss://api.elevenlabs.io/v1/speech-to-text/realtime");
		url.searchParams.set("model_id", this.config.sttModel);
		url.searchParams.set("vad_commit_strategy", "true");
		url.searchParams.set("audio_format", "pcm_16000");
		url.searchParams.set("sample_rate", "16000");

		const socket = new WebSocket(url, {
			headers: { "xi-api-key": this.config.elevenlabsApiKey },
		} as any);
		this.socket = socket;

		await new Promise<void>((resolve, reject) => {
			const timeout = setTimeout(
				() => reject(new Error("ElevenLabs STT connection timed out")),
				10_000,
			);
			socket.addEventListener("open", () => {
				clearTimeout(timeout);
				resolve();
			});
			socket.addEventListener("error", () => {
				clearTimeout(timeout);
				reject(new Error("ElevenLabs STT websocket failed"));
			});
		});

		socket.addEventListener("message", (message) => {
			this.handleMessage(String(message.data));
		});
		socket.addEventListener("error", () => {
			this.emit({ type: "error", message: "ElevenLabs STT websocket error" });
		});
	}

	sendAudioChunk(audioBase64: string, sampleRate = 16000, commit = false) {
		if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
			throw new Error("ElevenLabs STT websocket is not open");
		}

		this.socket.send(
			JSON.stringify({
				message_type: "input_audio_chunk",
				audio_base_64: audioBase64,
				sample_rate: sampleRate,
				commit,
			}),
		);
	}

	commit() {
		if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
		this.socket.send(
			JSON.stringify({
				message_type: "input_audio_chunk",
				audio_base_64: "",
				sample_rate: 16000,
				commit: true,
			}),
		);
	}

	close() {
		this.socket?.close();
		this.socket = null;
		this.handlers.clear();
	}

	private handleMessage(raw: string) {
		let event: any;
		try {
			event = JSON.parse(raw);
		} catch {
			return;
		}

		if (event.message_type === "partial_transcript" && event.text) {
			this.emit({ type: "partial", text: event.text });
		}
		if (
			(event.message_type === "committed_transcript" ||
				event.message_type === "committed_transcript_with_timestamps") &&
			event.text
		) {
			this.emit({ type: "final", text: event.text });
		}
	}

	private emit(event: TranscriptEvent) {
		for (const handler of this.handlers) handler(event);
	}
}
