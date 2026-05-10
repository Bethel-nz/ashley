export interface VoiceConfig {
	elevenlabsApiKey?: string;
	elevenlabsVoiceId: string;
	sttModel: string;
	ttsModel: string;
	ttsOutputFormat: string;
	wakePhrases: string[];
	requireWakePhrase: boolean;
	maxSpokenChars: number;
}

export function loadVoiceConfig(): VoiceConfig {
	return {
		elevenlabsApiKey: process.env.ELEVENLABS_API_KEY,
		elevenlabsVoiceId:
			process.env.ELEVENLABS_VOICE_ID ?? "FzQ2y3J6Q924u8rBX3Ym",
		sttModel: process.env.ELEVENLABS_STT_MODEL ?? "scribe_v2_realtime",
		ttsModel: process.env.ELEVENLABS_TTS_MODEL ?? "eleven_flash_v2_5",
		ttsOutputFormat:
			process.env.ELEVENLABS_TTS_OUTPUT_FORMAT ?? "mp3_44100_128",
		wakePhrases: (process.env.ASHLEY_WAKE_PHRASES ?? "hey ashley,hey ash")
			.split(",")
			.map((phrase) => phrase.trim().toLowerCase())
			.filter(Boolean),
		requireWakePhrase: process.env.ASHLEY_VOICE_REQUIRE_WAKE !== "false",
		maxSpokenChars: Number(process.env.ASHLEY_VOICE_MAX_SPOKEN_CHARS ?? 700),
	};
}
