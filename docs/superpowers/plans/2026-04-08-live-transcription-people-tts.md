# Live Transcription, People Engine & TTS Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wire `minutes-core` into ashley-core for live audio transcription, add confidence to commitments, build a people/relationship table, expose IPC ops and agent tools for live listening sessions, ingest transcripts into Memvid, and add opt-in ElevenLabs TTS.

**Architecture:** `ashley-core` adds `minutes-core` as a path dep for `TranscriptLine` types and `AudioStream`. Live sessions spawn the `minutes live` / `minutes stop` CLI subprocess (prerequisite: `minutes` binary installed) and read the JSONL output. On stop, JSONL lines are bulk-ingested into Memvid. TTS is a new agent-layer module that buffers tokens to sentence boundaries before calling ElevenLabs, then plays audio using `Bun.spawn` with `afplay`.

**Tech Stack:** Rust (ashley-core), minutes-core path dep (`streaming` feature), TypeScript/Bun (ashley-agent), ElevenLabs Streaming TTS API, Aurora DB, Memvid, existing IPC (MessagePack + 4-byte framing).

**Prerequisite:** `minutes` CLI binary installed and on `$PATH`. Install: `cargo install --git https://github.com/silverstein/minutes minutes-cli` or `brew install silverstein/tap/minutes`.



## File Structure

### New files
| Path | Responsibility |
|||
| `ashley-core/src/listen.rs` | Live session lifecycle: spawn `minutes live`, track PID + JSONL path, cursor-based delta reads, stop |
| `ashley-core/src/memory/people.rs` | Aurora CRUD for people + commitment_people join table |
| `ashley-core/src/worker/transcript_ingest.rs` | Read a JSONL file from a finished session → chunk → `MemvidStore::put_raw_turn` |
| `ashley-agent/src/tts.ts` | ElevenLabs streaming TTS, sentence-boundary buffering, `speak()` export |

### Modified files
| Path | What changes |
|||
| `ashley-core/Cargo.toml` | Add `minutes-core` path dep |
| `ashley-core/src/main.rs` | `mod listen`, add `listen_state` to `AppState` |
| `ashley-core/src/memory/schema.rs` | Add `confidence` to `commitments`; add `people` + `commitment_people` collections |
| `ashley-core/src/memory/commitments.rs` | Add `confidence` field, thread through create/list |
| `ashley-core/src/memory/mod.rs` | `pub mod people` |
| `ashley-core/src/ipc/protocol.rs` | New variants: `StartListen`, `StopListen`, `ReadLiveDelta`, `IngestTranscript`, `UpsertPerson`, `ListPeople`, `LinkCommitmentToPerson` |
| `ashley-core/src/ipc/handler.rs` | Handle the new variants above |
| `ashley-agent/src/tools/builtin.ts` | Register: `start_listen`, `stop_listen`, `read_live_delta`, `ingest_transcript`, `upsert_person`, `list_people`, `link_commitment_to_person` |
| `ashley-agent/src/index.ts` | Wire TTS opt-in via `ASHLEY_TTS=1` env var |



## Task 1: Add minutes-core path dependency

**Files:**
- Modify: `ashley-core/Cargo.toml`

- [ ] **Step 1: Add the dep**

  In `ashley-core/Cargo.toml`, add under `[dependencies]`:

  ```toml
  minutes-core = { path = "../extras/minutes/crates/core", default-features = false, features = ["streaming"] }
  ```

  `default-features = false` skips the `whisper-rs` compile. `streaming` gives us `AudioStream` + the `TranscriptLine` / `SessionStatus` types needed for JSONL parsing.

- [ ] **Step 2: Verify it compiles**

  ```bash
  cd /Users/APPLE/dev/ashley
  cargo check -p ashley-core
  ```

  Expected: no errors. Cargo resolves minutes-core's workspace deps against `extras/minutes/Cargo.toml` automatically.

- [ ] **Step 3: Commit**

  ```bash
  git add ashley-core/Cargo.toml
  git commit -m "feat(deps): add minutes-core path dep (streaming feature)"
  ```



## Task 2: Commitment confidence levels

**Files:**
- Modify: `ashley-core/src/memory/schema.rs:26-32`
- Modify: `ashley-core/src/memory/commitments.rs`
- Modify: `ashley-core/src/ipc/protocol.rs:27-30`
- Modify: `ashley-core/src/ipc/handler.rs:125-137`
- Modify: `ashley-agent/src/tools/builtin.ts`

- [ ] **Step 1: Write the failing test**

  Add to `ashley-core/src/memory/commitments.rs` (before the closing brace of the file, inside a `#[cfg(test)]` block):

  ```rust
  #[cfg(test)]
  mod tests {
      use super::*;
      use aurora_db::Aurora;
      use tempfile::tempdir;

      #[tokio::test]
      async fn test_commitment_confidence() {
          let dir = tempdir().unwrap();
          let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
          let db = Aurora::open(&db_path).await.unwrap();
          crate::memory::schema::init_schema(&db).await.unwrap();

          let id = create_commitment(&db, "finish report", "promised boss", None, "high").await.unwrap();
          assert!(!id.is_empty());

          let items = list_commitments(&db, "pending").await.unwrap();
          assert_eq!(items.len(), 1);
          assert_eq!(items[0].confidence, "high");
      }
  }
  ```

- [ ] **Step 2: Run to confirm failure**

  ```bash
  cargo test -p ashley-core memory::commitments -- --nocapture
  ```

  Expected: compile error — `create_commitment` doesn't accept 5 args yet, `Commitment` has no `confidence` field.

- [ ] **Step 3: Update schema**

  In `ashley-core/src/memory/schema.rs`, inside the `commitments` collection definition, add `confidence` after `status`:

  ```
  define collection commitments if not exists {
      action:     String!
      logic:      String!
      deadline:   String
      status:     String! @indexed
      confidence: String! @indexed
      created_at: String!
  }
  ```

- [ ] **Step 4: Update Commitment struct and functions**

  Replace all of `ashley-core/src/memory/commitments.rs` with:

  ```rust
  use anyhow::Result;
  use aurora_db::Aurora;
  use serde::{Deserialize, Serialize};

  use super::aql_escape;

  #[derive(Serialize, Deserialize, Debug, Clone)]
  pub struct Commitment {
      pub id:         String,
      pub action:     String,
      pub logic:      String,
      pub deadline:   Option<String>,
      pub status:     String,     // "pending" | "completed" | "dismissed"
      pub confidence: String,     // "high" | "medium" | "low"
      pub created_at: String,
  }

  pub async fn create_commitment(
      db: &Aurora,
      action: &str,
      logic: &str,
      deadline: Option<&str>,
      confidence: &str,
  ) -> Result<String> {
      let created_at = chrono::Utc::now().to_rfc3339();
      let deadline_val = match deadline {
          Some(d) => format!(r#""{}""#, aql_escape(d)),
          None    => "null".to_string(),
      };

      let aql = format!(r#"
          mutation {{
              insertInto(collection: "commitments", data: {{
                  action:     "{}",
                  logic:      "{}",
                  deadline:   {},
                  status:     "pending",
                  confidence: "{}",
                  created_at: "{}"
              }}) {{ id }}
          }}
      "#,
          aql_escape(action),
          aql_escape(logic),
          deadline_val,
          aql_escape(confidence),
          aql_escape(&created_at),
      );

      let result = db.execute(aql).await?;
      if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = result {
          Ok(m.returned_documents
              .first()
              .and_then(|d| d.data.get("id"))
              .and_then(|v| v.as_str())
              .unwrap_or_default()
              .to_string())
      } else {
          Err(anyhow::anyhow!("Unexpected result from commitment insert"))
      }
  }

  pub async fn list_commitments(db: &Aurora, status: &str) -> Result<Vec<Commitment>> {
      let aql = format!(r#"
          query {{
              commitments(where: {{ status: {{ eq: "{}" }} }}) {{
                  _sid action logic deadline status confidence created_at
              }}
          }}
      "#, aql_escape(status));

      let result = db.execute(aql).await?;
      if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
          let items = q.documents.into_iter().filter_map(|doc| {
              Some(Commitment {
                  id:         doc._sid.clone(),
                  action:     doc.data.get("action")?.as_str()?.to_string(),
                  logic:      doc.data.get("logic")?.as_str()?.to_string(),
                  deadline:   doc.data.get("deadline").and_then(|v| v.as_str()).map(|s| s.to_string()),
                  status:     doc.data.get("status")?.as_str()?.to_string(),
                  confidence: doc.data.get("confidence")
                                  .and_then(|v| v.as_str())
                                  .unwrap_or("medium")
                                  .to_string(),
                  created_at: doc.data.get("created_at")?.as_str()?.to_string(),
              })
          }).collect();
          Ok(items)
      } else {
          Err(anyhow::anyhow!("Expected query result"))
      }
  }

  pub async fn update_commitment_status(db: &Aurora, id: &str, status: &str) -> Result<()> {
      let aql = format!(r#"
          mutation {{
              update(
                  collection: "commitments",
                  data: {{ status: "{}" }},
                  where: {{ _sid: {{ eq: "{}" }} }}
              ) {{ id }}
          }}
      "#, aql_escape(status), aql_escape(id));
      db.execute(aql).await?;
      Ok(())
  }

  #[cfg(test)]
  mod tests {
      use super::*;
      use aurora_db::Aurora;
      use tempfile::tempdir;

      #[tokio::test]
      async fn test_commitment_confidence() {
          let dir = tempdir().unwrap();
          let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
          crate::memory::schema::init_schema(&db).await.unwrap();

          let id = create_commitment(&db, "finish report", "promised boss", None, "high").await.unwrap();
          assert!(!id.is_empty());

          let items = list_commitments(&db, "pending").await.unwrap();
          assert_eq!(items.len(), 1);
          assert_eq!(items[0].confidence, "high");
      }
  }
  ```

- [ ] **Step 5: Update IPC protocol**

  In `ashley-core/src/ipc/protocol.rs`, change the `CreateCommitment` variant:

  ```rust
  CreateCommitment {
      action:     String,
      logic:      String,
      deadline:   Option<String>,
      confidence: Option<String>, // "high" | "medium" | "low" — defaults to "medium"
  },
  ```

- [ ] **Step 6: Update IPC handler**

  In `ashley-core/src/ipc/handler.rs`, find `Request::CreateCommitment { action, logic, deadline }` and replace the destructure + body:

  ```rust
  Request::CreateCommitment { action, logic, deadline, confidence } => {
      crate::dbg!("create_commitment", "action={:?} confidence={:?}", action, confidence);
      let conf = confidence.as_deref().unwrap_or("medium");
      match create_commitment(&state.db, &action, &logic, deadline.as_deref(), conf).await {
          Ok(id) => {
              crate::dbg!("create_commitment:ok", "id={id}");
              Response::ok(serde_json::json!({ "id": id }))
          }
          Err(e) => {
              crate::dbg!("create_commitment:err", "{e}");
              Response::err(e.to_string())
          }
      }
  }
  ```

- [ ] **Step 7: Update agent tool**

  In `ashley-agent/src/tools/builtin.ts`, find the `create_commitment` tool definition. In its `input_schema.properties`, add:

  ```typescript
  confidence: {
      type: "string",
      enum: ["high", "medium", "low"],
      description: "How certain Ashley is this is a real commitment. 'high' = explicit promise. 'medium' = implied. 'low' = casual mention.",
  },
  ```

  In the tool's `execute` function, add `confidence: input.confidence ?? "medium"` to the `bridge.send(...)` call.

- [ ] **Step 8: Run test**

  ```bash
  cargo test -p ashley-core memory::commitments -- --nocapture
  ```

  Expected: PASS.

- [ ] **Step 9: Full check**

  ```bash
  cargo check -p ashley-core
  ```

  Expected: no errors.

- [ ] **Step 10: Commit**

  ```bash
  git add ashley-core/src/memory/commitments.rs ashley-core/src/memory/schema.rs \
          ashley-core/src/ipc/protocol.rs ashley-core/src/ipc/handler.rs \
          ashley-agent/src/tools/builtin.ts
  git commit -m "feat(commitments): add confidence field (high/medium/low)"
  ```



## Task 3: People table + commitment-person links

**Files:**
- Modify: `ashley-core/src/memory/schema.rs`
- Create: `ashley-core/src/memory/people.rs`
- Modify: `ashley-core/src/memory/mod.rs`
- Modify: `ashley-core/src/ipc/protocol.rs`
- Modify: `ashley-core/src/ipc/handler.rs`
- Modify: `ashley-agent/src/tools/builtin.ts`

- [ ] **Step 1: Write the failing test**

  Create `ashley-core/src/memory/people.rs` with stub impls + tests:

  ```rust
  use anyhow::Result;
  use aurora_db::Aurora;
  use serde::{Deserialize, Serialize};

  #[derive(Serialize, Deserialize, Debug, Clone)]
  pub struct Person {
      pub id:         String,
      pub name:       String,
      pub notes:      Option<String>,
      pub created_at: String,
      pub updated_at: String,
  }

  pub async fn upsert_person(_db: &Aurora, _name: &str, _notes: Option<&str>) -> Result<String> {
      todo!()
  }

  pub async fn list_people(_db: &Aurora) -> Result<Vec<Person>> {
      todo!()
  }

  pub async fn link_commitment_to_person(_db: &Aurora, _commitment_id: &str, _person_name: &str) -> Result<()> {
      todo!()
  }

  #[cfg(test)]
  mod tests {
      use super::*;
      use aurora_db::Aurora;
      use tempfile::tempdir;

      #[tokio::test]
      async fn test_upsert_and_list_people() {
          let dir = tempdir().unwrap();
          let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
          crate::memory::schema::init_schema(&db).await.unwrap();

          let id = upsert_person(&db, "Alice", Some("team lead")).await.unwrap();
          assert!(!id.is_empty());

          // Second upsert should update, not duplicate
          upsert_person(&db, "Alice", Some("team lead + mentor")).await.unwrap();

          let people = list_people(&db).await.unwrap();
          assert_eq!(people.len(), 1);
          assert_eq!(people[0].name, "Alice");
          assert_eq!(people[0].notes.as_deref(), Some("team lead + mentor"));
      }

      #[tokio::test]
      async fn test_link_idempotent() {
          let dir = tempdir().unwrap();
          let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
          crate::memory::schema::init_schema(&db).await.unwrap();

          link_commitment_to_person(&db, "commit-1", "Bob").await.unwrap();
          // Second call with same pair must not error
          link_commitment_to_person(&db, "commit-1", "Bob").await.unwrap();
      }
  }
  ```

- [ ] **Step 2: Declare the module**

  In `ashley-core/src/memory/mod.rs`, add:

  ```rust
  pub mod people;
  ```

- [ ] **Step 3: Run to confirm failure**

  ```bash
  cargo test -p ashley-core memory::people -- --nocapture
  ```

  Expected: panics on `todo!()`.

- [ ] **Step 4: Update schema**

  In `ashley-core/src/memory/schema.rs`, inside the `schema { ... }` block (after `goals`), add:

  ```
              define collection people if not exists {
                  name:       String! @unique @indexed
                  notes:      String
                  created_at: String!
                  updated_at: String! @indexed
              }

              define collection commitment_people if not exists {
                  commitment_id: String! @indexed
                  person_name:   String! @indexed
              }
  ```

- [ ] **Step 5: Implement people.rs**

  Replace the todo stubs with real implementations. Pattern follows `commitments.rs` exactly:

  ```rust
  use anyhow::Result;
  use aurora_db::Aurora;
  use serde::{Deserialize, Serialize};

  use super::aql_escape;

  #[derive(Serialize, Deserialize, Debug, Clone)]
  pub struct Person {
      pub id:         String,
      pub name:       String,
      pub notes:      Option<String>,
      pub created_at: String,
      pub updated_at: String,
  }

  /// Insert or update a person by name (name is @unique — upsert pattern).
  pub async fn upsert_person(db: &Aurora, name: &str, notes: Option<&str>) -> Result<String> {
      let now = chrono::Utc::now().to_rfc3339();
      let notes_val = match notes {
          Some(n) => format!(r#""{}""#, aql_escape(n)),
          None    => "null".to_string(),
      };

      // Try update first; if nothing matched, fall through to insert
      let update_aql = format!(r#"
          mutation {{
              update(
                  collection: "people",
                  data: {{ notes: {}, updated_at: "{}" }},
                  where: {{ name: {{ eq: "{}" }} }}
              ) {{ id }}
          }}
      "#, notes_val, aql_escape(&now), aql_escape(name));

      if let Ok(aurora_db::parser::executor::ExecutionResult::Mutation(m)) = db.execute(update_aql).await {
          if let Some(id) = m.returned_documents.first().and_then(|d| d.data.get("id")).and_then(|v| v.as_str()) {
              return Ok(id.to_string());
          }
      }

      let insert_aql = format!(r#"
          mutation {{
              insertInto(collection: "people", data: {{
                  name:       "{}",
                  notes:      {},
                  created_at: "{}",
                  updated_at: "{}"
              }}) {{ id }}
          }}
      "#, aql_escape(name), notes_val, aql_escape(&now), aql_escape(&now));

      let result = db.execute(insert_aql).await?;
      if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = result {
          Ok(m.returned_documents
              .first()
              .and_then(|d| d.data.get("id"))
              .and_then(|v| v.as_str())
              .unwrap_or_default()
              .to_string())
      } else {
          Err(anyhow::anyhow!("Unexpected result from people insert"))
      }
  }

  pub async fn list_people(db: &Aurora) -> Result<Vec<Person>> {
      let aql = r#"
          query { people { _sid name notes created_at updated_at } }
      "#.to_string();

      let result = db.execute(aql).await?;
      if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
          let items = q.documents.into_iter().filter_map(|doc| {
              Some(Person {
                  id:         doc._sid.clone(),
                  name:       doc.data.get("name")?.as_str()?.to_string(),
                  notes:      doc.data.get("notes").and_then(|v| v.as_str()).map(|s| s.to_string()),
                  created_at: doc.data.get("created_at")?.as_str()?.to_string(),
                  updated_at: doc.data.get("updated_at")?.as_str()?.to_string(),
              })
          }).collect();
          Ok(items)
      } else {
          Err(anyhow::anyhow!("Expected query result"))
      }
  }

  /// Record that a commitment involves a specific person.
  /// Idempotent — re-linking the same pair is silently ignored.
  pub async fn link_commitment_to_person(db: &Aurora, commitment_id: &str, person_name: &str) -> Result<()> {
      // Guard for idempotency
      let check = format!(r#"
          query {{
              commitment_people(where: {{
                  commitment_id: {{ eq: "{}" }},
                  person_name:   {{ eq: "{}" }}
              }}) {{ _sid }}
          }}
      "#, aql_escape(commitment_id), aql_escape(person_name));

      if let Ok(aurora_db::parser::executor::ExecutionResult::Query(q)) = db.execute(check).await {
          if !q.documents.is_empty() { return Ok(()); }
      }

      let insert = format!(r#"
          mutation {{
              insertInto(collection: "commitment_people", data: {{
                  commitment_id: "{}",
                  person_name:   "{}"
              }}) {{ id }}
          }}
      "#, aql_escape(commitment_id), aql_escape(person_name));

      db.execute(insert).await?;
      Ok(())
  }

  #[cfg(test)]
  mod tests {
      use super::*;
      use aurora_db::Aurora;
      use tempfile::tempdir;

      #[tokio::test]
      async fn test_upsert_and_list_people() {
          let dir = tempdir().unwrap();
          let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
          crate::memory::schema::init_schema(&db).await.unwrap();

          let id = upsert_person(&db, "Alice", Some("team lead")).await.unwrap();
          assert!(!id.is_empty());
          upsert_person(&db, "Alice", Some("team lead + mentor")).await.unwrap();

          let people = list_people(&db).await.unwrap();
          assert_eq!(people.len(), 1);
          assert_eq!(people[0].name, "Alice");
          assert_eq!(people[0].notes.as_deref(), Some("team lead + mentor"));
      }

      #[tokio::test]
      async fn test_link_idempotent() {
          let dir = tempdir().unwrap();
          let db = Aurora::open(dir.path().join("test.db").to_str().unwrap()).await.unwrap();
          crate::memory::schema::init_schema(&db).await.unwrap();

          link_commitment_to_person(&db, "commit-1", "Bob").await.unwrap();
          link_commitment_to_person(&db, "commit-1", "Bob").await.unwrap();
      }
  }
  ```

- [ ] **Step 6: Run tests**

  ```bash
  cargo test -p ashley-core memory::people -- --nocapture
  ```

  Expected: PASS.

- [ ] **Step 7: Add IPC variants**

  In `ashley-core/src/ipc/protocol.rs`, add after `GetCoreProfile`:

  ```rust
  UpsertPerson {
      name:  String,
      notes: Option<String>,
  },
  ListPeople,
  LinkCommitmentToPerson {
      commitment_id: String,
      person_name:   String,
  },
  ```

- [ ] **Step 8: Add handler arms**

  In `ashley-core/src/ipc/handler.rs`:

  1. Add imports alongside the other memory imports at the top:
     ```rust
     use crate::memory::people::{upsert_person, list_people, link_commitment_to_person};
     ```

  2. Add match arms inside `handle`:
     ```rust
     Request::UpsertPerson { name, notes } => {
         crate::dbg!("upsert_person", "name={:?}", name);
         match upsert_person(&state.db, &name, notes.as_deref()).await {
             Ok(id) => Response::ok(serde_json::json!({ "id": id })),
             Err(e) => Response::err(e.to_string()),
         }
     }

     Request::ListPeople => {
         crate::dbg!("list_people", "");
         match list_people(&state.db).await {
             Ok(people) => Response::ok(serde_json::to_value(people).unwrap()),
             Err(e)     => Response::err(e.to_string()),
         }
     }

     Request::LinkCommitmentToPerson { commitment_id, person_name } => {
         crate::dbg!("link_commitment_to_person", "commit={:?} person={:?}", commitment_id, person_name);
         match link_commitment_to_person(&state.db, &commitment_id, &person_name).await {
             Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
             Err(e) => Response::err(e.to_string()),
         }
     }
     ```

- [ ] **Step 9: Register agent tools**

  In `ashley-agent/src/tools/builtin.ts`, add after the existing tools:

  ```typescript
  registry.register({
      name: "upsert_person",
      description: "Remember a person Ashley has heard about. Use whenever the user mentions someone by name.",
      input_schema: {
          type: "object",
          properties: {
              name:  { type: "string", description: "Full name or nickname" },
              notes: { type: "string", description: "Context: relationship, role, anything notable" },
          },
          required: ["name"],
      },
      requiresApproval: false,
      execute: async (input) => {
          const resp = await bridge.send({ op: "upsert_person", name: input.name, notes: input.notes ?? null });
          return resp.data ?? { error: resp.error };
      },
  });

  registry.register({
      name: "list_people",
      description: "List all people Ashley knows about.",
      input_schema: { type: "object", properties: {} },
      requiresApproval: false,
      execute: async () => {
          const resp = await bridge.send({ op: "list_people" });
          return resp.data ?? { error: resp.error };
      },
  });

  registry.register({
      name: "link_commitment_to_person",
      description: "Associate a commitment with a named person who is involved.",
      input_schema: {
          type: "object",
          properties: {
              commitment_id: { type: "string", description: "ID returned by create_commitment" },
              person_name:   { type: "string", description: "Person's name (must match upsert_person name)" },
          },
          required: ["commitment_id", "person_name"],
      },
      requiresApproval: false,
      execute: async (input) => {
          const resp = await bridge.send({ op: "link_commitment_to_person", commitment_id: input.commitment_id, person_name: input.person_name });
          return resp.data ?? { error: resp.error };
      },
  });
  ```

- [ ] **Step 10: Full compile check**

  ```bash
  cargo check -p ashley-core
  ```

  Expected: no errors.

- [ ] **Step 11: Commit**

  ```bash
  git add ashley-core/src/memory/schema.rs ashley-core/src/memory/people.rs \
          ashley-core/src/memory/mod.rs ashley-core/src/ipc/protocol.rs \
          ashley-core/src/ipc/handler.rs ashley-agent/src/tools/builtin.ts
  git commit -m "feat(people): people table + commitment-to-person linking"
  ```



## Task 4: Live transcription IPC ops

**Files:**
- Create: `ashley-core/src/listen.rs`
- Modify: `ashley-core/src/main.rs`
- Modify: `ashley-core/src/ipc/protocol.rs`
- Modify: `ashley-core/src/ipc/handler.rs`
- Modify: `ashley-agent/src/tools/builtin.ts`

`ListenState` tracks the child PID, JSONL path, and a line cursor for delta reads. All state lives in `AppState` behind a `Mutex`. The subprocess is the `minutes live` CLI binary.

- [ ] **Step 1: Write a test for delta reads**

  Create `ashley-core/src/listen.rs` with stub + test:

  ```rust
  pub struct ListenState {
      child:      Option<std::process::Child>,
      pub jsonl_path: Option<String>,
      cursor:     usize,
  }

  impl ListenState {
      pub fn new() -> Self { Self { child: None, jsonl_path: None, cursor: 0 } }
      pub fn start(&mut self, _data_dir: &str) -> anyhow::Result<String> { todo!() }
      pub fn stop(&mut self) -> anyhow::Result<()> { todo!() }
      pub fn read_delta(&mut self) -> anyhow::Result<Vec<serde_json::Value>> { todo!() }
  }

  #[cfg(test)]
  mod tests {
      use super::*;
      use std::io::Write;
      use tempfile::tempdir;

      #[test]
      fn test_read_delta_cursor() {
          let dir = tempdir().unwrap();
          let path = dir.path().join("live.jsonl");

          {
              let mut f = std::fs::File::create(&path).unwrap();
              writeln!(f, r#"{{"line":1,"text":"hello"}}"#).unwrap();
              writeln!(f, r#"{{"line":2,"text":"world"}}"#).unwrap();
          }

          let mut state = ListenState {
              child: None,
              jsonl_path: Some(path.to_str().unwrap().to_string()),
              cursor: 0,
          };

          let first = state.read_delta().unwrap();
          assert_eq!(first.len(), 2);

          // No new lines — delta must be empty
          let second = state.read_delta().unwrap();
          assert_eq!(second.len(), 0);

          // Append one more
          {
              let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
              writeln!(f, r#"{{"line":3,"text":"new"}}"#).unwrap();
          }

          let third = state.read_delta().unwrap();
          assert_eq!(third.len(), 1);
          assert_eq!(third[0]["text"], "new");
      }
  }
  ```

- [ ] **Step 2: Declare the module in main.rs**

  In `ashley-core/src/main.rs`, add `mod listen;` at the top alongside other `mod` declarations.

- [ ] **Step 3: Run to confirm failure**

  ```bash
  cargo test -p ashley-core listen -- --nocapture
  ```

  Expected: panics on `todo!()` (or compile error — both are expected at this stage).

- [ ] **Step 4: Implement listen.rs**

  Replace the stub with the full implementation:

  ```rust
  use std::io::{BufRead, BufReader};

  pub struct ListenState {
      child:      Option<std::process::Child>,
      pub jsonl_path: Option<String>,
      cursor:     usize,
  }

  impl ListenState {
      pub fn new() -> Self {
          Self { child: None, jsonl_path: None, cursor: 0 }
      }

      /// Spawn `minutes live --jsonl <path>` and return the JSONL path.
      /// Errors if `minutes` is not on PATH.
      pub fn start(&mut self, data_dir: &str) -> anyhow::Result<String> {
          if let Some(ref mut c) = self.child {
              c.kill().ok();
              c.wait().ok();
          }

          let ts        = chrono::Utc::now().timestamp();
          let live_dir  = format!("{}/live", data_dir);
          std::fs::create_dir_all(&live_dir)?;
          let jsonl_path = format!("{}/session-{}.jsonl", live_dir, ts);

          let child = std::process::Command::new("minutes")
              .args(["live", "--jsonl", &jsonl_path])
              .stdout(std::process::Stdio::null())
              .stderr(std::process::Stdio::null())
              .spawn()
              .map_err(|e| anyhow::anyhow!("Could not spawn `minutes live`: {e}. Is `minutes` on PATH?"))?;

          self.child      = Some(child);
          self.jsonl_path = Some(jsonl_path.clone());
          self.cursor     = 0;
          Ok(jsonl_path)
      }

      pub fn stop(&mut self) -> anyhow::Result<()> {
          if let Some(mut c) = self.child.take() {
              c.kill().ok();
              c.wait().ok();
          }
          Ok(())
      }

      /// Return JSONL lines added since the last call. Advances the cursor.
      pub fn read_delta(&mut self) -> anyhow::Result<Vec<serde_json::Value>> {
          let path = match &self.jsonl_path {
              Some(p) => p.clone(),
              None    => return Ok(vec![]),
          };

          let file = match std::fs::File::open(&path) {
              Ok(f)  => f,
              Err(_) => return Ok(vec![]), // file not written yet is fine
          };

          let new_lines: Vec<serde_json::Value> = BufReader::new(file)
              .lines()
              .skip(self.cursor)
              .filter_map(|l| l.ok())
              .filter(|l| !l.trim().is_empty())
              .filter_map(|l| serde_json::from_str(&l).ok())
              .collect();

          self.cursor += new_lines.len();
          Ok(new_lines)
      }
  }

  #[cfg(test)]
  mod tests {
      use super::*;
      use std::io::Write;
      use tempfile::tempdir;

      #[test]
      fn test_read_delta_cursor() {
          let dir = tempdir().unwrap();
          let path = dir.path().join("live.jsonl");

          {
              let mut f = std::fs::File::create(&path).unwrap();
              writeln!(f, r#"{{"line":1,"text":"hello"}}"#).unwrap();
              writeln!(f, r#"{{"line":2,"text":"world"}}"#).unwrap();
          }

          let mut state = ListenState {
              child: None,
              jsonl_path: Some(path.to_str().unwrap().to_string()),
              cursor: 0,
          };

          let first = state.read_delta().unwrap();
          assert_eq!(first.len(), 2);

          let second = state.read_delta().unwrap();
          assert_eq!(second.len(), 0);

          {
              let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
              writeln!(f, r#"{{"line":3,"text":"new"}}"#).unwrap();
          }

          let third = state.read_delta().unwrap();
          assert_eq!(third.len(), 1);
          assert_eq!(third[0]["text"], "new");
      }
  }
  ```

- [ ] **Step 5: Add ListenState to AppState**

  In `ashley-core/src/ipc/handler.rs`:

  1. Add import at top:
     ```rust
     use crate::listen::ListenState;
     ```

  2. Add field to `AppState`:
     ```rust
     pub listen: Mutex<ListenState>,
     ```

  In `ashley-core/src/main.rs`, update the `AppState { ... }` construction to add:
  ```rust
  listen: Mutex::new(crate::listen::ListenState::new()),
  ```

- [ ] **Step 6: Add IPC variants**

  In `ashley-core/src/ipc/protocol.rs`, add after `LinkCommitmentToPerson`:

  ```rust
  /// Start a live transcription session. Spawns `minutes live`. Returns the JSONL path.
  StartListen,
  /// Stop the active live transcription session.
  StopListen,
  /// Return new utterances since the last call (cursor-based delta read).
  ReadLiveDelta,
  /// Bulk-ingest a finished JSONL transcript file into Memvid.
  IngestTranscript {
      jsonl_path: String,
      session_id: String,
  },
  ```

- [ ] **Step 7: Add handler arms**

  In `ashley-core/src/ipc/handler.rs`, inside `handle`, add:

  ```rust
  Request::StartListen => {
      crate::dbg!("start_listen", "");
      let mut ls = state.listen.lock().await;
      match ls.start(&state.data_dir) {
          Ok(path) => Response::ok(serde_json::json!({ "jsonl_path": path })),
          Err(e)   => Response::err(e.to_string()),
      }
  }

  Request::StopListen => {
      crate::dbg!("stop_listen", "");
      let mut ls = state.listen.lock().await;
      match ls.stop() {
          Ok(_)  => Response::ok(serde_json::json!({ "stopped": true })),
          Err(e) => Response::err(e.to_string()),
      }
  }

  Request::ReadLiveDelta => {
      crate::dbg!("read_live_delta", "");
      let mut ls = state.listen.lock().await;
      match ls.read_delta() {
          Ok(lines) => Response::ok(serde_json::json!({ "lines": lines })),
          Err(e)    => Response::err(e.to_string()),
      }
  }

  Request::IngestTranscript { jsonl_path, session_id } => {
      crate::dbg!("ingest_transcript", "path={:?}", jsonl_path);
      let mut mv = state.memvid.lock().await;
      match crate::worker::transcript_ingest::ingest_jsonl(&mut *mv, &jsonl_path, &session_id) {
          Ok(n)  => Response::ok(serde_json::json!({ "ingested": n })),
          Err(e) => Response::err(e.to_string()),
      }
  }
  ```

- [ ] **Step 8: Register agent tools**

  In `ashley-agent/src/tools/builtin.ts`, add:

  ```typescript
  registry.register({
      name: "start_listen",
      description: "Start live audio transcription via the minutes CLI. Returns the JSONL path. Requires the `minutes` binary on PATH.",
      input_schema: { type: "object", properties: {} },
      requiresApproval: true,
      execute: async () => {
          const resp = await bridge.send({ op: "start_listen" });
          return resp.data ?? { error: resp.error };
      },
  });

  registry.register({
      name: "stop_listen",
      description: "Stop the active live transcription session.",
      input_schema: { type: "object", properties: {} },
      requiresApproval: false,
      execute: async () => {
          const resp = await bridge.send({ op: "stop_listen" });
          return resp.data ?? { error: resp.error };
      },
  });

  registry.register({
      name: "read_live_delta",
      description: "Read new transcript utterances since the last call. Returns an array with 'text', 'ts', and 'speaker' fields.",
      input_schema: { type: "object", properties: {} },
      requiresApproval: false,
      execute: async () => {
          const resp = await bridge.send({ op: "read_live_delta" });
          return resp.data ?? { error: resp.error };
      },
  });

  registry.register({
      name: "ingest_transcript",
      description: "Ingest a finished JSONL transcript into Memvid for future recall.",
      input_schema: {
          type: "object",
          properties: {
              jsonl_path: { type: "string", description: "Absolute path to the JSONL file from a listen session" },
              session_id: { type: "string", description: "Label for this session, e.g. 'standup-2026-04-08'" },
          },
          required: ["jsonl_path", "session_id"],
      },
      requiresApproval: false,
      execute: async (input) => {
          const resp = await bridge.send({ op: "ingest_transcript", jsonl_path: input.jsonl_path, session_id: input.session_id });
          return resp.data ?? { error: resp.error };
      },
  });
  ```

- [ ] **Step 9: Run tests**

  ```bash
  cargo test -p ashley-core listen -- --nocapture
  ```

  Expected: PASS.

- [ ] **Step 10: Full compile check**

  ```bash
  cargo check -p ashley-core
  ```

  Expected: no errors.

- [ ] **Step 11: Commit**

  ```bash
  git add ashley-core/src/listen.rs ashley-core/src/main.rs \
          ashley-core/src/ipc/protocol.rs ashley-core/src/ipc/handler.rs \
          ashley-agent/src/tools/builtin.ts
  git commit -m "feat(listen): live transcription IPC — start/stop/delta/ingest"
  ```



## Task 5: Memvid transcript ingest worker

**Files:**
- Create: `ashley-core/src/worker/transcript_ingest.rs`
- Modify: `ashley-core/src/worker/mod.rs`

Groups utterances into 30-second windows; each window becomes one Memvid frame searchable via `recall`.

- [ ] **Step 1: Write the failing test**

  Create `ashley-core/src/worker/transcript_ingest.rs` with stub + tests:

  ```rust
  use anyhow::Result;
  use crate::memory::memvid::MemvidStore;

  pub fn ingest_jsonl(_mv: &mut MemvidStore, _path: &str, _session_id: &str) -> Result<usize> {
      todo!()
  }

  #[cfg(test)]
  mod tests {
      use super::*;
      use std::io::Write;
      use tempfile::tempdir;

      #[test]
      fn test_ingest_empty_jsonl() {
          let dir = tempdir().unwrap();
          let jsonl = dir.path().join("live.jsonl");
          std::fs::File::create(&jsonl).unwrap();
          let mv_path = dir.path().join("test.mv2");
          let mut mv = MemvidStore::open_or_create(mv_path.to_str().unwrap()).unwrap();
          let n = ingest_jsonl(&mut mv, jsonl.to_str().unwrap(), "sess").unwrap();
          assert_eq!(n, 0);
      }

      #[test]
      fn test_ingest_utterances() {
          let dir = tempdir().unwrap();
          let jsonl = dir.path().join("live.jsonl");
          {
              let mut f = std::fs::File::create(&jsonl).unwrap();
              writeln!(f, r#"{{"line":1,"ts":"2026-04-08T10:00:00+01:00","offset_ms":0,"duration_ms":2000,"text":"Hello everyone","speaker":null}}"#).unwrap();
              writeln!(f, r#"{{"line":2,"ts":"2026-04-08T10:00:05+01:00","offset_ms":5000,"duration_ms":3000,"text":"Let us begin","speaker":null}}"#).unwrap();
          }
          let mv_path = dir.path().join("test.mv2");
          let mut mv = MemvidStore::open_or_create(mv_path.to_str().unwrap()).unwrap();
          let n = ingest_jsonl(&mut mv, jsonl.to_str().unwrap(), "sess").unwrap();
          assert!(n >= 1);
      }
  }
  ```

- [ ] **Step 2: Declare the module**

  In `ashley-core/src/worker/mod.rs`, add:

  ```rust
  pub mod transcript_ingest;
  ```

- [ ] **Step 3: Run to confirm failure**

  ```bash
  cargo test -p ashley-core worker::transcript_ingest -- --nocapture
  ```

  Expected: panics on `todo!()`.

- [ ] **Step 4: Implement ingest_jsonl**

  Replace the stub:

  ```rust
  use anyhow::Result;
  use std::io::{BufRead, BufReader};
  use crate::memory::memvid::MemvidStore;

  #[derive(serde::Deserialize)]
  struct Line {
      ts:      String,
      text:    String,
      #[serde(default)]
      speaker: Option<String>,
  }

  const WINDOW_MS: u64 = 30_000;

  /// Read a JSONL transcript file and ingest utterances into Memvid.
  /// Utterances are grouped into 30-second windows; each window is one frame.
  /// Returns the number of frames written.
  pub fn ingest_jsonl(mv: &mut MemvidStore, path: &str, session_id: &str) -> Result<usize> {
      let file = std::fs::File::open(path)
          .map_err(|e| anyhow::anyhow!("Cannot open JSONL {path}: {e}"))?;

      let lines: Vec<Line> = BufReader::new(file)
          .lines()
          .filter_map(|l| l.ok())
          .filter(|l| !l.trim().is_empty())
          .filter_map(|l| serde_json::from_str(&l).ok())
          .filter(|l: &Line| !l.text.trim().is_empty())
          .collect();

      if lines.is_empty() { return Ok(0); }

      let mut frames = 0usize;
      let mut window: Vec<&Line> = Vec::new();
      let mut window_ts = lines[0].ts.clone();

      let flush = |window: &[&Line], ts: &str, mv: &mut MemvidStore, session_id: &str, count: &mut usize| {
          if window.is_empty() { return; }
          let combined = window.iter()
              .map(|l| match &l.speaker {
                  Some(s) => format!("{s}: {}", l.text),
                  None    => l.text.clone(),
              })
              .collect::<Vec<_>>()
              .join(" ");
          if mv.put_raw_turn(&combined, "", session_id, ts).is_ok() {
              *count += 1;
          }
      };

      for (idx, line) in lines.iter().enumerate() {
          // Approximate elapsed time — 2 seconds per utterance if no offset_ms
          let offset_ms = (idx as u64) * 2_000;
          let window_start_offset = ((window.len() as u64) * 2_000).saturating_sub(offset_ms);

          if offset_ms > 0 && offset_ms % WINDOW_MS < 2_000 && !window.is_empty() {
              flush(&window, &window_ts, mv, session_id, &mut frames);
              window.clear();
              window_ts = line.ts.clone();
          }
          window.push(line);
      }
      flush(&window, &window_ts, mv, session_id, &mut frames);

      Ok(frames)
  }

  #[cfg(test)]
  mod tests {
      use super::*;
      use std::io::Write;
      use tempfile::tempdir;

      #[test]
      fn test_ingest_empty_jsonl() {
          let dir = tempdir().unwrap();
          let jsonl = dir.path().join("live.jsonl");
          std::fs::File::create(&jsonl).unwrap();
          let mv_path = dir.path().join("test.mv2");
          let mut mv = MemvidStore::open_or_create(mv_path.to_str().unwrap()).unwrap();
          let n = ingest_jsonl(&mut mv, jsonl.to_str().unwrap(), "sess").unwrap();
          assert_eq!(n, 0);
      }

      #[test]
      fn test_ingest_utterances() {
          let dir = tempdir().unwrap();
          let jsonl = dir.path().join("live.jsonl");
          {
              let mut f = std::fs::File::create(&jsonl).unwrap();
              writeln!(f, r#"{{"line":1,"ts":"2026-04-08T10:00:00+01:00","offset_ms":0,"duration_ms":2000,"text":"Hello everyone","speaker":null}}"#).unwrap();
              writeln!(f, r#"{{"line":2,"ts":"2026-04-08T10:00:05+01:00","offset_ms":5000,"duration_ms":3000,"text":"Let us begin","speaker":null}}"#).unwrap();
          }
          let mv_path = dir.path().join("test.mv2");
          let mut mv = MemvidStore::open_or_create(mv_path.to_str().unwrap()).unwrap();
          let n = ingest_jsonl(&mut mv, jsonl.to_str().unwrap(), "sess").unwrap();
          assert!(n >= 1);
      }
  }
  ```

- [ ] **Step 5: Run tests**

  ```bash
  cargo test -p ashley-core worker::transcript_ingest -- --nocapture
  ```

  Expected: PASS.

- [ ] **Step 6: Commit**

  ```bash
  git add ashley-core/src/worker/transcript_ingest.rs ashley-core/src/worker/mod.rs
  git commit -m "feat(memvid): JSONL transcript ingest — 30-second window grouping"
  ```



## Task 6: ElevenLabs TTS (opt-in)

**Files:**
- Create: `ashley-agent/src/tts.ts`
- Create: `ashley-agent/src/tests/tts.test.ts`
- Modify: `ashley-agent/src/index.ts`

TTS activates only when both `ASHLEY_TTS=1` and `ELEVENLABS_API_KEY` are set. Audio is played via `afplay` (macOS built-in), called through `Bun.spawn` (no shell injection — fixed command, no user input in arguments). If `afplay` is missing (non-Mac), the error is swallowed.

- [ ] **Step 1: Write the sentence-boundary test**

  Create `ashley-agent/src/tests/tts.test.ts`:

  ```typescript
  import { describe, test, expect } from "bun:test";
  import { extractSentences } from "../tts";

  describe("extractSentences", () => {
      test("no terminator — returns nothing", () => {
          const { sentences, remaining } = extractSentences("Hello world");
          expect(sentences).toEqual([]);
          expect(remaining).toBe("Hello world");
      });

      test("single period", () => {
          const { sentences, remaining } = extractSentences("Hello world. How are");
          expect(sentences).toEqual(["Hello world."]);
          expect(remaining).toBe(" How are");
      });

      test("multiple terminators", () => {
          const { sentences, remaining } = extractSentences("First. Second! Third?");
          expect(sentences).toEqual(["First.", "Second!", "Third?"]);
          expect(remaining).toBe("");
      });

      test("ellipsis not split", () => {
          const { sentences, remaining } = extractSentences("Wait... ok.");
          expect(remaining).toBe("");
          expect(sentences.length).toBeGreaterThanOrEqual(1);
      });
  });
  ```

- [ ] **Step 2: Run to confirm failure**

  ```bash
  cd ashley-agent && bun test src/tests/tts.test.ts
  ```

  Expected: error — `tts.ts` does not exist yet.

- [ ] **Step 3: Create tts.ts**

  Create `ashley-agent/src/tts.ts`:

  ```typescript
  import { mkdtemp, writeFile } from "node:fs/promises";
  import { tmpdir } from "node:os";
  import { join } from "node:path";

  const API_KEY  = process.env.ELEVENLABS_API_KEY ?? "";
  const VOICE_ID = process.env.ELEVENLABS_VOICE_ID ?? "EXAVITQu4vr4xnSDxMaL"; // Bella
  const MODEL_ID = "eleven_turbo_v2_5";

  /**
   * Split a buffered token stream into complete sentences and a leftover fragment.
   * Terminators: . ! ? not followed by another dot (ellipsis guard).
   */
  export function extractSentences(buffer: string): { sentences: string[]; remaining: string } {
      const sentences: string[] = [];
      const re = /[^.!?]*[.!?](?!\.)(?:\s|$)/g;
      let lastIdx = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(buffer)) !== null) {
          sentences.push(match[0].trimEnd());
          lastIdx = match.index + match[0].length;
      }
      return { sentences, remaining: buffer.slice(lastIdx) };
  }

  async function speakSentence(text: string): Promise<void> {
      if (!text.trim() || !API_KEY) return;

      const url = `https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}/stream`;
      let resp: Response;
      try {
          resp = await fetch(url, {
              method: "POST",
              headers: { "xi-api-key": API_KEY, "Content-Type": "application/json" },
              body: JSON.stringify({
                  text,
                  model_id: MODEL_ID,
                  voice_settings: { stability: 0.5, similarity_boost: 0.75 },
              }),
          });
      } catch {
          return; // network error — silent
      }

      if (!resp.ok || !resp.body) return;

      const dir = await mkdtemp(join(tmpdir(), "ashley-tts-"));
      const mp3 = join(dir, "chunk.mp3");
      await writeFile(mp3, new Uint8Array(await resp.arrayBuffer()));

      // afplay: macOS built-in audio player. Arguments are fixed — no user input injected.
      const proc = Bun.spawn(["afplay", mp3], { stdout: "ignore", stderr: "ignore" });
      await proc.exited;
  }

  /**
   * Creates a streaming TTS callback that buffers tokens to sentence boundaries.
   * Call onToken() for each streamed token; call flush() after each turn to
   * speak any remaining buffer.
   */
  export function createTTSCallback(): {
      onToken: (t: string) => void;
      flush:   () => Promise<void>;
  } {
      let buffer = "";
      const queue: Promise<void>[] = [];

      const onToken = (t: string) => {
          buffer += t;
          const { sentences, remaining } = extractSentences(buffer);
          buffer = remaining;
          for (const s of sentences) queue.push(speakSentence(s));
      };

      const flush = async () => {
          if (buffer.trim()) {
              queue.push(speakSentence(buffer));
              buffer = "";
          }
          await Promise.all(queue.splice(0));
      };

      return { onToken, flush };
  }
  ```

- [ ] **Step 4: Run the test**

  ```bash
  cd ashley-agent && bun test src/tests/tts.test.ts
  ```

  Expected: PASS.

- [ ] **Step 5: Wire into index.ts**

  At the top of `main()` in `ashley-agent/src/index.ts`, add:

  ```typescript
  const ttsEnabled = process.env.ASHLEY_TTS === "1" && !!process.env.ELEVENLABS_API_KEY;
  let tts: ReturnType<typeof import("./tts").createTTSCallback> | null = null;
  if (ttsEnabled) {
      const { createTTSCallback } = await import("./tts");
      tts = createTTSCallback();
  }
  ```

  In the `AgentLoop` `onToken` callback, add one line:

  ```typescript
  onToken: (t) => {
      if (!prefixPrinted) {
          process.stdout.write("ASHLEY > ");
          prefixPrinted = true;
      }
      process.stdout.write(t);
      tts?.onToken(t);   // ← buffer token for TTS
  },
  ```

  After each `await loop.turn(...)` in the `rl.on("line", ...)` handler, the startup turn, and the idle engine callback, add:

  ```typescript
  await tts?.flush();
  ```

- [ ] **Step 6: Manual smoke test**

  ```bash
  cd ashley-agent
  ASHLEY_TTS=1 ELEVENLABS_API_KEY=<your-key> bun run src/index.ts
  ```

  Expected: Ashley's greeting plays through the speakers sentence by sentence. No TTS = no speech (silent fallback if key is missing or `afplay` is unavailable on non-Mac).

- [ ] **Step 7: Commit**

  ```bash
  git add ashley-agent/src/tts.ts ashley-agent/src/tests/tts.test.ts ashley-agent/src/index.ts
  git commit -m "feat(tts): opt-in ElevenLabs TTS with sentence-boundary buffering"
  ```



## End-to-End Smoke Test

After all 6 tasks are complete:

```bash
# Rust
cargo check -p ashley-core
cargo test -p ashley-core

# TypeScript
cd ashley-agent && bun test

# Integration (requires minutes binary + audio hardware)
bun run src/index.ts
# In the REPL:
#   "Ashley, start listening"          → calls start_listen
#   (speak for 30+ seconds)
#   "Ashley, stop and ingest that"     → calls stop_listen + ingest_transcript
#   "What was discussed earlier?"      → recall surfaces the ingested utterances
```
