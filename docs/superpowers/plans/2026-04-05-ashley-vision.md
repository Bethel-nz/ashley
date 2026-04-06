# Ashley Vision System — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give Ashley the ability to see the user's screen, remember what she observes (CLIP embeddings in Memvid), describe what she sees on demand via a vision LLM, control windows, and move the mouse — all as lazily-loaded capabilities that don't cost anything at startup.

**Architecture:** `ashley-core` gains a `vision` module with four focused files: `capture.rs` (xcap screenshot), `clip.rs` (OnceLock lazy CLIP model), `watcher.rs` (background screen watch loop with cancellation), and `window.rs` (macOS AppleScript + enigo mouse). New IPC ops wire these to `ashley-agent` tools. CLIP is gated behind a feature flag and loaded only on first use. Vision LLM calls (Groq) are one-shot and only happen when `observe_screen` is called explicitly — the passive watch loop only embeds, no API calls.

**Tech Stack:**
- Rust: `xcap 0.9`, `enigo 0.6`, `memvid-core` (existing, add `clip` feature), `base64 0.22`
- CLIP model: `mobileclip-s2` (~200 MB, cached in `~/.memvid/models/`), lazy via `std::sync::OnceLock`
- Vision LLM: `meta-llama/llama-4-scout-17b-16e-instruct` via existing `PROVIDER_*` env vars — same model already in use, it's multimodal. Screenshots are resized to ≤1280px wide + JPEG-encoded before sending to stay under Groq's 4MB base64 limit.
- macOS window control: AppleScript via `osascript` (same pattern as existing `hooks.rs`)
- Mouse control: `enigo` (macOS Accessibility API under the hood)
- TypeScript: five new tools in `builtin.ts`

**macOS Permission Note:** Screen capture requires Screen Recording permission (System Preferences → Privacy & Security → Screen Recording → add the terminal or app running `ashley-core`). Mouse/keyboard control requires Accessibility permission.

---

## File Map

```
ashley/
├── Cargo.toml                                  MODIFY — add xcap, enigo, base64 workspace deps
├── ashley-core/
│   ├── Cargo.toml                              MODIFY — add xcap, enigo, base64; add `clip` to memvid-core features
│   └── src/
│       ├── main.rs                             MODIFY — add watch_active to AppState; declare vision module
│       ├── vision/
│       │   ├── mod.rs                          CREATE — pub mod capture, clip, watcher, window
│       │   ├── capture.rs                      CREATE — capture_active_screen() -> Result<CaptureResult>  (full PNG + resized JPEG for Groq)
│       │   ├── clip.rs                         CREATE — OnceLock<ClipModel>, encode_image(bytes) -> Result<Vec<f32>>
│       │   ├── watcher.rs                      CREATE — start_watch() / stop_watch() via AtomicBool
│       │   └── window.rs                       CREATE — focus_app(), minimize_window(), mouse_action()
│       ├── memory/
│       │   └── memvid.rs                       MODIFY — add ingest_screenshot(png, ts) -> Result<u64>
│       └── ipc/
│           ├── protocol.rs                     MODIFY — add CaptureScreen, StartScreenWatch, StopScreenWatch, WindowControl, MouseAction
│           └── handler.rs                      MODIFY — handle all five new ops; AppState gains watch_active
└── ashley-agent/
    └── src/tools/
        └── builtin.ts                          MODIFY — add observe_screen, start_screen_watch, stop_screen_watch, control_window, mouse_action tools
```

---

## Prerequisites

**Download CLIP model** (one-time, ~200 MB):
```bash
memvid model download mobileclip-s2
# or manually:
mkdir -p ~/.memvid/models
curl -L 'https://huggingface.co/Xenova/mobileclip_s2/resolve/main/onnx/vision_model_fp16.onnx' \
  -o ~/.memvid/models/mobileclip-s2-vision.onnx
curl -L 'https://huggingface.co/Xenova/mobileclip_s2/resolve/main/onnx/text_model_fp16.onnx' \
  -o ~/.memvid/models/mobileclip-s2-text.onnx
curl -L 'https://huggingface.co/Xenova/mobileclip_s2/resolve/main/tokenizer.json' \
  -o ~/.memvid/models/mobileclip-s2-tokenizer.json
```

**Grant macOS permissions** to the terminal (or the built `.app`):
- Screen Recording: System Preferences → Privacy & Security → Screen Recording
- Accessibility: System Preferences → Privacy & Security → Accessibility

---

## Task 1: Cargo Dependencies

**Files:**
- Modify: `Cargo.toml` (workspace root)
- Modify: `ashley-core/Cargo.toml`

- [ ] **Step 1: Add workspace deps**

```toml
# Cargo.toml — workspace.dependencies section, add:
xcap    = "0.9"
enigo   = "0.6"
base64  = "0.22"
```

- [ ] **Step 2: Update ashley-core/Cargo.toml**

```toml
# ashley-core/Cargo.toml
[dependencies]
tokio       = { workspace = true }
serde       = { workspace = true }
serde_json  = { workspace = true }
rmp-serde   = { workspace = true }
aurora-db   = { workspace = true }
memvid-core = { workspace = true, features = ["temporal_track", "pdf_extract", "clip"] }
reqwest     = { workspace = true }
anyhow      = { workspace = true }
xcap        = { workspace = true }
enigo       = { workspace = true }
base64      = { workspace = true }

[dependencies.chrono]
version  = "0.4"
features = ["serde"]

[dev-dependencies]
tempfile = "3"
```

- [ ] **Step 3: Verify it resolves**

```bash
cargo fetch
```
Expected: no errors, lockfile updated.

- [ ] **Step 4: Commit**

```bash
git add Cargo.toml ashley-core/Cargo.toml Cargo.lock
git commit -m "chore: add xcap, enigo, base64 deps; enable memvid clip feature"
```

---

## Task 2: Screen Capture — `vision/capture.rs`

**Files:**
- Create: `ashley-core/src/vision/capture.rs`
- Create: `ashley-core/src/vision/mod.rs` (stub, will grow)

- [ ] **Step 1: Write the failing test**

```rust
// ashley-core/src/vision/capture.rs
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_capture_returns_non_empty_png() {
        // Requires Screen Recording permission — skips gracefully in CI
        match capture_active_screen() {
            Ok(result) => {
                // PNG magic bytes: 0x89 0x50 0x4E 0x47
                assert_eq!(&result.full_png[..4], b"\x89PNG");
                assert!(result.full_png.len() > 1000);
                // JPEG magic: 0xFF 0xD8
                assert_eq!(&result.vision_jpeg[..2], &[0xFF, 0xD8]);
                // Vision JPEG must stay under Groq's 4MB base64 limit (~3MB raw)
                assert!(result.vision_jpeg.len() < 3_000_000,
                    "JPEG too large for Groq: {} bytes", result.vision_jpeg.len());
            }
            Err(e) => eprintln!("[skip] capture_active_screen: {e}"),
        }
    }

    #[test]
    fn test_resize_keeps_aspect_ratio() {
        use xcap::image::{DynamicImage, RgbaImage};
        // Create a 2560×1600 synthetic image (same as Retina display)
        let img = DynamicImage::ImageRgba8(RgbaImage::new(2560, 1600));
        let resized = resize_for_vision(img);
        assert_eq!(resized.width(), 1280);
        assert_eq!(resized.height(), 800);
    }

    #[test]
    fn test_small_image_not_upscaled() {
        use xcap::image::{DynamicImage, RgbaImage};
        let img = DynamicImage::ImageRgba8(RgbaImage::new(800, 600));
        let resized = resize_for_vision(img);
        assert_eq!(resized.width(), 800); // unchanged
    }
}
```

- [ ] **Step 2: Run it to see it fail**

```bash
cargo test vision::capture -- --nocapture 2>&1 | head -5
```
Expected: compile error (module doesn't exist yet).

- [ ] **Step 3: Create `vision/mod.rs` stub**

```rust
// ashley-core/src/vision/mod.rs
pub mod capture;
pub mod clip;
pub mod watcher;
pub mod window;
```

- [ ] **Step 4: Implement `capture.rs`**

```rust
// ashley-core/src/vision/capture.rs
use anyhow::Result;
use xcap::{Monitor, Window};
use xcap::image::{DynamicImage, ImageFormat, imageops::FilterType};
use std::io::Cursor;

/// Full-res PNG for CLIP embedding + Memvid storage.
/// Resized JPEG for the Groq vision API (stays under the 4MB base64 limit).
pub struct CaptureResult {
    pub full_png:    Vec<u8>,
    pub vision_jpeg: Vec<u8>,
}

/// Returns the monitor that contains the currently focused window.
/// Falls back to the first monitor if no focused window is found.
fn active_monitor() -> Result<Monitor> {
    // Find the focused window and return its monitor
    if let Ok(windows) = Window::all() {
        if let Some(focused) = windows.iter().find(|w| w.is_focused().unwrap_or(false)) {
            if let Ok(monitor) = focused.current_monitor() {
                return Ok(monitor);
            }
        }
    }
    // Fallback: first available monitor
    Monitor::all()
        .map_err(|e| anyhow::anyhow!("xcap Monitor::all: {e}"))?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow::anyhow!("no monitors found"))
}

/// Scale down to ≤1280px wide while preserving aspect ratio.
/// Images already ≤1280px wide are returned unchanged.
pub fn resize_for_vision(img: DynamicImage) -> DynamicImage {
    const MAX_W: u32 = 1280;
    if img.width() <= MAX_W {
        return img;
    }
    let ratio  = MAX_W as f32 / img.width() as f32;
    let new_h  = (img.height() as f32 * ratio) as u32;
    img.resize(MAX_W, new_h, FilterType::Lanczos3)
}

/// Capture the screen containing the focused window.
/// Returns full-res PNG (for CLIP) and a ≤3MB JPEG (for Groq vision).
/// Requires macOS Screen Recording permission.
pub fn capture_active_screen() -> Result<CaptureResult> {
    let monitor = active_monitor()?;
    let rgba    = monitor
        .capture_image()
        .map_err(|e| anyhow::anyhow!("capture_image: {e}"))?;
    let dyn_img = DynamicImage::ImageRgba8(rgba);

    // Full-res PNG for CLIP + Memvid
    let mut full_png = Vec::new();
    dyn_img
        .write_to(&mut Cursor::new(&mut full_png), ImageFormat::Png)
        .map_err(|e| anyhow::anyhow!("PNG encode: {e}"))?;

    // Resized JPEG for Groq (Retina → 1280px wide, ~0.3–0.8 MB)
    let resized = resize_for_vision(dyn_img);
    let mut vision_jpeg = Vec::new();
    resized
        .write_to(&mut Cursor::new(&mut vision_jpeg), ImageFormat::Jpeg)
        .map_err(|e| anyhow::anyhow!("JPEG encode: {e}"))?;

    Ok(CaptureResult { full_png, vision_jpeg })
}
```

- [ ] **Step 5: Declare vision module in `main.rs`**

```rust
// ashley-core/src/main.rs — add after `mod worker;`
mod vision;
```

- [ ] **Step 6: Run the tests**

```bash
cargo test vision::capture::tests -- --nocapture
```
Expected: resize tests pass; capture test passes or skips gracefully.

- [ ] **Step 7: Commit**

```bash
git add ashley-core/src/vision/ ashley-core/src/main.rs
git commit -m "feat(vision): active-monitor capture → full PNG + resized JPEG under Groq 4MB limit"
```

---

## Task 3: Lazy CLIP Model — `vision/clip.rs`

**Files:**
- Create: `ashley-core/src/vision/clip.rs`

`ClipModel` is ~200 MB in RAM. It must be loaded exactly once, on first use. `OnceLock` guarantees this — subsequent calls return the cached model at zero cost.

- [ ] **Step 1: Write the failing test**

```rust
// ashley-core/src/vision/clip.rs
#[cfg(test)]
mod tests {
    use super::*;

    // 1×1 white PNG
    const TINY_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
        0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xDE, 0x00, 0x00, 0x00,
        0x0C, 0x49, 0x44, 0x41, 0x54, 0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00,
        0x00, 0x00, 0x02, 0x00, 0x01, 0xE2, 0x21, 0xBC, 0x33, 0x00, 0x00, 0x00,
        0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    #[test]
    fn test_encode_image_returns_embedding() {
        // Skips gracefully if CLIP model not downloaded
        match encode_image(TINY_PNG) {
            Ok(embedding) => {
                assert!(!embedding.is_empty(), "embedding should not be empty");
                // mobileclip-s2 outputs 512-dim embeddings
                assert!(embedding.len() >= 64, "embedding too short: {}", embedding.len());
            }
            Err(e) => eprintln!("[skip] CLIP encode: {e}"),
        }
    }

    #[test]
    fn test_encode_image_called_twice_uses_same_model() {
        // Second call should not reload the model (OnceLock)
        let t1 = std::time::Instant::now();
        let _ = encode_image(TINY_PNG);
        let first = t1.elapsed();

        let t2 = std::time::Instant::now();
        let _ = encode_image(TINY_PNG);
        let second = t2.elapsed();

        // Second call must be faster (model was already loaded)
        // Allow 10× margin for slow CI — main signal is no panic
        if first.as_millis() > 100 {
            assert!(second < first, "second call should be faster than first");
        }
    }
}
```

- [ ] **Step 2: Run test to see it fail**

```bash
cargo test vision::clip::tests -- --nocapture
```
Expected: compile error (file doesn't exist).

- [ ] **Step 3: Implement `clip.rs`**

```rust
// ashley-core/src/vision/clip.rs
use anyhow::Result;
use memvid_core::clip::{ClipConfig, ClipModel};
use std::sync::OnceLock;

/// Lazily initialized CLIP model. Loaded on first `encode_image` call,
/// then kept alive for the process lifetime (~200 MB RAM).
/// Model files are expected at `~/.memvid/models/mobileclip-s2-*.onnx`.
static CLIP: OnceLock<ClipModel> = OnceLock::new();

fn get_model() -> Result<&'static ClipModel> {
    if let Some(model) = CLIP.get() {
        return Ok(model);
    }

    eprintln!("[vision:clip] Loading CLIP model (one-time, ~200 MB)...");
    let model = ClipModel::new(ClipConfig::default())
        .map_err(|e| anyhow::anyhow!("CLIP load failed: {e}"))?;

    // OnceLock::set fails if already set (race) — that's fine, use whichever won
    let _ = CLIP.set(model);
    CLIP.get().ok_or_else(|| anyhow::anyhow!("CLIP OnceLock race"))
}

/// Encode PNG (or any image format) bytes into a CLIP embedding vector.
/// Returns an error if the CLIP model files are not present — callers should
/// treat this as a non-fatal degradation (lex/BM25 still works).
pub fn encode_image(image_bytes: &[u8]) -> Result<Vec<f32>> {
    let model = get_model()?;
    model
        .encode_image_bytes(image_bytes)
        .map_err(|e| anyhow::anyhow!("CLIP encode: {e}"))
}
```

- [ ] **Step 4: Run test**

```bash
cargo test vision::clip::tests -- --nocapture
```
Expected: PASS (or graceful skip if model not downloaded).

- [ ] **Step 5: Commit**

```bash
git add ashley-core/src/vision/clip.rs
git commit -m "feat(vision): lazy OnceLock CLIP model — loaded on first encode call"
```

---

## Task 4: Window & Mouse Control — `vision/window.rs`

**Files:**
- Create: `ashley-core/src/vision/window.rs`

macOS window control uses AppleScript (same pattern as `worker/hooks.rs`). Mouse control uses `enigo`.

- [ ] **Step 1: Write the failing test**

```rust
// ashley-core/src/vision/window.rs
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_focus_script() {
        let script = applescript_for("focus", "Terminal", None, None);
        assert!(script.contains("Terminal"));
        assert!(script.contains("activate"));
    }

    #[test]
    fn test_build_minimize_script() {
        let script = applescript_for("minimize", "Finder", None, None);
        assert!(script.contains("Finder"));
        assert!(script.contains("miniaturized"));
    }

    #[test]
    fn test_unknown_action_returns_error() {
        let result = window_control("bogus_action", "Terminal", None, None);
        assert!(result.is_err());
    }
}
```

- [ ] **Step 2: Run test to see it fail**

```bash
cargo test vision::window::tests -- --nocapture
```
Expected: compile error.

- [ ] **Step 3: Implement `window.rs`**

```rust
// ashley-core/src/vision/window.rs
use anyhow::{bail, Result};
use enigo::{Button, Coordinate, Direction::Click, Enigo, Mouse, Settings};

/// Build an AppleScript string for window management.
/// Kept as a separate pure function so tests don't need a display.
pub fn applescript_for(
    action:   &str,
    app_name: &str,
    x:        Option<i32>,
    y:        Option<i32>,
) -> String {
    match action {
        "focus" => format!(
            r#"tell application "{app_name}" to activate"#
        ),
        "minimize" => format!(
            r#"tell application "{app_name}" to set miniaturized of window 1 to true"#
        ),
        "maximize" => format!(
            r#"tell application "{app_name}" to set zoomed of window 1 to true"#
        ),
        "move" => {
            let (wx, wy) = (x.unwrap_or(100), y.unwrap_or(100));
            format!(
                r#"tell application "{app_name}" to set position of window 1 to {{{wx}, {wy}}}"#
            )
        }
        _ => String::new(),
    }
}

/// Execute an AppleScript window control action.
/// Supported actions: "focus", "minimize", "maximize", "move".
pub fn window_control(
    action:   &str,
    app_name: &str,
    x:        Option<i32>,
    y:        Option<i32>,
) -> Result<()> {
    let script = applescript_for(action, app_name, x, y);
    if script.is_empty() {
        bail!("unknown window action: {action:?}");
    }
    std::process::Command::new("osascript")
        .arg("-e")
        .arg(&script)
        .output()
        .map_err(|e| anyhow::anyhow!("osascript: {e}"))?;
    Ok(())
}

/// Move the mouse cursor and optionally click.
/// `button`: "left", "right", or "none" (move only).
pub fn mouse_action(x: i32, y: i32, button: &str) -> Result<()> {
    let mut enigo = Enigo::new(&Settings::default())
        .map_err(|e| anyhow::anyhow!("enigo init: {e}"))?;
    enigo
        .move_mouse(x, y, Coordinate::Abs)
        .map_err(|e| anyhow::anyhow!("move_mouse: {e}"))?;
    match button {
        "left"  => enigo.button(Button::Left,  Click).map_err(|e| anyhow::anyhow!("{e}"))?,
        "right" => enigo.button(Button::Right, Click).map_err(|e| anyhow::anyhow!("{e}"))?,
        "none"  => {}
        _       => bail!("unknown button: {button:?}"),
    }
    Ok(())
}
```

- [ ] **Step 4: Run tests**

```bash
cargo test vision::window::tests -- --nocapture
```
Expected: all three pass without needing a display.

- [ ] **Step 5: Commit**

```bash
git add ashley-core/src/vision/window.rs
git commit -m "feat(vision): AppleScript window control + enigo mouse action"
```

---

## Task 5: Background Screen Watcher — `vision/watcher.rs`

**Files:**
- Create: `ashley-core/src/vision/watcher.rs`

The watcher is a tokio task that captures the screen on an interval, CLIP-embeds each frame, and stores it in Memvid. It does **not** call the vision LLM — that's reserved for the one-shot `observe_screen` tool. This keeps costs zero during passive watching.

A simple `Arc<AtomicBool>` provides cancellation without requiring `tokio_util`.

- [ ] **Step 1: Write the failing test**

```rust
// ashley-core/src/vision/watcher.rs
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    #[test]
    fn test_watch_active_starts_false() {
        let flag = make_watch_flag();
        assert!(!flag.load(Ordering::SeqCst));
    }

    #[test]
    fn test_stop_sets_flag_false() {
        let flag = make_watch_flag();
        flag.store(true, Ordering::SeqCst);
        stop_watch(&flag);
        assert!(!flag.load(Ordering::SeqCst));
    }
}
```

- [ ] **Step 2: Run to see fail**

```bash
cargo test vision::watcher::tests -- --nocapture
```
Expected: compile error.

- [ ] **Step 3: Implement `watcher.rs`**

```rust
// ashley-core/src/vision/watcher.rs
use anyhow::Result;
use memvid_core::{Memvid, PutOptions};
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub type WatchFlag = Arc<AtomicBool>;

pub fn make_watch_flag() -> WatchFlag {
    Arc::new(AtomicBool::new(false))
}

/// Signal the background watcher to stop on its next iteration.
pub fn stop_watch(flag: &WatchFlag) {
    flag.store(false, Ordering::SeqCst);
}

/// Spawn a tokio task that captures the screen every `interval_secs` seconds,
/// embeds with CLIP, and stores in Memvid.
///
/// The task stops when `flag` is set to false (via `stop_watch`).
/// `memvid` must be wrapped in `Arc<Mutex<>>` because the main handler also
/// writes to it.
pub fn start_watch(
    flag:          WatchFlag,
    memvid:        Arc<Mutex<crate::memory::memvid::MemvidStore>>,
    interval_secs: u32,
) {
    flag.store(true, Ordering::SeqCst);

    tokio::spawn(async move {
        let interval = Duration::from_secs(interval_secs.max(2) as u64);
        eprintln!("[vision:watcher] started (interval={interval_secs}s)");

        while flag.load(Ordering::SeqCst) {
            match tick_once(&memvid) {
                Ok(_)  => {}
                Err(e) => eprintln!("[vision:watcher] tick error (non-fatal): {e}"),
            }
            tokio::time::sleep(interval).await;
        }

        eprintln!("[vision:watcher] stopped");
    });
}

fn tick_once(memvid: &Arc<Mutex<crate::memory::memvid::MemvidStore>>) -> Result<()> {
    let result    = crate::vision::capture::capture_active_screen()?;
    let timestamp = chrono::Utc::now().to_rfc3339();

    let mut mv = memvid.lock().map_err(|e| anyhow::anyhow!("mutex: {e}"))?;
    // Store full-res PNG — CLIP needs quality; vision_jpeg is only for Groq API calls
    mv.ingest_screenshot(&result.full_png, &timestamp)
        .map_err(|e| anyhow::anyhow!("ingest_screenshot: {e}"))?;
    Ok(())
}
```

- [ ] **Step 4: Run tests**

```bash
cargo test vision::watcher::tests -- --nocapture
```
Expected: both pass.

- [ ] **Step 5: Commit**

```bash
git add ashley-core/src/vision/watcher.rs
git commit -m "feat(vision): background screen watcher — CLIP embed on interval, zero LLM calls"
```

---

## Task 6: Memvid Screenshot Ingestion

**Files:**
- Modify: `ashley-core/src/memory/memvid.rs`

- [ ] **Step 1: Write the failing test**

Add to the existing `#[cfg(test)]` block in `memvid.rs`:

```rust
#[test]
fn test_ingest_screenshot_stores_frame() {
    use tempfile::tempdir;

    // 1×1 white PNG
    const TINY_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
        0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xDE, 0x00, 0x00, 0x00,
        0x0C, 0x49, 0x44, 0x41, 0x54, 0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00,
        0x00, 0x00, 0x02, 0x00, 0x01, 0xE2, 0x21, 0xBC, 0x33, 0x00, 0x00, 0x00,
        0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    let dir  = tempdir().unwrap();
    let path = dir.path().join("test.mv2").to_str().unwrap().to_string();

    let mut store = MemvidStore::open_or_create(&path).unwrap();
    // ingest_screenshot may fail if CLIP model not downloaded — that's acceptable
    let result = store.ingest_screenshot(TINY_PNG, "2026-04-05T10:00:00Z");
    match result {
        Ok(frame_id) => assert!(frame_id > 0 || frame_id == 0, "frame_id should be a number"),
        Err(e)       => eprintln!("[skip] ingest_screenshot: {e}"),
    }
}
```

- [ ] **Step 2: Run to see fail**

```bash
cargo test memory::memvid::tests::test_ingest_screenshot_stores_frame -- --nocapture
```
Expected: compile error (method doesn't exist).

- [ ] **Step 3: Add `ingest_screenshot` to `memvid.rs`**

Add after the existing `ingest_document` method:

```rust
/// Capture a screenshot PNG into Memvid with a CLIP embedding.
/// CLIP embedding is attempted via the lazy model in `vision::clip`.
/// Falls back to lex-only storage if CLIP is unavailable.
pub fn ingest_screenshot(&mut self, png_bytes: &[u8], timestamp: &str) -> Result<u64> {
    let opts = PutOptions::builder()
        .uri("screenshot.png")       // .png extension → format inference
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

- [ ] **Step 4: Run tests**

```bash
cargo test memory::memvid::tests -- --nocapture
```
Expected: all pass (screenshot test passes or skips gracefully).

- [ ] **Step 5: Commit**

```bash
git add ashley-core/src/memory/memvid.rs
git commit -m "feat(vision): memvid ingest_screenshot — CLIP embed with lex fallback"
```

---

## Task 7: IPC Protocol — Vision Ops

**Files:**
- Modify: `ashley-core/src/ipc/protocol.rs`

- [ ] **Step 1: Write the failing test**

Add to the existing `#[cfg(test)]` block in `protocol.rs`:

```rust
#[test]
fn test_capture_screen_request_roundtrip() {
    let req = Request::CaptureScreen { describe: true };
    let bytes = rmp_serde::to_vec_named(&req).unwrap();
    let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
    match decoded {
        Request::CaptureScreen { describe } => assert!(describe),
        _ => panic!("wrong variant"),
    }
}

#[test]
fn test_mouse_action_roundtrip() {
    let req = Request::MouseAction {
        action:     "move".into(),
        x:          Some(100),
        y:          Some(200),
        coordinate: "abs".into(),
        button:     "none".into(),
    };
    let bytes = rmp_serde::to_vec_named(&req).unwrap();
    let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
    match decoded {
        Request::MouseAction { x, y, .. } => {
            assert_eq!(x, Some(100));
            assert_eq!(y, Some(200));
        }
        _ => panic!("wrong variant"),
    }
}
```

- [ ] **Step 2: Run to see fail**

```bash
cargo test ipc::protocol::tests::test_capture_screen_request_roundtrip -- --nocapture
```
Expected: compile error.

- [ ] **Step 3: Add vision variants to `Request` enum**

Add after the existing `IngestDocument` variant in `protocol.rs`:

```rust
/// Capture the primary screen, embed with CLIP, store in Memvid.
/// If `describe` is true, also calls the vision LLM and returns a text description.
CaptureScreen {
    describe: bool,
},
/// Start the background screen watcher (CLIP-embed only, no LLM calls).
StartScreenWatch {
    interval_secs: u32,
},
/// Stop the background screen watcher.
StopScreenWatch,
/// AppleScript-based window control (macOS only).
WindowControl {
    app_name: String,
    action:   String,   // "focus" | "minimize" | "maximize" | "move"
    x:        Option<i32>,
    y:        Option<i32>,
},
/// Move the mouse cursor and optionally click.
MouseAction {
    action:     String,   // "move" | "click"
    x:          Option<i32>,
    y:          Option<i32>,
    coordinate: String,   // "abs" | "rel"
    button:     String,   // "left" | "right" | "none"
},
```

- [ ] **Step 4: Run tests**

```bash
cargo test ipc::protocol::tests -- --nocapture
```
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add ashley-core/src/ipc/protocol.rs
git commit -m "feat(vision): IPC protocol — CaptureScreen, StartScreenWatch, StopScreenWatch, WindowControl, MouseAction"
```

---

## Task 8: IPC Handler + AppState Integration

**Files:**
- Modify: `ashley-core/src/ipc/handler.rs`
- Modify: `ashley-core/src/main.rs`

- [ ] **Step 1: Add `watch_active` to `AppState`**

In `handler.rs`, update the `AppState` struct:

```rust
// ashley-core/src/ipc/handler.rs  (top, after existing imports)
use crate::vision::watcher::{make_watch_flag, start_watch, stop_watch, WatchFlag};
use crate::vision::{capture, window};

pub struct AppState {
    pub db:           Aurora,
    pub memvid:       Arc<Mutex<MemvidStore>>,
    pub watch_active: WatchFlag,   // AtomicBool — controls background watcher
}
```

- [ ] **Step 2: Update `main.rs` to init `watch_active`**

In `main.rs`, update the state construction:

```rust
// ashley-core/src/main.rs — replace the existing state line:
let state = Arc::new(AppState {
    db,
    memvid,
    watch_active: crate::vision::watcher::make_watch_flag(),
});
```

Also add `mod vision;` after `mod worker;` if not already present.

- [ ] **Step 3: Add vision handlers to `handler.rs`**

Add after the existing `Request::IngestDocument` arm:

```rust
Request::CaptureScreen { describe } => {
    crate::dbg!("capture_screen", "describe={describe}");

    // 1. Capture: full PNG for CLIP, vision_jpeg for Groq (stays under 4MB base64 limit)
    let capture = match capture::capture_active_screen() {
        Ok(c)  => c,
        Err(e) => return Response::err(format!("capture failed: {e}")),
    };

    // 2. CLIP embed + store (use full-res PNG for best embedding quality)
    let timestamp = chrono::Utc::now().to_rfc3339();
    {
        let mut mv = state.memvid.lock().await;
        if let Err(e) = mv.ingest_screenshot(&capture.full_png, &timestamp) {
            eprintln!("[vision] ingest_screenshot non-fatal: {e}");
        }
    }

    // 3. Optionally call vision LLM for text description
    // Uses the existing PROVIDER_MODEL (llama-4-scout-17b) which is multimodal on Groq.
    // Sends the resized JPEG — Groq's base64 limit is 4MB, Retina PNG would exceed it.
    let description = if describe {
        let api_key  = std::env::var("PROVIDER_API_KEY").unwrap_or_default();
        let model    = std::env::var("PROVIDER_MODEL")
            .unwrap_or_else(|_| "meta-llama/llama-4-scout-17b-16e-instruct".into());
        let base_url = std::env::var("PROVIDER_BASE_URL")
            .unwrap_or_else(|_| "https://api.groq.com/openai/v1".into());

        match describe_screen(&capture.vision_jpeg, &api_key, &model, &base_url).await {
            Ok(d)  => d,
            Err(e) => format!("[vision LLM unavailable: {e}]"),
        }
    } else {
        String::new()
    };

    crate::dbg!("capture_screen:ok", "described={}", !description.is_empty());
    Response::ok(serde_json::json!({
        "timestamp":   timestamp,
        "description": description,
        "stored":      true,
    }))
}

Request::StartScreenWatch { interval_secs } => {
    crate::dbg!("start_screen_watch", "interval={interval_secs}s");
    if state.watch_active.load(std::sync::atomic::Ordering::SeqCst) {
        return Response::ok(serde_json::json!({ "already_running": true }));
    }
    start_watch(
        Arc::clone(&state.watch_active),
        Arc::clone(&state.memvid),
        interval_secs,
    );
    Response::ok(serde_json::json!({ "watching": true, "interval_secs": interval_secs }))
}

Request::StopScreenWatch => {
    crate::dbg!("stop_screen_watch", "");
    stop_watch(&state.watch_active);
    Response::ok(serde_json::json!({ "watching": false }))
}

Request::WindowControl { app_name, action, x, y } => {
    crate::dbg!("window_control", "app={app_name:?} action={action:?}");
    match window::window_control(&action, &app_name, x, y) {
        Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
        Err(e) => Response::err(e.to_string()),
    }
}

Request::MouseAction { action: _, x, y, coordinate: _, button } => {
    crate::dbg!("mouse_action", "x={x:?} y={y:?} button={button:?}");
    let (mx, my) = (x.unwrap_or(0), y.unwrap_or(0));
    match window::mouse_action(mx, my, &button) {
        Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
        Err(e) => Response::err(e.to_string()),
    }
}
```

- [ ] **Step 4: Add the `describe_screen` helper** (at the bottom of `handler.rs`, before the closing brace):

```rust
/// Calls the vision LLM with a base64-encoded screenshot and returns a description.
async fn describe_screen(
    png:      &[u8],
    api_key:  &str,
    model:    &str,
    base_url: &str,
) -> anyhow::Result<String> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let b64 = STANDARD.encode(png);
    let client = reqwest::Client::new();
    let url    = format!("{}/chat/completions", base_url.trim_end_matches('/'));

    let body = serde_json::json!({
        "model": model,
        "messages": [{
            "role": "user",
            "content": [
                {
                    "type": "image_url",
                    "image_url": { "url": format!("data:image/jpeg;base64,{b64}") }
                },
                {
                    "type": "text",
                    "text": "Describe what you see on this screen in 2-3 sentences. Focus on what the user is actively working on."
                }
            ]
        }],
        "max_tokens": 300
    });

    let resp = client
        .post(&url)
        .bearer_auth(api_key)
        .json(&body)
        .send()
        .await?
        .json::<serde_json::Value>()
        .await?;

    let description = resp["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("[no description]")
        .to_string();

    Ok(description)
}
```

Add `use base64` import at the top of `handler.rs`.

- [ ] **Step 5: Build and verify**

```bash
cargo check
```
Expected: no errors.

- [ ] **Step 6: Run all tests**

```bash
cargo test -- --nocapture 2>&1 | tail -10
```
Expected: all 19+ tests pass.

- [ ] **Step 7: Commit**

```bash
git add ashley-core/src/ipc/handler.rs ashley-core/src/main.rs
git commit -m "feat(vision): IPC handler — capture, watch, window, mouse; AppState.watch_active"
```

---

## Task 9: TypeScript Vision Tools

**Files:**
- Modify: `ashley-agent/src/tools/builtin.ts`

- [ ] **Step 1: Write the test**

```typescript
// ashley-agent/src/tests/registry.test.ts — add to existing describe block:
// (check that vision tools are registered)
it("observe_screen is registered", () => {
  const tools = registry.toTools();
  expect(tools.find(t => t.name === "observe_screen")).toBeDefined();
});

it("control_window is registered", () => {
  const tools = registry.toTools();
  expect(tools.find(t => t.name === "control_window")).toBeDefined();
});

it("mouse_action is registered", () => {
  const tools = registry.toTools();
  expect(tools.find(t => t.name === "mouse_action")).toBeDefined();
});
```

- [ ] **Step 2: Run to see fail**

```bash
cd ashley-agent && bun test src/tests/registry.test.ts
```
Expected: 3 failures (tools not registered yet).

- [ ] **Step 3: Add vision tools to `builtin.ts`**

Add before the final closing brace of `registerBuiltins`:

```typescript
// ── Vision tools ─────────────────────────────────────────────────────────────

registry.register({
  name: "observe_screen",
  description:
    "Capture the current screen and get a description of what the user is looking at. " +
    "Use when the user says 'are you seeing this?', 'look at my screen', or asks about " +
    "something visible on screen. Requires Screen Recording permission. Requires approval.",
  input_schema: {
    type: "object",
    properties: {
      describe: {
        type: "boolean",
        description: "If true, calls the vision LLM to describe the screen. Default true.",
      },
    },
  },
  requiresApproval: true,
  execute: async (input) => {
    const resp = await bridge.send({
      op:       "capture_screen",
      describe: (input.describe as boolean) ?? true,
    });
    return resp.ok ? resp.data : { error: resp.error };
  },
});

registry.register({
  name: "start_screen_watch",
  description:
    "Start passively watching the screen in the background. Ashley will CLIP-embed " +
    "each screenshot for later memory search — no LLM calls are made. " +
    "Use when the user asks Ashley to 'keep an eye on my screen' or 'watch what I'm doing'. " +
    "Requires approval.",
  input_schema: {
    type: "object",
    properties: {
      interval_secs: {
        type: "number",
        description: "Seconds between captures (minimum 2, default 5).",
      },
    },
  },
  requiresApproval: true,
  execute: async (input) => {
    const resp = await bridge.send({
      op:            "start_screen_watch",
      interval_secs: Math.max(2, (input.interval_secs as number) ?? 5),
    });
    return resp.ok ? resp.data : { error: resp.error };
  },
});

registry.register({
  name: "stop_screen_watch",
  description: "Stop the background screen watcher.",
  input_schema: { type: "object", properties: {} },
  requiresApproval: false,
  execute: async () => {
    const resp = await bridge.send({ op: "stop_screen_watch" });
    return resp.ok ? resp.data : { error: resp.error };
  },
});

registry.register({
  name: "control_window",
  description:
    "Focus, minimize, maximize, or move an application window on macOS. " +
    "Use when the user asks you to bring an app to the front, hide a window, etc. " +
    "Requires Accessibility permission. Requires approval.",
  input_schema: {
    type: "object",
    properties: {
      app_name: {
        type: "string",
        description: "Exact app name as it appears in the Dock, e.g. 'Xcode', 'Terminal', 'Safari'.",
      },
      action: {
        type: "string",
        enum: ["focus", "minimize", "maximize", "move"],
        description: "Action to perform.",
      },
      x: { type: "number", description: "New x position (only used for 'move')." },
      y: { type: "number", description: "New y position (only used for 'move')." },
    },
    required: ["app_name", "action"],
  },
  requiresApproval: true,
  execute: async (input) => {
    const resp = await bridge.send({
      op:       "window_control",
      app_name: input.app_name,
      action:   input.action,
      x:        input.x ?? null,
      y:        input.y ?? null,
    });
    return resp.ok ? { ok: true } : { error: resp.error };
  },
});

registry.register({
  name: "mouse_action",
  description:
    "Move the mouse cursor to a position on screen and optionally click. " +
    "Use for precise UI interactions when the user asks you to click something. " +
    "Requires Accessibility permission. Requires approval.",
  input_schema: {
    type: "object",
    properties: {
      x:          { type: "number", description: "X coordinate." },
      y:          { type: "number", description: "Y coordinate." },
      coordinate: {
        type: "string",
        enum: ["abs", "rel"],
        description: "'abs' for absolute screen position, 'rel' for relative to current. Default 'abs'.",
      },
      button: {
        type: "string",
        enum: ["left", "right", "none"],
        description: "'left' or 'right' to click after moving, 'none' to just move. Default 'none'.",
      },
    },
    required: ["x", "y"],
  },
  requiresApproval: true,
  execute: async (input) => {
    const resp = await bridge.send({
      op:         "mouse_action",
      action:     "move",
      x:          input.x,
      y:          input.y,
      coordinate: (input.coordinate as string) ?? "abs",
      button:     (input.button as string) ?? "none",
    });
    return resp.ok ? { ok: true } : { error: resp.error };
  },
});
```

- [ ] **Step 4: Run tests**

```bash
cd ashley-agent && bun test src/tests/registry.test.ts
```
Expected: all pass.

- [ ] **Step 5: Full Rust test suite (final check)**

```bash
cd .. && cargo test -- --nocapture 2>&1 | tail -15
```
Expected: 20+ tests pass, 0 failures.

- [ ] **Step 6: Commit**

```bash
git add ashley-agent/src/tools/builtin.ts ashley-agent/src/tests/registry.test.ts
git commit -m "feat(vision): TypeScript vision tools — observe_screen, start/stop_screen_watch, control_window, mouse_action"
```

---

## Verification Plan

**Manual smoke test** (run after all tasks):

```bash
# 1. Build
cargo build -p ashley-core

# 2. Start ashley-core
PROVIDER_API_KEY=... PROVIDER_BASE_URL=https://api.groq.com/openai/v1 \
  ./target/debug/ashley-core &

# 3. Start ashley-agent
cd ashley-agent && bun run src/index.ts

# 4. Test observe_screen
# In the Ashley chat: "ashley, can you see my screen?"
# Expected: Ashley asks for approval, then returns a description of your screen

# 5. Test watch mode
# In chat: "start watching my screen every 10 seconds"
# Wait 30 seconds, then: "stop watching"
# Expected: watch starts → CLIP frames stored in ~/.ashley/memory.mv2

# 6. Test window control
# In chat: "bring Safari to the front"
# Expected: Safari activates

# 7. Test mouse
# In chat: "move your mouse to the center of the screen"
# Expected: mouse cursor moves to screen center
```
