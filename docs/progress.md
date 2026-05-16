# Ashley — Progress Tracker

_Last updated: 2026-04-16 · Last active session: ~2026-04-10_

---

## Done

### Core Infrastructure
- [x] **Rust daemon / TypeScript agent split** — `ashley-core` owns all state, `ashley-agent` owns all reasoning. Clean IPC boundary via Unix socket (MessagePack + 4-byte length framing).
- [x] **Aurora DB schema** — `facts`, `conversation_turns`, `plans`, `plan_steps`, `commitments`, `reminders`, `goals`, `personality_observations`, `people`, `summary_state` collections defined and tested.
- [x] **Memvid episodic memory** — BM25 + BGE embeddings, semantic recall, CLIP screenshot storage. Queried before every turn.
- [x] **IPC protocol** — ~35 operations defined in `protocol.rs`. Full round-trip between agent and core.
- [x] **Worker system** — journal, reminder polling, summarizer workers running in background.
- [x] **`ashley-dump` binary** — exports all Aurora collections to JSON via `db.export_as_json()` for inspection.

### Agent Loop
- [x] **ReAct cycle** — Reason → Act → Observe with `Promise.all` concurrent tool dispatch.
- [x] **Buffer gate** — first LLM call buffered; buffer discarded on tool use, flushed on no-tool. User never sees intermediate thoughts.
- [x] **Freeform escalation guard** — 2 consecutive no-tool turns injects `[SYSTEM: escalation_required]` forcing `plan_and_run`.
- [x] **`evaluate_own_response` enforcement** — plan used without evaluation forces a second evaluation pass.
- [x] **Reflective judge** — `MODEL_JUDGE` fact-checks every claim against Aurora before response is sent. Skipped for realtime-tool turns.
- [x] **Prompt stack** — base + current time + core profile (never query-gated) + personality observations + semantically-recalled episodes assembled per turn.
- [x] **Crash recovery** — window seeded from `fetch_recent_turns` on init so restarts resume mid-conversation.

### Plan Executor
- [x] **DAG execution** — dependency resolution, `done`/`skipped` satisfaction tracking, exponential backoff retry per step.
- [x] **JSONPath resolution** — `$.stepId.field[0].path` references resolved from completed step results before dispatch. No more literal `"$.s2.results[0].path"` reaching tools.
- [x] **Empty-result auto-skip** — when a reference resolves to `undefined` (e.g. `find_file` returned `[]`), dependent steps are skipped rather than dispatched with garbage input.
- [x] **Constraint system** — post-step constraint evaluation can skip downstream steps or patch their inputs.
- [x] **Sliding-window ProgressGauge** — every N completed steps (default 4), `MODEL_FAST` evaluates the window against `plan.goal`. Returns `{ score, drifted, reason }`. Plans are halted when score < threshold (0.25) or drift is detected.
- [x] **Guardrails** — `ASHLEY_MAX_REACT_TURNS`, `ASHLEY_MAX_PLAN_STEPS`, `ASHLEY_MAX_STEP_RETRIES`, `ASHLEY_STEP_TIMEOUT_MS`, `ASHLEY_PROGRESS_WINDOW`, `ASHLEY_PROGRESS_THRESHOLD`, `ASHLEY_PROGRESS_ENABLED` all env-configurable.

### Model Matrix
- [x] `openai/gpt-oss-120b` — main loop, reflective judge, browser ReAct loop.
- [x] `llama-4-scout-17b` — vision description (only Groq model with vision).
- [x] `groq/compound` — research/web tools.
- [x] `llama-3.1-8b-instant` — idle engine, progress gauge (fast + cheap, no tools needed).
- [x] `include_reasoning: false` injected during tool calls to prevent reasoning tokens corrupting argument streaming.

### Provider
- [x] OpenAI-compatible path (Groq) + Anthropic path. `PROVIDER_SDK=anthropic` or `NODE_ENV=production` routes to Claude.
- [x] 429 rate-limit retry with `retry-after` header honouring.
- [x] `tool_use_failed` fallback to plain-text call.
- [x] `callProviderWithModel` for background inference (reflective judge, idle, progress gauge) — always OpenAI-compatible, never routes to Anthropic.

### Vision
- [x] CLIP model preloaded at boot via `tokio::spawn(vision::clip::preload())` on Tokio's blocking thread pool. First `observe_screen` call no longer stalls.
- [x] Two-model pipeline: CLIP for embedding/retrieval (offline), `llama-4-scout` for description (requires understanding).

### Browser Automation
- [x] PinchTab REST API integration — `getAshleyInstance()` finds/starts the `ashley` profile instance at port 9870.
- [x] Local ReAct loop inside `callBrowserTask` — 12 browser-specific tools (snapshot, navigate, find, action, tab, back, forward, console, network, etc.).
- [x] `request_user_input` tool — throws `UserInputRequired`, returns early with question, Chrome stays open on current page.
- [x] `%placeholder%` variable substitution before task reaches LLM.
- [x] `requiresApproval: false` on `browser_task` (approval happens at the tool call level inside the loop).

### Memory
- [x] Core profile block always injected unconditionally — identity facts never query-gated.
- [x] Personality observations block — communication calibration separate from facts.
- [x] Episodic memory block — token-budgeted, semantically recalled per query.
- [x] Agenda block — active commitments + upcoming reminders injected each turn.

### Idle Engine
- [x] Background timer with jitter (`IDLE_BASE_MIN` ± `IDLE_JITTER_MIN`).
- [x] 5 randomised activities (joke, plan nudge, recall something, tip, question).
- [x] Cooldown + consecutive-unresponded backoff — goes quiet after `IDLE_MAX_UNRESPONDED` ignored messages.
- [x] Synthetic turn persistence — `user_msg: ""` so idle directives never pollute conversation history.

### Config / DX
- [x] `ASHLEY_DEBUG=1` — structured debug output throughout loop, executor, reflective, idle.
- [x] `ASHLEY_GREETING_STYLE` env override for greeting style; 7 styles randomly selected otherwise.
- [x] `extras/minutes` trimmed to core crates only (core, sdk, whisper-guard, reader, assets, skills, scripts, mcp). Hidden dirs removed. `extras/README.md` written.
- [x] Root `README.md` written — architecture overview, model matrix, philosophy, running instructions.
- [x] `docs/architecture.md` written — detailed per-component breakdown.
- [x] Aurora upgraded to `0.6.3`; `plan_cases` uses native integer counts again.
- [x] Redundant `@indexed` removed from `@unique` schema fields.
- [x] Drift signals persist across consolidation cycles via `drift_signals:pending`.
- [x] Tool usage records explicit failure counts and repeated error buckets keyed by error-message hash.

### Tests
- [x] 104 passing, 0 failing across 17 test files.
- [x] `browser.test.ts` rewritten — mocks `../provider` directly, covers headless mode, empty response, `%placeholder%` substitution.
- [x] `notify.test.ts` fixed — `Server` → `UnixSocketListener<{ buf: Buffer }>`.
- [x] `loop.test.ts` fixed — mock bridge now handles `get_personality_profile` and `get_agenda`.
- [x] `executor.test.ts` fixed — `constraints_json: null` added to fixtures.
- [x] `wiki.test.ts` fixed — corrected stale `topicSlug` expectation.

---

## Up Next

### 1. Ears (Live Transcription)

The plan is fully written at `docs/superpowers/plans/2026-04-08-live-transcription-people-tts.md`. Implementation order:

- [ ] **Task 1** — add `minutes-core` path dep (`streaming` feature, no whisper-rs) to `ashley-core/Cargo.toml`.
- [ ] **Task 2** — add `confidence` field (`high` / `medium` / `low`) to commitments. Schema + struct + IPC + agent tool.
- [ ] **Task 3** — people table + `commitment_people` join table. `upsert_person`, `list_people`, `link_commitment_to_person`.
- [ ] **Task 4** — `listen.rs` — `ListenState` that spawns `minutes live --jsonl <path>`, cursor-based delta reads (`read_delta()`). IPC ops: `StartListen`, `StopListen`, `ReadLiveDelta`, `IngestTranscript`. Agent tools wired.
- [ ] **Task 5** — `transcript_ingest.rs` worker — reads finished JSONL, groups utterances into 30-second windows, each window → one Memvid frame.
- [ ] Prerequisite: `minutes` CLI binary on `$PATH` (`cargo install` or `brew install`).

### 2. Voice (TTS Output)

Also fully planned in the same document above:

- [ ] **Task 6** — `ashley-agent/src/tts.ts` — ElevenLabs streaming TTS with sentence-boundary buffering (`extractSentences`), `afplay` for macOS playback via `Bun.spawn`.
- [ ] `createTTSCallback()` wired into `index.ts` `onToken` — buffers tokens until sentence boundary, then fires speech.
- [ ] Opt-in via `ASHLEY_TTS=1` + `ELEVENLABS_API_KEY`. Silent fallback if either is missing.
- [ ] `ELEVENLABS_VOICE_ID` env override for voice selection.

### 3. Integration Tests

Unit tests exist for every module. What's missing is full path coverage — agent message in → tool executes → result handled correctly.

- [ ] `remember_fact` → `recall` round-trip — store a fact in one turn, verify it surfaces in the next.
- [ ] `plan_and_run` → `evaluate_own_response` enforcement — verify the force path actually triggers.
- [ ] `reflective` correction path — inject a contradicted claim, verify it's corrected before the response goes out.
- [ ] `browser_task` + `request_user_input` pause/resume — verify Chrome stays open and the next call continues from the same page.
- [ ] `create_reminder` + reminder worker firing — create a 1-minute reminder, verify the notification fires.
- [ ] ProgressGauge halt path — construct a plan where all steps return empty, verify the plan is marked `halted` not `failed`.
- [ ] Filesystem tools full round-trip — `index_filesystem` → `find_file` → `read_file` → `write_file` → `revert_edit` with jail enforcement.
- [ ] `executor` JSONPath resolution — step s2 returns data, step s3 references `$.s2.results[0].path`, verify s3 receives the resolved path.

### 4. Tool Usage Learning

The dedicated `tool_usage` collection now stores coarse success/failure counts and per-error buckets. Remaining work:

- [ ] Listen on the `tool_usage` collection so telemetry updates can flow into the learning engine reactively.
- [ ] Feed failure rates into tool confidence, autonomy routing, or tool-selection penalties.
- [ ] Add a repair threshold: repeated identical error hashes should trigger a tool repair proposal or skill-writing path.
- [ ] Record telemetry from `plan_and_run` DAG executor steps, not only direct ReAct tool calls.
- [ ] Consider adding a `health_check` IPC op that runs a lightweight Aurora query to verify the DB is reachable — useful for the missing health endpoint in `TODO.md`.

---

## Known Gaps (from TODO.md)

- [ ] No graceful shutdown — `SIGINT` kills immediately. Drain in-flight turns first.
- [ ] `plan_and_run` plans never cleaned up — need TTL or manual pruning.
- [ ] No streaming progress indicator during tool-heavy turns — user sees nothing until all tools complete.
- [ ] Memvid BGE download (~90MB) is silent — needs progress indicator on first use.
- [ ] Profile facts have no expiry — stale facts persist indefinitely.
- [ ] PinchTab token management is hardcoded in `.env`.
- [ ] `ui/` directory exists but not yet integrated.
- [ ] macOS coupling throughout — `xcap`, `enigo`, `run_shortcut`, PinchTab are all macOS-only.
