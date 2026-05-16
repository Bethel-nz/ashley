// ashley-core/src/ipc/mod.rs
pub mod handler;
pub mod protocol;

use anyhow::Result;
use handler::AppState;
use protocol::{encode_frame, PushEvent, Request, Response};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;

pub async fn start_server(socket_path: &str, state: Arc<AppState>) -> Result<()> {
    let _ = std::fs::remove_file(socket_path);
    let listener = UnixListener::bind(socket_path)?;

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

async fn handle_connection(stream: UnixStream, state: Arc<AppState>) -> Result<()> {
    let (mut reader, mut writer) = tokio::io::split(stream);

    // All socket writes (responses + push events) go through this channel so
    // the reader loop and the push sender never race on the write half.
    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Vec<u8>>();

    // Register this connection's frame sender so Rust code can push at any time.
    {
        let mut guard = state.conn_tx.lock().await;
        *guard = Some(frame_tx.clone());
    }
    let mut telemetry_rx = state.telemetry_tx.subscribe();
    let telemetry_frame_tx = frame_tx.clone();
    let telemetry_task = tokio::spawn(async move {
        loop {
            match telemetry_rx.recv().await {
                Ok(event) => {
                    let push = PushEvent {
                        push: true,
                        op: event.op,
                        data: event.data,
                    };
                    if let Ok(bytes) = rmp_serde::to_vec_named(&push) {
                        if telemetry_frame_tx.send(encode_frame(&bytes)).is_err() {
                            break;
                        }
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    // Writer task — drains frame_rx and writes to the socket.
    let write_task = tokio::spawn(async move {
        while let Some(frame) = frame_rx.recv().await {
            if writer.write_all(&frame).await.is_err() {
                break;
            }
        }
    });

    // Request / response loop.
    loop {
        let mut len_buf = [0u8; 4];
        match reader.read_exact(&mut len_buf).await {
            Ok(_) => {}
            Err(_) => break, // client disconnected
        }
        let len = u32::from_be_bytes(len_buf) as usize;

        let mut payload = vec![0u8; len];
        reader.read_exact(&mut payload).await?;

        let req: Request = rmp_serde::from_slice(&payload)?;
        let resp: Response = handler::handle(&state, req).await;
        let resp_bytes = rmp_serde::to_vec_named(&resp)?;
        let _ = frame_tx.send(encode_frame(&resp_bytes));
    }

    // Clean up: deregister connection sender, abort writer task.
    {
        let mut guard = state.conn_tx.lock().await;
        *guard = None;
    }
    telemetry_task.abort();
    write_task.abort();
    Ok(())
}

/// Push an unsolicited event to the connected TypeScript agent.
/// No-op if no client is currently connected.
pub async fn push_event(state: &AppState, op: &str, data: serde_json::Value) {
    let guard = state.conn_tx.lock().await;
    if let Some(tx) = guard.as_ref() {
        let event = PushEvent {
            push: true,
            op: op.to_string(),
            data,
        };
        if let Ok(bytes) = rmp_serde::to_vec_named(&event) {
            let _ = tx.send(encode_frame(&bytes));
        }
    }
}
