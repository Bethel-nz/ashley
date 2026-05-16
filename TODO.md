# Ashley — TODO

Unfinished work, known gaps, and things that need doing before Ashley is genuinely solid.

---

## End-to-End Tool Testing

Every tool in Ashley's registry needs a full e2e test — not just unit tests on the Rust side, but tests that exercise the complete path: agent receives user message → decides to call tool → tool executes → result is returned and handled correctly.

Current state: unit tests exist for individual modules (constraints, date-resolver, executor, reflective, loop, filesystem, browser, wiki, notify, research). What's missing:

- [ ] `browser_task` — navigate a real page, interact with elements, verify result text
- [ ] `observe_screen` — capture, describe, verify description is non-empty and coherent
- [ ] `research_task` — fire a real groq/compound call, verify structured output
- [ ] `create_reminder` + hooks firing — create a reminder 1 minute out, verify it fires
- [ ] `plan_and_run` → `evaluate_own_response` enforcement — verify the forced evaluation path triggers
- [ ] `reflective` correction path — inject a contradicted claim, verify it gets corrected
- [ ] `remember_fact` → `recall` round-trip — store a fact, verify it surfaces in the next turn
- [ ] `browser_task` + `request_user_input` — verify the pause-and-resume flow works end to end
- [ ] Filesystem tools (`index_filesystem`, `find_file`, `read_file`, `write_file`, `revert_edit`) — full jailed path round-trip
- [ ] `run_shortcut` — fire a real macOS shortcut and verify it executes

---

## Communication Layer (Minutes Integration)

The audio transcription pipeline from `extras/minutes` is wired as a dependency but not yet surfaced as a tool or always-on background process.

- [ ] Expose a `start_listening` / `stop_listening` tool that starts live transcription
- [ ] Pipe live transcript JSONL into Ashley's context so she can respond to spoken input
- [ ] Wire diarization — distinguish the user's voice from others in the room
- [ ] Test the full pipeline: mic → VAD → Whisper → JSONL → agent turn
- [ ] Decide: push-to-talk shortcut vs always-on VAD with silence gating

---

## macOS Coupling — Platform Decoupling

Currently Ashley is fully coupled to macOS:

- `xcap` for screen capture — macOS only
- `enigo` for mouse/keyboard control — has Linux/Windows support but untested
- Apple Shortcuts (`run_shortcut`) — macOS only, no equivalent on other platforms
- `notify-rust` for system notifications — works on Linux/Windows but untested
- PinchTab for browser automation — macOS Chrome daemon
- CLIP model paths assume Unix home directory layout
- Screen Recording and Accessibility permissions are macOS TCC concepts

**Should be decoupled so Ashley works on Linux and Windows.**

High-level approach:
- Abstract platform-specific operations behind traits (`ScreenCapture`, `NotificationSender`, `ShortcutRunner`, `BrowserDriver`)
- Provide macOS implementations as the default, stub/no-op or alternative implementations for other platforms
- Gate macOS-specific features behind `#[cfg(target_os = "macos")]`
- Replace `xcap` with a cross-platform capture crate or abstract it behind a trait
- Replace `run_shortcut` with a generic `run_script` or `run_command` tool on non-macOS

This is non-trivial but should be planned before the codebase gets much larger — the surface area grows with every new tool.

---

## Memory and Recall

- [ ] Memvid BGE embedding model download is ~90MB — make it async on first use with a progress indicator
- [ ] Episodic memory currently stores full turn text — large turns bloat the index. Add chunking.
- [ ] `search_chats` and `recall_full_history` overlap — consolidate or clarify the distinction
- [ ] Profile facts have no expiry — stale facts (e.g. old job title) can persist indefinitely. Add a `last_updated` timestamp and surface stale facts in the reflective report.
- [ ] `forget_fact` only deletes by key — no way to delete by content or fuzzy match

---

## Agent Loop

- [ ] The freeform escalation threshold (2 consecutive no-tool turns) is hardcoded — make it configurable
- [ ] `plan_and_run` plans are stored but never cleaned up — add a TTL or manual pruning
- [ ] No streaming output for tool-heavy turns — user sees nothing until all tools complete. Consider a progress indicator.
- [ ] `evaluate_own_response` is forced after `plan_and_run` but not after standalone tool use — extend enforcement or remove the asymmetry
- [ ] Tool usage is still RPC-driven — add a reactive listener on `tool_usage` so success/error-rate updates can feed the core learning engine.
- [ ] Tool repair loop — when a tool/error hash crosses a repeat-failure threshold, propose a repair or write/update a skill for that failure mode.
- [ ] Plan executor telemetry — record tool usage and error hashes for DAG executor steps, not only direct ReAct calls.

---

## Vision

- [ ] CLIP model download progress is silent — add a visible progress bar
- [ ] `start_screen_watch` runs indefinitely — no max-duration or auto-stop after idle
- [ ] Screenshots are stored in memvid but never pruned — add a retention policy

---

## Browser Automation

- [ ] PinchTab token management — currently hardcoded in `.env`, should be auto-provisioned
- [ ] `request_user_input` pauses the browser task but there's no explicit "resume" mechanism — the user has to re-invoke `browser_task` manually. Make this more seamless.
- [ ] No session persistence across restarts — if Ashley restarts while a browser task was paused, the context is lost
- [ ] Test login flows with 2FA, OTP, and CAPTCHA against real sites

---

## UI

- [ ] The REPL in `index.ts` is functional but bare. A proper TUI (streaming output, approval prompts, tool progress) would significantly improve usability.
- [ ] The `ui/` directory exists but is not yet integrated
- [ ] No web interface — browser-based access would make Ashley usable without a terminal

---

## Infrastructure

- [ ] No graceful shutdown — `SIGINT` kills the process immediately. Drain in-flight turns first.
- [ ] No health endpoint — no way to check if `ashley-core` is up without sending an IPC message
- [ ] Worker retry logic exists but there's no dead-letter queue for permanently failed jobs
- [ ] `.env` contains secrets — add a note to `.gitignore` and a check on startup that warns if `.env` is world-readable
