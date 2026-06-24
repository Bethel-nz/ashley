# Emotion Classifier Head Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the zero-shot anchor-prototype emotion scoring in `ashley-core` with a trained logistic-regression head on top of memvid's own BGE/GTE embedder, trained on the GoEmotions dataset, so per-turn affect detection no longer depends on hand-written anchor sentences (and the keyword lexicon becomes a rarely-hit last resort).

**Architecture:** A new `train-emotion-head` subcommand of the `ashley-core` binary downloads GoEmotions (58k labeled Reddit comments, the same 28-emotion taxonomy already used by `ANCHOR_SENTENCES`), embeds every text through the *exact same* `EmotionEngine::embed_text` path Ashley uses at runtime (zero train/serve embedding mismatch — this is the whole reason we train in-process instead of Colab), trains a multi-label logistic-regression head (dims×28 weights), and exports it to a versioned JSON asset. At runtime, `EmotionEngine` loads the head when its model name matches the active embedder and scores emotions via one matrix-vector multiply; the existing prototype-cosine path remains as fallback, and the `affect.rs` lexicon remains the final fallback (per v2 spec §10 — do NOT delete it).

**Tech Stack:** Rust only. Existing deps: `reqwest` (download), `serde_json` (export), `tempfile` (dev-dep, tests). No new crates, no Python, no new ONNX models — the head is ~29k f32 parameters.

**Context for the implementer (read first):**
- `ashley-core` is a **binary-only crate** (no lib target). The trainer CANNOT be a `src/bin/*.rs` file — it must be a module called from `src/main.rs` via a subcommand.
- The embedder default is `EmbedModel::Large` (GTE-large, 1024 dims), overridable via `ASHLEY_EMBED_MODEL` env (`small`=384, `base`=768). See `src/eu/emotion_engine.rs:27-49`.
- `EmotionEngine::embed_text(&self, &str) -> Vec<f32>` is already public (used by `src/worker/consolidation.rs:139`). The engine has a synthetic-hash fallback when the ONNX model isn't downloaded — the trainer MUST refuse to train on synthetic embeddings (Task 5 adds an accessor to check).
- The 28 label names in `ANCHOR_SENTENCES`, `VALENCE_WEIGHTS`, and `AROUSAL_WEIGHTS` (`emotion_engine.rs:140-236`) match GoEmotions' `emotions.txt` names exactly. Always map labels **by name**, never by index position in our tables.
- Concurrent work warning: another task is currently modifying `src/eu/engine.rs`, `perceptron.rs`, `drift.rs`, `mod.rs`, `ipc/handler.rs` per `ashley-core/AUDIT_FIXES.md`. This plan only touches `emotion_engine.rs`, two new files, and `main.rs` — work on a branch and expect a trivial merge.
- Match house style: flattened weight `Vec<f32>`, explicit loops, no allocation in hot paths, tests in-module at the bottom of each file.

**File structure:**
- Create: `ashley-core/src/eu/emotion_head.rs` — `EmotionHead` struct, inference, JSON load/save. Runtime + trainer both use it.
- Create: `ashley-core/src/eu/emotion_trainer.rs` — dataset download, TSV parsing, embedding cache, training loop, eval, export. Only reached via the subcommand.
- Modify: `ashley-core/src/eu/mod.rs` — register the two modules.
- Modify: `ashley-core/src/main.rs:27` — subcommand dispatch before the normal daemon startup.
- Modify: `ashley-core/src/eu/emotion_engine.rs` — optional `head` field, used in scoring when present; two small public accessors.
- Generated artifact (committed): `ashley-core/assets/emotion_head.gte-large.json` (~300 KB).

---

### Task 1: `EmotionHead` — struct, inference, JSON round-trip

**Files:**
- Create: `ashley-core/src/eu/emotion_head.rs`
- Modify: `ashley-core/src/eu/mod.rs` (add `pub mod emotion_head;` to the module list at lines 20-30)

- [ ] **Step 1: Create the module with failing tests**

Create `ashley-core/src/eu/emotion_head.rs`:

```rust
// ashley-core/src/eu/emotion_head.rs
//
// Trained multi-label logistic-regression head over BGE/GTE embeddings.
// Produced by the `train-emotion-head` subcommand (see emotion_trainer.rs),
// consumed by EmotionEngine at runtime. Replaces zero-shot anchor-prototype
// cosine scoring with learned weights (GoEmotions, 28 labels).
//
// Layout: w is flattened [dims * n_labels], row-major by embedding dim:
//   z_k = b[k] + sum_i( emb[i] * w[i * n_labels + k] )

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const HEAD_VERSION: u64 = 1;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct EmotionHead {
    pub version: u64,
    /// Embedder this head was trained against, e.g. "gte-large".
    /// MUST match EmbedModel::as_str() of the active embedder or the head is unusable.
    pub model: String,
    pub dims: usize,
    /// Label order is the dataset's emotions.txt order; score() keys outputs by these names.
    pub labels: Vec<String>,
    pub w: Vec<f32>, // dims * labels.len()
    pub b: Vec<f32>, // labels.len()
    /// Test-set macro-F1 recorded at export time (diagnostics only).
    pub macro_f1: f32,
    pub trained_at: String, // rfc3339
}

impl EmotionHead {
    /// Sigmoid probability per label. `embedding` must have `self.dims` elements.
    pub fn score(&self, embedding: &[f32]) -> HashMap<String, f32> {
        let n = self.labels.len();
        let mut out = HashMap::with_capacity(n);
        for k in 0..n {
            let mut z = self.b[k];
            for i in 0..self.dims {
                z += embedding[i] * self.w[i * n + k];
            }
            out.insert(self.labels[k].clone(), sigmoid(z));
        }
        out
    }

    /// Raw logits in label order (used by the trainer's gradient step).
    pub fn logits(&self, embedding: &[f32]) -> Vec<f32> {
        let n = self.labels.len();
        let mut z = self.b.clone();
        for i in 0..self.dims {
            let e = embedding[i];
            for k in 0..n {
                z[k] += e * self.w[i * n + k];
            }
        }
        z
    }

    pub fn zeros(model: &str, dims: usize, labels: Vec<String>) -> Self {
        let n = labels.len();
        Self {
            version: HEAD_VERSION,
            model: model.to_string(),
            dims,
            labels,
            w: vec![0.0f32; dims * n],
            b: vec![0.0f32; n],
            macro_f1: 0.0,
            trained_at: chrono::Utc::now().to_rfc3339(),
        }
    }

    pub fn to_json_string(&self) -> String {
        serde_json::to_string(self).expect("EmotionHead serializes")
    }

    /// Returns None (with a warning) on parse failure, version mismatch,
    /// or internally inconsistent dimensions — callers fall back to prototypes.
    pub fn from_json_str(s: &str) -> Option<Self> {
        let head: Self = match serde_json::from_str(s) {
            Ok(h) => h,
            Err(e) => {
                eprintln!("[eu:emotion] head JSON parse failed: {e}");
                return None;
            }
        };
        if head.version != HEAD_VERSION {
            eprintln!(
                "[eu:emotion] head version {} != supported {}, ignoring",
                head.version, HEAD_VERSION
            );
            return None;
        }
        let n = head.labels.len();
        if n == 0 || head.w.len() != head.dims * n || head.b.len() != n {
            eprintln!("[eu:emotion] head has inconsistent dims, ignoring");
            return None;
        }
        Some(head)
    }
}

pub fn sigmoid(z: f32) -> f32 {
    1.0 / (1.0 + (-z).exp())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tiny_head() -> EmotionHead {
        let mut h = EmotionHead::zeros("test-model", 3, vec!["joy".into(), "anger".into()]);
        // w layout: [dim0:(joy,anger), dim1:(joy,anger), dim2:(joy,anger)]
        h.w = vec![1.0, -1.0, 0.5, 0.0, 0.0, 2.0];
        h.b = vec![0.0, -1.0];
        h
    }

    #[test]
    fn test_score_known_values() {
        let h = tiny_head();
        let emb = [1.0f32, 2.0, 0.0];
        // z_joy = 0 + 1*1 + 2*0.5 + 0*0 = 2.0 ; z_anger = -1 + 1*-1 + 0 + 0 = -2.0
        let s = h.score(&emb);
        assert!((s["joy"] - sigmoid(2.0)).abs() < 1e-6);
        assert!((s["anger"] - sigmoid(-2.0)).abs() < 1e-6);
    }

    #[test]
    fn test_logits_match_score() {
        let h = tiny_head();
        let emb = [0.3f32, -0.7, 1.2];
        let z = h.logits(&emb);
        let s = h.score(&emb);
        assert!((s["joy"] - sigmoid(z[0])).abs() < 1e-6);
        assert!((s["anger"] - sigmoid(z[1])).abs() < 1e-6);
    }

    #[test]
    fn test_json_roundtrip() {
        let h = tiny_head();
        let restored = EmotionHead::from_json_str(&h.to_json_string()).unwrap();
        assert_eq!(restored.w, h.w);
        assert_eq!(restored.b, h.b);
        assert_eq!(restored.labels, h.labels);
        assert_eq!(restored.model, "test-model");
    }

    #[test]
    fn test_bad_json_rejected() {
        assert!(EmotionHead::from_json_str("{not json").is_none());
        // wrong w length
        let mut h = tiny_head();
        h.w.pop();
        assert!(EmotionHead::from_json_str(&h.to_json_string()).is_none());
        // wrong version
        let mut h2 = tiny_head();
        h2.version = 99;
        assert!(EmotionHead::from_json_str(&h2.to_json_string()).is_none());
    }
}
```

- [ ] **Step 2: Register the module**

In `ashley-core/src/eu/mod.rs`, in the `pub mod` block (alphabetical, after `emotion_engine`):

```rust
pub mod emotion_head;
```

- [ ] **Step 3: Run the tests**

Run: `cargo test emotion_head -- --nocapture`
Expected: 4 passed.

- [ ] **Step 4: Commit**

```bash
git add src/eu/emotion_head.rs src/eu/mod.rs
git commit -m "feat(eu): EmotionHead trained-classifier struct with JSON round-trip"
```

---

### Task 2: GoEmotions dataset — download and TSV parsing

**Files:**
- Create: `ashley-core/src/eu/emotion_trainer.rs`
- Modify: `ashley-core/src/eu/mod.rs` (add `pub mod emotion_trainer;`)

- [ ] **Step 1: Create the trainer module with the parser and failing tests**

Create `ashley-core/src/eu/emotion_trainer.rs`:

```rust
// ashley-core/src/eu/emotion_trainer.rs
//
// Offline trainer for EmotionHead. Reached ONLY via the `train-emotion-head`
// subcommand in main.rs — never in the daemon's runtime path.
//
// Pipeline: download GoEmotions simplified TSVs → embed every text through
// the SAME memvid embedder Ashley uses at runtime → cache embeddings to disk
// → train multi-label logistic regression → evaluate vs the prototype
// baseline → export assets/emotion_head.<model>.json.
//
// GoEmotions simplified format (google-research/goemotions/data/{train,dev,test}.tsv):
//   <text> \t <comma-separated label indices 0..27> \t <comment id>
// Label index meanings come from emotions.txt in the same directory (28 lines).

use super::emotion_head::{sigmoid, EmotionHead};
use anyhow::{bail, Context, Result};
use std::path::{Path, PathBuf};

const GOEMOTIONS_BASE: &str =
    "https://raw.githubusercontent.com/google-research/google-research/master/goemotions/data";
const SPLITS: &[&str] = &["train.tsv", "dev.tsv", "test.tsv"];
pub const N_LABELS: usize = 28;

/// One dataset example: raw text + multi-label mask (bit k set = label k applies).
#[derive(Clone, Debug, PartialEq)]
pub struct Example {
    pub text: String,
    pub label_mask: u32,
}

/// Parse one simplified-format TSV line. Returns None for malformed lines
/// (logged by the caller) rather than failing the whole load.
pub fn parse_tsv_line(line: &str) -> Option<Example> {
    let mut parts = line.split('\t');
    let text = parts.next()?.trim();
    let labels = parts.next()?.trim();
    if text.is_empty() || labels.is_empty() {
        return None;
    }
    let mut mask: u32 = 0;
    for tok in labels.split(',') {
        let idx: u32 = tok.trim().parse().ok()?;
        if idx as usize >= N_LABELS {
            return None;
        }
        mask |= 1 << idx;
    }
    Some(Example {
        text: text.to_string(),
        label_mask: mask,
    })
}

pub fn parse_tsv(content: &str) -> Vec<Example> {
    let mut out = Vec::new();
    let mut skipped = 0usize;
    for line in content.lines() {
        if line.trim().is_empty() {
            continue;
        }
        match parse_tsv_line(line) {
            Some(ex) => out.push(ex),
            None => skipped += 1,
        }
    }
    if skipped > 0 {
        eprintln!("[trainer] skipped {skipped} malformed TSV lines");
    }
    out
}

/// Parse emotions.txt (one label name per line, index = line number).
pub fn parse_labels(content: &str) -> Result<Vec<String>> {
    let labels: Vec<String> = content
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    if labels.len() != N_LABELS {
        bail!("expected {N_LABELS} labels in emotions.txt, got {}", labels.len());
    }
    Ok(labels)
}

/// Download a file to `dest` if not already present. Returns the local path.
async fn fetch_cached(url: &str, dest: &Path) -> Result<PathBuf> {
    if dest.exists() {
        return Ok(dest.to_path_buf());
    }
    eprintln!("[trainer] downloading {url}");
    let body = reqwest::get(url)
        .await
        .with_context(|| format!("GET {url}"))?
        .error_for_status()
        .with_context(|| format!("GET {url}"))?
        .text()
        .await?;
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(dest, &body)?;
    Ok(dest.to_path_buf())
}

/// Download all splits + emotions.txt into `cache_dir`.
/// Returns (labels, train, dev, test).
pub async fn load_dataset(
    cache_dir: &Path,
) -> Result<(Vec<String>, Vec<Example>, Vec<Example>, Vec<Example>)> {
    let labels_path =
        fetch_cached(&format!("{GOEMOTIONS_BASE}/emotions.txt"), &cache_dir.join("emotions.txt"))
            .await?;
    let labels = parse_labels(&std::fs::read_to_string(labels_path)?)?;

    let mut splits = Vec::with_capacity(3);
    for name in SPLITS {
        let p = fetch_cached(&format!("{GOEMOTIONS_BASE}/{name}"), &cache_dir.join(name)).await?;
        splits.push(parse_tsv(&std::fs::read_to_string(p)?));
    }
    let test = splits.pop().unwrap();
    let dev = splits.pop().unwrap();
    let train = splits.pop().unwrap();
    eprintln!(
        "[trainer] dataset loaded: train={} dev={} test={}",
        train.len(),
        dev.len(),
        test.len()
    );
    Ok((labels, train, dev, test))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_single_label_line() {
        let ex = parse_tsv_line("That game hurt.\t25\teew5j0j").unwrap();
        assert_eq!(ex.text, "That game hurt.");
        assert_eq!(ex.label_mask, 1 << 25);
    }

    #[test]
    fn test_parse_multi_label_line() {
        let ex = parse_tsv_line("So proud and happy!\t17,21\tabc123").unwrap();
        assert_eq!(ex.label_mask, (1 << 17) | (1 << 21));
    }

    #[test]
    fn test_parse_rejects_bad_lines() {
        assert!(parse_tsv_line("no labels here").is_none());
        assert!(parse_tsv_line("text\tnotanumber\tid").is_none());
        assert!(parse_tsv_line("text\t99\tid").is_none()); // out of range
        assert!(parse_tsv_line("\t5\tid").is_none()); // empty text
    }

    #[test]
    fn test_parse_tsv_skips_malformed() {
        let content = "good line\t0\tid1\n\nbad line without tabs\nanother\t3,7\tid2\n";
        let examples = parse_tsv(content);
        assert_eq!(examples.len(), 2);
        assert_eq!(examples[1].label_mask, (1 << 3) | (1 << 7));
    }

    #[test]
    fn test_parse_labels_requires_28() {
        let ok: String = (0..28).map(|i| format!("label{i}\n")).collect();
        assert_eq!(parse_labels(&ok).unwrap().len(), 28);
        assert!(parse_labels("only\nthree\nlabels\n").is_err());
    }
}
```

- [ ] **Step 2: Register the module**

In `ashley-core/src/eu/mod.rs`:

```rust
pub mod emotion_trainer;
```

- [ ] **Step 3: Run the tests**

Run: `cargo test emotion_trainer -- --nocapture`
Expected: 5 passed. (`load_dataset`/`fetch_cached` are exercised in Task 6's live run, not unit tests — no network in tests.)

If the build complains about unused functions, that resolves in Task 5 when `run_training` calls them; do not add `#[allow(dead_code)]`.

- [ ] **Step 4: Commit**

```bash
git add src/eu/emotion_trainer.rs src/eu/mod.rs
git commit -m "feat(eu): GoEmotions dataset download + TSV parsing for emotion trainer"
```

---

### Task 3: Embedding cache (binary, resumable)

Embedding ~54k texts through GTE-large on CPU takes tens of minutes; training iterations must not re-pay that. Cache `(label_mask, embedding)` records in a flat binary file per split per model.

**Files:**
- Modify: `ashley-core/src/eu/emotion_trainer.rs` (append below `load_dataset`)

- [ ] **Step 1: Add cache write/read with failing tests**

Append to `emotion_trainer.rs`:

```rust
/// One embedded example, ready for training.
#[derive(Clone, Debug, PartialEq)]
pub struct Embedded {
    pub label_mask: u32,
    pub embedding: Vec<f32>,
}

const CACHE_MAGIC: &[u8; 4] = b"AEM1";

/// Binary layout: "AEM1" | dims:u32le | count:u32le | count × (mask:u32le, dims × f32le)
pub fn write_embedding_cache(path: &Path, dims: usize, items: &[Embedded]) -> Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("tmp");
    if let Some(parent) = tmp.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut f = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
    f.write_all(CACHE_MAGIC)?;
    f.write_all(&(dims as u32).to_le_bytes())?;
    f.write_all(&(items.len() as u32).to_le_bytes())?;
    for item in items {
        debug_assert_eq!(item.embedding.len(), dims);
        f.write_all(&item.label_mask.to_le_bytes())?;
        for v in &item.embedding {
            f.write_all(&v.to_le_bytes())?;
        }
    }
    f.flush()?;
    drop(f);
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// Returns None if the file is missing, corrupt, or has the wrong dims/count —
/// caller then re-embeds from scratch.
pub fn read_embedding_cache(path: &Path, dims: usize, expected_count: usize) -> Option<Vec<Embedded>> {
    let bytes = std::fs::read(path).ok()?;
    let mut off = 0usize;
    let take = |off: &mut usize, n: usize| -> Option<&[u8]> {
        let s = bytes.get(*off..*off + n)?;
        *off += n;
        Some(s)
    };
    if take(&mut off, 4)? != CACHE_MAGIC {
        return None;
    }
    let file_dims = u32::from_le_bytes(take(&mut off, 4)?.try_into().ok()?) as usize;
    let count = u32::from_le_bytes(take(&mut off, 4)?.try_into().ok()?) as usize;
    if file_dims != dims || count != expected_count {
        return None;
    }
    let mut items = Vec::with_capacity(count);
    for _ in 0..count {
        let mask = u32::from_le_bytes(take(&mut off, 4)?.try_into().ok()?);
        let mut embedding = Vec::with_capacity(dims);
        for _ in 0..dims {
            embedding.push(f32::from_le_bytes(take(&mut off, 4)?.try_into().ok()?));
        }
        items.push(Embedded { label_mask: mask, embedding });
    }
    Some(items)
}
```

And in the `tests` module of the same file:

```rust
    #[test]
    fn test_embedding_cache_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.embcache");
        let items = vec![
            Embedded { label_mask: 0b101, embedding: vec![0.1, -0.2, 0.3] },
            Embedded { label_mask: 1 << 27, embedding: vec![1.0, 2.0, 3.0] },
        ];
        write_embedding_cache(&path, 3, &items).unwrap();
        let read = read_embedding_cache(&path, 3, 2).unwrap();
        assert_eq!(read, items);
    }

    #[test]
    fn test_embedding_cache_rejects_mismatch() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.embcache");
        let items = vec![Embedded { label_mask: 1, embedding: vec![0.5, 0.5] }];
        write_embedding_cache(&path, 2, &items).unwrap();
        assert!(read_embedding_cache(&path, 3, 1).is_none()); // wrong dims
        assert!(read_embedding_cache(&path, 2, 9).is_none()); // wrong count
        assert!(read_embedding_cache(&path.with_extension("nope"), 2, 1).is_none()); // missing
        std::fs::write(&path, b"garbage").unwrap();
        assert!(read_embedding_cache(&path, 2, 1).is_none()); // corrupt
    }
```

- [ ] **Step 2: Run the tests**

Run: `cargo test emotion_trainer -- --nocapture`
Expected: 7 passed.

- [ ] **Step 3: Commit**

```bash
git add src/eu/emotion_trainer.rs
git commit -m "feat(eu): resumable binary embedding cache for emotion trainer"
```

---

### Task 4: Training loop and evaluation (the math)

Multi-label logistic regression, per-class weighted BCE. Gradient of BCE w.r.t. logit is `(sigmoid(z) − y)`, scaled by `pos_weight[k]` for positive examples to counter class imbalance (GoEmotions is ~30% neutral, some emotions <1%). Convex problem — zero init, plain mini-batch SGD, no momentum needed.

**Files:**
- Modify: `ashley-core/src/eu/emotion_trainer.rs`

- [ ] **Step 1: Add training + F1 eval with failing tests**

Append to `emotion_trainer.rs`:

```rust
pub struct TrainConfig {
    pub epochs: usize,
    pub batch_size: usize,
    pub lr: f32,
    pub pos_weight_cap: f32,
}

impl Default for TrainConfig {
    fn default() -> Self {
        Self { epochs: 12, batch_size: 256, lr: 0.5, pos_weight_cap: 20.0 }
    }
}

/// Per-class positive weight: clamp(n_neg / n_pos, 1, cap). Classes absent
/// from the data get weight 1 (they'll just never fire).
pub fn compute_pos_weights(items: &[Embedded], n_labels: usize, cap: f32) -> Vec<f32> {
    let mut pos = vec![0usize; n_labels];
    for it in items {
        for k in 0..n_labels {
            if it.label_mask & (1 << k) != 0 {
                pos[k] += 1;
            }
        }
    }
    let total = items.len();
    (0..n_labels)
        .map(|k| {
            if pos[k] == 0 {
                1.0
            } else {
                ((total - pos[k]) as f32 / pos[k] as f32).clamp(1.0, cap)
            }
        })
        .collect()
}

/// Accumulate the weighted-BCE gradient for one example into grad_w/grad_b.
/// Returns nothing; caller applies the batch-averaged step.
fn accumulate_gradient(
    head: &EmotionHead,
    item: &Embedded,
    pos_weights: &[f32],
    grad_w: &mut [f32],
    grad_b: &mut [f32],
) {
    let n = head.labels.len();
    let z = head.logits(&item.embedding);
    for k in 0..n {
        let y = if item.label_mask & (1 << k) != 0 { 1.0f32 } else { 0.0 };
        let weight = if y > 0.5 { pos_weights[k] } else { 1.0 };
        let g = weight * (sigmoid(z[k]) - y); // dL/dz_k
        grad_b[k] += g;
        for i in 0..head.dims {
            grad_w[i * n + k] += g * item.embedding[i];
        }
    }
}

/// Deterministic Fisher-Yates shuffle (splitmix-style LCG — same idiom as
/// SimpleRng elsewhere in the crate; kept local since this is offline-only).
fn shuffle_indices(n: usize, seed: u64) -> Vec<usize> {
    let mut idx: Vec<usize> = (0..n).collect();
    let mut s = seed;
    for i in (1..n).rev() {
        s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let j = ((s >> 33) as usize) % (i + 1);
        idx.swap(i, j);
    }
    idx
}

/// Train a head; keeps the epoch checkpoint with the best dev macro-F1.
pub fn train_head(
    model_name: &str,
    dims: usize,
    labels: Vec<String>,
    train: &[Embedded],
    dev: &[Embedded],
    cfg: &TrainConfig,
) -> EmotionHead {
    let n = labels.len();
    let mut head = EmotionHead::zeros(model_name, dims, labels);
    let pos_weights = compute_pos_weights(train, n, cfg.pos_weight_cap);

    let mut best = head.clone();
    let mut best_f1 = -1.0f32;
    let mut grad_w = vec![0.0f32; dims * n];
    let mut grad_b = vec![0.0f32; n];

    for epoch in 0..cfg.epochs {
        let lr = cfg.lr / (1.0 + epoch as f32 * 0.3); // simple decay
        let order = shuffle_indices(train.len(), 0xA5_117 + epoch as u64);
        for chunk in order.chunks(cfg.batch_size) {
            grad_w.iter_mut().for_each(|g| *g = 0.0);
            grad_b.iter_mut().for_each(|g| *g = 0.0);
            for &i in chunk {
                accumulate_gradient(&head, &train[i], &pos_weights, &mut grad_w, &mut grad_b);
            }
            let scale = lr / chunk.len() as f32;
            for i in 0..grad_w.len() {
                head.w[i] -= scale * grad_w[i];
            }
            for k in 0..n {
                head.b[k] -= scale * grad_b[k];
            }
        }
        let (macro_f1, _) = evaluate(&head, dev);
        eprintln!("[trainer] epoch {epoch}: dev macro-F1 = {macro_f1:.4}");
        if macro_f1 > best_f1 {
            best_f1 = macro_f1;
            best = head.clone();
        }
    }
    best.macro_f1 = best_f1;
    best
}

/// Macro-F1 at threshold 0.5 plus top-1 hit rate (argmax label ∈ gold set).
/// Top-1 is the metric comparable with the prototype-cosine baseline,
/// which has no calibrated threshold.
pub fn evaluate(head: &EmotionHead, items: &[Embedded]) -> (f32, f32) {
    let n = head.labels.len();
    let (mut tp, mut fp, mut fnn) = (vec![0u32; n], vec![0u32; n], vec![0u32; n]);
    let mut top1_hits = 0usize;
    for it in items {
        let z = head.logits(&it.embedding);
        let mut argmax = 0usize;
        for k in 0..n {
            if z[k] > z[argmax] {
                argmax = k;
            }
            let pred = sigmoid(z[k]) >= 0.5;
            let gold = it.label_mask & (1 << k) != 0;
            match (pred, gold) {
                (true, true) => tp[k] += 1,
                (true, false) => fp[k] += 1,
                (false, true) => fnn[k] += 1,
                _ => {}
            }
        }
        if it.label_mask & (1 << argmax) != 0 {
            top1_hits += 1;
        }
    }
    let mut f1_sum = 0.0f32;
    for k in 0..n {
        let p = tp[k] as f32 / (tp[k] + fp[k]).max(1) as f32;
        let r = tp[k] as f32 / (tp[k] + fnn[k]).max(1) as f32;
        f1_sum += if p + r > 0.0 { 2.0 * p * r / (p + r) } else { 0.0 };
    }
    (f1_sum / n as f32, top1_hits as f32 / items.len().max(1) as f32)
}
```

And in the `tests` module:

```rust
    #[test]
    fn test_gradient_matches_finite_difference() {
        // 3 dims, 2 labels, one example — analytic vs numerical gradient.
        let mut head = EmotionHead::zeros("t", 3, vec!["a".into(), "b".into()]);
        head.w = vec![0.2, -0.1, 0.05, 0.3, -0.4, 0.15];
        head.b = vec![0.1, -0.2];
        let item = Embedded { label_mask: 0b01, embedding: vec![0.5, -1.0, 2.0] };
        let pw = vec![1.0, 1.0];

        let loss = |h: &EmotionHead| -> f64 {
            let z = h.logits(&item.embedding);
            let mut l = 0.0f64;
            for k in 0..2 {
                let y = if item.label_mask & (1 << k) != 0 { 1.0f64 } else { 0.0 };
                let p = (sigmoid(z[k]) as f64).clamp(1e-7, 1.0 - 1e-7);
                l += -(y * p.ln() + (1.0 - y) * (1.0 - p).ln());
            }
            l
        };

        let mut gw = vec![0.0f32; 6];
        let mut gb = vec![0.0f32; 2];
        accumulate_gradient(&head, &item, &pw, &mut gw, &mut gb);

        let eps = 1e-3f32;
        for i in 0..6 {
            let mut hp = head.clone();
            hp.w[i] += eps;
            let mut hm = head.clone();
            hm.w[i] -= eps;
            let numeric = ((loss(&hp) - loss(&hm)) / (2.0 * eps as f64)) as f32;
            assert!(
                (numeric - gw[i]).abs() < 1e-2,
                "w[{i}]: numeric {numeric} vs analytic {}",
                gw[i]
            );
        }
    }

    #[test]
    fn test_training_separates_synthetic_classes() {
        // Two linearly separable clusters in 4 dims → near-perfect after training.
        let mut train = Vec::new();
        let mut s = 7u64;
        let mut noise = || {
            s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((s >> 33) as f32 / (1u64 << 31) as f32) * 0.2 - 0.1
        };
        for _ in 0..200 {
            train.push(Embedded { label_mask: 0b01, embedding: vec![1.0 + noise(), noise(), noise(), noise()] });
            train.push(Embedded { label_mask: 0b10, embedding: vec![noise(), 1.0 + noise(), noise(), noise()] });
        }
        let cfg = TrainConfig { epochs: 20, batch_size: 32, lr: 0.5, pos_weight_cap: 20.0 };
        let head = train_head("t", 4, vec!["a".into(), "b".into()], &train, &train, &cfg);
        let (macro_f1, top1) = evaluate(&head, &train);
        assert!(macro_f1 > 0.95, "macro-F1 {macro_f1} should be near 1.0 on separable data");
        assert!(top1 > 0.95, "top-1 {top1} should be near 1.0");
    }

    #[test]
    fn test_pos_weights_counter_imbalance() {
        let items: Vec<Embedded> = (0..100)
            .map(|i| Embedded {
                label_mask: if i < 5 { 0b10 } else { 0b01 },
                embedding: vec![0.0],
            })
            .collect();
        let pw = compute_pos_weights(&items, 2, 20.0);
        assert!((pw[0] - 1.0).abs() < 0.2, "majority class weight ~1, got {}", pw[0]);
        assert_eq!(pw[1], 19.0, "minority class: 95/5 = 19");
    }
```

- [ ] **Step 2: Run the tests**

Run: `cargo test emotion_trainer -- --nocapture`
Expected: 10 passed. The finite-difference test is the one that catches sign errors — if it fails, the gradient sign is wrong; do not loosen the tolerance.

- [ ] **Step 3: Commit**

```bash
git add src/eu/emotion_trainer.rs
git commit -m "feat(eu): weighted-BCE logistic regression trainer with F1 eval"
```

---

### Task 5: Pipeline orchestration + `train-emotion-head` subcommand

**Files:**
- Modify: `ashley-core/src/eu/emotion_trainer.rs` (add `run_training` orchestrator)
- Modify: `ashley-core/src/eu/emotion_engine.rs` (two public accessors)
- Modify: `ashley-core/src/main.rs:27` (subcommand dispatch)

- [ ] **Step 1: Add accessors to EmotionEngine**

In `ashley-core/src/eu/emotion_engine.rs`, inside `impl EmotionEngine` (near `pub fn new()`):

```rust
    /// True when real BGE/GTE embeddings are active (false = synthetic hash fallback).
    pub fn uses_real_embeddings(&self) -> bool {
        self.use_real_bge
    }

    /// The embedding model this engine was initialized with.
    pub fn embed_model(&self) -> EmbedModel {
        self.model
    }
```

- [ ] **Step 2: Add the orchestrator**

Append to `emotion_trainer.rs`:

```rust
/// Entry point for the `train-emotion-head` subcommand.
///
/// Usage: ashley-core train-emotion-head [--cache-dir PATH] [--out PATH] [--epochs N]
/// Model selection: set ASHLEY_EMBED_MODEL (small|base|large) — same env the
/// daemon honors, so the head is trained on exactly the embedder Ashley runs.
pub async fn run_training(args: &[String]) -> Result<()> {
    let mut cache_dir = PathBuf::from(".cache/goemotions");
    let mut out: Option<PathBuf> = None;
    let mut cfg = TrainConfig::default();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--cache-dir" => {
                cache_dir = PathBuf::from(args.get(i + 1).context("--cache-dir needs a value")?);
                i += 2;
            }
            "--out" => {
                out = Some(PathBuf::from(args.get(i + 1).context("--out needs a value")?));
                i += 2;
            }
            "--epochs" => {
                cfg.epochs = args.get(i + 1).context("--epochs needs a value")?.parse()?;
                i += 2;
            }
            other => bail!("unknown argument: {other}"),
        }
    }

    // 1. Embedder — MUST be the real model, never the synthetic fallback.
    let engine = super::emotion_engine::EmotionEngine::global();
    if !engine.uses_real_embeddings() {
        bail!(
            "embedding model not available — the engine fell back to synthetic embeddings. \
             Start the daemon once to download models, then re-run."
        );
    }
    let model = engine.embed_model();
    let model_name = model.as_str();
    let dims = model.dims();
    let out = out.unwrap_or_else(|| PathBuf::from(format!("assets/emotion_head.{model_name}.json")));
    eprintln!("[trainer] embedder: {model_name} ({dims} dims), output: {}", out.display());

    // 2. Dataset
    let (labels, train_ex, dev_ex, test_ex) = load_dataset(&cache_dir).await?;

    // 3. Embed (or load from cache)
    let mut embedded: Vec<Vec<Embedded>> = Vec::with_capacity(3);
    for (split_name, examples) in [("train", &train_ex), ("dev", &dev_ex), ("test", &test_ex)] {
        let cache_path = cache_dir.join(format!("{split_name}.{model_name}.embcache"));
        let items = match read_embedding_cache(&cache_path, dims, examples.len()) {
            Some(items) => {
                eprintln!("[trainer] {split_name}: loaded {} cached embeddings", items.len());
                items
            }
            None => {
                eprintln!("[trainer] {split_name}: embedding {} texts…", examples.len());
                let mut items = Vec::with_capacity(examples.len());
                for (n, ex) in examples.iter().enumerate() {
                    items.push(Embedded {
                        label_mask: ex.label_mask,
                        embedding: engine.embed_text(&ex.text),
                    });
                    if (n + 1) % 1000 == 0 {
                        eprintln!("[trainer] {split_name}: {}/{}", n + 1, examples.len());
                    }
                }
                write_embedding_cache(&cache_path, dims, &items)?;
                items
            }
        };
        embedded.push(items);
    }
    let test = embedded.pop().unwrap();
    let dev = embedded.pop().unwrap();
    let train = embedded.pop().unwrap();

    // 4. Baseline: current prototype-cosine method, top-1 on the test split.
    let baseline_top1 = prototype_baseline_top1(engine, &labels, &test);
    eprintln!("[trainer] BASELINE (anchor prototypes): test top-1 = {baseline_top1:.4}");

    // 5. Train
    let head = train_head(model_name, dims, labels, &train, &dev, &cfg);

    // 6. Final eval
    let (test_f1, test_top1) = evaluate(&head, &test);
    eprintln!("[trainer] TRAINED HEAD: test macro-F1 = {test_f1:.4}, top-1 = {test_top1:.4}");
    eprintln!(
        "[trainer] head vs baseline top-1: {test_top1:.4} vs {baseline_top1:.4} ({:+.4})",
        test_top1 - baseline_top1
    );

    // 7. Export
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut final_head = head;
    final_head.macro_f1 = test_f1;
    std::fs::write(&out, final_head.to_json_string())?;
    eprintln!("[trainer] wrote {}", out.display());

    if test_top1 <= baseline_top1 {
        eprintln!(
            "[trainer] WARNING: trained head did not beat the prototype baseline — \
             do not ship this artifact; investigate before integrating."
        );
    }
    Ok(())
}

/// Top-1 accuracy of the existing zero-shot method (cosine vs anchor
/// prototypes) so the trained head has a number to beat.
fn prototype_baseline_top1(
    engine: &super::emotion_engine::EmotionEngine,
    labels: &[String],
    test: &[Embedded],
) -> f32 {
    let mut hits = 0usize;
    for it in test {
        let scores = engine.prototype_scores_for_embedding(&it.embedding);
        let mut best: Option<(&str, f32)> = None;
        for (name, s) in &scores {
            if best.map(|(_, bs)| *s > bs).unwrap_or(true) {
                best = Some((name, *s));
            }
        }
        if let Some((name, _)) = best {
            if let Some(k) = labels.iter().position(|l| l == name) {
                if it.label_mask & (1 << k) != 0 {
                    hits += 1;
                }
            }
        }
    }
    hits as f32 / test.len().max(1) as f32
}
```

- [ ] **Step 3: Expose prototype scoring for a pre-computed embedding**

The baseline needs prototype cosine scores from an embedding we already have (re-embedding 5k texts twice would be wasteful). In `emotion_engine.rs`, find the existing method that computes prototype similarities from text (it embeds, then cosines against `self.prototypes`). Extract its inner loop into a public helper and have the original call it:

```rust
    /// Cosine similarity of a pre-computed embedding against all prototypes.
    /// Extracted from the text-scoring path; used by the trainer's baseline eval.
    pub fn prototype_scores_for_embedding(&self, embedding: &[f32]) -> HashMap<String, f32> {
        let mut scores = HashMap::with_capacity(self.prototypes.len());
        for proto in &self.prototypes {
            scores.insert(
                proto.name.clone(),
                cosine_similarity(embedding, &proto.embedding),
            );
        }
        scores
    }
```

Then make the existing text-based scoring method call it. The method is `pub fn analyze(&self, text: &str) -> HashMap<String, f32>` at `emotion_engine.rs:567` — its body embeds the text then loops `self.prototypes` computing `cosine_similarity` (line 572). Refactor that loop out into `prototype_scores_for_embedding`, keep `analyze`'s behavior identical, existing emotion tests must stay green.

- [ ] **Step 4: Wire the subcommand**

In `ashley-core/src/main.rs`, at the very top of `async fn main()` (line ~27, before any daemon initialization):

```rust
    // Offline subcommands — never start the daemon for these.
    let cli_args: Vec<String> = std::env::args().collect();
    if cli_args.get(1).map(|s| s.as_str()) == Some("train-emotion-head") {
        return crate::eu::emotion_trainer::run_training(&cli_args[2..]).await;
    }
```

(If `main()` returns a non-`anyhow::Result` type, adapt the return to match — check the actual signature; it is `async fn main() -> Result<()>` with anyhow per `main.rs:27`.)

- [ ] **Step 5: Verify everything compiles and existing tests pass**

Run: `cargo test 2>&1 | tail -5`
Expected: all tests pass (251 + the ~12 new ones, modulo what the concurrent audit-fix work adds). Then a smoke check that the subcommand parses args:

Run: `cargo run -- train-emotion-head --bogus 2>&1 | tail -2`
Expected: error message `unknown argument: --bogus` (and NOT a daemon startup).

- [ ] **Step 6: Commit**

```bash
git add src/eu/emotion_trainer.rs src/eu/emotion_engine.rs src/main.rs
git commit -m "feat(eu): train-emotion-head subcommand with prototype baseline eval"
```

---

### Task 6: Run the training (produces the committed artifact)

This task is a **manual run**, not code. It requires the GTE-large ONNX model to be present (start the daemon once if it isn't — it auto-downloads).

- [ ] **Step 1: Run training**

```bash
cd ashley-core
cargo run --release -- train-emotion-head
```

Expected timeline: dataset download seconds; embedding ~54k texts 20–90 min on CPU (one-time — cached); training <1 min. Expected output ends with three lines reporting baseline top-1, head macro-F1/top-1, and `wrote assets/emotion_head.gte-large.json`.

- [ ] **Step 2: Check acceptance gates**

- Test macro-F1 ≥ **0.30** (reference: fine-tuned BERT gets ~0.46 on this taxonomy; a linear probe on strong sentence embeddings typically lands 0.32–0.42).
- Head top-1 **beats the prototype baseline** (the run prints the delta; the trainer warns if not).

If either gate fails: first try `--epochs 25`; if still failing, sweep `lr` in {0.1, 0.5, 1.0} (edit `TrainConfig::default` temporarily or add a `--lr` flag following the existing arg pattern). Embeddings are cached, so each retry is <2 min. If it still can't beat baseline, STOP and report the numbers — do not commit a losing artifact.

- [ ] **Step 3: Commit the artifact**

```bash
git add assets/emotion_head.gte-large.json
git commit -m "feat(eu): trained GoEmotions head for gte-large (macro-F1 <fill in actual>)"
```

(Replace `<fill in actual>` with the printed number — it's also embedded in the JSON's `macro_f1` field.)

---

### Task 7: Runtime integration — EmotionEngine uses the head

**Files:**
- Modify: `ashley-core/src/eu/emotion_engine.rs`

- [ ] **Step 1: Add the head field and load it at init**

In the `EmotionEngine` struct:

```rust
pub struct EmotionEngine {
    prototypes: Vec<EmotionPrototype>,
    /// Whether we are using real BGE embeddings or synthetic fallback.
    use_real_bge: bool,
    model: EmbedModel,
    /// Trained classifier head (preferred scoring path when present and
    /// matching the active model). None → prototype-cosine fallback.
    head: Option<crate::eu::emotion_head::EmotionHead>,
}
```

Loading, in `try_real_bge` (after prototypes are built) — the gte-large head ships inside the binary; other models or local experiments load from an env-specified path:

```rust
        let head = Self::load_head(model);
        Ok(Self {
            prototypes,
            use_real_bge: true,
            model,
            head,
        })
```

And the loader (also set `head: None` in `synthetic_fallback`'s constructor — a head is useless without real embeddings):

```rust
    /// Load the trained head: ASHLEY_EMOTION_HEAD env path first, then the
    /// compiled-in default artifact. Rejects heads trained for a different
    /// embedder — silently falling back to prototypes in that case.
    fn load_head(model: EmbedModel) -> Option<crate::eu::emotion_head::EmotionHead> {
        use crate::eu::emotion_head::EmotionHead;
        let from_env = std::env::var("ASHLEY_EMOTION_HEAD")
            .ok()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|s| EmotionHead::from_json_str(&s));
        let head = from_env.or_else(|| {
            // Default artifact compiled into the binary (trained for gte-large).
            EmotionHead::from_json_str(include_str!("../../assets/emotion_head.gte-large.json"))
        })?;
        if head.model != model.as_str() || head.dims != model.dims() {
            eprintln!(
                "[eu:emotion] trained head is for {} ({}d), active model is {} ({}d) — using prototype fallback",
                head.model, head.dims, model.as_str(), model.dims()
            );
            return None;
        }
        eprintln!("[eu:emotion] trained head loaded (macro-F1 {:.3})", head.macro_f1);
        Some(head)
    }
```

- [ ] **Step 2: Route scoring through the head**

The producer of the `scores` map is `analyze()` (`emotion_engine.rs:567`); `analyze_calibrated` (line 579) and `dominant_emotion` (line 588) both consume it. Inside `analyze()`, after the text is embedded, change the score production to:

```rust
        let scores = match &self.head {
            Some(head) => head.score(&embedding),
            None => self.prototype_scores_for_embedding(&embedding),
        };
```

Everything downstream (`EmotionAnalysis::from_scores`, `VALENCE_WEIGHTS`/`AROUSAL_WEIGHTS` collapse to valence/arousal, neutral margin, confidence) stays untouched — the head outputs the same label names with scores in [0,1]. Note: sigmoid scores are better-separated than cosine similarities, so confidence will generally be HIGHER, meaning the `confidence < 0.02` lexical fallback in `mod.rs:131` fires less often. That is the intended direction (lexicon becomes last-resort only).

- [ ] **Step 3: Add sanity fixture tests**

In `emotion_engine.rs`'s test module (follow the existing gating pattern in that file for tests needing the real model — if existing tests run against the synthetic fallback, gate these with `if !engine.uses_real_embeddings() { return; }` so CI without downloaded models stays green):

```rust
    #[test]
    fn test_trained_head_sanity_fixtures() {
        let engine = EmotionEngine::global();
        if !engine.uses_real_embeddings() {
            return; // model not downloaded in this environment
        }
        // (text, expected valence sign): the coarse contract the decision
        // engine depends on. Dominant-emotion exactness is NOT asserted —
        // gratitude vs joy confusion is fine; sign flips are not.
        let fixtures: &[(&str, f32)] = &[
            ("Thank you so much, this is exactly what I needed!", 1.0),
            ("This is absolutely amazing, I love it!", 1.0),
            ("I'm so proud of how this turned out.", 1.0),
            ("What a relief, it finally works.", 1.0),
            ("This is terrible, everything is broken again.", -1.0),
            ("I'm so frustrated with this stupid bug.", -1.0),
            ("Honestly I'm really disappointed in how this went.", -1.0),
            ("I'm scared this is going to fail in production.", -1.0),
        ];
        for (text, expected_sign) in fixtures {
            let a = engine.analyze_calibrated(text);
            assert!(
                a.valence * expected_sign > 0.0,
                "valence sign wrong for {text:?}: got {} (dominant: {})",
                a.valence,
                a.dominant
            );
        }
    }

    #[test]
    fn test_head_fallback_when_model_mismatched() {
        // A head trained for a different model must be rejected at load.
        let head = crate::eu::emotion_head::EmotionHead::zeros(
            "some-other-model",
            64,
            vec!["joy".into()],
        );
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("head.json");
        std::fs::write(&p, head.to_json_string()).unwrap();
        std::env::set_var("ASHLEY_EMOTION_HEAD", &p);
        let loaded = EmotionEngine::load_head(EmbedModel::Large);
        std::env::remove_var("ASHLEY_EMOTION_HEAD");
        assert!(loaded.is_none(), "mismatched head must be rejected");
    }
```

- [ ] **Step 4: Run the full suite**

Run: `cargo test 2>&1 | tail -5`
Expected: all pass. If `test_trained_head_sanity_fixtures` fails on a real model: inspect which fixture broke and its dominant label — if it's a near-neutral score, the fixture text may be genuinely ambiguous (adjust the text to be more clearly emotional); if signs are systematically inverted, the `w` layout in `score()` vs the trainer disagree — re-check the `i * n + k` indexing on both sides.

- [ ] **Step 5: Verify end-to-end through the EU path**

Run: `cargo test test_eu_approve_low_cost test_eu_reject_high_cost 2>&1 | tail -3`
Expected: pass — the EU calculator consumes the engine's V/A output and must be unaffected structurally. (`test_eu_reject_high_cost` uses "STOP!!!" which routes through arousal heuristics + lexical path; it should hold either way.)

- [ ] **Step 6: Commit**

```bash
git add src/eu/emotion_engine.rs
git commit -m "feat(eu): EmotionEngine scores via trained head, prototype-cosine fallback"
```

---

## Out of scope (do not do)

- Deleting the keyword lexicon in `affect.rs` or the prototype anchors — both stay as fallbacks (v2 spec §10; the lexicon covers the no-model-downloaded case, prototypes cover the no-head case).
- Training heads for `small`/`base` models — the subcommand supports it via `ASHLEY_EMBED_MODEL`, but only the `gte-large` artifact is committed now.
- Self-distillation (BGE teacher → hashed n-gram student) — separate future work, needs the decision log populated first.
- Touching `engine.rs` / `perceptron.rs` / `drift.rs` / `ipc/handler.rs` — concurrent audit-fix work owns those files.
- New crate dependencies.

## Acceptance summary

1. `cargo test` fully green.
2. Committed `assets/emotion_head.gte-large.json` with test macro-F1 ≥ 0.30 recorded in the file.
3. Trained head top-1 beats the prototype baseline on the GoEmotions test split (delta printed by the trainer).
4. Sanity fixtures: valence sign correct on 8/8 with the real model.
5. Daemon behavior unchanged when the head is absent or mismatched (prototype fallback, warning logged).
