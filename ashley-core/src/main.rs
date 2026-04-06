// ashley-core/src/main.rs
mod ipc;
mod memory;
mod worker;
mod vision;
pub mod debug;

use anyhow::Result;
use aurora_db::{Aurora, AuroraConfig, workers::{WorkerSystem, WorkerConfig, Job}};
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

    // Ensure CLIP model files are present (downloads once on first run, ~200 MB)
    if let Err(e) = vision::clip::ensure_clip_models().await {
        eprintln!("[startup] CLIP model download failed — vision will use lex-only: {e}");
    }

    // Open Aurora
    let db = Aurora::with_config(AuroraConfig {
        db_path:              format!("{}/ashley.db", data_dir).into(),
        hot_cache_size_mb:    128,
        enable_wal:           true,
        enable_write_buffering: false, // writes go direct to cold; prevents post-restart index gaps
        workers_enabled:      true,
        worker_threads:       2,
        ..Default::default()
    }).await?;
    init_schema(&db).await?;

    // Open or create Memvid
    let memvid_path = format!("{}/memory.mv2", data_dir);
    let memvid = Arc::new(Mutex::new(MemvidStore::open_or_create(&memvid_path)?));

    // Summarizer LLM config — mirrors the agent's PROVIDER_* vars
    let api_key  = std::env::var("PROVIDER_API_KEY").unwrap_or_default();
    let model    = std::env::var("PROVIDER_MODEL").unwrap_or_else(|_| "meta-llama/llama-4-scout-17b-16e-instruct".into());
    let base_url = std::env::var("PROVIDER_BASE_URL")
        .unwrap_or_else(|_| "https://api.groq.com/openai/v1".into());

    // Aurora WorkerSystem — durable job queue with persistence + retry
    let workers = Arc::new(WorkerSystem::new(WorkerConfig {
        storage_path:              format!("{}/workers", data_dir),
        // 1 thread prevents concurrent summarizer runs from persisted jobs
        concurrency:               1,
        poll_interval_ms:          500,
        cleanup_interval_seconds:  3600,
    })?);

    // Register summarizer handler
    {
        let db           = db.clone();
        let memvid       = Arc::clone(&memvid);
        let api_key      = api_key.clone();
        let model        = model.clone();
        let base_url     = base_url.clone();
        // Two separate clones: one borrowed by register_handler, one moved into the closure
        let workers_call = Arc::clone(&workers);
        let workers_cap  = Arc::clone(&workers);

        workers_call.register_handler("summarize_turns", move |_job| {
            let db       = db.clone();
            let memvid   = Arc::clone(&memvid);
            let api_key  = api_key.clone();
            let model    = model.clone();
            let base_url = base_url.clone();
            let workers  = Arc::clone(&workers_cap);

            async move {
                crate::dbg!("worker:summarize", "running");
                let mut mv = memvid.lock().await;
                if let Err(e) = worker::summarizer::run_once(&db, &mut mv, &api_key, &model, &base_url).await {
                    eprintln!("summarizer error: {e}");
                }

                // Re-schedule 5 min from now
                let next = Job::new("summarize_turns")
                    .with_timeout(120)
                    .scheduled_at(chrono::Utc::now() + chrono::Duration::minutes(5));
                if let Err(e) = workers.enqueue(next).await {
                    eprintln!("summarizer re-enqueue error: {e}");
                }
                crate::dbg!("worker:summarize", "done, next run in 5 min");
                Ok(())
            }
        }).await;
    }

    // Register hooks handler — runs every 1 min, fires no-response reminders etc.
    {
        let db           = db.clone();
        let workers_call = Arc::clone(&workers);
        let workers_cap  = Arc::clone(&workers);

        workers_call.register_handler("run_hooks", move |_job| {
            let db      = db.clone();
            let workers = Arc::clone(&workers_cap);

            async move {
                if let Err(e) = worker::hooks::run_hooks(&db).await {
                    eprintln!("hooks error: {e}");
                }
                let next = Job::new("run_hooks")
                    .with_timeout(30)
                    .scheduled_at(chrono::Utc::now() + chrono::Duration::minutes(1));
                if let Err(e) = workers.enqueue(next).await {
                    eprintln!("hooks re-enqueue error: {e}");
                }
                Ok(())
            }
        }).await;
    }

    // Kick off first summarizer run immediately (run_once is a no-op if nothing to summarize)
    workers.enqueue(Job::new("summarize_turns").with_timeout(120)).await?;
    // Kick off first hooks run immediately
    workers.enqueue(Job::new("run_hooks").with_timeout(30)).await?;
    workers.start().await?;

    // Start IPC socket server (blocks until process exits)
    let state = Arc::new(AppState {
        db,
        memvid,
        watch_active: crate::vision::watcher::make_watch_flag(),
        conn_tx: tokio::sync::Mutex::new(None),
    });
    ipc::start_server(&socket_path, state).await?;

    Ok(())
}
