// ashley-core/src/main.rs
mod constants;
mod ipc;
mod memory;
mod worker;
mod vision;
mod fs;
mod browser;
pub mod debug;

use anyhow::Result;
use aurora_db::{Aurora, AuroraConfig, workers::{WorkerSystem, WorkerConfig, Job}};
use memory::{schema::init_schema, memvid::MemvidStore};
use ipc::handler::AppState;
use std::sync::Arc;
use tokio::sync::Mutex;

#[tokio::main]
async fn main() -> Result<()> {
    // Load environment variables from .env file if it exists
    if let Err(_) = dotenvy::dotenv() {
        // Only log if not a "not found" error, or if we want to be explicit
        // eprintln!("[startup] No .env file found or error loading it: {e}");
    }

    let data_dir = std::env::var("ASHLEY_DATA_DIR")
        .unwrap_or_else(|_| format!("{}/.ashley", std::env::var("HOME").unwrap()));
    std::fs::create_dir_all(&data_dir)?;

    let socket_path = std::env::var("ASHLEY_SOCKET_PATH")
        .unwrap_or_else(|_| "/tmp/ashley.sock".into());

    // Ensure CLIP model files are present (downloads once on first run, ~200 MB)
    if let Err(e) = vision::clip::ensure_clip_models().await {
        eprintln!("[startup] CLIP model download failed — vision will use lex-only: {e}");
    }

    // Warm the CLIP model into memory in the background so observe_screen
    // doesn't stall on first use.
    tokio::spawn(vision::clip::preload());

    // Open Aurora
    let db = Aurora::with_config(AuroraConfig {
        db_path:              format!("{}/ashley.db", data_dir).into(),
        hot_cache_size_mb:    128,
        enable_wal:           true,
        enable_write_buffering: false,
        workers_enabled:      true,
        worker_threads:       2,
        ..Default::default()
    }).await?;
    init_schema(&db).await?;

    // Open or create Memvid
    let memvid_path = format!("{}/memory.mv2", data_dir);
    let memvid = Arc::new(Mutex::new(MemvidStore::open_or_create(&memvid_path)?));

    // Summarizer LLM config — uses MODEL_SUMMARIZER (cheap model), not the main agent model.
    // Override via ASHLEY_SUMMARIZER_MODEL if needed.
    let api_key  = std::env::var("PROVIDER_API_KEY").unwrap_or_default();
    let model    = std::env::var("ASHLEY_SUMMARIZER_MODEL")
        .unwrap_or_else(|_| constants::MODEL_SUMMARIZER.into());
    let base_url = std::env::var("PROVIDER_BASE_URL")
        .unwrap_or_else(|_| constants::GROQ_CHAT_URL.into());

    // Build AppState FIRST so hooks worker can push events through conn_tx.
    // conn_tx starts as None (no client connected) — hooks push is a no-op until IPC connects.
    let state = Arc::new(AppState {
        db:           db.clone(),
        memvid:       Arc::clone(&memvid),
        watch_active: crate::vision::watcher::make_watch_flag(),
        conn_tx:      Mutex::new(None),
        data_dir:     data_dir.clone(),
    });

    // Aurora WorkerSystem — durable job queue with persistence + retry
    let workers = Arc::new(WorkerSystem::new(WorkerConfig {
        storage_path:              format!("{}/workers", data_dir),
        concurrency:               1,
        poll_interval_ms:          500,
        cleanup_interval_seconds:  3600,
    })?);

    // Register summarizer handler
    {
        let db       = state.db.clone();
        let memvid   = Arc::clone(&state.memvid);
        let api_key  = api_key.clone();
        let model    = model.clone();
        let base_url = base_url.clone();
        let workers_cap = Arc::clone(&workers);

        workers.register_handler("summarize_turns", move |_job| {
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

                // Also attempt journal entry (it safely bails if too early or already done)
                if let Err(e) = worker::journal::run_journal(&db, &mut mv, &api_key, &model, &base_url).await {
                    eprintln!("journal worker error: {e}");
                }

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

    // Register hooks handler — passes AppState so hooks can push events to TypeScript.
    {
        let state_hook   = Arc::clone(&state);
        let workers_call = Arc::clone(&workers);
        let workers_cap  = Arc::clone(&workers);

        workers_call.register_handler("run_hooks", move |_job| {
            let state   = Arc::clone(&state_hook);
            let workers = Arc::clone(&workers_cap);

            async move {
                if let Err(e) = worker::hooks::run_hooks(&state).await {
                    eprintln!("hooks error: {e}");
                }
                let next = Job::new("run_hooks")
                    .with_timeout(30)
                    .scheduled_at(chrono::Utc::now() + chrono::Duration::seconds(15));
                if let Err(e) = workers.enqueue(next).await {
                    eprintln!("hooks re-enqueue error: {e}");
                }
                Ok(())
            }
        }).await;
    }

    workers.enqueue(Job::new("summarize_turns").with_timeout(120)).await?;
    workers.enqueue(Job::new("run_hooks").with_timeout(30)).await?;
    workers.start().await?;

    // Ensure PinchTab daemon is running and Ashley's profile exists.
    tokio::spawn(async move {
        if let Err(e) = crate::browser::ensure_pinchtab_ready().await {
            eprintln!("[pinchtab] startup check failed (non-fatal): {e}");
        }
    });

    // Start IPC socket server (blocks until process exits)
    ipc::start_server(&socket_path, state).await?;

    Ok(())
}
