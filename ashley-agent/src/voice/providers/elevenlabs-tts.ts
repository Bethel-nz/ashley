import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import type { VoiceConfig } from "../config";
import { Perf } from "../../perf";

export class ElevenLabsTtsProvider {
	constructor(private config: VoiceConfig) {}

	async synthesize(text: string): Promise<Uint8Array> {
		if (!this.config.elevenlabsApiKey) {
			throw new Error("ELEVENLABS_API_KEY is required for TTS");
		}
		if (!this.config.elevenlabsVoiceId) {
			throw new Error("ELEVENLABS_VOICE_ID is required for TTS");
		}

		// Label by model so eleven_flash vs eleven_turbo are visible separately
		// in the perf table when we A/B them.
		return Perf.time("tts", this.config.ttsModel, async () => {
			const elevenlabs = new ElevenLabsClient({
				apiKey: this.config.elevenlabsApiKey,
			});
			const stream = await elevenlabs.textToSpeech.convert(
				this.config.elevenlabsVoiceId,
				{
					text,
					modelId: this.config.ttsModel,
					outputFormat: this.config.ttsOutputFormat as any,
					voiceSettings: {
						stability: 0.42,
						similarityBoost: 0.82,
						style: 0.22,
						useSpeakerBoost: true,
					},
				},
			);
			return collectAudioStream(stream);
		});
	}
}

async function collectAudioStream(stream: ReadableStream<Uint8Array>) {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		chunks.push(value);
		total += value.byteLength;
	}

	const output = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		output.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return output;
}
