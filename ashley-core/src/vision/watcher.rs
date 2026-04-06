// ashley-core/src/vision/watcher.rs
use anyhow::Result;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::Mutex;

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
            match tick_once(&memvid).await {
                Ok(_)  => {}
                Err(e) => eprintln!("[vision:watcher] tick error (non-fatal): {e}"),
            }
            tokio::time::sleep(interval).await;
        }

        eprintln!("[vision:watcher] stopped");
    });
}

async fn tick_once(memvid: &Arc<Mutex<crate::memory::memvid::MemvidStore>>) -> Result<()> {
    let result    = crate::vision::capture::capture_active_screen()?;
    let timestamp = chrono::Utc::now().to_rfc3339();

    let mut mv = memvid.lock().await;
    // Store full-res PNG — CLIP needs quality; vision_jpeg is only for Groq API calls
    mv.ingest_screenshot(&result.full_png, &timestamp)
        .map_err(|e| anyhow::anyhow!("ingest_screenshot: {e}"))?;
    Ok(())
}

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
