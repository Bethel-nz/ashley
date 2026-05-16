# Ashley Architecture — Research Implementation Plan

> Derived from research-driven architectural upgrades (SWAG/ACI gatekeeper, variational PbRL, case-based planning, cognitive parameters, epistemic overlay, cognitive load-aware forgetting, value drift monitoring).

---

## Completed Phases

### Phase 1: SWAG + ACI Gatekeeper ✅
- **File**: `ashley-core/src/eu/perceptron.rs`
- 3-layer MLP (735 params), exact dense covariance via Welford's online algorithm
- Cholesky sampling, Box-Muller normal quantile
- Adaptive Conformal Inference with online gradient descent `alpha_{t+1} = alpha_t + eta * (miscovered - alpha_t)`
- 4-tier autonomy routing: `T1_Silent` / `T2_Notify` / `T3_Verify` / `T4_Inform`
- Backward-compatible JSON persistence (v1 2-layer weights fall back to defaults)

### Phase 2: Variational PbRL + EWC ✅
- **File**: `ashley-core/src/eu/bandit.rs`
- Replaced LinUCB with 752-parameter variational reward head (mean + log_var outputs)
- Implicit preference pair generation from feedback history
- Bradley-Terry cross-entropy loss
- EWC with slow-moving prior (EMA 0.99) and diagonal Fisher penalty

### Phase 3: Case-Based Planning ✅
- **Files**: `memory/plan_cases.rs`, `memory/schema.rs`, `ipc/protocol.rs`, `ipc/handler.rs`
- `plan_cases` Aurora collection with cosine-similarity retrieval
- IPC endpoints: `StorePlanCase`, `RetrievePlanCase`, `UpdatePlanCaseOutcome`
- Goal embeddings provided by TypeScript agent (BGE), not computed in Rust
- Parameterized success/fail counts
- Tests: 6 plan_cases tests pass

### Phase 4: Cognitive Parameters + Epistemic Overlay ✅
- **Files**: `memory/cognitive_params.rs`, `eu/cognitive.rs`, `eu/mod.rs`, `ipc/handler.rs`
- 7 cognitive parameters tracked in Aurora: risk_aversion, loss_aversion, time_preference, epistemic_trust, interruption_tolerance, correction_rate, belief_consistency
- CODA log-odds belief updates from feedback events
- Epistemic trust scaling for learning rates (trust × affect gating)
- `ObserveCognitive` + `GetCognitiveProfile` IPC endpoints

### Phase 5: Cognitive Load-Aware Forgetting ✅
- **Files**: `eu/cognitive.rs`, `worker/consolidation.rs`, `ipc/protocol.rs`, `ipc/handler.rs`
- `compute_engagement_score()` from conversation turns (questions, length, tool use, corrections)
- Engagement-adjusted decay rate: high engagement → slower forgetting
- Engagement-boosted reinforcement: high engagement → stronger pattern formation
- `PruneMemory` IPC endpoint for user-driven forgetting

### Phase 6: Value Drift Monitoring ✅
- **Files**: `eu/drift.rs`, `worker/consolidation.rs`, `ipc/protocol.rs`, `ipc/handler.rs`
- Keyword-based drift detection (brevity, proactivity, interruption tolerance)
- Confidence scoring with evidence thresholds (min 3 signals, threshold 0.75)
- `GetValueDrift`, `ConfirmDrift`, `DismissDrift` IPC endpoints
- Drift detection integrated into consolidation worker cycle
- No automatic overwrite — requires explicit user confirmation

### Reactive Query Migration ✅
- **File**: `main.rs`
- Replaced polling-based summarizer + consolidation with Aurora PubSub listeners
- `db.listen("conversation_turns")` triggers workers on insert events
- Debounced: summarizer every 5 inserts, consolidation every 10 inserts
- Hooks remain timer-based (presence checks are inherently periodic)
- Fallback timer jobs still scheduled for idle periods

### Tool Proposal Fix ✅
- **File**: `ashley-agent/src/tools/builtin.ts`
- `propose_tool` was listed in meta group but never registered in `ToolRegistry`
- Fixed: Added full `registry.register()` with schema + IPC bridge call
- Flow: LLM → `propose_tool` → Rust `proposed_tools` collection (dry_run) → user `approve_tool` → live

### Minutes Cleanup ✅
- **Removed**: `extras/minutes/` directory (whisper-guard, minutes-core, sdk, reader, assets, scripts, mcp)
- **Removed**: `whisper-guard` and `minutes-core` dependencies from `ashley-core/Cargo.toml`
- **Reason**: Using ElevenLabs (`@elevenlabs/elevenlabs-js`) for voice; minutes was dead code
- **Impact**: TS tests went from 1 fail + 1 error → 0 fail + 0 error

### Aurora 0.6.3 + Schema Cleanup ✅
- **Dependency**: Aurora DB upgraded to `0.6.3`
- **Fixed**: `plan_cases` uses native `Int!` counts again (`success_count`, `fail_count`)
- **Fixed**: removed redundant `@indexed` from `@unique` fields (`facts.key`, `people.name`, `tool_usage.tool`)

### Drift Signal Persistence ✅
- **File**: `worker/consolidation.rs`
- Pending drift signals are persisted under `drift_signals:pending`
- `GetValueDrift`, `ConfirmDrift`, and `DismissDrift` can operate across consolidation cycles

---

## Current Test Count
- **Rust core**: 214 passed, 0 failed, 1 ignored
- **TypeScript agent**: 141 passed, 5 skip, 0 fail, 0 error
- **Total**: 355 passing tests

---

## Known Issues & Findings

### Tool usage learning is still RPC-driven
- `tool_usage` exists as a dedicated Aurora collection and now tracks:
  - total count
  - success count
  - failure count
  - repeated error buckets keyed by SHA-256 of normalized error message
- Remaining gap: tool usage is still recorded through the `RecordToolUsage` RPC path.
- Target: listen on the `tool_usage` collection and feed success/error-rate changes into Ashley's core learning loop, so repeated failures can lower tool confidence or trigger tool-repair / skill-writing behavior.

---

## Tool Routing Architecture

### TypeScript Agent Side (`ashley-agent/src/`)
1. **ToolRegistry** (`tools/registry.ts`): `Map<string, ToolDefinition>` holding all tools
2. **Dynamic loading** (`loop.ts`): Only `CORE_TOOLS` + keyword-matched groups visible per turn
3. **ReAct loop**: LLM calls tools → `registry.dispatch()` → IPC to Rust → results fed back
4. **Approval gate**: Serialized queue for approval prompts (no UI overwrite)
5. **Tool Manager**: Handles unknown tool redirects + usage recording

### Rust Core Side (`ashley-core/src/`)
- All tools implemented as IPC handlers in `ipc/handler.rs`
- Tools are stateless request/response over Unix socket
- No polling — pure event-driven

---

## Propose Tool Flow

### Before Fix (Broken)
- `propose_tool` listed in meta tool group but **not registered** in `ToolRegistry`
- LLM could request it but dispatch would fail with "Unknown tool"

### After Fix
- `propose_tool` now registered in `builtin.ts` with `requiresApproval: true`
- Flow: LLM calls `propose_tool` → agent sends `ProposeTool` IPC → Rust stores in `proposed_tools` collection (dry_run mode) → user approves via `approve_tool` → status flips to live

---

## Quick Fixes (Next Session)

1. **Reactive query for tool_usage** — listen on `tool_usage` collection instead of relying only on `RecordToolUsage` RPC
2. **Tool repair loop** — when a tool/error hash crosses a threshold, propose repair or generate/update a skill for that recurring failure mode
3. **Plan executor telemetry** — record tool usage for DAG executor steps, not only direct ReAct tool calls

---

## Dependencies
- Aurora DB: `0.6.3`
- All other deps stable
