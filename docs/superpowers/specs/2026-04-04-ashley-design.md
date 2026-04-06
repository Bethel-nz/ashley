# Ashley Agent — Design Spec

**Date:** 2026-04-04
**Status:** Approved

---

## Overview

Ashley is a local-first, proactive personal assistant with a slightly sassy mentor personality. She runs entirely on the user's machine. Her defining trait is genuine memory — she recalls past conversations, learns user preferences over time, and grounds every response in stored context rather than LLM hallucination. The source of truth is always the database, never the model's weights.

---

## Architecture

Two processes communicate over a Unix socket using MessagePack with 4-byte length-prefixed framing:

```
Bun Process (agent.ts)
  — prompt assembly, LLM calls, tool dispatch, personality layer
  ↕ unix socket + msgpack (4-byte length prefix)
Rust Process (ashley-core)
  — Aurora DB (semantic memory)
  — Memvid (episodic memory, HNSW search)
  — Summary Worker (Aurora background job)
```

**Invariants:**
- Bun is stateless between turns. All truth lives in Rust.
- Ashley never trusts LLM memory. She always queries before responding.
- The Rust binary starts first. Bun waits for a `{ op: "ready" }` msgpack frame on the socket before sending any requests.
- On crash: Rust restarts and replays Aurora WAL + Memvid WAL automatically. No data loss.
- Personality lives in a static system prompt. Memory makes Ashley informed; the prompt makes her herself.

---

## Memory Model

Modelled on human memory consolidation:

| Human Memory | Ashley | Store |
|---|---|---|
| Working memory | Active context window | LLM tokens |
| Episodic memory | Past conversations, timestamped | Memvid (.mv2) |
| Semantic memory | Facts, tasks, preferences, tool history | Aurora DB |
| Consolidation (sleep) | Summary worker | Aurora background job |

**Memvid** stores immutable Smart Frames — one per summarized session chunk. Each frame contains summary text + a BGE-small HNSW embedding for semantic search. Retrieval is sub-5ms locally, fully offline.

**Aurora** stores structured records: raw conversation turns, tasks, user preferences, tool call history, and the summary checkpoint offset. Indexed lookups run at ~23µs at 1M documents.

Raw turns go to Aurora first. Memvid only receives summarized frames — never raw data.

---

## Memory Retrieval Flow

Runs synchronously at the start of every turn. Total latency target: under 10ms.

```
User message received
  ↓
Bun extracts intent keywords + timestamps
  ↓
Rust bridge: parallel query
  ├── Memvid semantic search → top-k episodic frames
  └── Aurora structured lookup → tasks, prefs, tool history
  ↓
Bun merges into memory_block (token budget: ~2000 tokens)
  ↓
Prompt: system_prompt + memory_block + last 5 turns + user_message
  ↓
LLM call
  ↓
Raw turn appended to Aurora (unsummarized)
```

The memory block has a hard token cap to ensure retrieval never blows out the context window regardless of which model is active.

---

## Summary Pipeline (Memory Consolidation)

An Aurora background worker runs every 5 minutes. It is the only writer to Memvid.

```
Aurora: unsummarized_chunks
  ↓ (worker fires, reads since last checkpoint)
Groq cheap model (e.g. llama-3.1-8b)
  receives: unsummarized turns + previous session summary
  returns: compact summary + extracted facts
  ↓
Memvid: append episodic frame
  • timestamp
  • summary text
  • BGE-small embedding
Aurora: promote extracted facts
  • preferences, tasks, decisions
Aurora: update summary_state checkpoint
  • { last_summarized_turn_id: "..." }
```

**Crash safety:** Both stores have embedded WAL. On restart the worker reads the checkpoint and reprocesses from the last committed offset. Worst case: a duplicate summary — deduplicated by checking if a Memvid frame with the same turn ID range already exists before writing.

---

## Bun Agent Loop

```
1. WAKE      → socket.send({ op: "recall", query, top_k: 8 })
2. BUILD     → system_prompt + memory_block + window + user_message
3. CALL LLM  → streaming response, extract tool_calls
4. DISPATCH  → execute tools, inject results, re-call if needed
             → approval_required tools pause and wait for user
5. RESPOND   → stream reply
6. COMMIT    → socket.send({ op: "append_turn", user, ashley, tools_used })
```

---

## IPC Protocol

- **Transport:** Unix domain socket
- **Framing:** 4-byte big-endian length prefix + MessagePack payload
- **Operations (Bun → Rust):**
  - `recall` — semantic + structured memory query
  - `append_turn` — store raw conversation turn
  - `upsert_fact` — write a structured fact directly
  - `query` — arbitrary Aurora AQL query
- **Response:** MessagePack object with `ok: bool`, `data: ...`, `error?: string`

---

## Model Selection

| Task | Model | Notes |
|---|---|---|
| Main responses | Claude Haiku 4.5 | Swap to Grok 4.1 (2M ctx) when viable |
| Summarization | Groq llama-3.1-8b or similar | Cheap, fast, async |
| Embeddings | BGE-small via Memvid `vec` feature | Local ONNX, free, offline |

Batch mode for Haiku 4.5 halves input cost ($1 → $0.50/MTok). Use for summarization if Groq adds latency concerns.

---

## Personality

Ashley's personality is defined entirely in `system_prompt.ts` — a static string. It never enters the database. Traits: proactive, slightly sassy, mentor-like, direct. Memory retrieval makes her contextually aware; the system prompt makes her consistent.

---

## Future: Swift Overlay

A macOS Swift overlay communicates with Bun via WebSocket. Bun gains a WebSocket server alongside the Rust socket client. The Swift layer handles TTS/STT and renders Ashley's responses as an always-on overlay. This is a separate sub-project, designed after the core agent is stable.

```
Swift Overlay (TTS/STT, macOS UI)
  ↕ WebSocket
Bun Agent Loop
  ↕ unix socket + msgpack
Rust (Aurora + Memvid + Summary Worker)
```

---

## Out of Scope (This Spec)

- Swift overlay implementation
- TTS/STT integration
- Multi-user or cloud deployment (Wayyyy out of scope)
- Web UI
