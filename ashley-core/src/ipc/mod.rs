// ashley-core/src/ipc/mod.rs
pub mod protocol;
pub mod handler;

use anyhow::Result;
use tokio::net::{UnixListener, UnixStream};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use std::sync::Arc;
use protocol::{Request, Response, encode_frame};
use handler::AppState;

pub async fn start_server(socket_path: &str, state: Arc<AppState>) -> Result<()> {
    // Remove stale socket file if present
    let _ = std::fs::remove_file(socket_path);
    let listener = UnixListener::bind(socket_path)?;

    // Emit ready signal to stdout so Bun knows we're up
    println!("ASHLEY_READY");

    loop {
        let (stream, _) = listener.accept().await?;
        let state = Arc::clone(&state);
        tokio::spawn(async move {
            if let Err(e) = handle_connection(stream, state).await {
                eprintln!("connection error: {e}");
            }
        });
    }
}

async fn handle_connection(mut stream: UnixStream, state: Arc<AppState>) -> Result<()> {
    loop {
        // Read 4-byte length prefix
        let mut len_buf = [0u8; 4];
        match stream.read_exact(&mut len_buf).await {
            Ok(_)  => {}
            Err(_) => return Ok(()), // client disconnected
        }
        let len = u32::from_be_bytes(len_buf) as usize;

        // Read payload
        let mut payload = vec![0u8; len];
        stream.read_exact(&mut payload).await?;

        // Decode request
        let req: Request = rmp_serde::from_slice(&payload)?;

        // Handle and respond
        let resp: Response = handler::handle(&state, req).await;
        let resp_bytes = rmp_serde::to_vec_named(&resp)?;
        let frame = encode_frame(&resp_bytes);
        stream.write_all(&frame).await?;
    }
}
