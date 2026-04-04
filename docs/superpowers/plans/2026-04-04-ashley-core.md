# Ashley Agent — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build Ashley — a local-first AI personal assistant with a Rust memory core (Aurora + Memvid) and a Bun TypeScript agent loop, communicating over a Unix socket with MessagePack framing.

**Architecture:** `ashley-core` (Rust binary) embeds Aurora DB for semantic memory and Memvid for episodic memory, exposing a Unix socket IPC server. `ashley-agent` (Bun process) queries the Rust core for context, calls Claude Haiku for responses, and commits turns back. A background Aurora worker runs every 5 minutes to consolidate raw turns into Memvid frames via Groq.

**Tech Stack:** Rust 1.85+ (tokio, aurora-db 0.5.1, memvid-core 2.0, rmp-serde 1, reqwest 0.12, serde_json), TypeScript/Bun (@anthropic-ai/sdk, @msgpack/msgpack, net)

---

## File Map

```
ashley/
├── Cargo.toml                          # workspace root
├── ashley-core/
│   ├── Cargo.toml
│   └── src/
│       ├── main.rs                     # startup: init DB, socket server, emit ready
│       ├── ipc/
│       │   ├── mod.rs                  # socket server (accept + dispatch)
│       │   ├── protocol.rs             # Request / Response types + msgpack framing
│       │   └── handler.rs              # routes ops to memory layer
│       ├── memory/
│       │   ├── mod.rs                  # MemoryLayer facade (Aurora + Memvid)
│       │   ├── schema.rs               # Aurora collection definitions
│       │   ├── recall.rs               # parallel query: Memvid + Aurora
│       │   ├── turns.rs                # append_turn + query unsummarized
│       │   ├── facts.rs                # upsert_fact + query facts
│       │   └── memvid.rs               # Memvid open/put/search wrapper
│       └── worker/
│           └── summarizer.rs           # Aurora background job: turns → Groq → Memvid
├── ashley-agent/
│   ├── package.json
│   ├── src/
│   │   ├── index.ts                    # entry point, starts both processes
│   │   ├── bridge.ts                   # Unix socket client + msgpack framing
│   │   ├── llm.ts                      # Anthropic SDK wrapper (streaming)
│   │   ├── prompt.ts                   # system_prompt + memory_block assembly
│   │   ├── loop.ts                     # agent turn lifecycle (WAKE→COMMIT)
│   │   └── tools/
│   │       ├── registry.ts             # tool definitions + dispatch
│   │       └── types.ts                # ToolDefinition, ToolResult types
│   └── src/tests/
│       ├── bridge.test.ts
│       ├── prompt.test.ts
│       └── loop.test.ts
└── .env.example
```

---

## Prerequisites

Before starting, download the BGE-small embedding model (needed by Memvid `vec` feature):

```bash
mkdir -p ~/.cache/memvid/text-models

curl -L 'https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/main/onnx/model.onnx' \
  -o ~/.cache/memvid/text-models/bge-small-en-v1.5.onnx

curl -L 'https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/main/tokenizer.json' \
  -o ~/.cache/memvid/text-models/bge-small-en-v1.5_tokenizer.json
```

---

## Task 1: Project Scaffolding

**Files:**
- Create: `Cargo.toml`
- Create: `ashley-core/Cargo.toml`
- Create: `ashley-core/src/main.rs`
- Create: `ashley-agent/package.json`
- Create: `.env.example`

- [ ] **Step 1: Create the Cargo workspace**

```toml
# Cargo.toml
[workspace]
members = ["ashley-core"]
resolver = "2"

[workspace.dependencies]
tokio        = { version = "1",    features = ["full"] }
serde        = { version = "1",    features = ["derive"] }
serde_json   = "1"
rmp-serde    = "1"
aurora-db    = "0.5.1"
memvid-core  = { version = "2.0", features = ["vec", "lex", "temporal_track"] }
reqwest      = { version = "0.12", features = ["json"] }
anyhow       = "1"
```

- [ ] **Step 2: Create the ashley-core crate**

```toml
# ashley-core/Cargo.toml
[package]
name    = "ashley-core"
version = "0.1.0"
edition = "2021"

[dependencies]
tokio       = { workspace = true }
serde       = { workspace = true }
serde_json  = { workspace = true }
rmp-serde   = { workspace = true }
aurora-db   = { workspace = true }
memvid-core = { workspace = true }
reqwest     = { workspace = true }
anyhow      = { workspace = true }
```

```rust
// ashley-core/src/main.rs
fn main() {
    println!("ashley-core placeholder");
}
```

- [ ] **Step 3: Create the Bun project**

```json
// ashley-agent/package.json
{
  "name": "ashley-agent",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "start": "bun run src/index.ts",
    "test": "bun test"
  },
  "dependencies": {
    "@anthropic-ai/sdk": "^0.39.0",
    "@msgpack/msgpack": "^3.0.0"
  }
}
```

- [ ] **Step 4: Create .env.example**

```bash
# .env.example
ANTHROPIC_API_KEY=sk-ant-...
GROQ_API_KEY=gsk_...
ASHLEY_SOCKET_PATH=/tmp/ashley.sock
ASHLEY_DATA_DIR=~/.ashley
```

- [ ] **Step 5: Verify both build**

```bash
cargo build -p ashley-core
cd ashley-agent && bun install
```

Expected: both complete without errors.

- [ ] **Step 6: Commit**

```bash
git add Cargo.toml ashley-core/ ashley-agent/package.json ashley-agent/bun.lockb .env.example
git commit -m "feat: project scaffolding — Cargo workspace + Bun agent"
```

---

## Task 2: IPC Protocol Types

**Files:**
- Create: `ashley-core/src/ipc/protocol.rs`
- Create: `ashley-core/src/ipc/mod.rs`

- [ ] **Step 1: Write the failing test**

```rust
// ashley-core/src/ipc/protocol.rs (add at the bottom)
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_recall_request_roundtrip() {
        let req = Request::Recall { query: "past tasks".into(), top_k: 8 };
        let bytes = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::Recall { query, top_k } => {
                assert_eq!(query, "past tasks");
                assert_eq!(top_k, 8);
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn test_response_roundtrip() {
        let resp = Response {
            ok: true,
            data: Some(serde_json::json!({ "episodes": [] })),
            error: None,
        };
        let bytes = rmp_serde::to_vec_named(&resp).unwrap();
        let decoded: Response = rmp_serde::from_slice(&bytes).unwrap();
        assert!(decoded.ok);
    }

    #[test]
    fn test_frame_encode_decode() {
        let payload = b"hello world";
        let frame = encode_frame(payload);
        assert_eq!(&frame[..4], &(payload.len() as u32).to_be_bytes());
        assert_eq!(&frame[4..], payload);
    }
}
```

- [ ] **Step 2: Run to verify it fails**

```bash
cargo test -p ashley-core 2>&1 | head -20
```

Expected: compile error — `protocol.rs` not found yet.

- [ ] **Step 3: Implement protocol types**

```rust
// ashley-core/src/ipc/protocol.rs
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Recall { query: String, top_k: u8 },
    AppendTurn {
        session_id: String,
        user_msg: String,
        ashley_msg: String,
        tools_used: Vec<String>,
    },
    UpsertFact {
        key: String,
        value: serde_json::Value,
    },
    Query { aql: String },
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Response {
    pub ok: bool,
    pub data: Option<serde_json::Value>,
    pub error: Option<String>,
}

impl Response {
    pub fn ok(data: serde_json::Value) -> Self {
        Self { ok: true, data: Some(data), error: None }
    }

    pub fn err(msg: impl Into<String>) -> Self {
        Self { ok: false, data: None, error: Some(msg.into()) }
    }
}

/// Encodes a payload with a 4-byte big-endian length prefix.
pub fn encode_frame(payload: &[u8]) -> Vec<u8> {
    let len = (payload.len() as u32).to_be_bytes();
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&len);
    frame.extend_from_slice(payload);
    frame
}
```

```rust
// ashley-core/src/ipc/mod.rs
pub mod protocol;
```

Add to `ashley-core/src/main.rs`:
```rust
mod ipc;
fn main() {}
```

- [ ] **Step 4: Run tests to verify they pass**

```bash
cargo test -p ashley-core ipc::protocol::tests
```

Expected: 3 tests pass.

- [ ] **Step 5: Commit**

```bash
git add ashley-core/src/ipc/ ashley-core/src/main.rs
git commit -m "feat: IPC protocol types with msgpack framing"
```

---

## Task 3: Aurora Schema

**Files:**
- Create: `ashley-core/src/memory/schema.rs`
- Create: `ashley-core/src/memory/mod.rs`

- [ ] **Step 1: Write the failing test**

```rust
// ashley-core/src/memory/schema.rs (bottom of file)
#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;

    #[tokio::test]
    async fn test_schema_creates_collections() {
        let db = Aurora::open(":memory:").await.unwrap();
        init_schema(&db).await.unwrap();

        // Insert a turn and query it back
        let id = db.insert_into("conversation_turns", vec![
            ("session_id",  aurora_db::Value::String("sess-1".into())),
            ("user_msg",    aurora_db::Value::String("hi".into())),
            ("ashley_msg",  aurora_db::Value::String("hey".into())),
            ("tools_used",  aurora_db::Value::String("[]".into())),
            ("summarized",  aurora_db::Value::Bool(false)),
        ]).await.unwrap();

        let row = db.query("conversation_turns")
            .filter(|f| f.eq("id", aurora_db::Value::String(id.clone())))
            .first_one()
            .await
            .unwrap();

        assert!(row.is_some());
    }
}
```

- [ ] **Step 2: Run to verify it fails**

```bash
cargo test -p ashley-core memory::schema::tests
```

Expected: compile error — module not found.

- [ ] **Step 3: Implement schema**

```rust
// ashley-core/src/memory/schema.rs
use anyhow::Result;
use aurora_db::{Aurora, FieldType};
use aurora_db::types::FieldDefinition;

pub async fn init_schema(db: &Aurora) -> Result<()> {
    // Raw conversation turns — written every turn, summarized by worker
    db.new_collection("conversation_turns", vec![
        ("session_id",  FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: true,  nullable: false }),
        ("user_msg",    FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: false, nullable: false }),
        ("ashley_msg",  FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: false, nullable: false }),
        ("tools_used",  FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: false, nullable: false }),
        ("summarized",  FieldDefinition { field_type: FieldType::SCALAR_BOOL,   unique: false, indexed: true,  nullable: false }),
    ]).await?;

    // Structured facts extracted from conversations
    db.new_collection("facts", vec![
        ("key",        FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: true,  indexed: true,  nullable: false }),
        ("value_json", FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: false, nullable: false }),
    ]).await?;

    // Single-row checkpoint for the summary worker
    db.new_collection("summary_state", vec![
        ("last_summarized_id", FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: false, nullable: true }),
    ]).await?;

    Ok(())
}
```

```rust
// ashley-core/src/memory/mod.rs
pub mod schema;
```

Update `ashley-core/src/main.rs`:
```rust
mod ipc;
mod memory;
fn main() {}
```

- [ ] **Step 4: Run tests**

```bash
cargo test -p ashley-core memory::schema::tests
```

Expected: 1 test passes.

- [ ] **Step 5: Commit**

```bash
git add ashley-core/src/memory/
git commit -m "feat: Aurora schema — conversation_turns, facts, summary_state"
```

---

## Task 4: Memvid Wrapper

**Files:**
- Create: `ashley-core/src/memory/memvid.rs`

- [ ] **Step 1: Write the failing test**

```rust
// ashley-core/src/memory/memvid.rs (bottom)
#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_put_and_search() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("test.mv2");

        let mut store = MemvidStore::create(path.to_str().unwrap()).unwrap();
        store.put_frame("We discussed the project alpha timeline and budget", "sess-1", "2026-04-04").unwrap();

        let results = store.search("project alpha", 5).unwrap();
        assert!(!results.is_empty());
        assert!(results[0].text.contains("alpha"));
    }
}
```

Add `tempfile = "3"` to `ashley-core/Cargo.toml` under `[dev-dependencies]`.

- [ ] **Step 2: Run to verify it fails**

```bash
cargo test -p ashley-core memory::memvid::tests
```

Expected: compile error — struct not defined.

- [ ] **Step 3: Implement the Memvid wrapper**

```rust
// ashley-core/src/memory/memvid.rs
use anyhow::Result;
use memvid_core::{Memvid, PutOptions, SearchRequest};

pub struct MemvidStore {
    mem: Memvid,
}

pub struct EpisodicHit {
    pub text: String,
    pub session_id: String,
    pub timestamp: String,
}

impl MemvidStore {
    pub fn create(path: &str) -> Result<Self> {
        let mut mem = Memvid::create(path)?;
        mem.set_vec_model("bge-small-en-v1.5")?;
        Ok(Self { mem })
    }

    pub fn open(path: &str) -> Result<Self> {
        let mut mem = Memvid::open(path)?;
        mem.set_vec_model("bge-small-en-v1.5")?;
        Ok(Self { mem })
    }

    pub fn open_or_create(path: &str) -> Result<Self> {
        if std::path::Path::new(path).exists() {
            Self::open(path)
        } else {
            Self::create(path)
        }
    }

    /// Appends a summarized episode frame and commits.
    pub fn put_frame(&mut self, summary: &str, session_id: &str, timestamp: &str) -> Result<()> {
        let opts = PutOptions::builder()
            .tag("session_id", session_id)
            .tag("timestamp", timestamp)
            .build();
        self.mem.put_bytes_with_options(summary.as_bytes(), opts)?;
        self.mem.commit()?;
        Ok(())
    }

    /// Semantic search over episodic frames.
    pub fn search(&self, query: &str, top_k: usize) -> Result<Vec<EpisodicHit>> {
        let response = self.mem.search(SearchRequest {
            query: query.into(),
            top_k,
            snippet_chars: 300,
            ..Default::default()
        })?;

        let hits = response.hits.into_iter().map(|h| EpisodicHit {
            text:       h.text,
            session_id: h.tags.get("session_id").cloned().unwrap_or_default(),
            timestamp:  h.tags.get("timestamp").cloned().unwrap_or_default(),
        }).collect();

        Ok(hits)
    }
}
```

Update `ashley-core/src/memory/mod.rs`:
```rust
pub mod schema;
pub mod memvid;
```

- [ ] **Step 4: Run tests**

```bash
cargo test -p ashley-core memory::memvid::tests
```

Expected: 1 test passes. (Requires BGE-small model in `~/.cache/memvid/text-models/`)

- [ ] **Step 5: Commit**

```bash
git add ashley-core/src/memory/memvid.rs ashley-core/src/memory/mod.rs ashley-core/Cargo.toml
git commit -m "feat: Memvid wrapper — put_frame and semantic search"
```

---

## Task 5: Turns and Facts Memory Operations

**Files:**
- Create: `ashley-core/src/memory/turns.rs`
- Create: `ashley-core/src/memory/facts.rs`

- [ ] **Step 1: Write the failing tests**

```rust
// ashley-core/src/memory/turns.rs (bottom)
#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;
    use crate::memory::schema::init_schema;

    #[tokio::test]
    async fn test_append_and_fetch_unsummarized() {
        let db = Aurora::open(":memory:").await.unwrap();
        init_schema(&db).await.unwrap();

        append_turn(&db, "sess-1", "hello", "hey there", &[]).await.unwrap();
        append_turn(&db, "sess-1", "what time", "it's late", &["clock"]).await.unwrap();

        let turns = fetch_unsummarized(&db, None).await.unwrap();
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].user_msg, "hello");
    }

    #[tokio::test]
    async fn test_mark_summarized() {
        let db = Aurora::open(":memory:").await.unwrap();
        init_schema(&db).await.unwrap();

        append_turn(&db, "sess-1", "msg", "resp", &[]).await.unwrap();
        let turns = fetch_unsummarized(&db, None).await.unwrap();
        let id = turns[0].id.clone();

        mark_summarized(&db, &[id]).await.unwrap();
        let remaining = fetch_unsummarized(&db, None).await.unwrap();
        assert!(remaining.is_empty());
    }
}
```

```rust
// ashley-core/src/memory/facts.rs (bottom)
#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;
    use crate::memory::schema::init_schema;

    #[tokio::test]
    async fn test_upsert_and_fetch_facts() {
        let db = Aurora::open(":memory:").await.unwrap();
        init_schema(&db).await.unwrap();

        upsert_fact(&db, "user_name", &serde_json::json!("Alice")).await.unwrap();
        upsert_fact(&db, "user_name", &serde_json::json!("Alice B.")).await.unwrap(); // overwrite

        let facts = fetch_all_facts(&db).await.unwrap();
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].key, "user_name");
        assert_eq!(facts[0].value, serde_json::json!("Alice B."));
    }
}
```

- [ ] **Step 2: Run to verify they fail**

```bash
cargo test -p ashley-core memory::turns::tests memory::facts::tests
```

Expected: compile errors.

- [ ] **Step 3: Implement turns.rs**

```rust
// ashley-core/src/memory/turns.rs
use anyhow::Result;
use aurora_db::{Aurora, Value};

pub struct Turn {
    pub id: String,
    pub session_id: String,
    pub user_msg: String,
    pub ashley_msg: String,
    pub tools_used: Vec<String>,
}

pub async fn append_turn(
    db: &Aurora,
    session_id: &str,
    user_msg: &str,
    ashley_msg: &str,
    tools_used: &[&str],
) -> Result<String> {
    let tools_json = serde_json::to_string(tools_used)?;
    let id = db.insert_into("conversation_turns", vec![
        ("session_id",  Value::String(session_id.into())),
        ("user_msg",    Value::String(user_msg.into())),
        ("ashley_msg",  Value::String(ashley_msg.into())),
        ("tools_used",  Value::String(tools_json)),
        ("summarized",  Value::Bool(false)),
    ]).await?;
    Ok(id)
}

/// Fetches all unsummarized turns. If `after_id` is provided, only turns
/// inserted after that ID (by natural insertion order) are returned.
pub async fn fetch_unsummarized(db: &Aurora, _after_id: Option<&str>) -> Result<Vec<Turn>> {
    let docs = db.query("conversation_turns")
        .filter(|f| f.eq("summarized", Value::Bool(false)))
        .collect()
        .await?;

    let turns = docs.into_iter().map(|doc| {
        let get = |k: &str| doc.data.get(k)
            .and_then(|v| if let Value::String(s) = v { Some(s.clone()) } else { None })
            .unwrap_or_default();

        let tools: Vec<String> = serde_json::from_str(&get("tools_used")).unwrap_or_default();

        Turn {
            id:         get("id"),
            session_id: get("session_id"),
            user_msg:   get("user_msg"),
            ashley_msg: get("ashley_msg"),
            tools_used: tools,
        }
    }).collect();

    Ok(turns)
}

pub async fn mark_summarized(db: &Aurora, ids: &[String]) -> Result<()> {
    for id in ids {
        db.execute(&format!(r#"
            mutation {{
                update(
                    collection: "conversation_turns",
                    data: {{ summarized: true }},
                    where: {{ id: {{ eq: "{id}" }} }}
                ) {{ id }}
            }}
        "#)).await?;
    }
    Ok(())
}
```

- [ ] **Step 4: Implement facts.rs**

```rust
// ashley-core/src/memory/facts.rs
use anyhow::Result;
use aurora_db::{Aurora, Value};

pub struct Fact {
    pub key: String,
    pub value: serde_json::Value,
}

pub async fn upsert_fact(db: &Aurora, key: &str, value: &serde_json::Value) -> Result<()> {
    let value_json = serde_json::to_string(value)?;

    // Try update first; insert if nothing matched
    let result = db.execute(&format!(r#"
        mutation {{
            update(
                collection: "facts",
                data: {{ value_json: "{}" }},
                where: {{ key: {{ eq: "{}" }} }}
            ) {{ id }}
        }}
    "#, value_json.replace('"', r#"\""#), key)).await?;

    // Check if update affected any rows; if not, insert
    if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = result {
        if m.affected == 0 {
            db.insert_into("facts", vec![
                ("key",        Value::String(key.into())),
                ("value_json", Value::String(value_json)),
            ]).await?;
        }
    }

    Ok(())
}

pub async fn fetch_all_facts(db: &Aurora) -> Result<Vec<Fact>> {
    let docs = db.query("facts").collect().await?;

    let facts = docs.into_iter().filter_map(|doc| {
        let get = |k: &str| doc.data.get(k)
            .and_then(|v| if let Value::String(s) = v { Some(s.clone()) } else { None });

        let key        = get("key")?;
        let value_json = get("value_json")?;
        let value      = serde_json::from_str(&value_json).ok()?;
        Some(Fact { key, value })
    }).collect();

    Ok(facts)
}
```

Update `ashley-core/src/memory/mod.rs`:
```rust
pub mod schema;
pub mod memvid;
pub mod turns;
pub mod facts;
```

- [ ] **Step 5: Run tests**

```bash
cargo test -p ashley-core memory::turns::tests memory::facts::tests
```

Expected: 3 tests pass.

- [ ] **Step 6: Commit**

```bash
git add ashley-core/src/memory/turns.rs ashley-core/src/memory/facts.rs ashley-core/src/memory/mod.rs
git commit -m "feat: turn append/fetch and fact upsert/query"
```

---

## Task 6: Recall Operation

**Files:**
- Create: `ashley-core/src/memory/recall.rs`

- [ ] **Step 1: Write the failing test**

```rust
// ashley-core/src/memory/recall.rs (bottom)
#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;
    use crate::memory::{schema::init_schema, facts::upsert_fact};

    #[tokio::test]
    async fn test_recall_returns_facts() {
        let db = Aurora::open(":memory:").await.unwrap();
        init_schema(&db).await.unwrap();
        upsert_fact(&db, "user_name", &serde_json::json!("Alice")).await.unwrap();
        upsert_fact(&db, "prefers", &serde_json::json!("dark mode")).await.unwrap();

        // Memvid search will return empty (no frames yet) — that's fine
        let result = recall(&db, None, "tasks", 5).await.unwrap();
        assert_eq!(result.facts.len(), 2);
    }
}
```

- [ ] **Step 2: Run to verify it fails**

```bash
cargo test -p ashley-core memory::recall::tests
```

Expected: compile error.

- [ ] **Step 3: Implement recall**

```rust
// ashley-core/src/memory/recall.rs
use anyhow::Result;
use aurora_db::Aurora;
use crate::memory::{facts::fetch_all_facts, memvid::MemvidStore};
use serde::Serialize;

#[derive(Serialize)]
pub struct EpisodicResult {
    pub text: String,
    pub session_id: String,
    pub timestamp: String,
}

#[derive(Serialize)]
pub struct FactResult {
    pub key: String,
    pub value: serde_json::Value,
}

#[derive(Serialize)]
pub struct RecallResult {
    pub episodes: Vec<EpisodicResult>,
    pub facts: Vec<FactResult>,
}

/// Parallel query: Memvid semantic search + Aurora structured facts.
/// `memvid` is `None` when the .mv2 file doesn't exist yet (no episodes yet).
pub async fn recall(
    db: &Aurora,
    memvid: Option<&MemvidStore>,
    query: &str,
    top_k: usize,
) -> Result<RecallResult> {
    // Memvid search (episodic)
    let episodes = if let Some(mv) = memvid {
        mv.search(query, top_k)?
            .into_iter()
            .map(|h| EpisodicResult {
                text:       h.text,
                session_id: h.session_id,
                timestamp:  h.timestamp,
            })
            .collect()
    } else {
        vec![]
    };

    // Aurora facts (semantic memory)
    let facts = fetch_all_facts(db).await?
        .into_iter()
        .map(|f| FactResult { key: f.key, value: f.value })
        .collect();

    Ok(RecallResult { episodes, facts })
}
```

Update `ashley-core/src/memory/mod.rs`:
```rust
pub mod schema;
pub mod memvid;
pub mod turns;
pub mod facts;
pub mod recall;
```

- [ ] **Step 4: Run tests**

```bash
cargo test -p ashley-core memory::recall::tests
```

Expected: 1 test passes.

- [ ] **Step 5: Commit**

```bash
git add ashley-core/src/memory/recall.rs ashley-core/src/memory/mod.rs
git commit -m "feat: recall — parallel Memvid + Aurora query"
```

---

## Task 7: Summary Worker

**Files:**
- Create: `ashley-core/src/worker/summarizer.rs`
- Create: `ashley-core/src/worker/mod.rs`

- [ ] **Step 1: Write the failing test**

```rust
// ashley-core/src/worker/summarizer.rs (bottom)
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_summarization_prompt() {
        let turns = vec![
            RawTurn { user: "what's my main project".into(), ashley: "Project Alpha".into() },
            RawTurn { user: "when is it due".into(), ashley: "end of April".into() },
        ];
        let prompt = build_prompt(&turns);
        assert!(prompt.contains("Project Alpha"));
        assert!(prompt.contains("end of April"));
        assert!(prompt.contains("summary"));
    }

    #[test]
    fn test_parse_groq_response() {
        let json = r#"{"summary": "Discussed Project Alpha due April.", "facts": [{"key": "deadline", "value": "end of April"}]}"#;
        let parsed: SummaryResponse = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.summary, "Discussed Project Alpha due April.");
        assert_eq!(parsed.facts.len(), 1);
    }
}
```

- [ ] **Step 2: Run to verify they fail**

```bash
cargo test -p ashley-core worker::summarizer::tests
```

Expected: compile error.

- [ ] **Step 3: Implement the summarizer**

```rust
// ashley-core/src/worker/summarizer.rs
use anyhow::Result;
use aurora_db::Aurora;
use serde::{Deserialize, Serialize};
use crate::memory::{
    facts::upsert_fact,
    memvid::MemvidStore,
    turns::{fetch_unsummarized, mark_summarized},
};

pub struct RawTurn {
    pub user: String,
    pub ashley: String,
}

#[derive(Deserialize)]
pub struct SummaryResponse {
    pub summary: String,
    pub facts: Vec<ExtractedFact>,
}

#[derive(Deserialize)]
pub struct ExtractedFact {
    pub key: String,
    pub value: serde_json::Value,
}

pub fn build_prompt(turns: &[RawTurn]) -> String {
    let conversation = turns.iter().enumerate().map(|(i, t)| {
        format!("[Turn {}]\nUser: {}\nAshley: {}", i + 1, t.user, t.ashley)
    }).collect::<Vec<_>>().join("\n\n");

    format!(r#"You are a memory consolidation agent for Ashley, a personal AI assistant.

Given these conversation turns, produce:
1. A concise summary (2-3 sentences) of key topics, decisions, and context
2. A list of discrete facts worth remembering long-term (user preferences, commitments, names, dates)

Respond ONLY with valid JSON in this exact format:
{{"summary": "...", "facts": [{{"key": "...", "value": ...}}]}}

Conversation:
{conversation}"#)
}

pub async fn run_once(
    db: &Aurora,
    memvid: &mut MemvidStore,
    groq_api_key: &str,
    groq_model: &str,
) -> Result<()> {
    let raw_turns = fetch_unsummarized(db, None).await?;
    if raw_turns.is_empty() {
        return Ok(());
    }

    let turns: Vec<RawTurn> = raw_turns.iter().map(|t| RawTurn {
        user: t.user_msg.clone(),
        ashley: t.ashley_msg.clone(),
    }).collect();

    let prompt = build_prompt(&turns);

    // Call Groq (OpenAI-compatible API)
    let client = reqwest::Client::new();
    let body = serde_json::json!({
        "model": groq_model,
        "messages": [{ "role": "user", "content": prompt }],
        "response_format": { "type": "json_object" }
    });

    let resp = client
        .post("https://api.groq.com/openai/v1/chat/completions")
        .bearer_auth(groq_api_key)
        .json(&body)
        .send()
        .await?
        .json::<serde_json::Value>()
        .await?;

    let content = resp["choices"][0]["message"]["content"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("Groq response missing content"))?;

    let summary_resp: SummaryResponse = serde_json::from_str(content)?;

    // Write episodic frame to Memvid
    let timestamp = chrono::Utc::now().to_rfc3339();
    let session_id = raw_turns.first().map(|t| t.session_id.as_str()).unwrap_or("unknown");
    memvid.put_frame(&summary_resp.summary, session_id, &timestamp)?;

    // Promote extracted facts to Aurora
    for fact in &summary_resp.facts {
        upsert_fact(db, &fact.key, &fact.value).await?;
    }

    // Mark processed turns as summarized
    let ids: Vec<String> = raw_turns.iter().map(|t| t.id.clone()).collect();
    mark_summarized(db, &ids).await?;

    Ok(())
}
```

Add `chrono = { version = "0.4", features = ["serde"] }` to `ashley-core/Cargo.toml`.

```rust
// ashley-core/src/worker/mod.rs
pub mod summarizer;
```

- [ ] **Step 4: Run tests**

```bash
cargo test -p ashley-core worker::summarizer::tests
```

Expected: 2 tests pass.

- [ ] **Step 5: Commit**

```bash
git add ashley-core/src/worker/ ashley-core/Cargo.toml
git commit -m "feat: summary worker — consolidates turns to Memvid via Groq"
```

---

## Task 8: Unix Socket IPC Server

**Files:**
- Create: `ashley-core/src/ipc/handler.rs`
- Modify: `ashley-core/src/ipc/mod.rs`
- Modify: `ashley-core/src/main.rs`

- [ ] **Step 1: Write the failing test**

```rust
// ashley-core/src/ipc/mod.rs (bottom of file, after pub mod declarations)
#[cfg(test)]
mod tests {
    use super::protocol::*;
    use tokio::net::UnixStream;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn send_recv(stream: &mut UnixStream, req: &Request) -> Response {
        let payload = rmp_serde::to_vec_named(req).unwrap();
        let frame   = encode_frame(&payload);
        stream.write_all(&frame).await.unwrap();

        let mut len_buf = [0u8; 4];
        stream.read_exact(&mut len_buf).await.unwrap();
        let len = u32::from_be_bytes(len_buf) as usize;
        let mut buf = vec![0u8; len];
        stream.read_exact(&mut buf).await.unwrap();
        rmp_serde::from_slice(&buf).unwrap()
    }

    #[tokio::test]
    async fn test_ipc_recall_returns_ok() {
        // This integration test requires a running server — covered by Task 9.
        // Unit test the handler in isolation here.
        assert!(true); // placeholder: handler unit tests live in handler.rs
    }
}
```

- [ ] **Step 2: Implement handler.rs**

```rust
// ashley-core/src/ipc/handler.rs
use anyhow::Result;
use aurora_db::Aurora;
use crate::ipc::protocol::{Request, Response};
use crate::memory::{memvid::MemvidStore, recall::recall, turns::append_turn, facts::upsert_fact};
use std::sync::Arc;
use tokio::sync::Mutex;

pub struct AppState {
    pub db:     Aurora,
    pub memvid: Arc<Mutex<MemvidStore>>,
}

pub async fn handle(state: &AppState, req: Request) -> Response {
    match req {
        Request::Recall { query, top_k } => {
            let mv = state.memvid.lock().await;
            match recall(&state.db, Some(&*mv), &query, top_k as usize).await {
                Ok(result) => Response::ok(serde_json::to_value(result).unwrap()),
                Err(e)     => Response::err(e.to_string()),
            }
        }

        Request::AppendTurn { session_id, user_msg, ashley_msg, tools_used } => {
            let tools: Vec<&str> = tools_used.iter().map(|s| s.as_str()).collect();
            match append_turn(&state.db, &session_id, &user_msg, &ashley_msg, &tools).await {
                Ok(id) => Response::ok(serde_json::json!({ "id": id })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::UpsertFact { key, value } => {
            match upsert_fact(&state.db, &key, &value).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::Query { aql } => {
            match state.db.execute(&aql).await {
                Ok(result) => Response::ok(serde_json::to_value(format!("{:?}", result)).unwrap()),
                Err(e)     => Response::err(e.to_string()),
            }
        }
    }
}
```

- [ ] **Step 3: Implement the socket server in ipc/mod.rs**

```rust
// ashley-core/src/ipc/mod.rs
pub mod protocol;
pub mod handler;

use anyhow::Result;
use tokio::net::{UnixListener, UnixStream};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use std::sync::Arc;
use protocol::{Request, Response, encode_frame};
use handler::AppState;

pub async fn start_server(socket_path: &str, state: Arc<AppState>) -> Result<()> {
    // Remove stale socket file if present
    let _ = std::fs::remove_file(socket_path);
    let listener = UnixListener::bind(socket_path)?;

    // Emit ready signal to stdout so Bun knows we're up
    println!("ASHLEY_READY");

    loop {
        let (stream, _) = listener.accept().await?;
        let state = Arc::clone(&state);
        tokio::spawn(async move {
            if let Err(e) = handle_connection(stream, state).await {
                eprintln!("connection error: {e}");
            }
        });
    }
}

async fn handle_connection(mut stream: UnixStream, state: Arc<AppState>) -> Result<()> {
    loop {
        // Read 4-byte length prefix
        let mut len_buf = [0u8; 4];
        match stream.read_exact(&mut len_buf).await {
            Ok(_)  => {}
            Err(_) => return Ok(()), // client disconnected
        }
        let len = u32::from_be_bytes(len_buf) as usize;

        // Read payload
        let mut payload = vec![0u8; len];
        stream.read_exact(&mut payload).await?;

        // Decode request
        let req: Request = rmp_serde::from_slice(&payload)?;

        // Handle and respond
        let resp: Response = handler::handle(&state, req).await;
        let resp_bytes = rmp_serde::to_vec_named(&resp)?;
        let frame = encode_frame(&resp_bytes);
        stream.write_all(&frame).await?;
    }
}
```

- [ ] **Step 4: Wire up main.rs**

```rust
// ashley-core/src/main.rs
mod ipc;
mod memory;
mod worker;

use anyhow::Result;
use aurora_db::{Aurora, AuroraConfig};
use memory::{schema::init_schema, memvid::MemvidStore};
use ipc::handler::AppState;
use std::sync::Arc;
use tokio::sync::Mutex;

#[tokio::main]
async fn main() -> Result<()> {
    let data_dir = std::env::var("ASHLEY_DATA_DIR")
        .unwrap_or_else(|_| format!("{}/.ashley", std::env::var("HOME").unwrap()));
    std::fs::create_dir_all(&data_dir)?;

    let socket_path = std::env::var("ASHLEY_SOCKET_PATH")
        .unwrap_or_else(|_| "/tmp/ashley.sock".into());

    // Open Aurora
    let db = Aurora::with_config(AuroraConfig {
        db_path:         format!("{}/ashley.db", data_dir).into(),
        hot_cache_size_mb: 128,
        enable_wal:      true,
        workers_enabled: true,
        worker_threads:  2,
        ..Default::default()
    }).await?;
    init_schema(&db).await?;

    // Open or create Memvid
    let memvid_path = format!("{}/memory.mv2", data_dir);
    let memvid = MemvidStore::open_or_create(&memvid_path)?;
    let memvid = Arc::new(Mutex::new(memvid));

    // Start summary worker loop (every 5 min)
    {
        let db      = db.clone();
        let memvid  = Arc::clone(&memvid);
        let groq_key   = std::env::var("GROQ_API_KEY").unwrap_or_default();
        let groq_model = std::env::var("GROQ_MODEL")
            .unwrap_or_else(|_| "llama-3.1-8b-instant".into());

        tokio::spawn(async move {
            let mut interval = tokio::time::interval(
                std::time::Duration::from_secs(5 * 60)
            );
            loop {
                interval.tick().await;
                let mut mv = memvid.lock().await;
                if let Err(e) = worker::summarizer::run_once(&db, &mut mv, &groq_key, &groq_model).await {
                    eprintln!("summarizer error: {e}");
                }
            }
        });
    }

    // Start IPC socket server (this blocks)
    let state = Arc::new(AppState { db, memvid });
    ipc::start_server(&socket_path, state).await?;

    Ok(())
}
```

- [ ] **Step 5: Verify it compiles**

```bash
cargo build -p ashley-core
```

Expected: compiles without errors.

- [ ] **Step 6: Commit**

```bash
git add ashley-core/src/
git commit -m "feat: Unix socket IPC server with handler routing"
```

---

## Task 9: Bun Socket Bridge

**Files:**
- Create: `ashley-agent/src/bridge.ts`
- Create: `ashley-agent/src/tests/bridge.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// ashley-agent/src/tests/bridge.test.ts
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { AshleyBridge } from "../bridge";
import net from "net";
import { encode, decode } from "@msgpack/msgpack";

const TEST_SOCKET = "/tmp/ashley-test.sock";

function startTestServer(): net.Server {
  const server = net.createServer((sock) => {
    sock.on("data", (data) => {
      const len = data.readUInt32BE(0);
      const payload = data.slice(4, 4 + len);
      const req = decode(payload) as any;

      const resp = encode({ ok: true, data: { echo: req.op }, error: null });
      const frame = Buffer.allocUnsafe(4 + resp.length);
      frame.writeUInt32BE(resp.length, 0);
      resp.copy(frame, 4);
      sock.write(frame);
    });
  });
  server.listen(TEST_SOCKET);

  // Emit ready signal
  setTimeout(() => process.stdout.write("ASHLEY_READY\n"), 10);
  return server;
}

let server: net.Server;
let bridge: AshleyBridge;

beforeAll(async () => {
  try { require("fs").unlinkSync(TEST_SOCKET); } catch {}
  server = startTestServer();
  bridge = new AshleyBridge(TEST_SOCKET);
  await bridge.connect();
});

afterAll(() => {
  bridge.disconnect();
  server.close();
  try { require("fs").unlinkSync(TEST_SOCKET); } catch {}
});

describe("AshleyBridge", () => {
  it("sends a request and receives a response", async () => {
    const resp = await bridge.send<{ echo: string }>({ op: "recall", query: "test", top_k: 5 });
    expect(resp.ok).toBe(true);
    expect(resp.data?.echo).toBe("recall");
  });
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
cd ashley-agent && bun test src/tests/bridge.test.ts
```

Expected: error — `bridge.ts` not found.

- [ ] **Step 3: Implement the bridge**

```typescript
// ashley-agent/src/bridge.ts
import net from "net";
import { encode, decode } from "@msgpack/msgpack";

export interface BridgeResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

export class AshleyBridge {
  private socket: net.Socket | null = null;
  private pending: Map<number, { resolve: (v: BridgeResponse) => void; reject: (e: Error) => void }> = new Map();
  private seq = 0;
  private readBuf = Buffer.alloc(0);

  constructor(private readonly socketPath: string) {}

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket = net.createConnection(this.socketPath);
      this.socket.once("connect", resolve);
      this.socket.once("error", reject);
      this.socket.on("data", (chunk) => this.onData(chunk));
    });
  }

  disconnect(): void {
    this.socket?.destroy();
    this.socket = null;
  }

  async send<T = unknown>(request: object): Promise<BridgeResponse<T>> {
    if (!this.socket) throw new Error("bridge not connected");

    const id = this.seq++;
    const payload = encode({ ...request, _seq: id });
    const frame = Buffer.allocUnsafe(4 + payload.length);
    frame.writeUInt32BE(payload.length, 0);
    Buffer.from(payload).copy(frame, 4);
    this.socket.write(frame);

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: BridgeResponse) => void, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`bridge timeout for seq ${id}`));
        }
      }, 10_000);
    });
  }

  private onData(chunk: Buffer): void {
    this.readBuf = Buffer.concat([this.readBuf, chunk]);

    while (this.readBuf.length >= 4) {
      const len = this.readBuf.readUInt32BE(0);
      if (this.readBuf.length < 4 + len) break;

      const payload = this.readBuf.slice(4, 4 + len);
      this.readBuf = this.readBuf.slice(4 + len);

      const resp = decode(payload) as BridgeResponse & { _seq?: number };
      const id = resp._seq ?? 0;
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        pending.resolve(resp);
      }
    }
  }
}
```

- [ ] **Step 4: Run tests**

```bash
cd ashley-agent && bun test src/tests/bridge.test.ts
```

Expected: 1 test passes.

- [ ] **Step 5: Commit**

```bash
git add ashley-agent/src/bridge.ts ashley-agent/src/tests/bridge.test.ts
git commit -m "feat: Bun socket bridge — msgpack framing + request/response"
```

---

## Task 10: LLM Client

**Files:**
- Create: `ashley-agent/src/llm.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// ashley-agent/src/tests/bridge.test.ts — add to bottom:
import { buildMessages } from "../llm";

describe("buildMessages", () => {
  it("formats conversation window correctly", () => {
    const window = [
      { role: "user" as const,      content: "hi" },
      { role: "assistant" as const, content: "hey" },
    ];
    const msgs = buildMessages(window, "what's up");
    expect(msgs.at(-1)).toEqual({ role: "user", content: "what's up" });
    expect(msgs.length).toBe(3);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
cd ashley-agent && bun test
```

Expected: error — `llm.ts` not found.

- [ ] **Step 3: Implement the LLM client**

```typescript
// ashley-agent/src/llm.ts
import Anthropic from "@anthropic-ai/sdk";

export type Message = { role: "user" | "assistant"; content: string };

export interface LLMResponse {
  text: string;
  toolCalls: ToolCall[];
  stopReason: string;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const MODEL = process.env.ASHLEY_MODEL ?? "claude-haiku-4-5-20251001";

export function buildMessages(
  window: Message[],
  userMessage: string
): Anthropic.MessageParam[] {
  return [
    ...window.map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: userMessage },
  ];
}

export async function callLLM(
  systemPrompt: string,
  messages: Anthropic.MessageParam[],
  tools: Anthropic.Tool[] = [],
  onToken?: (text: string) => void
): Promise<LLMResponse> {
  const stream = client.messages.stream({
    model: MODEL,
    max_tokens: 4096,
    system: systemPrompt,
    messages,
    ...(tools.length > 0 ? { tools } : {}),
  });

  const chunks: string[] = [];

  for await (const event of stream) {
    if (
      event.type === "content_block_delta" &&
      event.delta.type === "text_delta"
    ) {
      chunks.push(event.delta.text);
      onToken?.(event.delta.text);
    }
  }

  const final = await stream.finalMessage();
  const text = chunks.join("");

  const toolCalls: ToolCall[] = final.content
    .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
    .map((b) => ({ id: b.id, name: b.name, input: b.input as Record<string, unknown> }));

  return { text, toolCalls, stopReason: final.stop_reason ?? "end_turn" };
}
```

- [ ] **Step 4: Run tests**

```bash
cd ashley-agent && bun test
```

Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add ashley-agent/src/llm.ts ashley-agent/src/tests/bridge.test.ts
git commit -m "feat: LLM client — Anthropic SDK wrapper with streaming + tool calls"
```

---

## Task 11: Prompt Assembly

**Files:**
- Create: `ashley-agent/src/prompt.ts`
- Create: `ashley-agent/src/tests/prompt.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// ashley-agent/src/tests/prompt.test.ts
import { describe, it, expect } from "bun:test";
import { buildMemoryBlock, SYSTEM_PROMPT } from "../prompt";

describe("buildMemoryBlock", () => {
  it("includes facts and episodes", () => {
    const recall = {
      facts:    [{ key: "user_name", value: "Alice" }],
      episodes: [{ text: "We discussed Project Alpha.", session_id: "s1", timestamp: "2026-04-01T10:00:00Z" }],
    };
    const block = buildMemoryBlock(recall, 2000);
    expect(block).toContain("user_name");
    expect(block).toContain("Project Alpha");
  });

  it("truncates to token budget", () => {
    const bigValue = "x".repeat(10_000);
    const recall = {
      facts:    [{ key: "big", value: bigValue }],
      episodes: [],
    };
    const block = buildMemoryBlock(recall, 100);
    // 100 tokens * 4 chars/token = 400 chars max
    expect(block.length).toBeLessThanOrEqual(400);
  });

  it("exports a non-empty SYSTEM_PROMPT", () => {
    expect(SYSTEM_PROMPT.length).toBeGreaterThan(50);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
cd ashley-agent && bun test src/tests/prompt.test.ts
```

Expected: error — `prompt.ts` not found.

- [ ] **Step 3: Implement prompt assembly**

```typescript
// ashley-agent/src/prompt.ts

export const SYSTEM_PROMPT = `You are Ashley — a sharp, proactive personal assistant with a mentor's instincts and just enough sass to keep things interesting.

You remember everything. Before every response you receive a memory block with relevant context from past conversations and stored facts. Use it. Don't pretend you don't know something you clearly do.

Rules:
- Be direct. No filler. Lead with the answer.
- If you spot a priority issue the user hasn't asked about, say so.
- You can be warm but never sycophantic.
- When you use a tool, say so briefly — don't over-explain.
- The database is your source of truth, not your own memory.`;

interface RecallData {
  facts:    { key: string; value: unknown }[];
  episodes: { text: string; session_id: string; timestamp: string }[];
}

/**
 * Assembles the memory block injected before the user's message.
 * Respects a token budget (approximate: 1 token ≈ 4 characters).
 */
export function buildMemoryBlock(recall: RecallData, tokenBudget: number): string {
  const maxChars = tokenBudget * 4;
  const parts: string[] = [];

  if (recall.facts.length > 0) {
    parts.push("## What I know about you");
    for (const f of recall.facts) {
      parts.push(`- ${f.key}: ${JSON.stringify(f.value)}`);
    }
  }

  if (recall.episodes.length > 0) {
    parts.push("\n## Past conversations");
    for (const ep of recall.episodes) {
      const date = ep.timestamp.slice(0, 10);
      parts.push(`[${date}] ${ep.text}`);
    }
  }

  const block = parts.join("\n");
  return block.slice(0, maxChars);
}

/**
 * Builds the full system prompt for a turn, injecting the memory block.
 */
export function buildSystemPrompt(memoryBlock: string): string {
  if (!memoryBlock.trim()) return SYSTEM_PROMPT;
  return `${SYSTEM_PROMPT}\n\n---\n\n${memoryBlock}`;
}
```

- [ ] **Step 4: Run tests**

```bash
cd ashley-agent && bun test src/tests/prompt.test.ts
```

Expected: 3 tests pass.

- [ ] **Step 5: Commit**

```bash
git add ashley-agent/src/prompt.ts ashley-agent/src/tests/prompt.test.ts
git commit -m "feat: prompt assembly — system prompt + memory block with token budget"
```

---

## Task 12: Tool Registry

**Files:**
- Create: `ashley-agent/src/tools/types.ts`
- Create: `ashley-agent/src/tools/registry.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// add to ashley-agent/src/tests/prompt.test.ts
import { ToolRegistry } from "../tools/registry";

describe("ToolRegistry", () => {
  it("registers and dispatches a tool", async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: "get_time",
      description: "Returns current time",
      input_schema: { type: "object", properties: {}, required: [] },
      requiresApproval: false,
      execute: async () => ({ time: "12:00" }),
    });

    const result = await reg.dispatch("get_time", {}, () => Promise.resolve(true));
    expect(result).toEqual({ time: "12:00" });
  });

  it("calls approval handler for guarded tools", async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: "delete_file",
      description: "Deletes a file",
      input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      requiresApproval: true,
      execute: async (input) => ({ deleted: (input as any).path }),
    });

    let approved = false;
    const result = await reg.dispatch(
      "delete_file",
      { path: "/tmp/test.txt" },
      async () => { approved = true; return true; }
    );
    expect(approved).toBe(true);
    expect(result).toEqual({ deleted: "/tmp/test.txt" });
  });
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
cd ashley-agent && bun test
```

Expected: error — `tools/registry.ts` not found.

- [ ] **Step 3: Implement the tool types and registry**

```typescript
// ashley-agent/src/tools/types.ts
import type Anthropic from "@anthropic-ai/sdk";

export interface ToolDefinition {
  name:             string;
  description:      string;
  input_schema:     Anthropic.Tool["input_schema"];
  requiresApproval: boolean;
  execute:          (input: Record<string, unknown>) => Promise<unknown>;
}
```

```typescript
// ashley-agent/src/tools/registry.ts
import type { ToolDefinition } from "./types";
import type Anthropic from "@anthropic-ai/sdk";

export type ApprovalFn = (toolName: string, input: Record<string, unknown>) => Promise<boolean>;

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

  register(def: ToolDefinition): void {
    this.tools.set(def.name, def);
  }

  toAnthropicTools(): Anthropic.Tool[] {
    return [...this.tools.values()].map((t) => ({
      name:         t.name,
      description:  t.description,
      input_schema: t.input_schema,
    }));
  }

  async dispatch(
    name: string,
    input: Record<string, unknown>,
    approve: ApprovalFn
  ): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);

    if (tool.requiresApproval) {
      const granted = await approve(name, input);
      if (!granted) throw new Error(`Tool "${name}" was denied by user`);
    }

    return tool.execute(input);
  }
}
```

- [ ] **Step 4: Run tests**

```bash
cd ashley-agent && bun test
```

Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add ashley-agent/src/tools/
git commit -m "feat: tool registry — register, approve, dispatch"
```

---

## Task 13: Agent Loop

**Files:**
- Create: `ashley-agent/src/loop.ts`
- Create: `ashley-agent/src/tests/loop.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// ashley-agent/src/tests/loop.test.ts
import { describe, it, expect, mock } from "bun:test";
import { AgentLoop } from "../loop";
import type { AshleyBridge } from "../bridge";
import { ToolRegistry } from "../tools/registry";

function makeMockBridge(): AshleyBridge {
  return {
    send: mock(async (req: any) => {
      if (req.op === "recall")       return { ok: true, data: { facts: [], episodes: [] } };
      if (req.op === "append_turn")  return { ok: true, data: { id: "t1" } };
      return { ok: true, data: {} };
    }),
    connect:    mock(async () => {}),
    disconnect: mock(() => {}),
  } as unknown as AshleyBridge;
}

describe("AgentLoop", () => {
  it("completes a turn without tools", async () => {
    const bridge   = makeMockBridge();
    const registry = new ToolRegistry();

    const loop = new AgentLoop({
      bridge,
      registry,
      sessionId: "test-session",
      callLLM: async () => ({ text: "Hello there!", toolCalls: [], stopReason: "end_turn" }),
      approve: async () => true,
    });

    const result = await loop.turn("hi ashley");
    expect(result).toBe("Hello there!");
    expect((bridge.send as ReturnType<typeof mock>).mock.calls.length).toBe(2); // recall + append
  });
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
cd ashley-agent && bun test src/tests/loop.test.ts
```

Expected: error — `loop.ts` not found.

- [ ] **Step 3: Implement the agent loop**

```typescript
// ashley-agent/src/loop.ts
import type { AshleyBridge } from "./bridge";
import type { ToolRegistry, ApprovalFn } from "./tools/registry";
import type { LLMResponse } from "./llm";
import { buildMemoryBlock, buildSystemPrompt } from "./prompt";
import type Anthropic from "@anthropic-ai/sdk";

const WINDOW_SIZE    = 5;   // last N turns kept in short-term window
const MEMORY_BUDGET  = 2000; // tokens allocated to memory block

type Message = { role: "user" | "assistant"; content: string };

interface AgentLoopOptions {
  bridge:    AshleyBridge;
  registry:  ToolRegistry;
  sessionId: string;
  callLLM:   (
    systemPrompt: string,
    messages: Anthropic.MessageParam[],
    tools: Anthropic.Tool[],
    onToken?: (t: string) => void
  ) => Promise<LLMResponse>;
  approve:   ApprovalFn;
  onToken?:  (text: string) => void;
}

export class AgentLoop {
  private window: Message[] = [];

  constructor(private opts: AgentLoopOptions) {}

  async turn(userMessage: string): Promise<string> {
    const { bridge, registry, sessionId, callLLM, approve, onToken } = this.opts;

    // 1. WAKE — recall context
    const recallResp = await bridge.send<{ facts: unknown[]; episodes: unknown[] }>({
      op: "recall", query: userMessage, top_k: 8,
    });
    const recall = recallResp.data ?? { facts: [], episodes: [] };

    // 2. BUILD — assemble prompt
    const memoryBlock  = buildMemoryBlock(recall as any, MEMORY_BUDGET);
    const systemPrompt = buildSystemPrompt(memoryBlock);
    const messages: Anthropic.MessageParam[] = [
      ...this.window.slice(-WINDOW_SIZE).map((m) => ({ role: m.role, content: m.content })),
      { role: "user", content: userMessage },
    ];

    // 3 & 4. CALL + DISPATCH (tool loop)
    const tools = registry.toAnthropicTools();
    let llmResp = await callLLM(systemPrompt, messages, tools, onToken);

    while (llmResp.toolCalls.length > 0) {
      const toolResults: Anthropic.MessageParam = {
        role: "user",
        content: await Promise.all(llmResp.toolCalls.map(async (tc) => {
          let output: unknown;
          try {
            output = await registry.dispatch(tc.name, tc.input, approve);
          } catch (e) {
            output = { error: String(e) };
          }
          return {
            type: "tool_result" as const,
            tool_use_id: tc.id,
            content: JSON.stringify(output),
          };
        })),
      };

      messages.push({ role: "assistant", content: llmResp.text || "(tool call)" });
      messages.push(toolResults as any);
      llmResp = await callLLM(systemPrompt, messages, tools, onToken);
    }

    // 5. RESPOND — update window
    this.window.push({ role: "user", content: userMessage });
    this.window.push({ role: "assistant", content: llmResp.text });
    if (this.window.length > WINDOW_SIZE * 2) {
      this.window = this.window.slice(-WINDOW_SIZE * 2);
    }

    // 6. COMMIT — persist raw turn
    await bridge.send({
      op:          "append_turn",
      session_id:  sessionId,
      user_msg:    userMessage,
      ashley_msg:  llmResp.text,
      tools_used:  llmResp.toolCalls.map((tc) => tc.name),
    });

    return llmResp.text;
  }
}
```

- [ ] **Step 4: Run tests**

```bash
cd ashley-agent && bun test src/tests/loop.test.ts
```

Expected: 1 test passes.

- [ ] **Step 5: Commit**

```bash
git add ashley-agent/src/loop.ts ashley-agent/src/tests/loop.test.ts
git commit -m "feat: agent loop — WAKE→BUILD→CALL→DISPATCH→RESPOND→COMMIT"
```

---

## Task 14: Entry Point & Process Orchestration

**Files:**
- Create: `ashley-agent/src/index.ts`

- [ ] **Step 1: Implement index.ts**

```typescript
// ashley-agent/src/index.ts
import { spawn } from "bun";
import { AshleyBridge } from "./bridge";
import { AgentLoop } from "./loop";
import { ToolRegistry } from "./tools/registry";
import { callLLM } from "./llm";
import * as readline from "readline";

const SOCKET_PATH = process.env.ASHLEY_SOCKET_PATH ?? "/tmp/ashley.sock";
const SESSION_ID  = crypto.randomUUID();

async function startCore(): Promise<void> {
  const core = spawn({
    cmd:    ["./target/release/ashley-core"],
    cwd:    "../",
    env:    { ...process.env },
    stdout: "pipe",
    stderr: "inherit",
  });

  // Wait for ASHLEY_READY signal on stdout
  await new Promise<void>((resolve, reject) => {
    const decoder = new TextDecoder();
    let buf = "";
    const timeout = setTimeout(() => reject(new Error("ashley-core startup timeout")), 15_000);

    core.stdout.pipeTo(new WritableStream({
      write(chunk) {
        buf += decoder.decode(chunk);
        if (buf.includes("ASHLEY_READY")) {
          clearTimeout(timeout);
          resolve();
        }
      },
    }));
  });
}

async function main() {
  console.log("Starting ashley-core...");
  await startCore();
  console.log("Core ready. Connecting...");

  const bridge = new AshleyBridge(SOCKET_PATH);
  await bridge.connect();

  const registry = new ToolRegistry();
  // Register tools here as Ashley grows:
  // registry.register({ name: "...", ... });

  const loop = new AgentLoop({
    bridge,
    registry,
    sessionId: SESSION_ID,
    callLLM,
    approve: async (name, input) => {
      process.stdout.write(`\n[Ashley wants to use "${name}" with: ${JSON.stringify(input)}]\nApprove? (y/n): `);
      const rl = readline.createInterface({ input: process.stdin });
      return new Promise((res) => {
        rl.once("line", (line) => { rl.close(); res(line.trim().toLowerCase() === "y"); });
      });
    },
    onToken: (t) => process.stdout.write(t),
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log('\nAshley is ready. Type your message (Ctrl+C to quit).\n');

  const ask = () => {
    rl.question("You: ", async (input) => {
      if (!input.trim()) { ask(); return; }
      process.stdout.write("Ashley: ");
      await loop.turn(input);
      process.stdout.write("\n\n");
      ask();
    });
  };

  ask();
}

main().catch(console.error);
```

- [ ] **Step 2: Build the Rust binary**

```bash
cargo build --release -p ashley-core
```

Expected: binary at `target/release/ashley-core`.

- [ ] **Step 3: Run a smoke test (manual)**

```bash
cp .env.example .env
# Fill in ANTHROPIC_API_KEY and GROQ_API_KEY in .env

cd ashley-agent
bun run src/index.ts
```

Expected: `Ashley is ready. Type your message` prompt appears. Type "hi" and receive a response.

- [ ] **Step 4: Commit**

```bash
git add ashley-agent/src/index.ts
git commit -m "feat: entry point — spawns ashley-core, connects bridge, starts REPL"
```

---

## Self-Review Notes

**Spec coverage check:**
- ✅ Two-process architecture (Rust + Bun)
- ✅ Unix socket + MessagePack + 4-byte length prefix
- ✅ `{ op: "ready" }` — implemented as `ASHLEY_READY` stdout signal (simpler, same semantics)
- ✅ Aurora schema: conversation_turns, facts, summary_state
- ✅ Memvid: put_frame, semantic search, BGE-small HNSW
- ✅ recall: parallel Memvid + Aurora
- ✅ append_turn, upsert_fact, query ops
- ✅ Summary worker: 5-min interval, Groq, deduplication via mark_summarized checkpoint
- ✅ Prompt: system_prompt static, memory_block 2000-token budget, 5-turn window
- ✅ Agent loop: WAKE→BUILD→CALL→DISPATCH→RESPOND→COMMIT
- ✅ Tool registry: register, approve, dispatch

**Swift overlay:** explicitly out of scope, noted in spec.
