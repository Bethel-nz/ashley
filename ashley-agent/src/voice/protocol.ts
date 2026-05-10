export type VoiceState = "idle" | "listening" | "thinking" | "speaking";

export type VoiceClientEvent =
	| { type: "start"; sampleRate?: number; voice?: boolean }
	| { type: "audio_chunk"; audio: string; sampleRate?: number; commit?: boolean }
	| { type: "transcript_final"; text: string }
	| { type: "commit" }
	| { type: "barge_in" }
	| { type: "stop" };

export type VoiceServerEvent =
	| { type: "state"; value: VoiceState }
	| { type: "wake_detected"; phrase: string }
	| { type: "stt_partial"; text: string }
	| { type: "stt_final"; text: string }
	| { type: "speech_decision"; mode: "speak" | "text_only"; reason: string }
	| { type: "assistant_final"; text: string }
	| { type: "tts_audio"; audio: string; format: "mp3" }
	| { type: "error"; message: string };

export function parseVoiceClientEvent(raw: string): VoiceClientEvent {
	const event = JSON.parse(raw);
	if (!event || typeof event.type !== "string") {
		throw new Error("voice event type is required");
	}
	return event as VoiceClientEvent;
}
