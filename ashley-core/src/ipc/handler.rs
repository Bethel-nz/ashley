// ashley-core/src/ipc/handler.rs
use aurora_db::Aurora;
use crate::ipc::protocol::{Request, Response};
use crate::memory::{
    memvid::MemvidStore,
    recall::recall,
    turns::{append_turn, fetch_recent, search_turns},
    facts::{upsert_fact, delete_fact, fetch_all_facts},
    commitments::{create_commitment, list_commitments, update_commitment_status},
    reminders::create_reminder,
    plans::{create_plan, get_plan, list_plans, reset_plan, update_step, complete_plan, skip_step, patch_step_input, StepDef as PlanStepDef},
    goals::{create_goal, update_goal_progress, list_goals},
    agenda::get_agenda,
    personality,
    people::{self, Contact},
};
use crate::fs::{
    db::open_files_db,
    index::{scan_zone, find_file as fs_find_file},
    access::read_file_safe,
    edits::{snapshot_and_write, list_edits, revert_edit as fs_revert_edit},
};
use crate::worker::hooks::{stamp_last_ashley_message, stamp_last_user_message, send_notification};
use crate::vision::watcher::{start_watch, stop_watch, WatchFlag};
use crate::vision::{capture, window::{self, get_active_app}};
use std::sync::Arc;
use tokio::sync::{Mutex, mpsc};

pub struct AppState {
    pub db:           Aurora,
    pub memvid:       Arc<Mutex<MemvidStore>>,
    pub watch_active: WatchFlag,
    /// Write channel to the currently connected client (None when no client connected).
    /// Used by push_event() to send unsolicited frames.
    pub conn_tx:      Mutex<Option<mpsc::UnboundedSender<Vec<u8>>>>,
    pub data_dir:     String,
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

        Request::CreateGoal { title } => {
            crate::dbg!("create_goal", "title={:?}", title);
            match create_goal(&state.db, &title).await {
                Ok(id) => Response::ok(serde_json::json!({ "id": id })),
                Err(e) => Response::err(e.to_string()),
            }
        }
        Request::UpdateGoalProgress { id, status, progress_note } => {
            crate::dbg!("update_goal_progress", "id={:?} status={:?}", id, status);
            match update_goal_progress(&state.db, &id, &status, progress_note.as_deref()).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }
        Request::ListGoals { status } => {
            crate::dbg!("list_goals", "status={:?}", status);
            match list_goals(&state.db, &status).await {
                Ok(records) => Response::ok(serde_json::to_value(records).unwrap()),
                Err(e)      => Response::err(e.to_string()),
            }
        }

        Request::GetAgenda => {
            crate::dbg!("get_agenda", "");
            match get_agenda(&state.db).await {
                Ok(items) => Response::ok(serde_json::to_value(items).unwrap()),
                Err(e)    => Response::err(e.to_string()),
            }
        }

        Request::AppendTurn { session_id, user_msg, ashley_msg, tools_used } => {
            crate::dbg!("append_turn", "session={} tools={:?}", session_id, tools_used);
            match append_turn(&state.db, &session_id, &user_msg, &ashley_msg, &tools_used).await {
                Ok(_) => {
                    crate::dbg!("append_turn:ok", "persisted");
                    // Write raw turn to Memvid for full-history semantic search.
                    // Fire-and-forget: a Memvid write failure must not fail the turn.
                    {
                        let timestamp = chrono::Utc::now().to_rfc3339();
                        let mut mv = state.memvid.lock().await;
                        if let Err(e) = mv.put_raw_turn(&user_msg, &ashley_msg, &session_id, &timestamp) {
                            eprintln!("[memvid] put_raw_turn failed (non-fatal): {e}");
                        }
                    }
                    // Stamp timestamps for hook timing
                    stamp_last_user_message(&state.db).await.ok();
                    stamp_last_ashley_message(&state.db).await.ok();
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

        Request::CreateCommitment { action, logic, deadline } => {
            crate::dbg!("create_commitment", "action={:?}", action);
            match create_commitment(&state.db, &action, &logic, deadline.as_deref()).await {
                Ok(id) => {
                    crate::dbg!("create_commitment:ok", "id={id}");
                    Response::ok(serde_json::json!({ "id": id }))
                }
                Err(e) => {
                    crate::dbg!("create_commitment:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::ListCommitments { status } => {
            crate::dbg!("list_commitments", "status={:?}", status);
            match list_commitments(&state.db, &status).await {
                Ok(items) => Response::ok(serde_json::to_value(items).unwrap()),
                Err(e)    => Response::err(e.to_string()),
            }
        }

        Request::UpdateCommitment { id, status } => {
            crate::dbg!("update_commitment", "id={:?} status={:?}", id, status);
            match update_commitment_status(&state.db, &id, &status).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::SearchChats { query, limit } => {
            crate::dbg!("search_chats", "query={:?} limit={}", query, limit);
            match search_turns(&state.db, &query, limit as usize).await {
                Ok(turns) => {
                    let data: Vec<serde_json::Value> = turns.into_iter().map(|t| serde_json::json!({
                        "session_id": t.session_id,
                        "user_msg":   t.user_msg,
                        "ashley_msg": t.ashley_msg,
                        "created_at": t.created_at,
                    })).collect();
                    Response::ok(serde_json::json!(data))
                }
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::RecallFull { query, top_k } => {
            crate::dbg!("recall_full", "query={:?} top_k={}", query, top_k);
            let mut mv = state.memvid.lock().await;
            match mv.search_raw(&query, top_k as usize) {
                Ok(hits) => {
                    let data: Vec<serde_json::Value> = hits.into_iter().map(|h| serde_json::json!({
                        "text":       h.text,
                        "session_id": h.session_id,
                        "timestamp":  h.timestamp,
                        "type":       h.frame_type,
                    })).collect();
                    crate::dbg!("recall_full:ok", "hits={}", data.len());
                    Response::ok(serde_json::json!(data))
                }
                Err(e) => {
                    crate::dbg!("recall_full:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::RecallByDate { query, start_iso, end_iso, top_k } => {
            crate::dbg!("recall_by_date", "query={:?} range=[{}, {}]", query, start_iso, end_iso);
            let mut mv = state.memvid.lock().await;
            match mv.search_by_date_range(&query, top_k as usize, &start_iso, &end_iso) {
                Ok(hits) => {
                    let episodes: Vec<serde_json::Value> = hits.iter().map(|h| {
                        serde_json::json!({
                            "text":       h.text,
                            "session_id": h.session_id,
                            "timestamp":  h.timestamp,
                            "frame_type": h.frame_type,
                        })
                    }).collect();
                    crate::dbg!("recall_by_date:ok", "hits={}", episodes.len());
                    Response::ok(serde_json::json!({ "episodes": episodes }))
                }
                Err(e) => {
                    crate::dbg!("recall_by_date:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::BrowseHistory { since_iso, until_iso, limit } => {
            crate::dbg!("browse_history", "range=[{}, {}] limit={}", since_iso, until_iso, limit);
            let mut mv = state.memvid.lock().await;
            match mv.timeline_range(&since_iso, &until_iso, limit) {
                Ok(entries) => {
                    crate::dbg!("browse_history:ok", "entries={}", entries.len());
                    Response::ok(serde_json::json!({ "entries": entries }))
                }
                Err(e) => {
                    crate::dbg!("browse_history:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::RecallScoped { query, scope, top_k } => {
            crate::dbg!("recall_scoped", "query={:?} scope={:?} top_k={}", query, scope, top_k);
            let mut mv = state.memvid.lock().await;
            match mv.search_scoped(&query, top_k as usize, &scope) {
                Ok(hits) => {
                    let data: Vec<serde_json::Value> = hits.iter().map(|h| serde_json::json!({
                        "text":       h.text,
                        "session_id": h.session_id,
                        "timestamp":  h.timestamp,
                        "frame_type": h.frame_type,
                    })).collect();
                    crate::dbg!("recall_scoped:ok", "hits={}", data.len());
                    Response::ok(serde_json::json!(data))
                }
                Err(e) => {
                    crate::dbg!("recall_scoped:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::IndexFilesystem { force: _ } => {
            crate::dbg!("index_filesystem", "scanning safe zones");
            let conn = match open_files_db(&state.data_dir) {
                Ok(c) => c,
                Err(e) => return Response::err(e.to_string()),
            };
            let home = std::env::var("HOME").unwrap_or_default();
            let zones = [
                ("dev",       format!("{}/dev",       home)),
                ("documents", format!("{}/Documents", home)),
                ("downloads", format!("{}/Downloads", home)),
                ("music",     format!("{}/Music",     home)),
            ];
            let mut total = 0usize;
            for (zone_name, zone_path) in &zones {
                match scan_zone(&conn, zone_name, zone_path) {
                    Ok(n)  => total += n,
                    Err(e) => eprintln!("[fs] scan_zone {zone_name} error: {e}"),
                }
            }
            crate::dbg!("index_filesystem:ok", "total={}", total);
            Response::ok(serde_json::json!({ "indexed": total }))
        }

        Request::FindFile { query, top_k } => {
            crate::dbg!("find_file", "query={:?} top_k={}", query, top_k);
            let conn = match open_files_db(&state.data_dir) {
                Ok(c) => c,
                Err(e) => return Response::err(e.to_string()),
            };
            match fs_find_file(&conn, &query, top_k as usize) {
                Ok(files) => {
                    crate::dbg!("find_file:ok", "results={}", files.len());
                    Response::ok(serde_json::to_value(files).unwrap())
                }
                Err(e) => {
                    crate::dbg!("find_file:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::ReadFile { path, max_lines } => {
            crate::dbg!("read_file", "path={:?} max_lines={:?}", path, max_lines);
            match read_file_safe(&path, max_lines.map(|n| n as usize)) {
                Ok(result) => {
                    crate::dbg!("read_file:ok", "lines={}/{}", result.shown_lines, result.total_lines);
                    Response::ok(serde_json::to_value(result).unwrap())
                }
                Err(e) => {
                    crate::dbg!("read_file:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::WriteFile { path, content, summary, session_id } => {
            crate::dbg!("write_file", "path={:?}", path);
            // Jail check before writing
            if !crate::fs::access::is_jailed(std::path::Path::new(&path)) {
                return Response::err(format!(
                    "Access denied: {} is outside the mapped workspace.", path
                ));
            }
            let conn = match open_files_db(&state.data_dir) {
                Ok(c) => c,
                Err(e) => return Response::err(e.to_string()),
            };
            let edits_dir = format!("{}/edits", state.data_dir);
            match snapshot_and_write(
                &conn,
                &edits_dir,
                &path,
                &content,
                summary.as_deref(),
                session_id.as_deref(),
            ) {
                Ok(edit_id) => {
                    crate::dbg!("write_file:ok", "edit_id={}", edit_id);
                    Response::ok(serde_json::json!({ "edit_id": edit_id, "path": path }))
                }
                Err(e) => {
                    crate::dbg!("write_file:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::ListEdits { limit } => {
            crate::dbg!("list_edits", "limit={}", limit);
            let conn = match open_files_db(&state.data_dir) {
                Ok(c) => c,
                Err(e) => return Response::err(e.to_string()),
            };
            match list_edits(&conn, limit as usize) {
                Ok(records) => Response::ok(serde_json::to_value(records).unwrap()),
                Err(e)      => Response::err(e.to_string()),
            }
        }

        Request::RevertEdit { edit_id } => {
            crate::dbg!("revert_edit", "edit_id={:?}", edit_id);
            let conn = match open_files_db(&state.data_dir) {
                Ok(c) => c,
                Err(e) => return Response::err(e.to_string()),
            };
            match fs_revert_edit(&conn, &edit_id) {
                Ok(_)  => Response::ok(serde_json::json!({ "reverted": edit_id })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::Notify { title, body } => {
            crate::dbg!("notify", "title={:?}", title);
            send_notification(&title, &body);
            Response::ok(serde_json::json!({ "sent": true }))
        }

        Request::IngestDocument { path, title } => {
            crate::dbg!("ingest_document", "path={:?} title={:?}", path, title);
            let mut mv = state.memvid.lock().await;
            match mv.ingest_document(&path, title.as_deref()) {
                Ok(frame_id) => {
                    crate::dbg!("ingest_document:ok", "frame_id={frame_id}");
                    Response::ok(serde_json::json!({ "frame_id": frame_id, "path": path }))
                }
                Err(e) => {
                    crate::dbg!("ingest_document:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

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

            // 3. Optionally call vision LLM for text description.
            // Always uses llama-4-scout — the only Groq model with vision support.
            // Decoupled from PROVIDER_MODEL so switching the main model doesn't break vision.
            let description = if describe {
                let api_key  = std::env::var("PROVIDER_API_KEY").unwrap_or_default();
                let model    = std::env::var("ASHLEY_VISION_MODEL")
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
            Response::ok(serde_json::json!({ "stopped": true }))
        }

        Request::ScanPhotos { dir_path } => {
            crate::dbg!("scan_photos", "dir={:?}", dir_path);
            let mut total = 0;
            let mut failed = 0;

            // Expand ~ to HOME for the rust side if passed
            let expanded_path = if dir_path.starts_with("~/") {
                let home = std::env::var("HOME").unwrap_or_default();
                dir_path.replacen("~", &home, 1)
            } else {
                dir_path.clone()
            };

            let walker = walkdir::WalkDir::new(&expanded_path).into_iter().filter_map(|e| e.ok());
            for entry in walker {
                if !entry.file_type().is_file() { continue; }
                let path = entry.path();
                let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("").to_lowercase();
                if ext == "jpg" || ext == "jpeg" || ext == "png" || ext == "webp" {
                    let mut mv = state.memvid.lock().await;
                    if mv.ingest_photo(path.to_str().unwrap_or_default()).is_ok() {
                        total += 1;
                    } else {
                        failed += 1;
                    }
                }
            }
            crate::dbg!("scan_photos:done", "total={} failed={}", total, failed);
            Response::ok(serde_json::json!({ "ingested": total, "failed": failed }))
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

        Request::DeleteFact { key } => {
            crate::dbg!("delete_fact", "key={:?}", key);
            match delete_fact(&state.db, &key).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetActiveApp => {
            crate::dbg!("get_active_app", "");
            match get_active_app() {
                Ok(app)  => Response::ok(serde_json::json!({ "app": app })),
                Err(e)   => Response::err(e.to_string()),
            }
        }

        Request::CreateReminder { title, body, remind_at } => {
            crate::dbg!("create_reminder", "title={:?} at={:?}", title, remind_at);
            match create_reminder(&state.db, &title, body.as_deref(), &remind_at).await {
                Ok(id)  => Response::ok(serde_json::json!({ "id": id })),
                Err(e)  => Response::err(e.to_string()),
            }
        }

        Request::CreatePlan { name, goal, trigger_kind, steps } => {
            crate::dbg!("create_plan", "name={:?} steps={}", name, steps.len());
            let step_defs = steps.into_iter().map(|s| PlanStepDef {
                step_id:    s.step_id,
                tool:       s.tool,
                input_json: s.input_json,
                depends_on: s.depends_on,
            }).collect();
            match create_plan(&state.db, &name, &goal, &trigger_kind, step_defs).await {
                Ok(id)  => Response::ok(serde_json::json!({ "id": id })),
                Err(e)  => Response::err(e.to_string()),
            }
        }

        Request::GetPlan { id } => {
            crate::dbg!("get_plan", "id={:?}", id);
            match get_plan(&state.db, &id).await {
                Ok(Some(plan)) => Response::ok(serde_json::to_value(plan).unwrap()),
                Ok(None)       => Response::err(format!("plan not found: {id}")),
                Err(e)         => Response::err(e.to_string()),
            }
        }

        Request::UpdatePlanStep { plan_id, step_id, status, result_json } => {
            crate::dbg!("update_plan_step", "plan={:?} step={:?} status={:?}", plan_id, step_id, status);
            match update_step(&state.db, &plan_id, &step_id, &status, result_json.as_deref()).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::CompletePlan { id, status } => {
            crate::dbg!("complete_plan", "id={:?} status={:?}", id, status);
            match complete_plan(&state.db, &id, &status).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ListPlans { status } => {
            crate::dbg!("list_plans", "status={:?}", status);
            match list_plans(&state.db, &status).await {
                Ok(plans) => Response::ok(serde_json::to_value(plans).unwrap()),
                Err(e)    => Response::err(e.to_string()),
            }
        }

        Request::ResetPlan { id } => {
            crate::dbg!("reset_plan", "id={:?}", id);
            match reset_plan(&state.db, &id).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ResetPlanStep { plan_id, step_id, status } => {
            crate::dbg!("reset_plan_step", "plan={:?} step={:?} → {:?}", plan_id, step_id, status);
            match update_step(&state.db, &plan_id, &step_id, &status, None).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::FetchRecentTurns { n } => {
            crate::dbg!("fetch_recent_turns", "n={}", n);
            match fetch_recent(&state.db, n as usize).await {
                Ok(turns) => Response::ok(serde_json::to_value(turns).unwrap()),
                Err(e)    => Response::err(e.to_string()),
            }
        }

        Request::GetCoreProfile => {
            crate::dbg!("get_core_profile", "");
            match fetch_all_facts(&state.db).await {
                Ok(facts) => {
                    // Strip housekeeping keys that are internal timestamps, not identity facts.
                    let data: Vec<serde_json::Value> = facts.into_iter()
                        .filter(|f| f.key != "last_session_at")
                        .map(|f| serde_json::json!({ "key": f.key, "value": f.value }))
                        .collect();
                    crate::dbg!("get_core_profile:ok", "facts={}", data.len());
                    Response::ok(serde_json::json!(data))
                }
                Err(e) => {
                    crate::dbg!("get_core_profile:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::SkipPlanStep { plan_id, step_id } => {
            crate::dbg!("skip_plan_step", "plan={:?} step={:?}", plan_id, step_id);
            match skip_step(&state.db, &plan_id, &step_id).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::PatchPlanStepInput { plan_id, step_id, patch_json } => {
            crate::dbg!("patch_plan_step_input", "plan={:?} step={:?}", plan_id, step_id);
            match patch_step_input(&state.db, &plan_id, &step_id, &patch_json).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ObservePersonality { trait_name, observation, confidence } => {
            crate::dbg!("observe_personality", "trait={:?} confidence={:?}", trait_name, confidence);
            match personality::insert_observation(&state.db, &trait_name, &observation, &confidence).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetPersonalityProfile => {
            crate::dbg!("get_personality_profile", "");
            match personality::get_personality_profile(&state.db).await {
                Ok(profile) => {
                    let data: Vec<serde_json::Value> = profile.into_iter().map(|obs| serde_json::json!({
                        "trait": obs.trait_name,
                        "observation": obs.observation,
                        "confidence": obs.confidence,
                    })).collect();
                    Response::ok(serde_json::json!(data))
                }
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::UpsertContact { name, display_name, phone, email, aliases } => {
            let key = people::normalise(&name);
            crate::dbg!("upsert_contact", "key={:?}", key);
            let contact = Contact { name: key, display_name, phone, email, aliases };
            match people::upsert_contact(&state.db, &contact).await {
                Ok(_)  => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::LookupContact { query } => {
            crate::dbg!("lookup_contact", "query={:?}", query);
            match people::lookup_contact(&state.db, &query).await {
                Ok(Some(c)) => Response::ok(serde_json::json!({
                    "name":         c.name,
                    "display_name": c.display_name,
                    "phone":        c.phone,
                    "email":        c.email,
                    "aliases":      c.aliases,
                })),
                Ok(None)    => Response::ok(serde_json::json!(null)),
                Err(e)      => Response::err(e.to_string()),
            }
        }

        Request::ListContacts => {
            crate::dbg!("list_contacts", "");
            match people::list_contacts(&state.db).await {
                Ok(contacts) => {
                    let data: Vec<serde_json::Value> = contacts.into_iter().map(|c| serde_json::json!({
                        "name":         c.name,
                        "display_name": c.display_name,
                        "phone":        c.phone,
                        "email":        c.email,
                        "aliases":      c.aliases,
                    })).collect();
                    Response::ok(serde_json::json!(data))
                }
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::RunShortcut { name, input } => {
            crate::dbg!("run_shortcut", "name={:?}", name);
            let mut cmd = tokio::process::Command::new("shortcuts");
            cmd.arg("run").arg(&name);
            if let Some(ref s) = input {
                cmd.arg("--input-string").arg(s);
            }
            match cmd.output().await {
                Ok(out) if out.status.success() => {
                    Response::ok(serde_json::json!({ "ok": true, "ran": name }))
                }
                Ok(out) => {
                    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    let detail = if !stderr.is_empty() { stderr } else if !stdout.is_empty() { stdout } else { format!("exit code {:?}", out.status.code()) };
                    Response::err(format!("shortcut '{}' failed: {}", name, detail))
                }
                Err(e) => Response::err(format!("could not launch shortcuts CLI: {e}")),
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
                    "text": "Analyze this screenshot in high detail. Identify every open window and its contents. If a terminal is visible, read the current command, any output, and the working directory if shown. If code is visible, identify the language and what the code appears to be doing. Describe the active application and the specific task the user is currently performing. Be precise and technical."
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
