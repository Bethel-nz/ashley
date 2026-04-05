// ashley-core/src/main.rs
mod ipc;
mod memory;
mod worker;
pub mod debug;

use anyhow::Result;
use aurora_db::{Aurora, AuroraConfig};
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

    // Open Aurora
    let db = Aurora::with_config(AuroraConfig {
        db_path:         format!("{}/ashley.db", data_dir).into(),
        hot_cache_size_mb: 128,
        enable_wal:      true,
        workers_enabled: true,
        worker_threads:  2,
        ..Default::default()
    }).await?;
    init_schema(&db).await?;

    // Open or create Memvid
    let memvid_path = format!("{}/memory.mv2", data_dir);
    let memvid = MemvidStore::open_or_create(&memvid_path)?;
    let memvid = Arc::new(Mutex::new(memvid));

    // Start summary worker loop (every 5 min)
    {
        let db      = db.clone();
        let memvid  = Arc::clone(&memvid);
        let api_key = std::env::var("PROVIDER_API_KEY").unwrap_or_default();
        let model   = std::env::var("PROVIDER_MODEL")
            .unwrap_or_else(|_| "meta-llama/llama-4-scout-17b-16e-instruct".into());
        let base_url = std::env::var("PROVIDER_BASE_URL")
            .unwrap_or_else(|_| "https://api.groq.com/openai/v1".into());

        tokio::spawn(async move {
            let mut interval = tokio::time::interval(
                std::time::Duration::from_secs(5 * 60)
            );
            loop {
                interval.tick().await;
                let mut mv = memvid.lock().await;
                if let Err(e) = worker::summarizer::run_once(&db, &mut mv, &api_key, &model, &base_url).await {
                    eprintln!("summarizer error: {e}");
                }
            }
        });
    }

    // Start IPC socket server (this blocks)
    let state = Arc::new(AppState { db, memvid });
    ipc::start_server(&socket_path, state).await?;

    Ok(())
}
