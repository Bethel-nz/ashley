// ashley-core/src/ipc/handler.rs
use aurora_db::Aurora;
use crate::ipc::protocol::{Request, Response};
use crate::memory::{memvid::MemvidStore, recall::recall, turns::append_turn, facts::upsert_fact};
use std::sync::Arc;
use tokio::sync::Mutex;

pub struct AppState {
    pub db:     Aurora,
    pub memvid: Arc<Mutex<MemvidStore>>,
}

pub async fn handle(state: &AppState, req: Request) -> Response {
    match req {
        Request::Recall { query, top_k } => {
            let mut mv = state.memvid.lock().await;
            match recall(&state.db, Some(&mut *mv), &query, top_k as usize).await {
                Ok(result) => Response::ok(serde_json::to_value(result).unwrap()),
                Err(e)     => Response::err(e.to_string()),
            }
        }

        Request::AppendTurn { session_id, user_msg, ashley_msg, tools_used } => {
            match append_turn(&state.db, &session_id, &user_msg, &ashley_msg, &tools_used).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::UpsertFact { key, value } => {
            match upsert_fact(&state.db, &key, &value).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::Query { aql } => {
            match state.db.execute(aql).await {
                Ok(result) => Response::ok(serde_json::to_value(format!("{:?}", result)).unwrap()),
                Err(e)     => Response::err(e.to_string()),
            }
        }
    }
}
