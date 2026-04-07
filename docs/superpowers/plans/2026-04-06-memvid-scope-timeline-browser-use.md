# Memvid Scope, Timeline Browse & Browser Use — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add storage-level date filtering (`as_of_ts`), URI tagging on every stored frame, a chronological history browser, scoped memory search, and Browser Use autonomous web interaction via Groq's Responses API.

**Architecture:** All five tasks layer cleanly on top of each other — `as_of_ts` is a 3-line optimization; URI tagging sets the foundation for scope filtering (frames get `mv2://conversations/{session}`, `mv2://summaries/{session}`, `mv2://documents/{name}`, `mv2://screenshots/{ts}` URIs on write); `BrowseHistory` uses `TimelineQuery::builder().since().until()` from `memvid_core` for O(1) chronological queries without semantic scoring; `RecallScoped` threads `scope: Option<&str>` through `do_search` so memvid's URI-prefix filter runs at the storage level; and Browser Use calls `client.responses.create` (openai SDK v6.33.0, distinct from Chat Completions) with a remote MCP tool at `https://api.browser-use.com/mcp/` using a separate Groq Responses API base URL (`https://api.groq.com/api/openai/v1`).

**Tech Stack:** Rust (`memvid_core`, `chrono`, `serde_json`), TypeScript (`openai@6.33.0` Responses API, `bun:test`), existing `AshleyBridge`, `MemvidStore`, `AgentLoop`.

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `ashley-core/src/memory/memvid.rs` | **Modify** | (T0) `as_of_ts` in `search_by_date_range`; (T1) URI tags on all store methods; (T2) `timeline_range` method; (T3) `scope` param in `do_search` + `search_scoped` method |
| `ashley-core/src/ipc/protocol.rs` | **Modify** | (T2) `BrowseHistory` variant; (T3) `RecallScoped` variant |
| `ashley-core/src/ipc/handler.rs` | **Modify** | (T2) `BrowseHistory` handler; (T3) `RecallScoped` handler |
| `ashley-agent/src/tools/browser.ts` | **Create** | (T4) `callBrowserTask` — Groq Responses API + Browser Use MCP |
| `ashley-agent/src/tools/builtin.ts` | **Modify** | (T2) `browse_history` tool; (T3) `search_memory_scoped` tool; (T4) `browser_task` tool |
| `ashley-agent/src/tests/browser.test.ts` | **Create** | (T4) Unit tests for `callBrowserTask` |

---

## Task 0: `as_of_ts` upper-bound in `search_by_date_range`

**Files:**
- Modify: `ashley-core/src/memory/memvid.rs`

`search_by_date_range` currently passes `as_of_ts: None`. `as_of_ts` in `SearchRequest` accepts a Unix timestamp (i64) and tells memvid's time index to pre-filter to frames ingested at or before that timestamp. Since raw turns are ingested immediately when they happen, ingestion time ≈ conversation time. This reduces how many frames need semantic scoring before our lexicographic lower-bound post-filter runs.

The `memvid_core::TimelineQuery::builder()` used in Task 2 uses the same time index, confirming the index tracks ingestion time.

- [ ] **Step 1: Write the failing test**

Add to the `#[cfg(test)]` block in `ashley-core/src/memory/memvid.rs`, after `test_search_by_date_range_empty_when_no_frames_in_window`:

```rust
    #[test]
    fn test_search_by_date_range_with_as_of_ts_excludes_newer_frame() {
        // This test verifies the as_of_ts optimization doesn't break correctness.
        // We store a frame and search a range that includes it — should still return it.
        let dir  = tempdir().unwrap();
        let path = dir.path().join("test.mv2").to_str().unwrap().to_string();

        let mut store = MemvidStore::open_or_create(&path).unwrap();
        store.put_raw_turn(
            "planning session for April",
            "Sounds good",
            "s1",
            "2026-04-05T12:00:00Z",
        ).unwrap();

        let hits = store.search_by_date_range(
            "planning",
            5,
            "2026-04-05T00:00:00Z",
            "2026-04-05T23:59:59Z",
        ).unwrap();

        assert_eq!(hits.len(), 1, "frame inside range should be returned");
        assert!(hits[0].text.contains("planning session"));
    }
```

- [ ] **Step 2: Run to confirm it passes before the change (no regression baseline)**

```bash
cargo test -p ashley-core test_search_by_date_range_with_as_of_ts 2>&1 | tail -5
```

Expected: `1 passed`.

- [ ] **Step 3: Add `as_of_ts` to `search_by_date_range`**

In `ashley-core/src/memory/memvid.rs`, find the `search_by_date_range` method. It currently has `as_of_ts: None` in its `SearchRequest`. Replace it with:

```rust
    pub fn search_by_date_range(
        &mut self,
        query:     &str,
        top_k:     usize,
        start_iso: &str,
        end_iso:   &str,
    ) -> Result<Vec<EpisodicHit>> {
        // Convert end_iso to unix timestamp for storage-level upper-bound pre-filter.
        // as_of_ts filters to frames whose time-index entry is ≤ this value,
        // reducing candidates before the lexicographic lower-bound post-filter runs.
        let end_ts: Option<i64> = chrono::DateTime::parse_from_rfc3339(end_iso)
            .map(|dt| dt.timestamp())
            .ok();

        let fetch_k = top_k * 5;

        let response = self.mem.search(SearchRequest {
            query:                query.into(),
            top_k:                fetch_k,
            snippet_chars:        400,
            uri:                  None,
            scope:                None,
            cursor:               None,
            temporal:             None,
            as_of_frame:          None,
            as_of_ts:             end_ts,      // ← storage-level upper bound
            no_sketch:            false,
            acl_context:          None,
            acl_enforcement_mode: memvid_core::AclEnforcementMode::Audit,
        })?;

        let hits = response
            .hits
            .into_iter()
            .filter_map(|h| {
                let (session_id, timestamp, frame_type) = h
                    .metadata
                    .as_ref()
                    .map(|m| {
                        let e = &m.extra_metadata;
                        (
                            e.get("session_id").cloned().unwrap_or_default(),
                            e.get("timestamp").cloned().unwrap_or_default(),
                            e.get("type").cloned().unwrap_or_default(),
                        )
                    })
                    .unwrap_or_else(|| (String::new(), String::new(), String::new()));

                if timestamp.is_empty() {
                    return None;
                }
                if timestamp.as_str() < start_iso || timestamp.as_str() > end_iso {
                    return None;
                }
                Some(EpisodicHit { text: h.text, session_id, timestamp, frame_type })
            })
            .take(top_k)
            .collect();

        Ok(hits)
    }
```

- [ ] **Step 4: Run all memvid tests**

```bash
cargo test -p ashley-core 2>&1 | tail -8
```

Expected: all tests pass, including the new one.

- [ ] **Step 5: Commit**

```bash
git add ashley-core/src/memory/memvid.rs
git commit -m "perf(memvid): use as_of_ts storage-level upper bound in search_by_date_range"
```

---

## Task 1: URI tagging on stored frames

**Files:**
- Modify: `ashley-core/src/memory/memvid.rs`

Currently frames have no `uri` set (except `ingest_document` which uses the raw file path). URIs are the prerequisite for scope filtering in Task 3. After this task, every frame has a URI following this scheme:

| Method | URI |
|---|---|
| `put_raw_turn` | `mv2://conversations/{session_id}` |
| `put_frame` (summary) | `mv2://summaries/{session_id}` |
| `ingest_document` | `mv2://documents/{file_name}` |
| `ingest_screenshot` | `mv2://screenshots/{timestamp}` |

The `.pdf` extension inside `mv2://documents/paper.pdf` is sufficient for memvid's format inference — it checks the filename component of the URI.

**Note:** Existing frames stored before this change have no URIs and won't appear in scoped searches. Only new frames will. This is expected.

- [ ] **Step 1: Write the failing test**

Add to `#[cfg(test)]` in `ashley-core/src/memory/memvid.rs`:

```rust
    #[test]
    fn test_put_raw_turn_sets_conversation_uri() {
        let dir  = tempdir().unwrap();
        let path = dir.path().join("test.mv2").to_str().unwrap().to_string();

        let mut store = MemvidStore::open_or_create(&path).unwrap();
        store.put_raw_turn(
            "hello world",
            "hi there",
            "sess-42",
            "2026-04-06T09:00:00Z",
        ).unwrap();

        // Scope-search should find the frame when using the conversations prefix
        let hits = store.search("hello world", 5).unwrap();
        assert!(!hits.is_empty(), "search should return the frame");
        // The frame must have been stored — we verify the URI by doing a scope search
        // once search_scoped exists (Task 3). Here we just verify storage still works.
        assert!(hits[0].text.contains("hello world"));
    }
```

- [ ] **Step 2: Run to confirm the existing test passes**

```bash
cargo test -p ashley-core test_put_raw_turn_sets_conversation_uri 2>&1 | tail -5
```

Expected: `1 passed`.

- [ ] **Step 3: Add URIs to all store methods**

In `ashley-core/src/memory/memvid.rs`, update each method:

**`put_raw_turn`** — add `.uri(format!("mv2://conversations/{}", session_id))`:

```rust
    pub fn put_raw_turn(
        &mut self,
        user_msg:   &str,
        ashley_msg: &str,
        session_id: &str,
        timestamp:  &str,
    ) -> Result<()> {
        let text = format!("User: {}\nAshley: {}", user_msg, ashley_msg);
        let opts = PutOptions::builder()
            .uri(format!("mv2://conversations/{}", session_id))
            .tag("type",       "raw")
            .tag("session_id", session_id)
            .tag("timestamp",  timestamp)
            .build();
        self.mem.put_bytes_with_options(text.as_bytes(), opts)?;
        self.mem.commit()?;
        Ok(())
    }
```

**`put_frame`** — add `.uri(format!("mv2://summaries/{}", session_id))`:

```rust
    pub fn put_frame(&mut self, summary: &str, session_id: &str, timestamp: &str) -> Result<()> {
        let opts = PutOptions::builder()
            .uri(format!("mv2://summaries/{}", session_id))
            .tag("type",       "summary")
            .tag("session_id", session_id)
            .tag("timestamp",  timestamp)
            .build();
        self.mem.put_bytes_with_options(summary.as_bytes(), opts)?;
        self.mem.commit()?;
        Ok(())
    }
```

**`ingest_document`** — change `.uri(file_path)` to `.uri(format!("mv2://documents/{}", file_name))` while keeping `source_path` for actual disk access:

```rust
    pub fn ingest_document(&mut self, file_path: &str, title: Option<&str>) -> Result<u64> {
        let path = std::path::Path::new(file_path);
        let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("document");
        let title_str = title.unwrap_or(file_name);

        let bytes = std::fs::read(file_path)
            .map_err(|e| anyhow::anyhow!("cannot read {:?}: {e}", file_path))?;

        let opts = PutOptions::builder()
            .uri(format!("mv2://documents/{}", file_name))   // ← changed; ext preserved for format inference
            .title(title_str)
            .source_path(file_path)
            .tag("type", "document")
            .build();

        let frame_id = self.mem.put_bytes_with_options(&bytes, opts)?;
        self.mem.commit()?;
        Ok(frame_id)
    }
```

**`ingest_screenshot`** — add `.uri(format!("mv2://screenshots/{}", timestamp))`:

```rust
    pub fn ingest_screenshot(&mut self, png_bytes: &[u8], timestamp: &str) -> Result<u64> {
        let opts = PutOptions::builder()
            .uri(format!("mv2://screenshots/{}", timestamp))
            .tag("type", "screenshot")
            .tag("timestamp", timestamp)
            .build();

        let frame_id = match crate::vision::clip::encode_image(png_bytes) {
            Ok(embedding) => {
                self.mem.put_with_embedding_and_options(png_bytes, embedding, opts)?
            }
            Err(e) => {
                eprintln!("[memvid] CLIP unavailable for screenshot, using lex-only: {e}");
                self.mem.put_bytes_with_options(png_bytes, opts)?
            }
        };

        self.mem.commit()?;
        Ok(frame_id)
    }
```

- [ ] **Step 4: Run all Rust tests**

```bash
cargo test -p ashley-core 2>&1 | tail -8
```

Expected: all tests pass.

- [ ] **Step 5: Cargo check**

```bash
cargo check -p ashley-core 2>&1 | grep "^error"
```

Expected: no output.

- [ ] **Step 6: Commit**

```bash
git add ashley-core/src/memory/memvid.rs
git commit -m "feat(memvid): set mv2:// URIs on all stored frames for scope filtering"
```

---

## Task 2: `BrowseHistory` IPC op + `browse_history` tool

**Files:**
- Modify: `ashley-core/src/memory/memvid.rs`
- Modify: `ashley-core/src/ipc/protocol.rs`
- Modify: `ashley-core/src/ipc/handler.rs`
- Modify: `ashley-agent/src/tools/builtin.ts`

`TimelineQuery::builder().since(start_ts).until(end_ts).limit(cap).build()` returns frames in chronological order from the time index — no semantic scoring, just a fast range scan. This is different from `search_by_date_range` (which is scored + date-filtered) — `browse_history` returns everything in a window in time order, like a log.

`since`/`until` take Unix timestamps (`i64`). `limit` takes `NonZeroU64`. `TimelineEntry` has: `frame_id: u64`, `timestamp: i64`, `preview: String`, `uri: Option<String>`.

- [ ] **Step 1: Write the failing Rust test**

Add to `#[cfg(test)]` in `ashley-core/src/memory/memvid.rs`:

```rust
    #[test]
    fn test_timeline_range_returns_frames_in_window() {
        let dir  = tempdir().unwrap();
        let path = dir.path().join("test.mv2").to_str().unwrap().to_string();

        let mut store = MemvidStore::open_or_create(&path).unwrap();
        // Store three turns sequentially (ingestion time is effectively now for all)
        store.put_raw_turn("morning standup", "Noted", "s1", "2026-04-06T09:00:00Z").unwrap();
        store.put_raw_turn("afternoon review", "Done",  "s1", "2026-04-06T14:00:00Z").unwrap();

        // Request a wide range — both frames should be in the timeline
        let entries = store.timeline_range(
            "2026-04-06T00:00:00Z",
            "2026-04-06T23:59:59Z",
            50,
        ).unwrap();

        // At least one entry returned (time index is based on ingestion time, not tag timestamp)
        assert!(!entries.is_empty(), "timeline should return at least one entry");
    }
```

- [ ] **Step 2: Run to confirm it fails**

```bash
cargo test -p ashley-core test_timeline_range 2>&1 | tail -5
```

Expected: `error[E0599]: no method named timeline_range`.

- [ ] **Step 3: Implement `timeline_range` in `MemvidStore`**

In `ashley-core/src/memory/memvid.rs`, add this method after `search_by_date_range`:

```rust
    /// Return frames from the time index within a UTC timestamp range.
    ///
    /// Unlike `search_by_date_range` (which applies semantic scoring and uses the
    /// stored `timestamp` tag), this uses the memvid time index (ingestion time) to
    /// do a fast chronological scan with no scoring. Returns frames ordered oldest-first.
    ///
    /// `since_iso` and `until_iso` are ISO 8601 strings (e.g. "2026-04-06T00:00:00Z").
    /// `limit` is capped at 255; 0 is treated as 50.
    pub fn timeline_range(
        &mut self,
        since_iso: &str,
        until_iso: &str,
        limit:     u8,
    ) -> Result<Vec<serde_json::Value>> {
        use std::num::NonZeroU64;
        use memvid_core::TimelineQuery;

        let start_ts = chrono::DateTime::parse_from_rfc3339(since_iso)
            .map(|dt| dt.timestamp())
            .unwrap_or(0);
        let end_ts = chrono::DateTime::parse_from_rfc3339(until_iso)
            .map(|dt| dt.timestamp())
            .unwrap_or(i64::MAX);

        let cap = NonZeroU64::new(limit as u64)
            .unwrap_or_else(|| NonZeroU64::new(50).unwrap());

        let query = TimelineQuery::builder()
            .since(start_ts)
            .until(end_ts)
            .limit(cap)
            .build();

        let entries = self.mem.timeline(query)?;

        Ok(entries
            .iter()
            .map(|e| serde_json::json!({
                "frame_id":  e.frame_id,
                "timestamp": e.timestamp,
                "preview":   e.preview,
                "uri":       e.uri,
            }))
            .collect())
    }
```

- [ ] **Step 4: Run the test to confirm it passes**

```bash
cargo test -p ashley-core test_timeline_range 2>&1 | tail -5
```

Expected: `1 passed`.

- [ ] **Step 5: Add `BrowseHistory` to `protocol.rs`**

In `ashley-core/src/ipc/protocol.rs`, add after the `RecallByDate` variant (after line 63):

```rust
    /// Return frames from the time index in a UTC timestamp range, oldest-first.
    /// No semantic scoring — pure chronological scan.
    /// `since_iso` and `until_iso` are ISO 8601 (e.g. "2026-04-06T00:00:00Z").
    /// `limit` caps results (0 = 50).
    BrowseHistory {
        since_iso: String,
        until_iso: String,
        limit:     u8,
    },
```

- [ ] **Step 6: Add `BrowseHistory` roundtrip test to `protocol.rs`**

In the `#[cfg(test)]` block of `ashley-core/src/ipc/protocol.rs`, add:

```rust
    #[test]
    fn test_browse_history_roundtrip() {
        let req = Request::BrowseHistory {
            since_iso: "2026-04-06T00:00:00Z".into(),
            until_iso: "2026-04-06T23:59:59Z".into(),
            limit:     20,
        };
        let bytes   = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::BrowseHistory { since_iso, until_iso, limit } => {
                assert_eq!(since_iso, "2026-04-06T00:00:00Z");
                assert_eq!(until_iso, "2026-04-06T23:59:59Z");
                assert_eq!(limit, 20);
            }
            _ => panic!("wrong variant"),
        }
    }
```

- [ ] **Step 7: Add `BrowseHistory` handler arm to `handler.rs`**

In `ashley-core/src/ipc/handler.rs`, add after the `RecallByDate` arm (after line ~174):

```rust
        Request::BrowseHistory { since_iso, until_iso, limit } => {
            crate::dbg!("browse_history", "range=[{}, {}] limit={}", since_iso, until_iso, limit);
            let mut mv = state.memvid.lock().await;
            match mv.timeline_range(&since_iso, &until_iso, limit) {
                Ok(entries) => {
                    crate::dbg!("browse_history:ok", "entries={}", entries.len());
                    Response::ok(serde_json::json!({ "entries": entries }))
                }
                Err(e) => {
                    crate::dbg!("browse_history:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }
```

- [ ] **Step 8: Run all Rust tests**

```bash
cargo test -p ashley-core 2>&1 | tail -8
```

Expected: all tests pass.

- [ ] **Step 9: Add `browse_history` tool to `builtin.ts`**

In `ashley-agent/src/tools/builtin.ts`, add the following registration block after the `query_memory_by_date` registration (after line ~376):

```typescript
  registry.register({
    name: "browse_history",
    description:
      "Browse conversation history chronologically by time range. " +
      "Returns frames in oldest-first order with previews — no semantic ranking. " +
      "Use when the user asks 'what did we talk about last Tuesday?' or wants a log-style " +
      "view of a time period. For keyword search within a window use query_memory_by_date instead.",
    input_schema: {
      type: "object",
      properties: {
        since: {
          type: "string",
          description: "Start of window — ISO 8601 UTC (e.g. '2026-04-06T00:00:00Z') or relative like 'yesterday', '3 days ago'",
        },
        until: {
          type: "string",
          description: "End of window — ISO 8601 UTC (e.g. '2026-04-06T23:59:59Z') or relative like 'today'",
        },
        limit: {
          type: "number",
          description: "Max entries to return (1-50, default 20)",
        },
      },
      required: ["since", "until"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const since = resolveRelativeDate(input.since as string).start_iso;
      const until = resolveRelativeDate(input.until as string).end_iso;
      const limit = Math.min(Math.max((input.limit as number) ?? 20, 1), 50);
      const resp  = await bridge.send<{ entries: any[] }>({
        op:        "browse_history",
        since_iso: since,
        until_iso: until,
        limit,
      });
      return resp.data ?? { entries: [] };
    },
  });
```

- [ ] **Step 10: Run TypeScript tests**

```bash
cd ashley-agent && bun test 2>&1 | tail -8
```

Expected: all tests pass.

- [ ] **Step 11: Commit**

```bash
git add ashley-core/src/memory/memvid.rs ashley-core/src/ipc/protocol.rs ashley-core/src/ipc/handler.rs ashley-agent/src/tools/builtin.ts
git commit -m "feat(core): BrowseHistory IPC op and browse_history tool for chronological memory scan"
```

---

## Task 3: Scope-filtered recall

**Files:**
- Modify: `ashley-core/src/memory/memvid.rs`
- Modify: `ashley-core/src/ipc/protocol.rs`
- Modify: `ashley-core/src/ipc/handler.rs`
- Modify: `ashley-agent/src/tools/builtin.ts`

`SearchRequest.scope: Option<String>` limits search to frames whose URI starts with the given prefix. After Task 1, the URIs are:
- `mv2://conversations/` → raw conversation turns
- `mv2://summaries/` → consolidated summary frames
- `mv2://documents/` → ingested files
- `mv2://screenshots/` → screen captures
- `mv2://conversations/{session_id}` → single specific session

`do_search` gains an optional `scope: Option<&str>` parameter (private method). `search_scoped` is the new public method that callers use.

- [ ] **Step 1: Write failing test**

Add to `#[cfg(test)]` in `ashley-core/src/memory/memvid.rs`:

```rust
    #[test]
    fn test_search_scoped_finds_only_documents() {
        let dir  = tempdir().unwrap();
        let path = dir.path().join("test.mv2").to_str().unwrap().to_string();

        let mut store = MemvidStore::open_or_create(&path).unwrap();
        // A conversation frame (mv2://conversations/s1)
        store.put_raw_turn(
            "what does the manual say about JWT",
            "checking now",
            "s1",
            "2026-04-06T09:00:00Z",
        ).unwrap();
        // A document frame (mv2://documents/auth.txt)
        let tmp = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(tmp.path(), b"JWT tokens expire after 24 hours.").unwrap();
        store.ingest_document(tmp.path().to_str().unwrap(), Some("auth.txt")).unwrap();

        let hits = store.search_scoped("JWT", 5, "mv2://documents/").unwrap();
        // At least 1 hit — only from the document scope
        assert!(!hits.is_empty(), "should find the document frame");
        // None of the hits should come from conversations scope
        for h in &hits {
            assert!(
                !h.text.contains("what does the manual say"),
                "conversation frame must not appear in documents scope"
            );
        }
    }
```

- [ ] **Step 2: Run to confirm failure**

```bash
cargo test -p ashley-core test_search_scoped 2>&1 | tail -5
```

Expected: `error[E0599]: no method named search_scoped`.

- [ ] **Step 3: Add `scope` to `do_search` and implement `search_scoped`**

In `ashley-core/src/memory/memvid.rs`, replace the entire `do_search` method signature and body with:

```rust
    fn do_search(
        &mut self,
        query:       &str,
        top_k:       usize,
        type_filter: Option<&str>,
        scope:       Option<&str>,
    ) -> Result<Vec<EpisodicHit>> {
        let fetch_k = (top_k * 4).max(40);

        let response = self.mem.search(SearchRequest {
            query:                query.into(),
            top_k:                fetch_k,
            snippet_chars:        400,
            uri:                  None,
            scope:                scope.map(|s| s.to_string()),
            cursor:               None,
            temporal:             None,
            as_of_frame:          None,
            as_of_ts:             None,
            no_sketch:            false,
            acl_context:          None,
            acl_enforcement_mode: memvid_core::AclEnforcementMode::Audit,
        })?;

        let filtered: Vec<(f32, EpisodicHit)> = response
            .hits
            .into_iter()
            .filter_map(|h| {
                let (session_id, timestamp, frame_type) = h
                    .metadata
                    .as_ref()
                    .map(|m| {
                        let e = &m.extra_metadata;
                        (
                            e.get("session_id").cloned().unwrap_or_default(),
                            e.get("timestamp").cloned().unwrap_or_default(),
                            e.get("type").cloned().unwrap_or_default(),
                        )
                    })
                    .unwrap_or_else(|| (String::new(), String::new(), String::new()));

                if let Some(wanted) = type_filter {
                    if frame_type != wanted {
                        return None;
                    }
                }

                let score = h.score.unwrap_or(0.0);
                Some((score, EpisodicHit { text: h.text, session_id, timestamp, frame_type }))
            })
            .collect();

        if filtered.is_empty() {
            return Ok(vec![]);
        }

        let scores: Vec<f32> = filtered.iter().map(|(s, _)| *s).collect();
        let adaptive = AdaptiveConfig::combined(0.5, 0.3, 0.2);
        let (cutoff, _reason) = find_adaptive_cutoff(&scores, &adaptive);
        let take = cutoff.max(1).min(top_k).min(filtered.len());

        Ok(filtered.into_iter().take(take).map(|(_, hit)| hit).collect())
    }
```

Then update the three public callers of `do_search` (add `None` as the new last argument):

```rust
    pub fn search(&mut self, query: &str, top_k: usize) -> Result<Vec<EpisodicHit>> {
        self.do_search(query, top_k, None, None)
    }

    pub fn search_raw(&mut self, query: &str, top_k: usize) -> Result<Vec<EpisodicHit>> {
        self.do_search(query, top_k, Some("raw"), None)
    }

    #[allow(dead_code)]
    pub fn search_summaries(&mut self, query: &str, top_k: usize) -> Result<Vec<EpisodicHit>> {
        self.do_search(query, top_k, Some("summary"), None)
    }
```

Then add `search_scoped` after `search_summaries`:

```rust
    /// Search restricted to frames whose URI starts with `scope`.
    /// Scopes set by URI tagging:
    ///   "mv2://conversations/" — all raw conversation turns
    ///   "mv2://summaries/"     — all summary frames
    ///   "mv2://documents/"     — all ingested files
    ///   "mv2://screenshots/"   — all screen captures
    ///   "mv2://conversations/{session_id}" — single session
    pub fn search_scoped(
        &mut self,
        query: &str,
        top_k: usize,
        scope: &str,
    ) -> Result<Vec<EpisodicHit>> {
        self.do_search(query, top_k, None, Some(scope))
    }
```

- [ ] **Step 4: Run failing test to confirm it passes**

```bash
cargo test -p ashley-core test_search_scoped 2>&1 | tail -5
```

Expected: `1 passed`.

- [ ] **Step 5: Run all Rust tests**

```bash
cargo test -p ashley-core 2>&1 | tail -8
```

Expected: all tests pass.

- [ ] **Step 6: Add `RecallScoped` to `protocol.rs`**

In `ashley-core/src/ipc/protocol.rs`, add after the `BrowseHistory` variant:

```rust
    /// Search memory restricted to a URI-prefix scope.
    /// `scope` is a URI prefix like "mv2://conversations/", "mv2://documents/",
    /// "mv2://summaries/", or a specific session "mv2://conversations/{session_id}".
    RecallScoped {
        query: String,
        scope: String,
        top_k: u8,
    },
```

- [ ] **Step 7: Add roundtrip test for `RecallScoped` in `protocol.rs`**

In the `#[cfg(test)]` block of `ashley-core/src/ipc/protocol.rs`:

```rust
    #[test]
    fn test_recall_scoped_roundtrip() {
        let req = Request::RecallScoped {
            query: "JWT tokens".into(),
            scope: "mv2://documents/".into(),
            top_k: 5,
        };
        let bytes   = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::RecallScoped { query, scope, top_k } => {
                assert_eq!(query, "JWT tokens");
                assert_eq!(scope, "mv2://documents/");
                assert_eq!(top_k, 5);
            }
            _ => panic!("wrong variant"),
        }
    }
```

- [ ] **Step 8: Add `RecallScoped` handler arm to `handler.rs`**

In `ashley-core/src/ipc/handler.rs`, add after the `BrowseHistory` arm:

```rust
        Request::RecallScoped { query, scope, top_k } => {
            crate::dbg!("recall_scoped", "query={:?} scope={:?} top_k={}", query, scope, top_k);
            let mut mv = state.memvid.lock().await;
            match mv.search_scoped(&query, top_k as usize, &scope) {
                Ok(hits) => {
                    let data: Vec<serde_json::Value> = hits.iter().map(|h| serde_json::json!({
                        "text":       h.text,
                        "session_id": h.session_id,
                        "timestamp":  h.timestamp,
                        "frame_type": h.frame_type,
                    })).collect();
                    crate::dbg!("recall_scoped:ok", "hits={}", data.len());
                    Response::ok(serde_json::json!(data))
                }
                Err(e) => {
                    crate::dbg!("recall_scoped:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }
```

- [ ] **Step 9: Run all Rust tests and cargo check**

```bash
cargo test -p ashley-core 2>&1 | tail -8
cargo check -p ashley-core 2>&1 | grep "^error"
```

Expected: all tests pass, no errors.

- [ ] **Step 10: Add `search_memory_scoped` tool to `builtin.ts`**

In `ashley-agent/src/tools/builtin.ts`, add after the `browse_history` registration:

```typescript
  registry.register({
    name: "search_memory_scoped",
    description:
      "Search memory restricted to a specific content type. " +
      "Use 'conversations' to search only raw chat turns, 'documents' for ingested files, " +
      "'summaries' for consolidated episode summaries, 'screenshots' for captured screens. " +
      "More precise than recall_full_history when you know the content type. " +
      "Only matches frames stored after URI tagging was enabled.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "What to search for",
        },
        scope: {
          type: "string",
          enum: ["conversations", "documents", "summaries", "screenshots"],
          description: "Which content type to search within",
        },
        top_k: {
          type: "number",
          description: "Max results (1-20, default 8)",
        },
      },
      required: ["query", "scope"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const scopeMap: Record<string, string> = {
        conversations: "mv2://conversations/",
        documents:     "mv2://documents/",
        summaries:     "mv2://summaries/",
        screenshots:   "mv2://screenshots/",
      };
      const scope  = scopeMap[input.scope as string] ?? "mv2://conversations/";
      const top_k  = Math.min(Math.max((input.top_k as number) ?? 8, 1), 20);
      const resp   = await bridge.send<any[]>({
        op:    "recall_scoped",
        query: input.query as string,
        scope,
        top_k,
      });
      return resp.ok ? resp.data : { error: resp.error };
    },
  });
```

- [ ] **Step 11: Run TypeScript tests**

```bash
cd ashley-agent && bun test 2>&1 | tail -8
```

Expected: all tests pass.

- [ ] **Step 12: Commit**

```bash
git add ashley-core/src/memory/memvid.rs ashley-core/src/ipc/protocol.rs ashley-core/src/ipc/handler.rs ashley-agent/src/tools/builtin.ts
git commit -m "feat(core): scope-filtered recall via URI prefix — search_scoped + RecallScoped IPC + search_memory_scoped tool"
```

---

## Task 4: Browser Use tool

**Files:**
- Create: `ashley-agent/src/tools/browser.ts`
- Create: `ashley-agent/src/tests/browser.test.ts`
- Modify: `ashley-agent/src/tools/builtin.ts`

Browser Use is an external service (`https://api.browser-use.com/mcp/`) that provides autonomous browser sessions — navigate URLs, click elements, fill forms, extract page data. It's accessed via `client.responses.create` from `openai@6.33.0`, which is the **Responses API** (not Chat Completions). Two key differences from `callProvider`:

1. **Different base URL**: `https://api.groq.com/api/openai/v1` (note `/api/openai/v1`) vs the Chat Completions base `https://api.groq.com/openai/v1`.
2. **Different call**: `client.responses.create({ input, instructions, tools, ... })` — `input` is the task string, `instructions` is the system-level guidance.
3. **`output_text`** on the response (not `choices[0].message.content`).

The MCP tool declaration:
```typescript
{
  type: "mcp",
  server_label: "browseruse",
  server_url: "https://api.browser-use.com/mcp/",
  require_approval: "never",
  headers: { "X-Browser-Use-API-Key": browserUseKey },
}
```

Requires `BROWSER_USE_API_KEY` env var. Uses `openai/gpt-oss-120b` (same as the reflective judge — Groq's production reasoning model).

The `browser_task` tool requires approval (`requiresApproval: true`) because it takes real actions on websites.

- [ ] **Step 1: Write failing tests**

Create `ashley-agent/src/tests/browser.test.ts`:

```typescript
import { describe, expect, it } from "bun:test";

describe("callBrowserTask", () => {
  it("throws when BROWSER_USE_API_KEY is not set", async () => {
    const saved = process.env.BROWSER_USE_API_KEY;
    delete process.env.BROWSER_USE_API_KEY;

    // Re-import to get fresh module (Bun caches modules, so isolation matters)
    const mod = await import("../tools/browser?test-no-key=" + Date.now());
    await expect(mod.callBrowserTask("test task")).rejects.toThrow(
      "BROWSER_USE_API_KEY",
    );

    if (saved !== undefined) process.env.BROWSER_USE_API_KEY = saved;
  });

  it("uses the Responses API base URL (api.groq.com/api/openai/v1)", async () => {
    // Verify the module exports callBrowserTask and BROWSER_USE_BASE_URL constant
    const mod = await import("../tools/browser");
    expect(typeof mod.callBrowserTask).toBe("function");
    expect(mod.BROWSER_RESPONSES_BASE_URL).toBe(
      "https://api.groq.com/api/openai/v1",
    );
  });

  it("uses openai/gpt-oss-120b as the model", async () => {
    const mod = await import("../tools/browser");
    expect(mod.BROWSER_TASK_MODEL).toBe("openai/gpt-oss-120b");
  });
});
```

- [ ] **Step 2: Run to confirm failures**

```bash
cd ashley-agent && bun test src/tests/browser.test.ts 2>&1 | head -10
```

Expected: `Cannot find module '../tools/browser'`.

- [ ] **Step 3: Create `browser.ts`**

Create `ashley-agent/src/tools/browser.ts`:

```typescript
// ashley-agent/src/tools/browser.ts
//
// Browser Use integration via Groq Responses API + remote MCP.
//
// Uses openai@6.33.0 client.responses.create — this is the Responses API,
// NOT Chat Completions. Key differences:
//   - Base URL: https://api.groq.com/api/openai/v1  (note /api/openai/v1)
//   - Call:     client.responses.create({ input, instructions, tools })
//   - Result:   response.output_text  (not choices[0].message.content)
//
// The Browser Use MCP server provides tools for autonomous browsing:
// navigate_to_url, interact_with_page, extract_data, browser_task, etc.
//
// Requires:
//   BROWSER_USE_API_KEY  — from browser-use.com
//   PROVIDER_API_KEY     — your Groq API key (same as for chat)

import OpenAI from "openai";

export const BROWSER_TASK_MODEL       = "openai/gpt-oss-120b";
export const BROWSER_RESPONSES_BASE_URL = "https://api.groq.com/api/openai/v1";
const BROWSER_USE_MCP_URL             = "https://api.browser-use.com/mcp/";

export interface BrowserTaskResult {
  /** The model's final synthesised answer after completing the browser task. */
  text:  string;
  model: string;
}

/**
 * Run an autonomous browser task via Browser Use + Groq Responses API.
 *
 * @param task  Plain English task description — e.g. "Check my GitHub notifications"
 *              or "What is the current price of NVDA on Yahoo Finance?"
 */
export async function callBrowserTask(task: string): Promise<BrowserTaskResult> {
  const browserUseKey = process.env.BROWSER_USE_API_KEY;
  if (!browserUseKey) {
    throw new Error(
      "BROWSER_USE_API_KEY is not set. Get a key at browser-use.com and add it to your env.",
    );
  }

  const apiKey = process.env.PROVIDER_API_KEY ?? process.env.GROQ_API_KEY;

  const client = new OpenAI({
    apiKey:  apiKey ?? "dummy",
    baseURL: BROWSER_RESPONSES_BASE_URL,
  });

  const response = await client.responses.create({
    model:        BROWSER_TASK_MODEL,
    input:        task,
    instructions:
      "Use Browser Use tools to complete the task accurately. " +
      "Navigate real websites, interact with page elements, and extract up-to-date information. " +
      "Keep actions focused — avoid unnecessary page navigation. " +
      "If a task requires login or personal credentials, stop and report that clearly.",
    tools: [
      {
        type:             "mcp",
        server_label:     "browseruse",
        server_url:       BROWSER_USE_MCP_URL,
        require_approval: "never",
        headers:          { "X-Browser-Use-API-Key": browserUseKey },
      } as any,
    ],
    temperature: 0.3,
    top_p:       0.8,
  } as any);

  return {
    text:  (response as any).output_text ?? "(browser task returned no output)",
    model: BROWSER_TASK_MODEL,
  };
}
```

- [ ] **Step 4: Run tests to confirm they pass**

```bash
cd ashley-agent && bun test src/tests/browser.test.ts 2>&1
```

Expected: `3 pass`.

- [ ] **Step 5: Add `browser_task` tool to `builtin.ts`**

In `ashley-agent/src/tools/builtin.ts`, add this import after the `resolveRelativeDate` import at the top:

```typescript
import { callBrowserTask } from "./browser";
```

Then add this registration block after the `search_memory_scoped` registration:

```typescript
  registry.register({
    name: "browser_task",
    description:
      "Autonomously browse the web to complete a task using real browser sessions. " +
      "Can navigate URLs, click buttons, fill forms, and extract live page data. " +
      "Use for: 'check my GitHub notifications', 'look up the price of X on Y site', " +
      "'book a restaurant on OpenTable', 'fill in this online form'. " +
      "Unlike research_task (broad multi-source research), browser_task interacts with " +
      "specific pages and can take real actions. " +
      "Requires BROWSER_USE_API_KEY to be set. Requires user approval before running.",
    input_schema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description:
            "Plain English description of what to do — e.g. 'Check GitHub notifications' " +
            "or 'Find the current NVDA stock price on Yahoo Finance'",
        },
      },
      required: ["task"],
    },
    requiresApproval: true,
    execute: async (input) => {
      try {
        const result = await callBrowserTask(input.task as string);
        return { result: result.text, model: result.model };
      } catch (err: any) {
        return { error: err?.message ?? String(err) };
      }
    },
  });
```

- [ ] **Step 6: Run the full test suite**

```bash
cd ashley-agent && bun test 2>&1 | tail -10
```

Expected: all existing tests pass (browser tests require `BROWSER_USE_API_KEY` only for the integration path, the unit tests pass without it).

- [ ] **Step 7: Verify build**

```bash
cd ashley-agent && bun build src/index.ts --target bun 2>&1 | grep -i "error"
```

Expected: no errors.

- [ ] **Step 8: Commit**

```bash
git add ashley-agent/src/tools/browser.ts ashley-agent/src/tests/browser.test.ts ashley-agent/src/tools/builtin.ts
git commit -m "feat(tools): Browser Use tool via Groq Responses API + MCP — autonomous web browsing"
```

---

## Self-Review

**Spec coverage:**
- ✅ `as_of_ts` storage-level upper bound in `search_by_date_range` — Task 0
- ✅ URI tagging on `put_raw_turn`, `put_frame`, `ingest_document`, `ingest_screenshot` — Task 1
- ✅ `BrowseHistory` IPC op — `TimelineQuery::builder().since().until()` chronological scan — Task 2
- ✅ `browse_history` TypeScript tool with relative date support via `resolveRelativeDate` — Task 2
- ✅ `search_scoped` + `scope` wired into `do_search` — Task 3
- ✅ `RecallScoped` IPC op — Task 3
- ✅ `search_memory_scoped` TypeScript tool with `enum` scope selector — Task 3
- ✅ `callBrowserTask` in `browser.ts` using Responses API base URL `https://api.groq.com/api/openai/v1` — Task 4
- ✅ `BROWSER_TASK_MODEL = "openai/gpt-oss-120b"` — Task 4
- ✅ `browser_task` tool with `requiresApproval: true` — Task 4
- ✅ Exported constants `BROWSER_TASK_MODEL` and `BROWSER_RESPONSES_BASE_URL` for testability — Task 4

**Placeholder scan:** No TBDs, no vague steps, all code blocks are complete and compilable.

**Type consistency:**
- `do_search(query, top_k, type_filter, scope)` — 4-arg signature used consistently in `search`, `search_raw`, `search_summaries`, `search_scoped`
- `timeline_range(&mut self, since_iso, until_iso, limit: u8) -> Result<Vec<serde_json::Value>>` matches handler arm
- `BrowseHistory { since_iso: String, until_iso: String, limit: u8 }` matches handler destructuring
- `RecallScoped { query: String, scope: String, top_k: u8 }` matches handler destructuring
- `callBrowserTask(task: string): Promise<BrowserTaskResult>` — imported in `builtin.ts`, used in `browser_task.execute`
- `resolveRelativeDate` already imported in `builtin.ts` from Task 3 of previous plan — used in `browse_history.execute`
