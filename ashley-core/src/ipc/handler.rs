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
            crate::dbg!("recall", "query={:?} top_k={}", query, top_k);
            let mut mv = state.memvid.lock().await;
            match recall(&state.db, Some(&mut *mv), &query, top_k as usize).await {
                Ok(result) => {
                    crate::dbg!("recall:ok", "facts={} episodes={}",
                        result.facts.len(), result.episodes.len());
                    Response::ok(serde_json::to_value(result).unwrap())
                }
                Err(e) => {
                    crate::dbg!("recall:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::AppendTurn { session_id, user_msg, ashley_msg, tools_used } => {
            crate::dbg!("append_turn", "session={} tools={:?}", session_id, tools_used);
            match append_turn(&state.db, &session_id, &user_msg, &ashley_msg, &tools_used).await {
                Ok(_) => {
                    crate::dbg!("append_turn:ok", "persisted");
                    Response::ok(serde_json::json!({ "ok": true }))
                }
                Err(e) => {
                    crate::dbg!("append_turn:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::UpsertFact { key, value } => {
            crate::dbg!("upsert_fact", "key={:?}", key);
            match upsert_fact(&state.db, &key, &value).await {
                Ok(_) => {
                    crate::dbg!("upsert_fact:ok", "done");
                    Response::ok(serde_json::json!({ "ok": true }))
                }
                Err(e) => {
                    crate::dbg!("upsert_fact:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::Query { aql } => {
            crate::dbg!("query", "{}", aql.trim());
            match state.db.execute(aql).await {
                Ok(result) => {
                    crate::dbg!("query:ok", "{:?}", result);
                    Response::ok(serde_json::to_value(format!("{:?}", result)).unwrap())
                }
                Err(e) => {
                    crate::dbg!("query:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }
    }
}
