// Smoke test for ElevenLabs TTS — synthesizes one phrase with the configured
// voice and plays it. Use this to A/B voice IDs without touching the agent.
//
// Usage:
//   ELEVENLABS_API_KEY=... ELEVENLABS_VOICE_ID=<id> bun scripts/voice-test.ts "phrase to speak"
//   ELEVENLABS_API_KEY=... ELEVENLABS_VOICE_ID=<id> bun scripts/voice-test.ts
//
// If no phrase is passed, speaks a default line that exercises a mix of
// punctuation, contractions, and short clauses — useful for hearing how
// the voice handles Ashley's actual register.

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { ElevenLabsTtsProvider } from "../src/voice/providers/elevenlabs-tts";
import { loadVoiceConfig } from "../src/voice/config";

const DEFAULT_PHRASE =
	"hey. you on the resumable thing or just hanging. honestly? i'd just ship it.";

const text = process.argv.slice(2).join(" ").trim() || DEFAULT_PHRASE;
const config = loadVoiceConfig();

if (!config.elevenlabsApiKey) {
	console.error("ELEVENLABS_API_KEY is not set");
	process.exit(1);
}

console.log(`voice: ${config.elevenlabsVoiceId}  model: ${config.ttsModel}`);
console.log(`text:  ${text}`);

const tts = new ElevenLabsTtsProvider(config);
const t0 = Date.now();
const mp3 = await tts.synthesize(text);
console.log(`synthesized ${mp3.byteLength} bytes in ${Date.now() - t0}ms`);

const path = join(tmpdir(), `ashley-tts-${Date.now()}.mp3`);
writeFileSync(path, mp3);
console.log(`saved → ${path}`);

const player = spawn("afplay", [path], { stdio: "inherit" });
player.on("exit", (code) => process.exit(code ?? 0));
