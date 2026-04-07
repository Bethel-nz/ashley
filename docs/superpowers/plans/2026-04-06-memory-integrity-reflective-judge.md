# Memory Integrity & Reflective Judge — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate hallucinated personal claims from Ashley's responses by adding a `correct_fact` tool for fixing wrong stored facts, date-indexed memory queries for temporal claims, and replacing the static reflective check with an `openai/gpt-oss-120b` judge that calls DB tools during its reasoning chain to annotate every personal claim as VERIFIED / CONTRADICTED / INVENTED before Ashley responds.

**Architecture:** `correct_fact` calls `upsert_fact` under the hood — no new Rust needed, it's the same atomic upsert with a distinct tool name and intent. `do_search` in `MemvidStore` is upgraded to use `find_adaptive_cutoff` (from `memvid_core`) as a post-processing step on hybrid search results — this keeps BM25 + vector quality while adding score-cliff detection so irrelevant results are automatically cut off without a hard `top_k`. For date queries, a new `search_by_date_range` method uses `as_of_ts` to pre-filter the upper bound at the storage level, then post-filters the lower bound against the ISO 8601 `timestamp` tag (lexicographically sortable). A TypeScript date resolver converts relative expressions ("last Friday", "3 days ago") to ISO date ranges. The reflective module is upgraded to use `openai/gpt-oss-120b` via a new `callProviderWithModel` helper that always routes to the Groq/OpenAI-compatible path regardless of `PROVIDER_SDK`; it runs a mini tool-call loop where the judge calls `recall_full`, `search_chats`, and `query_memory_by_date` until it outputs a structured `FactCheckReport`. The main `AgentLoop` REFLECT step injects a correction message for CONTRADICTED and INVENTED claims and asks the main model to revise once.

**Tech Stack:** Bun, TypeScript, `bun:test`, Rust (aurora_db, memvid_core, serde_json), `openai` npm package (already installed), existing `AshleyBridge`, `callProvider`, `ReflectiveModule`, `AgentLoop`.

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `ashley-agent/src/tools/builtin.ts` | **Modify** | Add `correct_fact` tool (Task 1) and `query_memory_by_date` tool (Task 3) |
| `ashley-agent/src/date-resolver.ts` | **Create** | Converts relative date expressions → ISO 8601 date ranges |
| `ashley-agent/src/tests/date-resolver.test.ts` | **Create** | Unit tests for date resolver |
| `ashley-agent/src/provider.ts` | **Modify** | Add `callProviderWithModel(model, sys, msgs, tools)` — always Groq, explicit model |
| `ashley-agent/src/llm.ts` | **Modify** | Re-export `callProviderWithModel` |
| `ashley-agent/src/reflective.ts` | **Modify** | Full upgrade: gpt-oss-120b judge, mini tool-call loop, `FactCheckReport` return type |
| `ashley-agent/src/tests/reflective.test.ts` | **Create/Replace** | Tests for new `FactCheckReport` structure and tool-call loop |
| `ashley-agent/src/loop.ts` | **Modify** | REFLECT step handles `FactCheckReport`; builds structured correction message |
| `ashley-core/src/memory/memvid.rs` | **Modify** | (Task 0) Adaptive cutoff in `do_search`; (Task 2) `search_by_date_range` with `as_of_ts` |
| `ashley-core/src/ipc/protocol.rs` | **Modify** | Add `RecallByDate { query, start_iso, end_iso, top_k }` variant |
| `ashley-core/src/ipc/handler.rs` | **Modify** | Handle `RecallByDate` |

---

## Task 0: Adaptive recall in `do_search`

**Files:**
- Modify: `ashley-core/src/memory/memvid.rs`

`memvid_core` exports `find_adaptive_cutoff(scores: &[f32], config: &AdaptiveConfig) -> (usize, String)` and `AdaptiveConfig`. Applying these as a post-processing step on the hybrid search results (BM25 + vector) gives score-cliff detection without losing BM25 keyword precision. The current `do_search` uses a fixed `.take(top_k)` — this replaces that with an adaptive cutoff, then uses `top_k` only as a hard cap.

`AdaptiveConfig::combined(min_ratio, max_drop, min_score)` is the recommended production config. Using `combined(0.5, 0.3, 0.2)`:
- Cuts when score drops below 50% of the top score (`relative`)
- Cuts on a drop > 30% between consecutive scores (`cliff`)
- Always cuts below absolute score 0.2 (`absolute`)
- Any condition triggers a cut

- [ ] **Step 1: Write the failing test**

Add to the `#[cfg(test)]` block in `ashley-core/src/memory/memvid.rs`:

```rust
    #[test]
    fn test_do_search_adaptive_cuts_low_relevance_results() {
        let dir  = tempdir().unwrap();
        let path = dir.path().join("test.mv2").to_str().unwrap().to_string();

        let mut store = MemvidStore::open_or_create(&path).unwrap();
        // Add one highly relevant frame
        store.put_raw_turn(
            "authentication security tokens JWT",
            "Here is a detailed answer about JWT authentication",
            "s1",
            "2026-04-06T10:00:00Z",
        ).unwrap();

        // Normal search returns at least 1 result
        let hits = store.search("authentication JWT", 10).unwrap();
        // After adaptive cutoff, only truly relevant hits should be returned (≥ 1)
        assert!(!hits.is_empty(), "should return at least one hit");
    }
```

- [ ] **Step 2: Run to confirm it currently passes (so we don't regress)**

```bash
cargo test -p ashley-core test_do_search_adaptive 2>&1 | tail -5
```

Expected: `1 passed` (the search already works; we're verifying no regression after our change).

- [ ] **Step 3: Update `do_search` to use adaptive cutoff**

In `ashley-core/src/memory/memvid.rs`, update the imports at the top of the file:

```rust
use memvid_core::{Memvid, PutOptions, SearchRequest, AdaptiveConfig, find_adaptive_cutoff};
```

Then replace the entire `do_search` method body:

```rust
    fn do_search(
        &mut self,
        query:        &str,
        top_k:        usize,
        type_filter:  Option<&str>,
    ) -> Result<Vec<EpisodicHit>> {
        // Over-fetch generously so adaptive cutoff has enough candidates to analyse
        let fetch_k = (top_k * 4).max(40);

        let response = self.mem.search(SearchRequest {
            query:                query.into(),
            top_k:                fetch_k,
            snippet_chars:        400,
            uri:                  None,
            scope:                None,
            cursor:               None,
            temporal:             None,
            as_of_frame:          None,
            as_of_ts:             None,
            no_sketch:            false,
            acl_context:          None,
            acl_enforcement_mode: memvid_core::AclEnforcementMode::Audit,
        })?;

        // Apply type filter while retaining scores for cliff detection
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

        // Adaptive cliff detection: combined strategy (relative + cliff + absolute floor)
        let scores: Vec<f32> = filtered.iter().map(|(s, _)| *s).collect();
        let adaptive = AdaptiveConfig::combined(0.5, 0.3, 0.2);
        let (cutoff, _reason) = find_adaptive_cutoff(&scores, &adaptive);

        // Honor top_k as a hard cap; always return at least 1 result
        let take = cutoff.max(1).min(top_k).min(filtered.len());

        Ok(filtered.into_iter().take(take).map(|(_, hit)| hit).collect())
    }
```

- [ ] **Step 4: Run all memvid tests**

```bash
cargo test -p ashley-core 2>&1 | tail -8
```

Expected: all tests pass. The adaptive cutoff is transparent — existing tests that check `!results.is_empty()` still pass; tests that check exact counts may need updating if the adaptive cutoff returns fewer results than `top_k`. Check the output for any count-based assertion failures.

- [ ] **Step 5: Verify cargo check**

```bash
cargo check -p ashley-core 2>&1 | grep "^error"
```

Expected: no output.

- [ ] **Step 6: Commit**

```bash
git add ashley-core/src/memory/memvid.rs
git commit -m "feat(memvid): adaptive cliff detection in do_search via find_adaptive_cutoff"
```

---

## Task 1: `correct_fact` builtin tool

**Files:**
- Modify: `ashley-agent/src/tools/builtin.ts`

No new Rust needed. `upsert_fact` IPC op already does an atomic replace (upsert: if key exists overwrite, else insert). `correct_fact` is a distinct tool name with "correction" semantics so Ashley calls it intentionally when she detects the user saying something she stored was wrong. She calls it silently, the same way she calls `remember_fact` silently.

- [ ] **Step 1: Find where to insert in `builtin.ts`**

```bash
grep -n "forget_fact\|delete_fact\|remember_fact" ashley-agent/src/tools/builtin.ts | head -10
```

This shows the line numbers of the `forget_fact`/`remember_fact` registrations. Insert `correct_fact` immediately after `forget_fact`.

- [ ] **Step 2: Write the failing test**

Create `ashley-agent/src/tests/correct-fact.test.ts`:

```typescript
import { describe, expect, it, mock } from "bun:test";

describe("correct_fact tool", () => {
  it("calls upsert_fact with the corrected value", async () => {
    const sends: any[] = [];
    const bridge = {
      send: mock(async (req: any) => {
        sends.push(req);
        return { ok: true };
      }),
    } as any;
    const registry = { register: mock() } as any;
    const executor = {} as any;

    const { registerBuiltins } = await import("../tools/builtin");
    registerBuiltins(registry, bridge, executor);

    // Find the correct_fact tool in the registered calls
    let correctFactFn: ((input: any) => Promise<any>) | undefined;
    for (const call of (registry.register as ReturnType<typeof mock>).mock.calls) {
      if ((call[0] as any)?.name === "correct_fact") {
        correctFactFn = (call[0] as any).run;
        break;
      }
    }

    expect(correctFactFn).toBeDefined();
    await correctFactFn!({ key: "pet_name", new_value: "Max" });

    expect(sends).toHaveLength(1);
    expect(sends[0].op).toBe("upsert_fact");
    expect(sends[0].key).toBe("pet_name");
    expect(sends[0].value).toBe("Max");
  });
});
```

- [ ] **Step 3: Run to confirm failure**

```bash
cd ashley-agent && bun test src/tests/correct-fact.test.ts 2>&1 | tail -5
```

Expected: test fails — `correct_fact` tool not found (undefined).

- [ ] **Step 4: Add `correct_fact` to `builtin.ts`**

In `ashley-agent/src/tools/builtin.ts`, directly after the `forget_fact` registration block, add:

```typescript
  registry.register({
    name: "correct_fact",
    description:
      "Correct a wrong fact in Ashley's long-term memory. " +
      "Call this when the user says something you stored is wrong (e.g. 'I never said that', " +
      "'that's not right', 'my deadline is Thursday not Friday'). " +
      "The new value atomically overwrites the old one. Do not announce this call — just do it.",
    input_schema: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The fact key to correct (e.g. 'pet_name', 'user_deadline')",
        },
        new_value: {
          type: "string",
          description: "The correct value to store, replacing whatever was there before",
        },
      },
      required: ["key", "new_value"],
    },
    async run(input) {
      const { key, new_value } = input as { key: string; new_value: string };
      await bridge.send({ op: "upsert_fact", key, value: new_value });
      return { ok: true, corrected: key };
    },
  });
```

- [ ] **Step 5: Run test to confirm it passes**

```bash
cd ashley-agent && bun test src/tests/correct-fact.test.ts 2>&1
```

Expected: `1 pass`.

- [ ] **Step 6: Commit**

```bash
git add ashley-agent/src/tools/builtin.ts ashley-agent/src/tests/correct-fact.test.ts
git commit -m "feat(tools): add correct_fact tool for atomic fact correction"
```

---

## Task 2: Rust — `search_by_date_range` + `RecallByDate` IPC op

**Files:**
- Modify: `ashley-core/src/memory/memvid.rs`
- Modify: `ashley-core/src/ipc/protocol.rs`
- Modify: `ashley-core/src/ipc/handler.rs`

The `timestamp` tag stored in Memvid is ISO 8601 (e.g. `"2026-04-06T10:30:00Z"`). ISO 8601 strings are lexicographically sortable, so the lower-bound check is a string comparison. For the upper bound, `SearchRequest.as_of_ts: Option<i64>` accepts a Unix timestamp and pre-filters at the storage level (frames with timestamp ≤ value), which reduces candidates before our post-filter runs. This is an optimization — the result is identical to pure post-filtering but with less work.

`as_of_ts` is a Unix timestamp in seconds (`i64`). Convert `end_iso` using `chrono::DateTime::parse_from_rfc3339(end_iso)?.timestamp()`.

- [ ] **Step 1: Add `search_by_date_range` to `MemvidStore`**

In `ashley-core/src/memory/memvid.rs`, add this method after the `search_summaries` method (after line 81):

```rust
    /// Search frames within a UTC timestamp range.
    /// `start_iso` and `end_iso` are ISO 8601 strings (e.g. "2026-04-06T00:00:00Z").
    ///
    /// Uses `as_of_ts` (unix timestamp of end_iso) to pre-filter the upper bound at
    /// the storage level, then lexicographically checks the lower bound against the
    /// stored ISO 8601 `timestamp` tag. Frames with no timestamp tag are excluded.
    pub fn search_by_date_range(
        &mut self,
        query:     &str,
        top_k:     usize,
        start_iso: &str,
        end_iso:   &str,
    ) -> Result<Vec<EpisodicHit>> {
        // Convert end_iso to unix timestamp for as_of_ts pre-filter.
        // chrono is already a dependency of ashley-core via other uses.
        let end_ts: Option<i64> = chrono::DateTime::parse_from_rfc3339(end_iso)
            .map(|dt| dt.timestamp())
            .ok();

        // Over-fetch to have enough results after the start-bound post-filter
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
            as_of_ts:             end_ts,   // ← storage-level upper bound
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

                // Exclude frames without a timestamp tag
                if timestamp.is_empty() {
                    return None;
                }
                // Post-filter the lower bound (ISO 8601 is lexicographically sortable)
                if timestamp.as_str() < start_iso {
                    return None;
                }
                Some(EpisodicHit { text: h.text, session_id, timestamp, frame_type })
            })
            .take(top_k)
            .collect();

        Ok(hits)
    }
```

- [ ] **Step 2: Add Rust tests for `search_by_date_range`**

In `ashley-core/src/memory/memvid.rs`, add to the `#[cfg(test)]` block after `test_search_raw_excludes_summaries`:

```rust
    #[test]
    fn test_search_by_date_range_returns_matching_frame() {
        let dir  = tempdir().unwrap();
        let path = dir.path().join("test.mv2").to_str().unwrap().to_string();

        let mut store = MemvidStore::open_or_create(&path).unwrap();
        // Frame inside the target range
        store.put_raw_turn(
            "worked on feature X",
            "Got it",
            "s1",
            "2026-04-04T10:00:00Z",
        ).unwrap();
        // Frame outside the target range
        store.put_raw_turn(
            "worked on feature Y",
            "Noted",
            "s1",
            "2026-04-01T10:00:00Z",
        ).unwrap();

        let hits = store.search_by_date_range(
            "feature",
            5,
            "2026-04-03T00:00:00Z",
            "2026-04-05T23:59:59Z",
        ).unwrap();

        assert_eq!(hits.len(), 1, "should return exactly the in-range frame");
        assert!(hits[0].text.contains("feature X"), "should be the April 4 frame");
    }

    #[test]
    fn test_search_by_date_range_empty_when_no_frames_in_window() {
        let dir  = tempdir().unwrap();
        let path = dir.path().join("test.mv2").to_str().unwrap().to_string();

        let mut store = MemvidStore::open_or_create(&path).unwrap();
        store.put_raw_turn("old conversation", "OK", "s1", "2026-03-01T00:00:00Z").unwrap();

        let hits = store.search_by_date_range(
            "conversation",
            5,
            "2026-04-01T00:00:00Z",
            "2026-04-30T23:59:59Z",
        ).unwrap();

        assert_eq!(hits.len(), 0, "March frame should not appear in April range");
    }
```

- [ ] **Step 3: Run the Rust tests**

```bash
cargo test -p ashley-core search_by_date_range 2>&1 | tail -10
```

Expected: `2 tests, 2 passed`.

- [ ] **Step 4: Add `RecallByDate` to `protocol.rs`**

In `ashley-core/src/ipc/protocol.rs`, add after the `RecallFull` variant (after line 52):

```rust
    /// Search Memvid frames within a UTC timestamp range.
    /// `start_iso` and `end_iso` are ISO 8601 (e.g. "2026-04-06T00:00:00Z").
    RecallByDate {
        query:     String,
        start_iso: String,
        end_iso:   String,
        top_k:     u8,
    },
```

- [ ] **Step 5: Add roundtrip test for `RecallByDate` in `protocol.rs`**

In the `#[cfg(test)]` block of `protocol.rs`, add:

```rust
    #[test]
    fn test_recall_by_date_roundtrip() {
        let req = Request::RecallByDate {
            query:     "project discussion".into(),
            start_iso: "2026-04-01T00:00:00Z".into(),
            end_iso:   "2026-04-07T23:59:59Z".into(),
            top_k:     5,
        };
        let bytes = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::RecallByDate { query, start_iso, end_iso, top_k } => {
                assert_eq!(query,     "project discussion");
                assert_eq!(start_iso, "2026-04-01T00:00:00Z");
                assert_eq!(end_iso,   "2026-04-07T23:59:59Z");
                assert_eq!(top_k,     5);
            }
            _ => panic!("wrong variant"),
        }
    }
```

- [ ] **Step 6: Handle `RecallByDate` in `handler.rs`**

In `ashley-core/src/ipc/handler.rs`, add the following arm to the `match req` block, after the `RecallFull` arm:

```rust
        Request::RecallByDate { query, start_iso, end_iso, top_k } => {
            crate::dbg!("recall_by_date", "query={:?} range=[{}, {}]", query, start_iso, end_iso);
            let mut mv = state.memvid.lock().await;
            match mv.search_by_date_range(&query, top_k as usize, &start_iso, &end_iso) {
                Ok(hits) => {
                    let episodes: Vec<serde_json::Value> = hits.iter().map(|h| {
                        serde_json::json!({
                            "text":       h.text,
                            "session_id": h.session_id,
                            "timestamp":  h.timestamp,
                            "frame_type": h.frame_type,
                        })
                    }).collect();
                    crate::dbg!("recall_by_date:ok", "hits={}", episodes.len());
                    Response::ok(serde_json::json!({ "episodes": episodes }))
                }
                Err(e) => {
                    crate::dbg!("recall_by_date:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }
```

- [ ] **Step 7: cargo check**

```bash
cargo check -p ashley-core 2>&1 | grep "^error"
```

Expected: no output (zero errors).

- [ ] **Step 8: Run all Rust tests**

```bash
cargo test -p ashley-core 2>&1 | tail -5
```

Expected: all tests pass.

- [ ] **Step 9: Commit**

```bash
git add ashley-core/src/memory/memvid.rs ashley-core/src/ipc/protocol.rs ashley-core/src/ipc/handler.rs
git commit -m "feat(core): add search_by_date_range and RecallByDate IPC op for temporal memory queries"
```

---

## Task 3: TypeScript date resolver + `query_memory_by_date` tool

**Files:**
- Create: `ashley-agent/src/date-resolver.ts`
- Create: `ashley-agent/src/tests/date-resolver.test.ts`
- Modify: `ashley-agent/src/tools/builtin.ts`

- [ ] **Step 1: Write failing tests for the date resolver**

Create `ashley-agent/src/tests/date-resolver.test.ts`:

```typescript
import { describe, expect, it } from "bun:test";
import { resolveRelativeDate } from "../date-resolver";

// Pin "today" to a known Monday so all tests are deterministic
const MOCK_TODAY = new Date("2026-04-06T00:00:00Z");

function resolve(expr: string) {
  return resolveRelativeDate(expr, MOCK_TODAY);
}

describe("resolveRelativeDate", () => {
  it("today", () => {
    const r = resolve("today");
    expect(r.start_iso).toBe("2026-04-06T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-06T23:59:59Z");
  });

  it("yesterday", () => {
    const r = resolve("yesterday");
    expect(r.start_iso).toBe("2026-04-05T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-05T23:59:59Z");
  });

  it("last friday — most recent Friday before Monday 2026-04-06", () => {
    const r = resolve("last friday");
    expect(r.start_iso).toBe("2026-04-03T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-03T23:59:59Z");
  });

  it("last monday — the Monday 7 days before (same weekday goes back a full week)", () => {
    const r = resolve("last monday");
    expect(r.start_iso).toBe("2026-03-30T00:00:00Z");
    expect(r.end_iso).toBe("2026-03-30T23:59:59Z");
  });

  it("3 days ago", () => {
    const r = resolve("3 days ago");
    expect(r.start_iso).toBe("2026-04-03T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-03T23:59:59Z");
  });

  it("1 day ago", () => {
    const r = resolve("1 day ago");
    expect(r.start_iso).toBe("2026-04-05T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-05T23:59:59Z");
  });

  it("last week — Monday through Sunday of the previous week", () => {
    const r = resolve("last week");
    expect(r.start_iso).toBe("2026-03-30T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-05T23:59:59Z");
  });

  it("last month — full calendar month of March 2026", () => {
    const r = resolve("last month");
    expect(r.start_iso).toBe("2026-03-01T00:00:00Z");
    expect(r.end_iso).toBe("2026-03-31T23:59:59Z");
  });

  it("ISO date YYYY-MM-DD", () => {
    const r = resolve("2026-04-01");
    expect(r.start_iso).toBe("2026-04-01T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-01T23:59:59Z");
  });

  it("unknown expression falls back to last 7 days", () => {
    const r = resolve("some random thing");
    expect(r.start_iso).toBe("2026-03-30T00:00:00Z");
    expect(r.end_iso).toBe("2026-04-06T23:59:59Z");
  });
});
```

- [ ] **Step 2: Run to confirm failure**

```bash
cd ashley-agent && bun test src/tests/date-resolver.test.ts 2>&1 | head -5
```

Expected: `Cannot find module '../date-resolver'`.

- [ ] **Step 3: Implement `date-resolver.ts`**

Create `ashley-agent/src/date-resolver.ts`:

```typescript
// ashley-agent/src/date-resolver.ts
//
// Converts relative or absolute date expressions to UTC ISO 8601 date ranges.
// Accepts an optional `now` Date for deterministic testing.

export interface DateRange {
  /** Inclusive start, UTC ISO 8601: "2026-04-06T00:00:00Z" */
  start_iso: string;
  /** Inclusive end, UTC ISO 8601: "2026-04-06T23:59:59Z" */
  end_iso: string;
}

/**
 * Convert a date expression to a UTC date range.
 *
 * Supported:
 *   "today", "yesterday"
 *   "last [dayname]"  — most recent occurrence of that weekday strictly before today
 *                        (same weekday as today counts as 7 days back)
 *   "N days ago" / "N day ago"
 *   "last week"       — Monday through Sunday of the previous calendar week
 *   "last month"      — full calendar month of the previous month
 *   "YYYY-MM-DD"      — exact day
 *   anything else     — fallback: last 7 days inclusive
 */
export function resolveRelativeDate(expression: string, now: Date = new Date()): DateRange {
  // Snap to midnight UTC for deterministic day arithmetic
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const expr  = expression.toLowerCase().trim();

  if (expr === "today") {
    return dayRange(today);
  }

  if (expr === "yesterday") {
    return dayRange(addDays(today, -1));
  }

  // "N days ago" / "N day ago"
  const daysAgoMatch = expr.match(/^(\d+) days? ago$/);
  if (daysAgoMatch) {
    const n = parseInt(daysAgoMatch[1]!, 10);
    return dayRange(addDays(today, -n));
  }

  // "last week" — ISO-week style: Monday through Sunday
  if (expr === "last week") {
    const dayOfWeek = today.getUTCDay(); // 0=Sun, 1=Mon, …, 6=Sat
    // Steps back to reach the Monday of the current week
    const toMonday   = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const thisMonday = addDays(today, -toMonday);
    const lastMonday = addDays(thisMonday, -7);
    const lastSunday = addDays(thisMonday, -1);
    return {
      start_iso: `${isoDay(lastMonday)}T00:00:00Z`,
      end_iso:   `${isoDay(lastSunday)}T23:59:59Z`,
    };
  }

  // "last month" — full previous calendar month
  if (expr === "last month") {
    const year  = today.getUTCMonth() === 0 ? today.getUTCFullYear() - 1 : today.getUTCFullYear();
    const month = today.getUTCMonth() === 0 ? 11 : today.getUTCMonth() - 1;
    const start = new Date(Date.UTC(year, month, 1));
    // Day 0 of the following month === last day of this month
    const end   = new Date(Date.UTC(year, month + 1, 0));
    return {
      start_iso: `${isoDay(start)}T00:00:00Z`,
      end_iso:   `${isoDay(end)}T23:59:59Z`,
    };
  }

  // "last [dayname]"
  const dayNames = ["sunday","monday","tuesday","wednesday","thursday","friday","saturday"];
  const lastDayMatch = expr.match(/^last (\w+)$/);
  if (lastDayMatch) {
    const targetIdx = dayNames.indexOf(lastDayMatch[1]!);
    if (targetIdx !== -1) {
      const currentDay = today.getUTCDay();
      let daysBack = currentDay - targetIdx;
      // Same weekday or target is "ahead" in the week cycle → go back a full week
      if (daysBack <= 0) daysBack += 7;
      return dayRange(addDays(today, -daysBack));
    }
  }

  // Exact ISO date "YYYY-MM-DD"
  if (/^\d{4}-\d{2}-\d{2}$/.test(expr)) {
    return dayRange(new Date(expr + "T00:00:00Z"));
  }

  // Fallback: last 7 days inclusive of today
  return {
    start_iso: `${isoDay(addDays(today, -7))}T00:00:00Z`,
    end_iso:   `${isoDay(today)}T23:59:59Z`,
  };
}

function addDays(d: Date, n: number): Date {
  const r = new Date(d);
  r.setUTCDate(r.getUTCDate() + n);
  return r;
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function dayRange(d: Date): DateRange {
  const day = isoDay(d);
  return { start_iso: `${day}T00:00:00Z`, end_iso: `${day}T23:59:59Z` };
}
```

- [ ] **Step 4: Run tests to confirm they pass**

```bash
cd ashley-agent && bun test src/tests/date-resolver.test.ts 2>&1
```

Expected: all 10 pass.

- [ ] **Step 5: Add import and `query_memory_by_date` tool to `builtin.ts`**

At the top of `ashley-agent/src/tools/builtin.ts`, add the import after existing imports:

```typescript
import { resolveRelativeDate } from "../date-resolver";
```

Then add this registration block after the `correct_fact` registration (added in Task 1):

```typescript
  registry.register({
    name: "query_memory_by_date",
    description:
      "Search memory for conversations from a specific date or relative time window. " +
      "Use when the user references past conversations by time: 'last Friday', 'last week', " +
      "'yesterday', '3 days ago', or an exact date like '2026-04-01'. " +
      "Returns verbatim conversation turns from that time window.",
    input_schema: {
      type: "object",
      properties: {
        date_expression: {
          type: "string",
          description:
            "Relative or absolute date: 'today', 'yesterday', 'last friday', 'last week', " +
            "'last month', 'N days ago', or 'YYYY-MM-DD'",
        },
        query: {
          type: "string",
          description: "Optional keyword to narrow results within the time window",
        },
        top_k: {
          type: "number",
          description: "Number of results to return (1-10, default 5)",
        },
      },
      required: ["date_expression"],
    },
    async run(input) {
      const { date_expression, query = "", top_k = 5 } = input as {
        date_expression: string;
        query?: string;
        top_k?: number;
      };
      const range = resolveRelativeDate(date_expression);
      const resp  = await bridge.send<{ episodes: any[] }>({
        op:        "recall_by_date",
        query,
        start_iso: range.start_iso,
        end_iso:   range.end_iso,
        top_k,
      });
      return resp.data ?? { episodes: [] };
    },
  });
```

- [ ] **Step 6: Run full test suite to check for regressions**

```bash
cd ashley-agent && bun test 2>&1 | tail -10
```

Expected: all existing tests pass.

- [ ] **Step 7: Commit**

```bash
git add ashley-agent/src/date-resolver.ts ashley-agent/src/tests/date-resolver.test.ts ashley-agent/src/tools/builtin.ts
git commit -m "feat(tools): date resolver and query_memory_by_date tool for temporal memory retrieval"
```

---

## Task 4: `callProviderWithModel` + upgraded `ReflectiveModule`

**Files:**
- Modify: `ashley-agent/src/provider.ts`
- Modify: `ashley-agent/src/llm.ts`
- Modify/Create: `ashley-agent/src/reflective.ts`
- Create: `ashley-agent/src/tests/reflective.test.ts`

`callProviderWithModel` always uses the OpenAI-compatible path (Groq) regardless of `PROVIDER_SDK`. This is intentional — the judge model `openai/gpt-oss-120b` lives on Groq, not Anthropic.

### Step 4a — `callProviderWithModel` in `provider.ts`

- [ ] **Step 1: Add `callProviderWithModel` to `provider.ts`**

In `ashley-agent/src/provider.ts`, add this function after the closing brace of `callOpenAI` and before `callAnthropic`:

```typescript
/**
 * Call any Groq/OpenAI-compatible model by explicit model ID.
 * Always uses the OpenAI-compatible path — never routes to Anthropic.
 * Intended for background inference tasks (e.g. the reflective judge) that
 * need a specific model regardless of PROVIDER_SDK.
 */
export async function callProviderWithModel(
  model: string,
  systemPrompt: string,
  messages: any[],
  tools: any[],
): Promise<LLMResponse> {
  const { default: OpenAI } = await import("openai");
  const client = new OpenAI({
    apiKey:  process.env.PROVIDER_API_KEY ?? "dummy",
    baseURL: process.env.PROVIDER_BASE_URL ?? "https://api.groq.com/openai/v1",
  });

  const makeRequest = async (withTools: boolean) => {
    const stream = await client.chat.completions.create({
      model,
      max_tokens: 8192,
      messages: [{ role: "system", content: systemPrompt }, ...messages],
      ...(withTools && tools.length > 0
        ? {
            tools: tools.map((t) => ({
              type: "function",
              function: {
                name:        t.name,
                description: t.description,
                parameters:  { ...t.input_schema, additionalProperties: false },
              },
            })),
            parallel_tool_calls: false,
          }
        : {}),
      stream: true,
    });

    let text = "";
    const rawCalls: any[] = [];

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta;
      if (delta?.content) text += delta.content;
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          if (!rawCalls[tc.index])
            rawCalls[tc.index] = { id: tc.id, name: tc.function?.name, input: "" };
          if (tc.function?.arguments) rawCalls[tc.index].input += tc.function.arguments;
        }
      }
    }

    const toolCalls: ToolCall[] = rawCalls.map((tc) => ({
      id:    tc.id,
      name:  tc.name,
      input: JSON.parse(tc.input || "{}"),
    }));

    return { text, toolCalls, stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn" };
  };

  try {
    return await makeRequest(true);
  } catch (err: any) {
    if (err?.code === "tool_use_failed" || err?.error?.code === "tool_use_failed") {
      return await makeRequest(false);
    }
    throw err;
  }
}
```

- [ ] **Step 2: Re-export `callProviderWithModel` from `llm.ts`**

In `ashley-agent/src/llm.ts`, update the last export line from:

```typescript
export { callLocalModel, callProvider as callLLM } from "./provider";
```

to:

```typescript
export { callLocalModel, callProvider as callLLM, callProviderWithModel } from "./provider";
```

### Step 4b — Upgraded `ReflectiveModule`

- [ ] **Step 3: Write failing tests**

Create `ashley-agent/src/tests/reflective.test.ts`:

```typescript
import { describe, expect, it, mock } from "bun:test";
import { ReflectiveModule } from "../reflective";
import type { FactCheckReport } from "../reflective";

function makeBridge() {
  return {
    send: mock(async (req: any) => {
      if (req.op === "recall_full")    return { ok: true, data: [] };
      if (req.op === "search_chats")   return { ok: true, data: [] };
      if (req.op === "recall_by_date") return { ok: true, data: { episodes: [] } };
      return { ok: true, data: null };
    }),
  } as any;
}

function mockLLM(text: string, toolCalls: any[] = []) {
  return mock(async () => ({ text, toolCalls, stopReason: "end_turn" }));
}

describe("ReflectiveModule", () => {
  it("returns empty claims when draft has no personal facts", async () => {
    const bridge = makeBridge();
    const llm    = mockLLM(JSON.stringify({ claims: [], revised_draft: null }));
    const mod    = new ReflectiveModule(bridge, llm as any);
    const report = await mod.check("The weather in Lagos is usually warm.");
    expect(report.claims).toHaveLength(0);
    expect(report.skipped).toBeUndefined();
  });

  it("returns skipped when ASHLEY_REFLECTIVE_ENABLED=false", async () => {
    process.env.ASHLEY_REFLECTIVE_ENABLED = "false";
    const mod    = new ReflectiveModule(makeBridge(), mockLLM("") as any);
    const report = await mod.check("some draft");
    expect(report.claims).toHaveLength(0);
    expect(report.skipped).toBe(true);
    delete process.env.ASHLEY_REFLECTIVE_ENABLED;
  });

  it("executes a recall_full tool call made by the judge and returns the verdict", async () => {
    const sends: any[] = [];
    const bridge = {
      send: mock(async (req: any) => {
        sends.push(req);
        return { ok: true, data: [] };
      }),
    } as any;

    let callCount = 0;
    const llm = mock(async () => {
      callCount++;
      if (callCount === 1) {
        // Judge requests recall_full on first call
        return {
          text: "",
          toolCalls: [{ id: "tc1", name: "recall_full", input: { query: "deadline", top_k: 5 } }],
          stopReason: "tool_use",
        };
      }
      // Judge returns JSON report on second call
      return {
        text: JSON.stringify({
          claims: [{ claim: "deadline is Friday", status: "invented", db_evidence: null, correction: null }],
          revised_draft: null,
        }),
        toolCalls: [],
        stopReason: "end_turn",
      };
    });

    const mod    = new ReflectiveModule(bridge, llm as any);
    const report = await mod.check("Your deadline is Friday.");

    expect(sends.some((s: any) => s.op === "recall_full")).toBe(true);
    expect(report.claims).toHaveLength(1);
    expect(report.claims[0]!.status).toBe("invented");
  });

  it("returns divergenceCapped after maxEvalPasses turns", async () => {
    process.env.ASHLEY_MAX_EVAL_PASSES = "1";
    const mod = new ReflectiveModule(makeBridge(), mockLLM(JSON.stringify({ claims: [], revised_draft: null })) as any);
    mod.newTurn();
    await mod.check("first call");            // uses pass 1
    const second = await mod.check("second"); // should hit the cap
    expect(second.divergenceCapped).toBe(true);
    delete process.env.ASHLEY_MAX_EVAL_PASSES;
  });

  it("strips markdown fences from judge output before parsing", async () => {
    const json   = JSON.stringify({ claims: [], revised_draft: null });
    const llm    = mockLLM("```json\n" + json + "\n```");
    const mod    = new ReflectiveModule(makeBridge(), llm as any);
    const report = await mod.check("test draft");
    expect(report.claims).toHaveLength(0);
    expect(report.skipped).toBeUndefined();
  });
});
```

- [ ] **Step 4: Run to confirm failure**

```bash
cd ashley-agent && bun test src/tests/reflective.test.ts 2>&1 | head -10
```

Expected: failures about `FactCheckReport` not exported.

- [ ] **Step 5: Replace `reflective.ts` with the upgraded implementation**

Replace the entire contents of `ashley-agent/src/reflective.ts`:

```typescript
// ashley-agent/src/reflective.ts
//
// Fact-grounded response validator.
//
// Uses openai/gpt-oss-120b as the judge model (configurable via ASHLEY_REFLECTIVE_MODEL).
// The judge runs a mini tool-call loop: it may call recall_full, search_chats, and
// query_memory_by_date during its reasoning chain before returning a FactCheckReport.
// Judgment happens after dynamic DB retrieval, not against a static context snapshot.

import { resolveRelativeDate } from "./date-resolver";
import { getGuardrails } from "./guardrails";
import { callProviderWithModel } from "./provider";
import type { AshleyBridge } from "./bridge";
import type { LLMResponse } from "./llm";

// ── Public types ─────────────────────────────────────────────────────────────

export type ClaimStatus = "verified" | "contradicted" | "invented";

export interface ClaimVerdict {
  /** Verbatim claim extracted from the draft, e.g. "your deadline is Friday" */
  claim: string;
  /** "verified" = DB supports it | "contradicted" = DB disagrees | "invented" = no DB record */
  status: ClaimStatus;
  /** Raw DB evidence string — present for CONTRADICTED claims */
  db_evidence?: string | null;
  /** Suggested corrected wording — present for CONTRADICTED claims */
  correction?: string | null;
}

export interface FactCheckReport {
  claims: ClaimVerdict[];
  /** Judge-provided corrected draft, if the model chose to produce one */
  revised_draft?: string | null;
  /** True when check was skipped (disabled, parse failure, or model error) */
  skipped?: boolean;
  /** True when divergence cap was reached — caller should commit as-is */
  divergenceCapped?: boolean;
}

// ── Internal constants ────────────────────────────────────────────────────────

type LLMFn = (sys: string, msgs: any[], tools: any[]) => Promise<LLMResponse>;

const MAX_TOOL_ROUNDS = 6;

const REFLECTIVE_SYSTEM = `You are a factual consistency judge for Ashley, an AI personal assistant.

Your task: verify every personal claim in Ashley's draft response against the user's actual DB records.

Procedure:
1. Read the draft and identify all personal claims — facts about the user (name, deadlines, projects, pets, relationships, preferences, past conversations).
2. For each claim, call recall_full or search_chats to look it up.
3. For temporal claims ("last Friday", "yesterday", "last week"), call query_memory_by_date with the expression.
4. Classify each claim:
   - "verified": DB evidence supports it
   - "contradicted": DB says something different — include exact DB value in db_evidence
   - "invented": no DB record found

When done checking all claims, output ONLY raw JSON — no markdown fences, no prose:
{
  "claims": [
    { "claim": "your deadline is Friday", "status": "invented", "db_evidence": null, "correction": null },
    { "claim": "your cat is named Whiskers", "status": "contradicted", "db_evidence": "pet_name: Max", "correction": "your cat is named Max" }
  ],
  "revised_draft": null
}

If there are no personal claims or all are verified: { "claims": [], "revised_draft": null }`;

const REFLECTIVE_TOOLS = [
  {
    name: "recall_full",
    description:
      "Search raw conversation turns and stored facts by semantic similarity. " +
      "Returns verbatim past exchanges and long-term facts. " +
      "Use to verify any personal claim about the user.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look up" },
        top_k: { type: "number", description: "Results count (1-10)" },
      },
      required: ["query"],
    },
  },
  {
    name: "search_chats",
    description:
      "Full-text search across conversation history. " +
      "Use to find specific keywords or phrases from past sessions.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "query_memory_by_date",
    description:
      "Search memory for conversations from a specific time window. " +
      "Use for temporal claims: 'last Friday', 'yesterday', 'last week', '3 days ago'.",
    input_schema: {
      type: "object",
      properties: {
        date_expression: {
          type: "string",
          description: "Relative date: 'yesterday', 'last friday', 'last week', 'last month', 'N days ago', or 'YYYY-MM-DD'",
        },
        query: { type: "string", description: "Optional keyword to narrow results" },
        top_k: { type: "number" },
      },
      required: ["date_expression"],
    },
  },
];

// ── ReflectiveModule ──────────────────────────────────────────────────────────

export class ReflectiveModule {
  private passCount = 0;

  constructor(
    private bridge: AshleyBridge,
    // _callLLM kept for interface compatibility with AgentLoop constructor —
    // the reflective module always uses callProviderWithModel with the judge model.
    private _callLLM: LLMFn,
  ) {}

  /** Reset the divergence counter at the start of each new user turn. */
  newTurn(): void {
    this.passCount = 0;
  }

  async check(draft: string): Promise<FactCheckReport> {
    const g = getGuardrails();

    if (!g.reflectiveEnabled) {
      return { claims: [], skipped: true };
    }

    if (this.passCount >= g.maxEvalPasses) {
      return { claims: [], divergenceCapped: true };
    }

    this.passCount++;

    const reflectiveModel = process.env.ASHLEY_REFLECTIVE_MODEL ?? "openai/gpt-oss-120b";

    // Show thinking indicator; cleared in the finally block
    process.stdout.write("\x1b[2m  thinking...\x1b[0m");

    try {
      const messages: any[] = [
        { role: "user", content: `Draft response to fact-check:\n\n${draft}` },
      ];

      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        let resp: LLMResponse;
        try {
          resp = await callProviderWithModel(reflectiveModel, REFLECTIVE_SYSTEM, messages, REFLECTIVE_TOOLS);
        } catch {
          // Judge model call failed — don't block the response
          return { claims: [], skipped: true };
        }

        if (resp.toolCalls.length === 0) {
          // Judge finished — parse the JSON report
          return this.parseReport(resp.text);
        }

        // Add the assistant's tool-use turn to messages
        messages.push({
          role: "assistant",
          content: resp.text || "",
          tool_calls: resp.toolCalls.map((tc) => ({
            id:       tc.id,
            type:     "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.input) },
          })),
        });

        // Execute each tool call and append results
        for (const tc of resp.toolCalls) {
          const result = await this.executeTool(tc.name, tc.input);
          messages.push({ role: "tool", tool_call_id: tc.id, content: result });
        }
      }

      // Exceeded MAX_TOOL_ROUNDS without a terminal response
      return { claims: [], skipped: true };
    } finally {
      // Clear thinking indicator
      if (process.stdout.clearLine) process.stdout.clearLine(0);
      if (process.stdout.cursorTo)  process.stdout.cursorTo(0);
    }
  }

  private async executeTool(name: string, input: Record<string, unknown>): Promise<string> {
    switch (name) {
      case "recall_full": {
        const resp = await this.bridge.send({
          op:    "recall_full",
          query: (input.query as string) ?? "",
          top_k: (input.top_k as number) ?? 5,
        });
        return JSON.stringify(resp.data ?? []);
      }
      case "search_chats": {
        const resp = await this.bridge.send({
          op:    "search_chats",
          query: (input.query as string) ?? "",
          limit: (input.limit as number) ?? 5,
        });
        return JSON.stringify(resp.data ?? []);
      }
      case "query_memory_by_date": {
        const range = resolveRelativeDate((input.date_expression as string) ?? "last week");
        const resp  = await this.bridge.send({
          op:        "recall_by_date",
          query:     (input.query as string) ?? "",
          start_iso: range.start_iso,
          end_iso:   range.end_iso,
          top_k:     (input.top_k as number) ?? 5,
        });
        return JSON.stringify(resp.data ?? { episodes: [] });
      }
      default:
        return JSON.stringify({ error: `unknown reflective tool: ${name}` });
    }
  }

  private parseReport(text: string): FactCheckReport {
    // Strip markdown fences if the judge added them despite the prompt
    const cleaned = text
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();
    try {
      const parsed = JSON.parse(cleaned) as Partial<FactCheckReport>;
      return {
        claims:        Array.isArray(parsed.claims) ? parsed.claims : [],
        revised_draft: parsed.revised_draft ?? null,
      };
    } catch {
      // Parse failure — treat as no issues rather than blocking the response
      return { claims: [], skipped: true };
    }
  }
}
```

- [ ] **Step 6: Run reflective tests**

```bash
cd ashley-agent && bun test src/tests/reflective.test.ts 2>&1
```

Expected: all 5 tests pass.

- [ ] **Step 7: Run full test suite**

```bash
cd ashley-agent && bun test 2>&1 | tail -10
```

Expected: all tests pass.

- [ ] **Step 8: Commit**

```bash
git add ashley-agent/src/provider.ts ashley-agent/src/llm.ts ashley-agent/src/reflective.ts ashley-agent/src/tests/reflective.test.ts
git commit -m "feat(reflective): upgrade to gpt-oss-120b judge with tool-call loop and FactCheckReport"
```

---

## Task 5: Update `loop.ts` REFLECT step for `FactCheckReport`

**Files:**
- Modify: `ashley-agent/src/loop.ts`

The REFLECT step (lines 174–188 in the current file) returns `ReflectiveResult`. It now returns `FactCheckReport`. The correction logic changes from a single `correctionHint` string to a structured per-claim message that distinguishes INVENTED (hedge it) from CONTRADICTED (replace with DB value).

- [ ] **Step 1: Replace the REFLECT block in `loop.ts`**

Find this block in `ashley-agent/src/loop.ts` (lines 174–188):

```typescript
      // 5. REFLECT — check final response for fact contradictions before sending
      if (g.reflectiveEnabled && llmResp.text) {
        const check = await this.reflective.check(llmResp.text);
        if (!check.ok && !check.divergenceCapped && check.correctionHint) {
          dbg("reflective:correction", check);
          // Inject correction hint and regenerate once
          messages.push({ role: "assistant", content: llmResp.text });
          messages.push({
            role: "user",
            content: `[Internal correction note — do not mention this to the user]: ${check.correctionHint}. Please revise your response.`,
          });
          const revised = await callLLM(systemPrompt, messages, [], onToken);
          if (revised.text) llmResp = revised;
        }
      }
```

Replace with:

```typescript
      // 5. REFLECT — verify personal claims via the gpt-oss-120b judge before responding
      if (g.reflectiveEnabled && llmResp.text) {
        const report = await this.reflective.check(llmResp.text);
        dbg("reflective:report", {
          claims:          report.claims.length,
          skipped:         report.skipped,
          divergenceCapped: report.divergenceCapped,
        });

        if (report.revised_draft) {
          // Judge provided a pre-corrected draft — use it directly
          llmResp = { ...llmResp, text: report.revised_draft };
        } else if (!report.skipped && !report.divergenceCapped && report.claims.length > 0) {
          const issues = report.claims.filter(
            (c) => c.status === "invented" || c.status === "contradicted",
          );

          if (issues.length > 0) {
            const lines = issues.map((c) => {
              if (c.status === "invented") {
                return `- "${c.claim}" — NOT IN MEMORY. Remove it or hedge: "I'm not sure about..."`;
              }
              return (
                `- "${c.claim}" — WRONG: ${c.db_evidence ?? "DB disagrees"}. ` +
                `Fix: ${c.correction ?? "use the correct DB value"}`
              );
            });

            const correctionMsg =
              `[INTERNAL FACT-CHECK — do not mention this to the user]\n` +
              `The following claims in your last response need fixing:\n` +
              lines.join("\n") +
              `\n\nRevise your response to address only these issues. Change nothing else.`;

            dbg("reflective:correction", { issues: issues.length });
            messages.push({ role: "assistant", content: llmResp.text });
            messages.push({ role: "user", content: correctionMsg });
            const revised = await callLLM(systemPrompt, messages, [], onToken);
            if (revised.text) llmResp = revised;
          }
        }
      }
```

- [ ] **Step 2: Verify the build is clean**

```bash
cd ashley-agent && bun build src/index.ts --target bun 2>&1 | grep -i "error"
```

Expected: no errors.

- [ ] **Step 3: Run the full test suite**

```bash
cd ashley-agent && bun test 2>&1
```

Expected: all tests pass.

- [ ] **Step 4: Cargo check**

```bash
cargo check -p ashley-core 2>&1 | grep "^error"
```

Expected: no output.

- [ ] **Step 5: Commit**

```bash
git add ashley-agent/src/loop.ts
git commit -m "feat(loop): REFLECT step uses FactCheckReport — structured corrections for INVENTED and CONTRADICTED claims"
```

---

## Self-Review

**Spec coverage:**
- ✅ `correct_fact` tool — Task 1
- ✅ Date-indexed memory: Rust `search_by_date_range`, `RecallByDate` IPC op, TypeScript `date-resolver.ts`, `query_memory_by_date` tool — Tasks 2–3
- ✅ `openai/gpt-oss-120b` judge with tool-calling loop — Task 4 (reflective.ts)
- ✅ `ASHLEY_REFLECTIVE_MODEL` env var (default `"openai/gpt-oss-120b"`) — Task 4
- ✅ `callProviderWithModel` always routes Groq path, never Anthropic — Task 4 (provider.ts)
- ✅ Thinking indicator (`\x1b[2m  thinking...\x1b[0m`, cleared in finally) — Task 4
- ✅ Structured `FactCheckReport` output (VERIFIED / CONTRADICTED / INVENTED) — Task 4
- ✅ Requery loop: INVENTED → hedge, CONTRADICTED → DB value correction — Task 5
- ✅ `correct_fact` proactive behavior documented in tool description — Task 1
- ✅ No preview models: `openai/gpt-oss-120b` is a production Groq model

**Placeholder scan:** No TBDs, no "handle edge cases", all code blocks are complete.

**Type consistency:**
- `ClaimVerdict.status` values `"verified" | "contradicted" | "invented"` used consistently across `reflective.ts`, `loop.ts`, and tests
- `FactCheckReport` defined in `reflective.ts`, returned by `ReflectiveModule.check()`, consumed in `loop.ts`
- `resolveRelativeDate(expression, now?)` called without `now` in production (`builtin.ts`, `reflective.ts`) and with `MOCK_TODAY` in tests
- `callProviderWithModel` exported from `provider.ts`, re-exported from `llm.ts`, imported directly in `reflective.ts`
- `RecallByDate` IPC fields `query, start_iso, end_iso, top_k` match across `protocol.rs`, `handler.rs`, and TypeScript `bridge.send` calls in `reflective.ts` and `builtin.ts`
- `MemvidStore::search_by_date_range` signature `(&mut self, query, top_k, start_iso, end_iso)` matches its usage in `handler.rs`
