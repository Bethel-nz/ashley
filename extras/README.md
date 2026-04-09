# Ashley — Extensions

This directory contains external libraries and integrations that extend Ashley's core capabilities. Each component is vendored here so Ashley can pull exactly what she needs without depending on upstream packaging or network availability at build time.

More extensions can be added here as Ashley grows. The convention is: if it's not built specifically for Ashley but Ashley needs it, it lives here.

---

## `minutes/`

**Source:** [github.com/silverstein/minutes](https://github.com/silverstein/minutes)
**License:** MIT — © Mat Silverstein
**Version vendored:** 0.10.4

Minutes is a local-first conversation memory layer — it captures audio, transcribes it with whisper.cpp, diarizes speakers, and produces structured markdown with action items and decisions. Ashley uses it to power her communication layer: real-time transcription, voice activity detection, noise reduction, and speaker diarization.

The full Minutes project includes a CLI, a Tauri desktop app, an MCP server, and a landing site. Ashley only uses the core engine. The following crates are kept:

### `crates/core`

The engine. 30+ Rust modules covering:

- **Audio capture** (`capture.rs`) — microphone input via `cpal`, device categorisation, loopback detection
- **Transcription** (`transcribe.rs`, `streaming_whisper.rs`) — local Whisper.cpp, streaming partial results, anti-hallucination via whisper-guard
- **Voice activity detection** (`vad.rs`) — Silero VAD gating, skips silent segments before they reach Whisper
- **Noise reduction** — `nnnoiseless` (pure Rust RNNoise), behind a feature flag
- **Speaker diarization** (`diarize.rs`) — pyannote-rs (native ONNX, no Python), maps `SPEAKER_X` labels to real names
- **Live transcript** (`live_transcript.rs`) — real-time JSONL output, delta reads, optional WAV preservation
- **Streaming pipeline** (`streaming.rs`) — 100ms audio chunks at 16kHz, multi-source support
- **Resampler** (`resample.rs`) — 32-tap windowed-sinc, alias-free downsampling to 16kHz
- **Pipeline orchestration** (`pipeline.rs`) — full flow: capture → denoise → transcribe → diarize → summarise → write

Ashley imports this with `default-features = false, features = ["streaming", "whisper"]` — just the audio and transcription stack, no summarisation or knowledge base.

### `crates/whisper-guard`

A standalone anti-hallucination toolkit extracted from `minutes-core`. Six layers of defence:

1. Silero VAD gating — silence segments never reach Whisper
2. No-speech probability filter — segments above 80% are dropped
3. Consecutive segment deduplication — 3+ similar segments collapsed
4. Interleaved A/B/A/B pattern detection
5. Foreign-script hallucination detection
6. Trailing noise trimming and noise marker collapse (`[music]`, `[Śmiech]`, etc.)

Ashley uses this via `whisper-guard = { path = "..." }` to keep transcription clean before the output reaches the agent or memory store.

### `crates/reader`

A lightweight read-only Rust library for parsing Minutes meeting files (YAML frontmatter + markdown body). No audio dependencies. Used if Ashley needs to ingest pre-existing Minutes recordings from the user's meeting vault.

### `crates/assets`

Bundled test assets (demo.wav and similar). Kept for integration testing against real audio samples.

### `crates/sdk`

The TypeScript SDK (`minutes-sdk`) — includes `reader.ts` for parsing meeting files from JavaScript/TypeScript contexts. Useful if Ashley's agent layer ever needs to read meeting transcripts directly without going through the Rust IPC.

### `crates/mcp`

A TypeScript MCP server with 26 tools and 7 resources for interacting with a Minutes meeting vault. Can be wired into Ashley's tool registry if the user has an existing Minutes setup and wants Ashley to search, summarise, or act on historical meeting recordings.

### `plugin/`

Claude Code plugin with 14 skills, a meeting-analyst agent, and lifecycle hooks (`/minutes prep`, `/minutes debrief`, `/minutes weekly`). Useful reference for how meeting workflows can be orchestrated.

### `plugin/skills/`

Individual skill definitions:
- `minutes-record`, `minutes-stop`, `minutes-note`, `minutes-search`
- `minutes-prep`, `minutes-debrief`, `minutes-recap`, `minutes-weekly`
- `minutes-list`, `minutes-cleanup`, `minutes-setup`, `minutes-verify`

These can be adapted into Ashley's own skill/tool system as she gains a meeting-aware capability layer.

### `scripts/`

Build, install, and diagnostic scripts for the full Minutes app. Kept for reference — the calendar helper Swift script and diarization diagnostics are useful standalone.

---

## Adding More Extensions

Drop a new directory here with its own `README.md` or a note in this file. If it's a Rust crate, add it to the root `Cargo.toml` workspace if needed. If it's a TypeScript package, it can be imported directly from the agent.

Attribution matters — always note the upstream source, license, and version so it's clear what came from where.
