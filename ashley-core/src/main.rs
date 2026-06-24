// ashley-core/src/main.rs
mod browser;
mod constants;
pub mod debug;
mod eu;
mod fs;
mod ipc;
mod memory;
mod presence;
mod provider;
mod telemetry;
mod tom;
mod vision;
mod worker;

use anyhow::Result;
use aurora_db::{
    workers::{Job, WorkerConfig, WorkerSystem},
    Aurora, AuroraConfig,
};
use ipc::handler::AppState;
use memory::{memvid::MemvidStore, schema::init_schema};
use provider::OpenAiCompatibleProvider;
use std::sync::Arc;
use tokio::sync::Mutex;

#[tokio::main]
async fn main() -> Result<()> {
    // Load environment variables from .env file if it exists
    if let Err(_) = dotenvy::dotenv() {
        // Only log if not a "not found" error, or if we want to be explicit
        // eprintln!("[startup] No .env file found or error loading it: {e}");
    }

    let data_dir = match std::env::var("ASHLEY_DATA_DIR") {
        Ok(path) => path,
        Err(_) => dirs::home_dir()
            .map(|home| home.join(".ashley").to_string_lossy().into_owned())
            .ok_or_else(|| {
                anyhow::anyhow!("ASHLEY_DATA_DIR is unset and home directory is unavailable")
            })?,
    };
    std::fs::create_dir_all(&data_dir)?;

    let socket_path =
        std::env::var("ASHLEY_SOCKET_PATH").unwrap_or_else(|_| "/tmp/ashley.sock".into());

    // Ensure CLIP model files are present (downloads once on first run, ~200 MB)
    if let Err(e) = vision::clip::ensure_clip_models().await {
        eprintln!("[startup] CLIP model download failed — vision will use lex-only: {e}");
    }

    // Warm the CLIP model into memory in the background so observe_screen
    // doesn't stall on first use.
    tokio::spawn(vision::clip::preload());

    // Open Aurora
    let db = Aurora::with_config(AuroraConfig {
        db_path: format!("{}/ashley.db", data_dir).into(),
        hot_cache_size_mb: 128,
        enable_wal: true,
        enable_write_buffering: false,
        workers_enabled: true,
        worker_threads: 2,
        ..Default::default()
    })
    .await?;
    init_schema(&db).await?;

    // Open or create Memvid
    let memvid_path = format!("{}/memory.mv2", data_dir);
    let memvid = Arc::new(Mutex::new(MemvidStore::open_or_create(&memvid_path)?));

    // Summarizer LLM config — uses MODEL_SUMMARIZER (cheap model), not the main agent model.
    // Override via ASHLEY_SUMMARIZER_MODEL if needed.
    let api_key = std::env::var("PROVIDER_API_KEY").unwrap_or_default();
    let model = std::env::var("ASHLEY_SUMMARIZER_MODEL")
        .unwrap_or_else(|_| constants::MODEL_SUMMARIZER.into());
    let base_url =
        std::env::var("PROVIDER_BASE_URL").unwrap_or_else(|_| constants::GROQ_CHAT_URL.into());
    let provider = OpenAiCompatibleProvider::new(api_key, base_url);

    // Build AppState FIRST so hooks worker can push events through conn_tx.
    // conn_tx starts as None (no client connected) — hooks push is a no-op until IPC connects.
    let (telemetry_tx, _) = tokio::sync::broadcast::channel(32);
    let state = Arc::new(AppState {
        db: db.clone(),
        memvid: Arc::clone(&memvid),
        watch_active: crate::vision::watcher::make_watch_flag(),
        conn_tx: Mutex::new(None),
        telemetry_tx,
        data_dir: data_dir.clone(),
    });
    telemetry::spawn_core_telemetry(Arc::clone(&state));

    // Aurora WorkerSystem — durable job queue with persistence + retry
    let workers = Arc::new(WorkerSystem::new(WorkerConfig {
        storage_path: format!("{}/workers", data_dir),
        concurrency: 1,
        poll_interval_ms: 500,
        cleanup_interval_seconds: 3600,
    })?);

    // --- REACTIVE QUERIES: Event-driven background workers ---
    // Aurora's PubSub delivers change events in ~12µs (push-based delta matching).
    // We replace polling-based triggers for summarizer + consolidation with reactive
    // listeners on the conversation_turns collection. Hooks remain timer-based since
    // presence checks are inherently periodic.

    use std::sync::atomic::{AtomicUsize, Ordering};

    // Shared counters for debounced reactive triggers
    let pending_summarize = Arc::new(AtomicUsize::new(0));
    let pending_consolidate = Arc::new(AtomicUsize::new(0));

    // 1. Reactive summarizer: listens for new conversation_turns inserts
    {
        let db = state.db.clone();
        let memvid = Arc::clone(&state.memvid);
        let model = model.clone();
        let provider = provider.clone();
        let workers_cap = Arc::clone(&workers);
        let counter = Arc::clone(&pending_summarize);

        tokio::spawn(async move {
            let mut listener = db.listen("conversation_turns");
            loop {
                match listener.recv().await {
                    Ok(event) => {
                        // Only react to insert events
                        if event.change_type.to_string() == "Insert" {
                            let count = counter.fetch_add(1, Ordering::SeqCst) + 1;
                            // Debounce: run summarizer every 5 new turns or on first insert after idle
                            if count >= 5 {
                                counter.store(0, Ordering::SeqCst);
                                let mut mv = memvid.lock().await;
                                if let Err(e) =
                                    worker::summarizer::run_once(&db, &mut mv, &provider, &model)
                                        .await
                                {
                                    eprintln!("reactive summarizer error: {e}");
                                }
                                if let Err(e) =
                                    worker::journal::run_journal(&db, &mut mv, &provider, &model)
                                        .await
                                {
                                    eprintln!("reactive journal error: {e}");
                                }
                                crate::dbg!(
                                    "reactive:summarize",
                                    "triggered after {} inserts",
                                    count
                                );
                                drop(mv);

                                // Also schedule a fallback timer job in case no more turns arrive
                                let next =
                                    Job::new("summarize_turns").with_timeout(120).scheduled_at(
                                        chrono::Utc::now() + chrono::Duration::minutes(10),
                                    );
                                let _ = workers_cap.enqueue(next).await;
                            }
                        }
                    }
                    Err(e) => {
                        eprintln!("reactive listener error: {e}");
                        tokio::time::sleep(tokio::time::Duration::from_secs(1)).await;
                    }
                }
            }
        });
    }

    // 2. Reactive consolidation: listens for new conversation_turns inserts
    {
        let db = state.db.clone();
        let workers_cap = Arc::clone(&workers);
        let counter = Arc::clone(&pending_consolidate);
        let data_dir = state.data_dir.clone();

        tokio::spawn(async move {
            let mut listener = db.listen("conversation_turns");
            loop {
                match listener.recv().await {
                    Ok(event) => {
                        if event.change_type.to_string() == "Insert" {
                            let count = counter.fetch_add(1, Ordering::SeqCst) + 1;
                            // Debounce: run consolidation every 10 new turns
                            if count >= 10 {
                                counter.store(0, Ordering::SeqCst);
                                let config = worker::consolidation::ConsolidationConfig {
                                    data_dir: data_dir.clone(),
                                    ..Default::default()
                                };
                                match worker::consolidation::run_consolidation(&db, &config).await {
                                    Ok(report) => {
                                        crate::dbg!(
                                            "reactive:consolidation",
                                            "processed={} reinforced={} created={} pruned={} engagement={:.2}",
                                            report.episodes_processed,
                                            report.patterns_reinforced,
                                            report.patterns_created,
                                            report.patterns_pruned,
                                            report.engagement_score,
                                        );
                                    }
                                    Err(e) => eprintln!("reactive consolidation error: {e}"),
                                }
                                let next = Job::new("consolidate_memory")
                                    .with_timeout(300)
                                    .scheduled_at(
                                        chrono::Utc::now() + chrono::Duration::minutes(15),
                                    );
                                let _ = workers_cap.enqueue(next).await;
                            }
                        }
                    }
                    Err(e) => {
                        eprintln!("reactive listener error: {e}");
                        tokio::time::sleep(tokio::time::Duration::from_secs(1)).await;
                    }
                }
            }
        });
    }

    // 3. Hooks handler — timer-based (presence checks are periodic)
    {
        let state_hook = Arc::clone(&state);
        let workers_call = Arc::clone(&workers);
        let workers_cap = Arc::clone(&workers);

        workers_call
            .register_handler("run_hooks", move |_job| {
                let state = Arc::clone(&state_hook);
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
            })
            .await;
    }

    // Seed initial timer-based fallback jobs in case reactive triggers are slow
    workers
        .enqueue(Job::new("summarize_turns").with_timeout(120))
        .await?;
    workers
        .enqueue(Job::new("run_hooks").with_timeout(30))
        .await?;
    workers
        .enqueue(Job::new("consolidate_memory").with_timeout(300))
        .await?;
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
