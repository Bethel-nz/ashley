# Ashley Architecture

## The Core Split

Ashley is two separate processes that never merge into one. This is the central architectural decision everything else follows from.

**`ashley-core`** is a Rust daemon. It owns all state: the structured fact store, the episodic memory index, the vision pipeline, the EU gatekeeper, and the background worker system. It speaks to nobody except through a Unix socket. It has no LLM calls. It is pure infrastructure.

**`ashley-agent`** is a TypeScript/Bun process. It owns all reasoning: the agent loop, tool dispatch, reflective verification, the idle engine, and the REPL. It is stateless between runs by design — everything it learns, it writes back to core before the session ends.

The reason for the split: the agent is easy to change (add a tool, tweak a prompt, swap a model). The memory layer must be stable and trusted. Mixing them would mean every agent refactor risks corrupting state. Keeping them separate means core can run indefinitely while the agent is restarted, updated, or even replaced.

---

## How Ashley Learns — The Adaptive Architecture

Ashley is not a static prompt-and-response bot. She is a continuously learning system that observes your behavior, distills patterns from your conversations, and adapts her interruption thresholds, research triggers, and proactive suggestions to match your specific working style. This happens through three interconnected systems:

1. **Episodic Memory (Memvid)** — what happened
2. **Semantic Memory (Aurora)** — what is true
3. **Procedural Memory (EU Gatekeeper + Bandit)** — what to do

The bridge between them is the **Consolidation Worker**, which distills raw conversations into generalized learned patterns. The **Bandit Learner** then shapes behavior by updating weights from your implicit feedback.

---

### Expected Utility Gatekeeper — The Decision Engine

Every time Ashley considers a proactive action — research, a notification, an idle suggestion — she does not simply execute it. She asks the EU gatekeeper: "Given the user's current state, is this action worth the cost of interrupting them?"

**The Formula:**

```
EU(A|S) = Σ_G P(G|S) · U(A,G) - C_int(S)
```

Where:
- `A` = proposed action (research_task, notify, browser_task)
- `S` = current state (affective + social signal features)
- `P(G|S)` = probability that action A advances goal G given state S
- `U(A,G)` = base utility of the action (provided by agent)
- `C_int(S)` = cost of interruption — a learned function of your state

**If EU > 0: action executes. If EU ≤ 0: action is silently blocked.**

This means Ashley will never research a topic while you're in deep focus, never notify you during a stressful debugging session, and never suggest a joke when you're clearly frustrated — unless she has learned that you specifically welcome those interruptions.

### Interruption Cost: The 2-Layer MLP Gatekeeper

The interruption cost `C_int(S)` is computed by a 2-Layer Multilayer Perceptron (MLP):

```
z1 = W1 · x + b1
h  = ReLU(z1)
z2 = W2 · h + b2
C_int = sigmoid(z2)
```

**Why MLP instead of SLP:** A Single-Layer Perceptron can only draw linear boundaries. Human interruptibility is non-linear: high arousal + positive valence (celebrating) welcomes interruptions, while high arousal + negative valence (angry/debugging) rejects them. This XOR-like pattern requires a hidden layer.

**Architecture:** 9 inputs → 16 hidden (ReLU) → 1 output (sigmoid). 161 total parameters. Computes in <1ms on M3 Mac.

The feature vector `x` has 9 dimensions:

| Feature | Source | Meaning |
|---|---|---|
| `valence` | Emotion Engine | Positive ↔ Negative mood (-1 to +1) |
| `arousal` | Emotion Engine | Calm ↔ Activated (-1 to +1) |
| `inv_latency` | SSP | Inverse response latency (fast replies = high) |
| `msg_length` | SSP | Normalized message length |
| `word_count` | SSP | Words per message |
| `comma_density` | SSP | Punctuation complexity |
| `exclamation_density` | SSP | Emotional intensity marker |
| `caps_ratio` | SSP | Shouting/stress indicator |
| `fragmentation` | SSP | Message broken into multiple lines |

**Initialization:** Xavier/Glorot init for W1, conservative negative bias (-1.5) for b2. W2 is initialized with alternating signs so hidden units can learn emotional combinations. **Default behavior is conservative** (high cost for stress), but weights adapt to you via backprop from bandit feedback.

---

### Emotion Engine — Reading Your State Without LLMs

Before every EU calculation, Ashley runs your recent messages through the Emotion Engine. This is a **prototype-based classifier** using BGE embeddings (ONNX Runtime, local, zero API cost):

```
text → BGE embed (1024 dims) → cosine similarity to 5 prototypes → valence/arousal
```

The prototypes are extreme emotional anchor points:

| Prototype | Anchor Sentence |
|---|---|
| `extreme_stress` | "I am completely overwhelmed, frustrated, and everything is breaking..." |
| `deep_focus` | "I am fully immersed in complex work, deep in concentration..." |
| `relaxed` | "I feel very calm, sleepy, and relaxed..." |
| `positive` | "I am incredibly happy, excited, and enthusiastic..." |
| `negative` | "I am deeply disappointed, sad, and upset..." |

Your text is embedded and compared to each prototype. The similarities map to continuous valence and arousal coordinates via weighted combinations. This gives the perceptron its first two features — your emotional state — without ever calling an LLM.

**Model selection:** On M3 Mac, GTE-large (1024d) is default. On lower-spec machines, falls back to BGE-small (384d). Synthetic hash-based embeddings are used if ONNX model is not downloaded.

---

### The Bandit Feedback Loop — Learning From Your Reactions

This is where Ashley becomes *personalized*. After every proactive action, the system records your response and uses it to update the perceptron weights.

**Response Classifier:**

| Your Response | Classification | Reward | Example |
|---|---|---|---|
| "Yes, do that" / positive | `Accepted` | +1.0 | "Great idea, thanks" |
| "ok" / "fine" / neutral | `Neutral` | +0.1 | "sure" |
| No response in 5 min | `Ignored` | -0.5 | *(silence)* |
| "Stop" / "Not now" / negative | `Rejected` | -1.5 | "Please don't interrupt me" |

**Presence-Aware Feedback Filtering:**

The bandit only learns from feedback when the user is actually present. Before applying any `Ignored` classification, Ashley checks OS-level presence signals:

```
seconds_since_last_input = CGEventSourceSecondsSinceLastEventType(...)  // macOS CoreGraphics
screen_locked = CGSessionCopyCurrentDictionary()["OnConsoleKey"] == false
is_present = seconds_since_input < 120s AND !screen_locked
```

| Scenario | Presence | Feedback Action |
|---|---|---|
| User ignores suggestion while at desk | Present | Apply `Ignored` (-0.5) — true negative |
| User ignores suggestion while at lunch | Away (120s+ idle) | **Skip entirely** — no weight update |
| User ignores suggestion with locked screen | Locked | **Skip entirely** — no weight update |

This prevents the catastrophic false-negative learning loop: if Ashley suggests a joke while you're in a meeting, she won't learn "deep_focus = bad" from the silence. She'll simply skip the feedback and try again later when you're actually there.

**MLP Backprop Update:**

The bandit reward drives full backpropagation through the MLP:

```
δ_output = -sigmoid'(z2) · reward          // negative: positive reward → lower cost
W2 ← W2 + η · δ_output · h
b2 ← b2 + η · δ_output
δ_hidden = δ_output · W2 · ReLU'(z1)
W1 ← W1 + η · δ_hidden · x
b1 ← b1 + η · δ_hidden
```

The learning rate η comes from the bandit config and decays adaptively: `η / (1 + count/100)`. Early feedback changes weights aggressively; later feedback makes fine adjustments. This prevents runaway oscillation after hundreds of interactions.

**Example adaptation trajectory:**

1. **Day 1:** Default weights block research during high-arousal states
2. **Week 1:** You consistently reject research suggestions when `arousal > 0.6`
3. **Week 2:** Bandit learns → increases `arousal` weight → research now blocked at `arousal > 0.4`
4. **Week 3:** You start accepting research when `relaxed` but not when `deep_focus`
5. **Month 1:** Weights converge to your personal pattern: welcome research when calm, block everything when focused

**Persistence:** Perceptron weights (`eu_perceptron_weights`) and bandit state (`eu_bandit_state`) are stored as JSON facts in Aurora and loaded on startup. The system remembers what it learned across restarts.

---

### Memory Consolidation — Episodic → Semantic

Humans don't remember every conversation verbatim. We distill experiences into general rules. Ashley does the same via the **Consolidation Worker**, which runs every 5 minutes.

**The Pipeline:**

```
Recent Turns (episodic)
    ↓
Chunk into episodes (5 turns each)
    ↓
BGE embed each episode
    ↓
Compare to existing learned patterns
    ↓
┌─────────────────┴─────────────────┐
Similar (>0.82)                    New pattern
    ↓                                  ↓
Reinforce                            Create learned fact
  • weight += 0.08                   • key: learned:pattern:<hash>
  • access_count += 1                • weight: 0.3
  • embedding ← running avg          • access_count: 1
  • episode_count += 1               • episode_count: 1
    ↓                                  ↓
Save to Aurora facts collection     Save to Aurora facts collection
```

**Learned Fact Structure:**

```json
{
    "description": "User rejects research suggestions when CAPS ratio is high",
    "embedding": [0.12, -0.05, ...],
    "weight": 0.78,
    "access_count": 5,
    "last_accessed": "2026-05-09T15:30:00Z",
    "last_accessed_turn": 1247,
    "created_at": "2026-05-01T10:00:00Z",
    "episode_count": 3
}
```

The `last_accessed_turn` field stores the global turn counter at the time of last reinforcement. Decay compares `current_turn_count - last_accessed_turn`, so if the user stops interacting, decay automatically pauses.

These facts are queryable by the agent during the WAKE phase. When Ashley considers an action, she can check: "Have I learned anything about this user's preferences in similar contexts?" The embedding allows semantic retrieval — a fact about "research when stressed" will surface when the current context is "deep in debugging."

---

### Selective Forgetting — Turn-Based Decay

Not all learned patterns remain useful. After **50 conversation turns of inactivity**, a pattern's weight decays:

```
weight ← weight × 0.95   // lose 5% per decay cycle
```

If weight drops below **0.05**, the pattern is **pruned** from Aurora.

**Key difference from calendar decay:** the counter is tied to interaction volume, not wall-clock time. If you go on vacation for two weeks and send zero messages, decay **pauses** — `current_turn_count` stops growing, so `turns_inactive` freezes. A pattern about your January project will fade only if you have 50+ turns without reinforcing it. A pattern about you hating interruptions during focus time will persist because it's reinforced every time you reject one.

This prevents premature forgetting during low-activity periods and ensures Ashley's model of you stays current relative to your actual conversation volume.

---

### How It All Affects Behavior

Putting it together, here's how Ashley behaves on Day 1 vs Day 30:

| Situation | Day 1 (Defaults) | Day 30 (Learned) |
|---|---|---|
| You're coding, deep in flow | Blocks all proactive actions | Same, but learned your specific focus signals |
| You're idle, browsing Twitter | Suggests research or reminders | Suggests topics you actually care about |
| You reply "ok" to a suggestion | Neutral feedback (+0.1) | Recognizes "ok" pattern → adjusts confidence |
| You ignore 3 suggestions in a row | No special handling | Detects pattern → goes quiet for 30 min |
| You're stressed, typing fast | Blocks expensive actions | Blocks + offers simpler alternatives based on past acceptance |
| It's 9am Monday | No special context | Knows your Monday morning routine from learned patterns |

The agent doesn't just follow rules. She **molds her personality, interruption thresholds, and research triggers** to match your specific working style — learned from hundreds of implicit feedback signals, not from a config file.

---

## ashley-core (Rust Daemon)

### Storage: Aurora DB

Aurora is an embedded document store backed by Sled (a pure-Rust key-value engine). It stores all structured data:

| Collection | What's in it |
|---|---|
| `facts` | Key-value profile facts + learned patterns (`learned:` prefix) |
| `conversation_turns` | Every turn (user_msg + ashley_msg + tools_used + timestamp) |
| `plans` / `plan_steps` | DAG execution plans with step status and results |
| `commitments` | Things Ashley has agreed to track |
| `reminders` | Scheduled notifications |
| `goals` | Active user goals with progress notes |
| `personality_observations` | Inferred communication traits (directness, preferred tone) |
| `people` | Named contacts |

Aurora has a hot in-memory cache (Moka) in front of a cold Sled store. Reads hit hot first. Writes go to both. A secondary index (roaring bitmaps, checkpointed to `aurora_indices.json`) handles `@indexed` fields without a full scan.

### Memory: Memvid

Episodic memory is handled by Memvid — a dual-index store that holds every conversation as a compressed "episode" with two retrieval modes:

- **BM25** — keyword matching, fast, good for exact phrases
- **BGE embeddings** — semantic search, slower, good for "what were we talking about when I mentioned the project deadline?"

CLIP embeddings are also stored here for screenshots — so a screen capture from three weeks ago is retrievable by natural language ("show me when I was looking at the auth module").

Before every turn, core runs a semantic recall query against the current user message and returns the top-K most relevant episodes. These get injected into the system prompt alongside the complete structured profile.

### IPC: Unix Socket

Core exposes a Unix socket at `$ASHLEY_SOCKET_PATH` (default `/tmp/ashley.sock`). The protocol is newline-delimited JSON — one request, one response, no streaming. The `Request` enum in `protocol.rs` defines all ~40 operations including:

**Standard ops:** `recall`, `append_turn`, `upsert_fact`, `get_core_profile`, `create_plan`, `update_plan_step`, `skip_plan_step`, `get_agenda`, etc.

**EU ops:** `CalculateExpectedUtility`, `RecordFeedback`

The agent never touches the DB directly. Every read or write goes through this socket. This is intentional: it means the agent can be replaced or restarted without any risk of partial writes or lock contention on the DB.

### Workers

Core runs a background worker system for jobs that need to happen outside the turn cycle:

| Worker | Cadence | Purpose |
|---|---|---|
| **Summarizer** | 5 min | Compress old turns → Memvid episodes + extract facts to Aurora |
| **Hooks** | 15 sec | Fire due reminders, check for no-response pings |
| **Consolidation** | 5 min | Distill episodic chunks → learned semantic patterns |
| **Journal** | After N turns | Write long-form summary to Memvid |

The consolidation worker is the newest addition. It bridges the gap between raw conversation logs and generalized behavioral knowledge.

---

## ashley-agent (TypeScript/Bun)

### The Agent Loop (`loop.ts`)

The loop owns a single turn from start to finish. It runs in six stages:

**1. WAKE** — parallel IPC calls to core:
- `recall` — semantic search on the user's message, returns matching episodes
- `get_core_profile` — all stored facts, always complete
- `get_agenda` — upcoming reminders + active commitments
- `get_personality_profile` — inferred communication observations
- *Learned patterns are implicitly included in profile facts*

**2. BUILD** — assemble the system prompt:
- Base prompt (`ashley.md`) — Ashley's identity, reasoning rules, tool safety guidelines
- `## Who you are` — all profile facts injected unconditionally (never query-gated)
- `## How you communicate` — personality observations
- `## Past conversations` — the recalled episodes (token-budgeted)
- `## Current time` — always injected so Ashley is never off by a day

**3 + 4. ReAct cycle** — Reason → Act → Observe:
- LLM call with full tool list
- If no tools called: the response is the final answer, flush to screen
- If tools called: dispatch all of them concurrently via `Promise.all`, append results, call LLM again
- Repeat until no tool calls or `maxReactTurns` is hit

The first LLM call is buffered. If tools fire, the buffer is discarded (it was an intermediate thought, not the answer). Only the post-tool final response is emitted to the user. This prevents the user seeing "let me check..." followed by the actual answer — they just see the answer.

**Freeform escalation guard**: if Ashley responds twice in a row with no tool calls, a `[SYSTEM: escalation_required]` message is injected forcing her to call `plan_and_run`. This catches the failure mode where an agent convinces itself it has enough information and starts confabulating.

**Evaluation enforcement**: if `plan_and_run` was used but `evaluate_own_response` was not called, another forcing message is injected. Plans give Ashley facts; evaluation ensures she assembled them correctly before responding.

**4b. Query Router** — before running the expensive multi-round refinement, a heuristic decides whether this turn is "simple" enough to skip REFLECT and CRITIC:

| Tools Used | Classification | Passes |
|---|---|---|
| None | Simple | Skip REFLECT + CRITIC |
| 1 simple tool (`get_weather`, `read_file`, `search_web`, etc.) | Simple | Skip REFLECT + CRITIC |
| Multiple tools or 1 complex tool (`plan_and_run`, `browser_task`) | Complex | Run full 3-round refinement |

This saves **~500–1500ms and token cost** on trivial turns like "what's the weather" or "capital of France". Complex multi-step tasks still get the full ReAct → REFLECT → CRITIC pipeline.

**4c. REFLECT** — a second LLM call (the judge) checks every factual claim in the response against core's memory. Claims not found in memory are flagged as `invented`. Claims that contradict stored facts are flagged as `contradicted`. If issues are found, a correction directive is injected and one more LLM call produces a revised response. The user sees only the corrected draft.

Realtime-tool turns (screen observation, file reads, web search) skip the reflective check — those responses are grounded in live tool output, not DB memory, so DB fact-checking is wrong there.

**5. COMMIT** — the turn is persisted to core via `append_turn`. Idle-initiated turns store an empty `user_msg` so the `[SYSTEM: idle_initiative]` directive never pollutes conversation history.

### The Prompt Stack

Every turn's system prompt is assembled from four layers stacked in order:

```
[base: ashley.md]         ← Identity, rules, reasoning guidelines (static)
[## Current time]         ← Always injected
[## Who you are]          ← All facts from core profile (never omitted)
[## How you communicate]  ← Personality calibration (how to talk to this person)
[## Past conversations]   ← Semantically-recalled episodes (token-budgeted)
```

The profile block is not query-gated. Every other memory system (RAG, vector search) filters by relevance — which means identity facts (name, timezone, job) can be omitted if the current query doesn't match them semantically. Ashley's profile doesn't work that way. You always know who you're talking to.

### Multi-Round Latent Refinement

Ashley does not reason in a single pass. Each turn undergoes three internal rounds before the user sees anything:

**Round 1: ReAct (tools)** — Hidden draft. The LLM reasons aloud, calls tools, and observes results. This text is never shown to the user.

**Round 2: REFLECT (fact-check)** — A second LLM pass (the judge) checks every factual claim against core's memory. Invented or contradicted claims trigger a correction directive and one more LLM call to revise the draft.

**Round 3: CRITIC (completeness check)** — A third LLM pass verifies that the response:
- Actually answers the user's original question
- Accurately reflects what the tools returned (no confabulation)
- Has no loose ends or "I'll check that later" unfinished thoughts
- Didn't ignore important tool results

If the critic finds issues, the response is silently revised. If approved, it passes through unchanged.

Only the final post-critic draft is emitted to the user. All intermediate reasoning, tool chatter, and correction directives stay inside the loop.

### Idle/User Initiator Separation

Ashley distinguishes between turns initiated by the user and turns initiated by the idle engine. This prevents the catastrophic "3-hour search loop" where an idle hallucination ("the user wants to read tech articles") triggers an endless `find_file` → `index_filesystem` spiral.

**User turns** (`initiator: "user"`) have full capabilities:
- Up to 10 ReAct iterations
- `plan_and_run` available for complex multi-step tasks
- Empty tool results are reported to the user ("I couldn't find it")
- Errors are surfaced with context

**Idle turns** (`initiator: "idle"`) operate under **Zero-Friction Abortion Rules**:
- **Max 2 ReAct iterations** — idle tasks must be simple
- **`plan_and_run` is disabled** — if it needs a DAG, it's too complex for an unprompted interruption
- **Empty results = silent abort** — if `find_file`, `search_chats`, `index_filesystem`, or `browser_task` return `[]` or errors, the turn ends immediately with no output. No "I couldn't find it" message. No alternative queries. Just stop.
- **Error = silent abort** — network errors, CAPTCHAs, login walls all trigger immediate abandonment
- **Idle rules injected into system prompt**:
  ```
  [SYSTEM: IDLE MODE]
  You are operating in autonomous idle mode.
  1. If a tool returns empty results or an error, STOP immediately.
  2. You have a maximum of 1 tool call. Do not chain searches.
  3. Never use plan_and_run.
  4. If the path isn't perfectly clear, abandon the task silently.
  ```

This means an idle initiative that suggests searching for articles will:
1. Call `find_file` once
2. Get `[]`
3. Silently return `""` — user sees nothing, no further action

The user is never bothered by Ashley's failed idle hypotheses.

### The Plan Executor (`executor.ts`)

When a task has structure — multiple steps with dependencies, search-then-reason-then-verify chains, anything that needs to survive partial failure — Ashley uses `plan_and_run` which creates a DAG in Aurora and passes it to the executor.

The executor runs a `while(true)` loop:
1. Find all `pending` steps whose `depends_on` are all `done` or `skipped`
2. Resolve `$.stepId.path[0].field` style references in step inputs by reading completed step results
3. If any reference is unresolvable (e.g. dependency returned `[]`), auto-skip the step
4. Mark the step as `running`, dispatch the tool with exponential backoff retry
5. Run constraint evaluation after each step — a step's output can skip downstream steps or patch their inputs
6. On failure, mark the plan `failed` and return early

The JSONPath resolution means steps can pass data forward: `find_file` returns paths, `read_file` gets `{"path": "$.s2.results[0].path"}` — after resolution this becomes the actual file path. If `find_file` returned `[]`, the read step is skipped instead of firing with a literal `"$.s2.results[0].path"` string.

### The Idle Engine (`idle.ts`)

Ashley is not purely reactive. The idle engine runs a background timer that fires when the user has been quiet for a configured period (default: `IDLE_BASE_MIN` minutes ± random jitter).

When it fires:
1. **Check presence:** Query OS-level idle time and screen lock status. If user is away (>2 min idle or screen locked), silently skip — no point interrupting an empty room.
2. Fetch the last 3 turns and active goals from core
3. Pick a random activity from a list (joke, plan nudge, recall something interesting, ask a question, share an observation)
4. **Before executing:** Call `CalculateExpectedUtility` on the proposed action
5. **Yield on uncertainty:** Only fire if EU > `confidence_margin` (default 0.15). Barely-positive EU means "I'm not sure" → Ashley stays quiet rather than risk being annoying.
6. If EU ≥ margin: generate a 1-3 sentence proactive message using `MODEL_FAST` (`llama-3.1-8b-instant`)
7. If EU < margin: silently skip this cycle
8. Hand the message to `onIdle()`, which runs a full agent turn marked `synthetic: true`

**EU-gated idle** means Ashley will not suggest a joke while you're debugging a production outage. She will not nudge you about a plan while you're in deep concentration. She learns when you're receptive to interruption and when you're not.

**Yield on uncertainty** is the anti-spam guardrail: if Ashley isn't confident the interruption is welcome, she doesn't send it. This eliminates the "annoyance factor" of autonomy — if she can't do the thing perfectly on the first try, she shouldn't bother you about it.

Cooldown and backoff logic prevent spam: if Ashley sends a message and the user doesn't respond within `IDLE_COOLDOWN_MIN` minutes, the consecutive-unresponded counter increments. After `IDLE_MAX_UNRESPONDED` ignored messages, the engine goes quiet until the user next speaks.

**Shadow Mode:** Set `ASHLEY_IDLE_SHADOW_MODE=true` to log initiatives to `~/.ashley/shadow_idle.log` instead of sending them. This is the recommended way to tune the idle engine:

```
# Day 1: enable shadow mode
ASHLEY_IDLE_SHADOW_MODE=true ashley

# Day 4: review what Ashley *would have* sent
tail -20 ~/.ashley/shadow_idle.log
# 2026-05-09T14:30:00Z SHADOW initiative="Just checking in — anything on your mind?" context="..."
# 2026-05-09T15:12:00Z SHADOW initiative="Don't forget your 3pm standup!" context="..."

# Adjust weights in EuConfig based on the log, then disable shadow mode.
```

Shadow mode lets you evaluate whether the idle engine is helpful or annoying before it ever interrupts your actual workflow.

### Tool Manager

The Tool Manager is a memory-informed routing layer that sits between Ashley's intent and the Tool Registry. It turns ad-hoc tool selection into a structured, learned decision system.

**Core idea:** instead of the LLM guessing which tool to call from a static description list, the manager actively recommends the best tool based on:
1. **Keyword scoring** — overlap between the task intent and tool descriptions
2. **Past usage memory** — `tool_usage:*` facts in Aurora track success rates and recency
3. **Extension capabilities** — saved extensions (`capability:extension_*`) are first-class citizens in the recommendation

**Two interaction modes:**

| Mode | Trigger | Behavior |
|---|---|---|
| **Explicit consult** | Ashley calls `consult_tool_manager({ intent: "..." })` | Returns ranked recommendation + alternatives + gap analysis |
| **Automatic interception** | Ashley calls an unknown/non-existent tool | Catches error, queries manager, returns redirect suggestion |

**Example flow:**

```
Ashley: "I need to parse this CSV"
→ consult_tool_manager({ intent: "parse CSV file" })
→ Manager checks:
   • Registry: 52 tools available
   • Aurora: tool_usage:run_extension = { count: 12, success_count: 12 }
   • Aurora: capability:extension_csv_reader = { description: "Reads CSV files..." }
→ Returns:
   primary: {
     tool: "run_extension",
     args: { name: "csv_reader", args: {} },
     reasoning: "Extension 'csv_reader' is purpose-built for this task."
   },
   alternatives: [
     { tool: "browser_task", reasoning: "Could use an online parser" }
   ],
   gap: false
```

**Usage recording:** after every tool execution (success or failure), the loop asynchronously sends `RecordToolUsage(tool, intent, success)` to core, which writes to the dedicated `tool_usage` collection in Aurora. This keeps telemetry out of the identity facts (`get_core_profile` strips `tool_usage:` keys) and enables efficient tool-specific queries. Tools that work well for specific intents rise in the recommendation rankings over time.

**Gap detection:** when no tool scores above the 0.25 threshold, the manager returns `gap: true` with suggestions:
- Use `browser_task` to find an online solution
- Use `save_extension` to write a new tool
- Use `plan_and_run` to compose existing tools

This makes Ashley self-improving in a structured way: when she encounters a task she can't handle, the manager tells her exactly how to close the gap.

### Tool Registry

Tools are split across four files:

- **`builtin.ts`** — core agent tools: `remember_fact`, `recall`, `search_chats`, `plan_and_run`, `evaluate_own_response`, `observe_screen`, `run_shortcut`, `notify`, `create_reminder`, `create_commitment`, `mouse_action`, `start_screen_watch`
- **`filesystem.ts`** — jailed file access: `index_filesystem`, `find_file`, `read_file`, `write_file`, `revert_edit` (all constrained to whitelisted roots)
- **`browser.ts`** — PinchTab browser automation (see below)
- **`research.ts`** / **`wiki.ts`** / **`external.ts`** — research tools via Groq Compound and external APIs

### Extensions System

Ashley can write her own tools. The Extensions System is a **self-improving skill slot** — when Ashley encounters a task she'll need to do again, she writes a TypeScript extension, saves it to disk, and remembers it as a capability. Future turns can invoke the extension without rewriting it.

**Two shapes:**

| Shape | Location | Entry Point | Use Case |
|---|---|---|---|
| **Single file** | `~/.ashley/extensions/{name}.ts` | The file itself | Simple utilities (CSV parser, JSON formatter) |
| **Folder** | `~/.ashley/extensions/{name}/` | `index.ts` → `main.ts` → `package.json` main | Multi-file with helpers (imports, shared logic) |

**How it works:**

1. **Creation:** Ashley calls `save_extension({ name, description, code })` for single-file, or `save_extension({ name, description, files: { 'index.ts': '...', 'parser.ts': '...' } })` for folders.
2. **Persistence:** Code is written to `~/.ashley/extensions/`. A capability fact is stored in Aurora: `capability:extension_{name}`.
3. **Execution:** Ashley calls `run_extension({ name, args })`. The manager resolves the entry point, spawns `bun run <entry> <json_args>`, and returns stdout.
4. **Memory:** The Tool Manager sees extensions as first-class tools. When recommending how to parse a CSV, it will suggest `run_extension` with `name: "csv_reader"` because the capability fact matches the intent.

**Example extensions:**

- **`csv_reader.ts`** — reads CSV with quoted fields, custom delimiters, column filtering
- **`json_formatter/`** — `index.ts` imports `./parser.ts`; supports prettify/minify/validate
- **`batch_renamer/`** — regex-based file renaming with dry-run mode

**Security model:**

- **Path jail:** `run_extension` resolves the realpath and rejects anything outside `~/.ashley/extensions/`
- **Self-modification block:** `save_extension` scans code for references to `ashley-agent`, `ashley-core`, `loop.ts`, or `registry.ts` and rejects them
- **Approval required:** `save_extension` requires user approval before writing code to disk
- **Dry-run default:** The `batch_renamer` extension defaults to `dryRun: true` — extensions are encouraged to be safe-by-default

**Why this matters:** Ashley's tool set is no longer fixed at compile time. It grows with usage. The first time she parses a CSV, she writes the extension. The hundredth time, she calls it in 50ms. The Tool Manager remembers which extensions handle which tasks, so Ashley doesn't even need to recall their names — she just describes what she wants, and the manager routes her to the right extension.

---

## Browser Automation

Ashley controls a real Chrome instance via PinchTab — a local daemon that manages isolated browser profiles. Architecture:

```
ashley-agent
    → callBrowserTask()
        → getAshleyInstance()           # PinchTab server at :9867
            → GET /profiles             # find "ashley" profile
            → POST /instances/start     # start headed instance at :9870
        → local ReAct loop (callProviderWithModel)
            → LLM calls BROWSER_TOOLS (snapshot/navigate/find/click/type/...)
            → dispatchBrowserTool() → PinchTab instance REST API
        → on request_user_input / yield_to_human → UserInputRequired exception
            → return early, Chrome stays open on current page
            → user responds, next browser_task call resumes from same page
```

The browser session is persistent across calls — Ashley logs in once, and subsequent tasks find the same logged-in state. PinchTab handles Chrome profile isolation so the "ashley" browser profile is separate from the user's personal browser.

The key design choice: this is a self-contained local ReAct loop using the same LLM infrastructure as the main loop, but with a browser-specific tool set and no access to the main memory system. It runs until the task is done, it hits `maxSteps`, or it needs human input.

### Browser Security Model

The browser is the most dangerous surface in the system — it touches the live web, where PII, credentials, and CAPTCHAs exist. Three defensive layers protect the user:

**1. DOM Scrubber — PII never reaches the LLM**

Before any snapshot/accessibility tree is sent to the LLM, it passes through a deterministic scrubber that replaces sensitive patterns with `[REDACTED_*]` tokens:

| Pattern | Example | Token |
|---|---|---|
| SSN | `123-45-6789` | `[REDACTED_SSN]` |
| Credit card | `4111-1111-1111-1111` | `[REDACTED_CC]` |
| Email | `john@example.com` | `[REDACTED_EMAIL]` |
| Phone | `(555) 123-4567` | `[REDACTED_PHONE]` |
| Currency | `$15,430.50` | `[REDACTED_CURRENCY]` |

The LLM can still reason about the page ("the balance field is loaded") but never sees the actual values. This prevents accidental memorization, log leakage, and prompt injection via DOM content.

**2. Password Gate — Hard block on sensitive fields**

If the LLM calls `type` on an element with `type="password"`, the action is intercepted before reaching PinchTab:

```
LLM: type(ref: "e5", text: "mySecretPassword")
Dispatcher: element e5 has type="password" → BLOCK
Dispatcher: throw UserInputRequired("Security policy prevents typing into password fields...")
```

The user is notified: *"I'm on the login page. Please type your password in the active Chrome window and say 'done' when finished."* The LLM never sees the password. The user types it directly into the browser, then resumes the task.

**3. `yield_to_human` — Explicit surrender for CAPTCHAs and high-stakes forms**

The LLM has an explicit `yield_to_human` tool for situations it should not handle:
- Password fields (defense-in-depth beyond the gate)
- CAPTCHAs, reCAPTCHAs, "I'm not a robot" checkboxes
- Financial forms (wire transfers, stock trades, bill pay)
- Any form where a mistake is irreversible

When `yield_to_human` is called, the browser loop pauses, Chrome stays open, and Ashley sends a message explaining what she needs. The user completes the step in Chrome, says "done", and the task resumes from the same page.

This is the "human-in-the-loop" pattern from RPA: the AI does the tedious navigation and form-filling, and rings the bell when it hits a locked door.

---

## Vision Pipeline

Two separate models, two separate purposes:

| Job | Model | Why |
|---|---|---|
| Store screenshots in memory | CLIP (local, offline) | Embedding + retrieval don't need understanding |
| Describe what's on screen | `llama-4-scout` (Groq, vision) | Description requires understanding |

CLIP is preloaded at boot via `tokio::spawn(vision::clip::preload())` so the first `observe_screen` call doesn't stall waiting for the model to load. The preload runs on Tokio's blocking thread pool (`spawn_blocking`) since model loading is CPU-bound.

---

## Model Matrix

| Role | Model | Rationale |
|---|---|---|
| Main agent loop | `openai/gpt-oss-120b` | Deep reasoning, reliable tool use |
| Reflective judge | `openai/gpt-oss-120b` | Same capability as main — needs to catch what main missed |
| Browser ReAct loop | `openai/gpt-oss-120b` | Complex multi-step reasoning over accessibility trees |
| Vision description | `llama-4-scout-17b` | Only Groq model with vision capability |
| Research / web | `groq/compound` | Built-in search, no custom tool loop needed |
| Idle engine | `llama-3.1-8b-instant` | Fast + cheap, no tools, just 1-3 sentence generation |

`reasoning_content` from `gpt-oss-120b` is suppressed during tool calls (`include_reasoning: false`) because reasoning tokens can corrupt streaming tool argument chunks if emitted in the same response.

---

## Data Flow for a Single Turn

```
User types message
    ↓
AgentLoop.turn()
    ↓
Parallel IPC to core:
  recall(query)             → top-K episodic matches
  get_core_profile()        → all stored facts (including learned patterns)
  get_agenda()              → reminders + commitments
  get_personality_profile() → communication traits
    ↓
Build system prompt (base + time + profile + personality + episodes)
    ↓
LLM call (gpt-oss-120b, full tool list, buffered output)
    ↓
  [no tools] → flush buffer to screen → skip to REFLECT
  [tools]    → discard buffer, dispatch tools concurrently
             → Tool Manager records usage asynchronously
             → Unknown tool? → Manager suggests alternative
             → append results → LLM call again → repeat
    ↓
Freeform escalation check (2 no-tool turns → force plan_and_run)
    ↓
Evaluate enforcement (plan used → force evaluate_own_response)
    ↓
Query Router: simple query? → skip REFLECT + CRITIC
    ↓
REFLECT: judge pass (skip if realtime tools used or simple query)
  → invented/contradicted claims → inject correction → one more LLM call
    ↓
CRITIC: completeness check (skip if simple query)
  → verify response answers user's question
  → verify no tool results were ignored
  → verify no loose ends remain
  → if issues found: silent revision
    ↓
Emit final text to screen
    ↓
Persist turn to core (append_turn)
    ↓
Consolidation worker (next 5-min tick)
  → chunks recent turns → BGE embed → reinforce/create learned patterns
```

## Data Flow for an Idle Initiative

```
Idle timer fires
    ↓
Generate proposed action (joke, nudge, question, etc.)
    ↓
IPC: CalculateExpectedUtility(action_type, base_utility)
    ↓
Core:
  • Fetch recent turns
  • Emotion Engine → valence/arousal
  • SSP → conversation metadata
  • Perceptron → C_int
  • Goal check → P(G|S)
  • Return EU score
    ↓
If EU > 0:
  → Generate message with MODEL_FAST
  → onIdle() → AgentLoop.turn(initiator: "idle")
    → System prompt includes [SYSTEM: IDLE MODE] rules
    → Max 2 ReAct iterations
    → plan_and_run disabled
    → If search tool returns [] → SILENT ABORT, no output
    → If error → SILENT ABORT, no output
  → User responds → implicit feedback recorded
  → IPC: RecordFeedback(response, latency, cost)
  → Bandit Learner updates perceptron weights
If EU ≤ 0:
  → Silently skip. No LLM call. No cost. No interruption.
```

---

## What the Architecture Avoids

- **Mixing reasoning and state** — core never calls an LLM, agent never touches the DB directly
- **Stateful agent** — the agent can crash and restart; the only state loss is the in-flight turn
- **Blind plan execution** — unresolvable step references auto-skip rather than pass `"$.s2.results[0]"` as a literal string to a tool
- **Confident confabulation** — reflective pass checks claims against DB before the response reaches the user; freeform escalation catches reasoning loops
- **Monolithic context window** — profile facts are always present; episodic memory is semantically recalled; personality is maintained separately from facts
- **Static interruption rules** — the EU gatekeeper + bandit learner mean Ashley's interruptibility adapts to your actual behavior, not a hardcoded schedule
- **Unbounded fact growth** — learned patterns decay and prune; Ashley forgets obsolete knowledge just like you do
- **LLM-based gating** — EU decisions run in Rust via ONNX Runtime in <10ms; zero token cost for deciding whether to act
- **3-hour idle search loops** — idle turns have strict abort rules: empty results = silent stop, max 2 ReAct steps, no plan_and_run
- **Incomplete responses** — critic pass verifies the answer actually addresses the user's question and uses all relevant tool results before emission
- **Idle/user confusion** — explicit initiator field distinguishes user requests from autonomous suggestions, preventing sunk-cost hallucination spirals
