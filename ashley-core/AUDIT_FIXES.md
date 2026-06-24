# Decision Engine v2 — Audit Fix Spec

Audience: implementing LLM working in `ashley-core`. These are confirmed findings from a code audit
against the v2 spec. Fix in the order given. Keep the existing test suite green; each fix lists its
acceptance criteria. Do not refactor beyond what each item requires.

---

## C2. SWAG variance formula is wrong (fix first, both copies)

**Files:** `src/eu/engine.rs:165-174`, `src/eu/perceptron.rs:112-120`

`swag_mean` / `swag_sq_mean` are EMAs (the moment update at `engine.rs:719-724` is correct), but the
variance read path divides them by `swag_count` as if they were running sums:

```rust
let var = (self.swag_sq_mean[i] / count_f - (self.swag_mean[i] / count_f).powi(2)).max(0.0) + SWAG_REGULARIZATION;
```

This makes variance a monotone count-decay signal, blind to weight disagreement; at high count it
collapses to the 1e-4 floor and the router is permanently "confident". Correct formula:

```rust
let var = (self.swag_sq_mean[i] - self.swag_mean[i] * self.swag_mean[i]).max(0.0) + SWAG_REGULARIZATION;
```

Also: `swag_sq_mean` is initialized/reset to **zero** (`engine.rs:105`, `engine.rs:794`,
`perceptron.rs:79`, `perceptron.rs:416`). With the corrected formula that clamps variance to ~0 early.
Initialize and reset it to the element-wise square of the current weights (`w ⊙ w`).

**Accept:** alternating contradictory rewards on the same input keep variance elevated as
`swag_count` grows past ~200 (add this test); consistent training shrinks it; existing tier-routing
tests still pass.

## C3. Offline cost-head training does gradient ASCENT

**File:** `src/eu/engine.rs` — `consolidate()` cost-head block (lines ~651-687) and
`backprop_encoder` (lines ~732-790).

`task_grad` is dLoss/dw for MSE, but updates are `w += lr * (task_grad + ewc_grad)`. The EWC term is
already in descent form (`-λF(w-prior)`), so the task term must be negated: `w += lr * (-task_grad + ewc_grad)`
(or negate `dz_cost` once at the top). The reward head is CORRECT as-is (Bradley-Terry ascent on
log-likelihood) — do not touch it.

**Accept:** a test where consolidate() runs on records with Accepted outcomes (cost target 0.2)
drives `cost_forward` output DOWN toward the target, and Rejected (0.8) drives it up.

## C1. Phase 1 safety ceiling is never enforced

**Files:** `src/ipc/handler.rs:1101-1182`, `src/eu/mod.rs::calculate`, `src/eu/action_class.rs`

`classify_action` / `apply_policy_ceiling` / `TrustUnlockState` have zero callers outside their own
tests. Wire them:

1. Add `action_class: Option<String>` to the `CalculateExpectedUtility` IPC request (version the
   message; document at top of file). Fall back to `classify_action(action_type)` when absent;
   unknown → `Destructive` (fail closed — already the default arm).
2. In `calculate()` after `route_tier`, apply `final_tier = model_tier.min(effective_ceiling)` using
   `TrustUnlockState::effective_ceiling`. Return both `assigned_tier` and `policy_ceiling` in
   `ExpectedUtilityResult`.
3. Persist `TrustUnlockState` as an Aurora fact (e.g. `trust_unlock_state`); load in the handler
   alongside `eu_engine_state`, record outcomes in the `RecordFeedback` path.

**Accept:** the action_class.rs ceiling tests now have an integration twin: a `calculate()` call for
a destructive action with an artificially confident engine still returns at most T3_Verify.

## C4. Decision log never receives a record

**Files:** `src/ipc/handler.rs` (`CalculateExpectedUtility`, `RecordFeedback`),
`src/memory/decision_log.rs`

`DecisionLog::append` / `check_counterfactual` have no live callers, so `decisions.jsonl` is always
empty and consolidation replays nothing. Wire:

1. In `calculate_eu`, append a `DecisionRecord` (features, action_type, action_class, model
   score/variance, assigned tier, policy ceiling, `executed = tier permits execution`). Return the
   record id to the agent.
2. In `RecordFeedback`, fill the `Outcome` via `record_outcome` (carry the record id through IPC).
3. Add an IPC message for user-initiated actions so `check_counterfactual` can run (or call it on
   every incoming user-action report).
4. While here, fix `decision_log.rs:81`: only suppressed records (`!executed`) should enter
   `open_records`.
5. Fix the Jaccard match at `decision_log.rs:142`: spec is same tool name AND Jaccard ≥ 0.5 over
   ARGUMENT tokens — currently it compares `rec.action_type` against the raw args string. The record
   needs to store its own args/target tokens to compare against.

**Accept:** an end-to-end test: calculate → suppressed → matching manual action via IPC →
`manual_followup = true` on the persisted record.

## M1. Engine input is 10-dim with the old architecture; trajectory is dead code

**Files:** `src/eu/engine.rs`, `src/eu/trajectory.rs`, `src/eu/mod.rs`

Spec: input 30 (`[x | fast | fast-slow]` from `TrajectoryTracker`), single hidden layer 30→32 ReLU,
head A 32→1 sigmoid, head B 32→2. Currently `INPUT_DIM=10` with the legacy 26→16 double layer, and
`pad_features` silently truncates. Do the dim/architecture change once, in `DecisionEngine`:

1. Own a `TrajectoryTracker` in `EuConfig` (persist it in the engine JSON).
2. `calculate()`: update tracker with the 10-dim base vector, feed `build_features()` (30) to the
   engine; store the 30-dim vector in `DecisionRecord.features`.
3. Bump engine JSON `version` to 2; on loading version ≤ 1, reinitialize weights (Xavier) and log a
   warning — do NOT migrate old weights.
4. Update SWAG param count and flatten/unflatten accordingly.

**Accept:** trajectory tests unchanged; new test that two calls with identical instantaneous features
but different EMA history produce different cost scores; serialized engine state < 100 KB.

## C5. Drift detection cannot fire at runtime

**Files:** `src/ipc/handler.rs:1152`, `src/eu/mod.rs:254`, `src/eu/drift.rs`,
`src/worker/consolidation.rs:179-222`

Three independent problems:

1. **Statelessness:** `ExpectedUtilityCalculator` (and its `DriftMonitor`) is constructed fresh per
   IPC request, and `CodaEngine::default()` fresh per feedback call (`mod.rs:254`) — beliefs reset to
   logit 0 every event; CUSUM needs ≥10 observations in one instance so it can never fire. Make
   `CodaEngine` beliefs and `DriftMonitor`/`CusumState` serializable (serde) and persist them as
   Aurora facts, loaded/saved in the feedback path. (Preferred long-term: a long-lived calculator in
   handler state; pick whichever is less invasive but SAY which you did.)
2. **Nonsense evidence in consolidation:** `consolidation.rs:197-207` matches user text against
   pattern keys that are hex hashes — never true. Delete this block. Consolidation's CUSUM sweep
   should replay the persisted belief evidence deltas, not invent evidence from pattern keys.
3. **Keyword regression:** `drift.rs::detect_drift` (lines 225-261) reintroduces keyword lists with
   substring matching (`contains("no")` matches "know"/"now"). Phase 7 mandates deleting keyword
   drift entirely. Remove `detect_drift`; the only evidence source is
   `Belief::update` deltas via `observe_evidence`.
4. **Confirm semantics:** on `confirm_drift`, reset the belief logit toward 0 (`logit *= 0.25`) —
   currently `reset_belief_logit` (drift.rs:216) returns a hardcoded constant nobody applies.

**Accept:** port of the spec test — 30 positive then 10 negative deltas across TWO process restarts
(serialize/deserialize in between) still flags exactly one drift; confirm shrinks the persisted
belief logit.

## M2. Consolidation trains on a 200-record tail; retention can never trigger; unsafe rewrite

**Files:** `src/worker/consolidation.rs:274-319`, `src/memory/decision_log.rs`

- `DecisionLog::new` keeps only the last 200 records in memory; `do_engine_consolidation` trains on
  that and checks `records.len() > 5000` — unreachable. Add `DecisionLog::load_all()` for
  consolidation-time use; train on the full buffer; let `DecisionLog::consolidate()` (which already
  does temp+rename) handle retention instead of the duplicate `File::create` path at
  `consolidation.rs:311`. Add fsync before rename in `consolidate()`.
- Delete the fake idempotency scaffolding (`before_weight_sum` / `weight_changed`,
  consolidation.rs:279-295) and add a real test: consolidate twice on an unchanged buffer; second
  run's weight delta < epsilon.

## M4. Label weights (1.0 / 0.25) unimplemented

**File:** `src/eu/engine.rs::consolidate`

Expired-suppression records (closed as `Neutral`, `manual_followup=false`, `executed=false`) must be
treated as weak positives FOR suppression with gradient weight 0.25; explicit feedback weighs 1.0.
Currently Neutral maps to a 0.5 cost target. Encode: executed+Accepted → 0.2 @ 1.0;
executed+Rejected → 0.8 @ 1.0; suppressed+manual_followup → 0.2 @ 1.0 ("should have acted");
suppressed+expired → 0.8 @ 0.25 (weak "suppression was right" — note this is a HIGH-cost label,
agreeing with the decision not to act). Multiply the per-example lr by the weight.

## M5. SWAG sampling nonces overlap across calls

**Files:** `src/eu/engine.rs:180-183`, `src/eu/perceptron.rs:126-129`

`nonce = rng_call_counter + s` while the counter also increments per sample → consecutive calls reuse
~half the same seeds (call 1: 0,2,4,…58; call 2: 30,32,…88). Use
`nonce = call_counter * NUM_SWAG_SAMPLES + s` and increment `call_counter` once per call.

**Accept:** test that two consecutive `score_with_uncertainty` calls on the same input do not produce
an identical sample vector.

## M6. Online preference training re-grinds one stale pair

**File:** `src/eu/engine.rs:402-422`

`try_form_preference_pair` has a dead if/else (both arms identical) and returns the same
latest-accept/latest-reject pair on every feedback event, re-training it repeatedly. Only form a pair
when the NEWEST event participates (i.e., the just-recorded event is one side); otherwise skip.
Remove the dead branch.

## M7. Cognitive learning-rate scaling is silently dropped

**File:** `src/eu/mod.rs:252-295, 361`

`process_feedback_cognitive` computes a trust/affect-scaled learning rate and passes it to
`apply_feedback_update`, which ignores `_learning_rate_override`. Thread it through to the reward
head update (scale the lr used in `train_reward_head`).

## M9. Trust-unlock rate should be windowed; consolidation bookkeeping missing

**Files:** `src/eu/action_class.rs:142-148`, `src/worker/consolidation.rs`

Lifetime `accepted_count/total_outcomes` makes re-unlock after one rejection asymptotically hard.
Use acceptance rate over the last 25 outcomes (keep the existing zero-rejections-in-last-10 rule and
instant re-lock). Run trust-unlock bookkeeping from class statistics during consolidation (Phase 8
step 5) and persist the state (see C1.3).

## Small (batch into one commit)

- `src/eu/affect.rs:184`: `"does not work"` is checked via `negative_words.contains(phrase)` but only
  `"doesn't work"` is in the list — check both phrases directly, drop the redundant `contains` guard.
- `src/eu/affect.rs:120-140`: `"!!!"` in the `high_arousal` token list can never match post-trim —
  remove (punctuation logic already covers it).
- `src/eu/cognitive.rs:258-268`: correction signals still substring-match (`contains("fix")` hits
  "prefix") — use the same whole-word tokenization as the question-word fix above it.
- `src/eu/perceptron.rs:318-359`: `(w3, b3)` computed twice (second block shadows the first) — delete
  the dead first computation.
- `src/eu/drift.rs`: `evidence_count` hardcoded to 10; `confidence` is `.max(flag_threshold)` so it's
  always ≥ 0.75 — make both real or remove from the struct.

## Phase 9 (after all of the above)

`src/eu/eval.rs` does not exist. Build the prequential replay evaluator per the v2 spec §Phase 9 —
synthetic fixtures (consistent / noisy / preference-shift / vacation-gap), tier-match rate,
dangerous-miss rate (assert 0 by construction), missed-opportunity count, turns-to-recover. This is
the integration gate; nearly every bug above would have been caught by it.

## Explicitly do NOT

- Touch the reward-head Bradley-Terry sign (it is correct ascent).
- Migrate old weights across the 10→30 dim change (reinit per spec).
- Add crate dependencies or change the ashley-agent/ashley-core process split.
- Keep `Gatekeeper` (perceptron.rs) beyond parity: once C2/M5 are fixed in `engine.rs` and the legacy
  JSON migration path is preserved, delete the duplicated SWAG/routing code from `perceptron.rs`
  rather than fixing it twice (keep `AutonomyTier`, `normal_quantile`, and `from_json` needed by
  `load_legacy`).
