# Ashley Knowledge Base & Sub-Agent Research System

**Date:** 2026-04-06
**Status:** Approved
**Inspired by:** Karpathy's LLM Knowledge Base pattern

---

## Overview

Extend Ashley with a personal knowledge base (KB) and a sub-agent research system. When Ashley needs
to research a topic she spawns N Scout agents (Llama-4-Scout, parallel tool use) that write raw
findings to the filesystem. A compiler pass organises those into a structured wiki. Ashley then reads
the wiki to ground her answers — exactly like Karpathy's `raw/ → wiki/ → outputs/` loop.

The wiki IS the coordinator. No separate coordinator model. No polling. Aurora reactive queries
detect when scouts finish and trigger compilation automatically.

---

## Directory Structure

Lives inside `$ASHLEY_DATA_DIR/knowledge/`:

```
$ASHLEY_DATA_DIR/
  knowledge/
    raw/
      {topic-slug}/
        scout-1-2026-04-06T11:30.md   ← raw scout findings, one file per agent
        scout-2-2026-04-06T11:30.md
        scout-3-2026-04-06T11:30.md
        SCHEMA.md                      ← what this topic is, what scouts searched
    wiki/
      INDEX.md                         ← master index of all researched topics
      {topic-slug}/
        index.md                       ← compiled summary + backlinks
        {concept}.md                   ← one file per major concept found
    outputs/
      {topic-slug}/
        {query-slug}-{timestamp}.md    ← Ashley's answer to a specific question
```

**Rules (enforced by SCHEMA.md in each raw topic dir):**
- Scouts never modify `wiki/` directly — only write to `raw/{topic}/`
- The compiler (separate LLM pass) owns `wiki/` entirely
- Ashley never writes to `raw/` — only reads `wiki/` and writes `outputs/`
- `outputs/` answers can be promoted back into `wiki/` by the compiler (Karpathy's compounding trick)

---

## Agent Hierarchy

```
Ashley (GPT-OSS-120B)
  — orchestrator: plans, reads wiki, generates outputs
  — calls research_task / read_wiki / write_output tools
  — never does raw searching itself

  └── research_task(topic, depth, n)
        │
        ├── Scout-1 (Llama-4-Scout-17b)   ← parallel tool calls
        ├── Scout-2 (Llama-4-Scout-17b)   ← parallel tool calls
        └── Scout-N (llama-3.1-8b-instant for simple scraping)
              │
              ├── web_search(query)        ← Brave/Tavily API
              ├── read_url(url)            ← fetch + extract text
              └── check_dedup(url, topic)  ← Aurora dedup check
              │
              writes → raw/{topic}/scout-N.md
              inserts → Aurora `research_tasks` collection

        Aurora reactive query detects INSERT
              ↓
        compile_wiki(topic) runs (background worker)
              ↓
        IPC push event → TypeScript agent notified
              ↓
        Ashley calls read_wiki(topic) → answers user
```

**Model assignment rationale:**
| Role | Model | Why |
|---|---|---|
| Ashley (brain) | `openai/gpt-oss-120b` | Built-in tools, strong reasoning, serial is fine for orchestration |
| Research scouts | `meta-llama/llama-4-scout-17b-16e-instruct` | Parallel tool calls, multimodal |
| Simple scrapers | `llama-3.1-8b-instant` | Cheap, fast, parallel tools — link scraping doesn't need big models |
| Wiki compiler | `openai/gpt-oss-120b` | Needs strong synthesis across many sources |

---

## Aurora Collections

### `research_tasks`
Tracks scout jobs for reactive query triggers and dedup.

```
{
  topic:       "m3-gpu-benchmarks",
  topic_slug:  "m3-gpu-benchmarks",
  depth:       "deep" | "quick",
  status:      "pending" | "running" | "compiled" | "failed",
  scout_count: 3,
  wiki_path:   "knowledge/wiki/m3-gpu-benchmarks/",
  created_at:  "2026-04-06T11:30:00Z",
  compiled_at: null
}
```

### `research_sources`
Dedup registry. Scouts check this before firing a search.

```
{
  url:        "https://reddit.com/r/apple/comments/...",
  topic:      "m3-gpu-benchmarks",
  searched_at: "2026-04-06T11:30:00Z",
  scout_id:   "scout-1"
}
```

TTL: 24 hours (Aurora query filters `searched_at > now - 24h`).

---

## New IPC Operations (Rust side)

### Push Events (new capability)
Currently the bridge is request/response only. Add unsolicited push frames:

```
Rust → TypeScript (no _seq, or _seq: null):
{ op: "research_ready", topic: "m3-gpu-benchmarks", wiki_path: "..." }
{ op: "wiki_compiled",  topic: "m3-gpu-benchmarks", article_count: 12 }
```

TypeScript `onData` handler: if `_seq` not in pending map → route by `op` to push event handlers.

### New Request Ops
```
{ op: "check_source", url, topic }         → { exists: bool, searched_at }
{ op: "register_source", url, topic }      → { ok: true }
{ op: "research_status", topic }           → { status, scout_count, compiled_at }
```

---

## New Agent Tools (TypeScript)

### `research_task`
Ashley's entry point. Decides blocking vs background based on depth.

```typescript
{
  name: "research_task",
  description: "Research a topic using parallel scout agents. depth='quick' returns in this turn (3 scouts, ~20s). depth='deep' runs in background and notifies when done (5+ scouts, structured wiki).",
  input_schema: {
    topic: string,        // human-readable topic name
    question: string,     // specific question to answer
    depth: "quick" | "deep",
    n_scouts: number      // 1-5, Ashley decides based on complexity
  }
}
```

**Quick path:** `Promise.all(scouts)` → compile inline → return merged findings in same turn.
**Deep path:** enqueue as Aurora WorkerSystem job → return immediately → push event when done.

### `read_wiki`
```typescript
{
  name: "read_wiki",
  description: "Read compiled wiki for a topic. Returns concatenated markdown — all concept articles + index. Use after research_task completes.",
  input_schema: {
    topic_slug: string,
    query?: string   // optional: only return articles relevant to this query
  }
}
```

Reads `wiki/{topic-slug}/*.md`, concatenates, returns as string. If `query` provided, reads `INDEX.md` first to select relevant articles (avoids dumping 400K tokens).

### `list_wiki`
```typescript
{
  name: "list_wiki",
  description: "List all topics Ashley has researched. Check this before spawning new scouts — topic may already be cached.",
  input_schema: {}
}
```

Reads `wiki/INDEX.md`. Returns list of topics with last-compiled date. Ashley should check this first and skip research if topic is fresh (< 24h).

### `write_output`
```typescript
{
  name: "write_output",
  description: "Save Ashley's answer/report to the knowledge base outputs directory. Use for complex answers that should be reusable.",
  input_schema: {
    topic_slug: string,
    query_slug: string,
    content: string   // markdown
  }
}
```

### `health_check_wiki`
```typescript
{
  name: "health_check_wiki",
  description: "Run a health check over the wiki for a topic. Finds contradictions, gaps, unsupported claims. Returns a report.",
  input_schema: { topic_slug: string }
}
```

Triggered manually or by a periodic Aurora worker (weekly). Uses GPT-OSS-120B to read all wiki files and produce a gap/contradiction report saved to `outputs/{topic}/health-{timestamp}.md`.

---

## Web Search Tool (prerequisite)

Scouts need a real search tool. Use Brave Search API (free tier: 2000 req/month).

```typescript
{
  name: "web_search",
  description: "Search the web for information. Returns top N results with title, URL, snippet.",
  input_schema: {
    query: string,
    n: number  // 1-10
  }
}
// env: BRAVE_SEARCH_API_KEY
```

```typescript
{
  name: "read_url",
  description: "Fetch and extract text content from a URL. Returns clean markdown.",
  input_schema: { url: string }
}
// Uses fetch() + basic HTML→markdown extraction (no headless browser needed for most sites)
```

---

## Wiki Compiler

After all scouts write raw files, the compiler runs:

1. Reads all `raw/{topic}/scout-*.md`
2. Reads existing `wiki/{topic}/` if it exists (incremental update, not full rewrite)
3. Produces:
   - `wiki/{topic}/index.md` — summary of summaries + backlinks
   - `wiki/{topic}/{concept}.md` — one file per major concept
   - Updates `wiki/INDEX.md` — master topic list
4. Promotes any `outputs/` files back into relevant wiki articles (compounding)

The compiler is just another `callLLM` call with a large context window — no separate process.

---

## Screen Observation — On-Demand (confirmed)

Keep the existing `observe_screen` tool as-is. Ashley calls it automatically when the user's
message contains visual keywords ("this error", "look at", "what does", "why is X", "screenshot").

Trigger detection lives in `index.ts` turn processing — simple keyword match before the ReAct loop
starts. If matched, inject an `observe_screen` call at the top of the turn's action list.

No timer. No background watcher. On-demand only.

---

## Implementation Order

### Phase 1 — Foundation (no model changes yet)
1. **Web search tool** — `web_search` + `read_url` backed by Brave API
2. **Knowledge dir setup** — create `knowledge/raw/wiki/outputs/` in `ASHLEY_DATA_DIR` at startup
3. **`list_wiki` + `read_wiki` tools** — pure filesystem reads, no Rust changes
4. **`write_output` tool** — pure filesystem write

### Phase 2 — Scout Agents
5. **Enable `parallel_tool_calls: true`** in provider.ts for Scout model path
6. **Scout runner** — `Promise.all` of N Llama-4-Scout calls, each with `web_search` + `read_url`
7. **`research_task` tool (quick depth)** — blocking scout fan-out, inline compile, return result
8. **Dedup registry** — `research_sources` Aurora collection + `check_source`/`register_source` IPC ops

### Phase 3 — Background Research
9. **IPC push events** — unsolicited frame support in bridge + TypeScript push handler
10. **Aurora reactive query** — watch `research_tasks` for status changes, push to TS
11. **`research_task` (deep depth)** — WorkerSystem job, background scout execution
12. **Wiki compiler** — post-scout compilation pass, incremental wiki updates

### Phase 4 — Intelligence
13. **`health_check_wiki` tool** — gap/contradiction detection
14. **Auto-observe trigger** — keyword detection in turn processing
15. **Output promotion** — compiler promotes `outputs/` back into `wiki/`
16. **Swap Ashley's model to GPT-OSS-120B** — after Phase 1-3 validated with Scout

---

## Cost Model (Groq, ~$20/month budget)

| Operation | Model | Est. tokens | Freq |
|---|---|---|---|
| Interactive turns | GPT-OSS-120B | ~2K in/out | 50/day |
| Scout research (quick) | Llama-4-Scout × 3 | ~5K in/out each | 5/day |
| Scout research (deep) | Llama-4-Scout × 5 | ~10K in/out each | 1/day |
| Simple scraping | llama-3.1-8b-instant | ~2K in/out | 10/day |
| Wiki compiler | GPT-OSS-120B | ~20K in/out | 1/day |
| evaluate_own_response | GPT-OSS-120B (via callLLM) | ~1K in/out | 20/day |

**Dedup is the budget guardian** — if `list_wiki` shows topic is fresh, zero scout tokens spent.

---

## What We're NOT Building

- No MCP server yet — premature until 3+ distinct tool categories exist across models
- No Obsidian integration — plain filesystem is sufficient, Obsidian can just open the folder
- No embeddings/RAG over wiki — at ~100 articles the LLM reads INDEX.md and selects; RAG adds complexity without proportional gain at this scale
- No real-time timer-based screen observation — on-demand only
