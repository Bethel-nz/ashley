// ashley-core/src/ipc/handler.rs
use crate::eu::{ConversationTurn, EuConfig, ExpectedUtilityCalculator};
use crate::fs::{
    access::read_file_safe,
    db::open_files_db,
    edits::{list_edits, revert_edit as fs_revert_edit, snapshot_and_write},
    grep::grep_file,
    index::{find_file as fs_find_file, scan_zone},
    outline::get_file_outline,
};
use crate::ipc::protocol::{Request, Response};
use crate::memory::{
    agenda::get_agenda,
    commitments::{create_commitment, list_commitments, update_commitment_status},
    facts::increment_turn_count,
    facts::{delete_fact, fetch_all_facts, upsert_fact},
    goals::{create_goal, list_goals, update_goal_progress},
    memvid::MemvidStore,
    people::{self, Contact},
    personality,
    plans::{
        complete_plan, create_plan, get_plan, list_plans, patch_step_input, reset_plan, skip_step,
        update_step, StepDef as PlanStepDef,
    },
    recall::recall,
    reminders::create_reminder,
    tool_usage::{get_tool_usage, list_tool_usage, record_tool_usage},
    turns::{append_turn, fetch_recent, search_turns},
};
use crate::provider::{LlmProvider, OpenAiCompatibleProvider};
use crate::vision::watcher::{start_watch, stop_watch, WatchFlag};
use crate::vision::{
    capture,
    window::{self, get_active_app},
};
use crate::worker::hooks::{send_notification, stamp_last_ashley_message, stamp_last_user_message};
use aurora_db::Aurora;
use std::sync::Arc;
use tokio::sync::{broadcast, mpsc, Mutex};

pub struct AppState {
    pub db: Aurora,
    pub memvid: Arc<Mutex<MemvidStore>>,
    pub watch_active: WatchFlag,
    /// Write channel to the currently connected client (None when no client connected).
    /// Used by push_event() to send unsolicited frames.
    pub conn_tx: Mutex<Option<mpsc::UnboundedSender<Vec<u8>>>>,
    /// Core-owned telemetry stream. IPC clients can subscribe and visualize it,
    /// but telemetry production is independent of any UI.
    pub telemetry_tx: broadcast::Sender<crate::telemetry::CoreTelemetryEvent>,
    pub data_dir: String,
}

fn enqueue_raw_turn_index(
    memvid: Arc<Mutex<MemvidStore>>,
    session_id: String,
    user_msg: String,
    ashley_msg: String,
) {
    tokio::spawn(async move {
        let timestamp = chrono::Utc::now().to_rfc3339();
        let mut mv = match memvid.try_lock() {
            Ok(mv) => mv,
            Err(_) => {
                eprintln!("[memvid] put_raw_turn skipped: episodic index busy");
                return;
            }
        };
        if let Err(e) = mv.put_raw_turn(&user_msg, &ashley_msg, &session_id, &timestamp) {
            eprintln!("[memvid] put_raw_turn failed (non-fatal): {e}");
        }
    });
}

pub async fn handle(state: &AppState, req: Request) -> Response {
    match req {
        Request::Recall { query, top_k } => {
            crate::dbg!("recall", "query={:?} top_k={}", query, top_k);
            // Keep the hot recall path strictly bounded. Memvid semantic search is
            // synchronous and can occasionally stall while loading/searching the
            // episodic index; if we run it here, the single IPC response queue can
            // block every later request behind recall. Normal recall must always
            // return facts + recent turns quickly. Heavier episodic lookup remains
            // available through recall_full / recall_scoped / recall_by_date.
            let result = recall(&state.db, None, &query, top_k as usize).await;
            match result {
                Ok(result) => {
                    crate::dbg!(
                        "recall:ok",
                        "facts={} episodes={}",
                        result.facts.len(),
                        result.episodes.len()
                    );
                    Response::json(result)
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
        Request::UpdateGoalProgress {
            id,
            status,
            progress_note,
        } => {
            crate::dbg!("update_goal_progress", "id={:?} status={:?}", id, status);
            match update_goal_progress(&state.db, &id, &status, progress_note.as_deref()).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }
        Request::ListGoals { status } => {
            crate::dbg!("list_goals", "status={:?}", status);
            match list_goals(&state.db, &status).await {
                Ok(records) => Response::json(records),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetAgenda => {
            crate::dbg!("get_agenda", "");
            match get_agenda(&state.db).await {
                Ok(items) => Response::json(items),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetCoreTelemetry => {
            crate::dbg!("get_core_telemetry", "");
            match crate::telemetry::snapshot(state).await {
                Ok(data) => Response::ok(data),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::AppendTurn {
            session_id,
            user_msg,
            ashley_msg,
            tools_used,
        } => {
            crate::dbg!(
                "append_turn",
                "session={} tools={:?}",
                session_id,
                tools_used
            );
            match append_turn(&state.db, &session_id, &user_msg, &ashley_msg, &tools_used).await {
                Ok(_) => {
                    crate::dbg!("append_turn:ok", "persisted");
                    // Bump global turn counter for interaction-volume-based decay
                    if let Err(e) = increment_turn_count(&state.db).await {
                        eprintln!("[turn_count] increment failed (non-fatal): {e}");
                    }
                    // Write raw turn to Memvid for full-history semantic search.
                    // Fire-and-forget: Memvid can commit slowly, so it must not
                    // hold the IPC request loop or block the next recall.
                    enqueue_raw_turn_index(
                        Arc::clone(&state.memvid),
                        session_id.clone(),
                        user_msg.clone(),
                        ashley_msg.clone(),
                    );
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

        Request::CreateCommitment {
            action,
            logic,
            deadline,
        } => {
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
                Ok(items) => Response::json(items),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::UpdateCommitment { id, status } => {
            crate::dbg!("update_commitment", "id={:?} status={:?}", id, status);
            match update_commitment_status(&state.db, &id, &status).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::SearchChats { query, limit } => {
            crate::dbg!("search_chats", "query={:?} limit={}", query, limit);
            match search_turns(&state.db, &query, limit as usize).await {
                Ok(turns) => {
                    let data: Vec<serde_json::Value> = turns
                        .into_iter()
                        .map(|t| {
                            serde_json::json!({
                                "session_id": t.session_id,
                                "user_msg":   t.user_msg,
                                "ashley_msg": t.ashley_msg,
                                "created_at": t.created_at,
                            })
                        })
                        .collect();
                    Response::ok(serde_json::json!(data))
                }
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::RecallFull { query, top_k } => {
            crate::dbg!("recall_full", "query={:?} top_k={}", query, top_k);
            let mut mv = match state.memvid.try_lock() {
                Ok(mv) => mv,
                Err(_) => {
                    crate::dbg!("recall_full:memvid_busy", "returning empty hits");
                    return Response::ok(serde_json::json!([]));
                }
            };
            match mv.search_raw(&query, top_k as usize) {
                Ok(hits) => {
                    let data: Vec<serde_json::Value> = hits
                        .into_iter()
                        .map(|h| {
                            serde_json::json!({
                                "text":       h.text,
                                "session_id": h.session_id,
                                "timestamp":  h.timestamp,
                                "type":       h.frame_type,
                            })
                        })
                        .collect();
                    crate::dbg!("recall_full:ok", "hits={}", data.len());
                    Response::ok(serde_json::json!(data))
                }
                Err(e) => {
                    crate::dbg!("recall_full:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::RecallByDate {
            query,
            start_iso,
            end_iso,
            top_k,
        } => {
            crate::dbg!(
                "recall_by_date",
                "query={:?} range=[{}, {}]",
                query,
                start_iso,
                end_iso
            );
            let mut mv = match state.memvid.try_lock() {
                Ok(mv) => mv,
                Err(_) => {
                    crate::dbg!("recall_by_date:memvid_busy", "returning empty hits");
                    return Response::ok(serde_json::json!({ "episodes": [] }));
                }
            };
            match mv.search_by_date_range(&query, top_k as usize, &start_iso, &end_iso) {
                Ok(hits) => {
                    let episodes: Vec<serde_json::Value> = hits
                        .iter()
                        .map(|h| {
                            serde_json::json!({
                                "text":       h.text,
                                "session_id": h.session_id,
                                "timestamp":  h.timestamp,
                                "frame_type": h.frame_type,
                            })
                        })
                        .collect();
                    crate::dbg!("recall_by_date:ok", "hits={}", episodes.len());
                    Response::ok(serde_json::json!({ "episodes": episodes }))
                }
                Err(e) => {
                    crate::dbg!("recall_by_date:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::BrowseHistory {
            since_iso,
            until_iso,
            limit,
        } => {
            crate::dbg!(
                "browse_history",
                "range=[{}, {}] limit={}",
                since_iso,
                until_iso,
                limit
            );
            let mut mv = match state.memvid.try_lock() {
                Ok(mv) => mv,
                Err(_) => {
                    crate::dbg!("browse_history:memvid_busy", "returning empty entries");
                    return Response::ok(serde_json::json!({ "entries": [] }));
                }
            };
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

        Request::RecallScoped {
            query,
            scope,
            top_k,
        } => {
            crate::dbg!(
                "recall_scoped",
                "query={:?} scope={:?} top_k={}",
                query,
                scope,
                top_k
            );
            let mut mv = match state.memvid.try_lock() {
                Ok(mv) => mv,
                Err(_) => {
                    crate::dbg!("recall_scoped:memvid_busy", "returning empty hits");
                    return Response::ok(serde_json::json!([]));
                }
            };
            match mv.search_scoped(&query, top_k as usize, &scope) {
                Ok(hits) => {
                    let data: Vec<serde_json::Value> = hits
                        .iter()
                        .map(|h| {
                            serde_json::json!({
                                "text":       h.text,
                                "session_id": h.session_id,
                                "timestamp":  h.timestamp,
                                "frame_type": h.frame_type,
                            })
                        })
                        .collect();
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
            let home = match home_dir_string() {
                Ok(home) => home,
                Err(e) => return Response::err(e),
            };
            let zones = [
                ("dev", format!("{}/dev", home)),
                ("documents", format!("{}/Documents", home)),
                ("downloads", format!("{}/Downloads", home)),
                ("music", format!("{}/Music", home)),
            ];
            let mut total = 0usize;
            for (zone_name, zone_path) in &zones {
                match scan_zone(&conn, zone_name, zone_path) {
                    Ok(n) => total += n,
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
                    Response::json(files)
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
                    crate::dbg!(
                        "read_file:ok",
                        "lines={}/{}",
                        result.shown_lines,
                        result.total_lines
                    );
                    Response::json(result)
                }
                Err(e) => {
                    crate::dbg!("read_file:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::GrepFile {
            path,
            pattern,
            context_lines,
            max_matches,
            case_sensitive,
        } => {
            crate::dbg!("grep_file", "path={:?} pattern={:?}", path, pattern);
            if !crate::fs::access::is_jailed(std::path::Path::new(&path)) {
                return Response::err(format!(
                    "Access denied: {} is outside the mapped workspace.",
                    path
                ));
            }
            match grep_file(
                &path,
                &pattern,
                context_lines as usize,
                max_matches as usize,
                case_sensitive,
            ) {
                Ok(result) => {
                    crate::dbg!("grep_file:ok", "matches={}", result.total_matches);
                    Response::json(result)
                }
                Err(e) => {
                    crate::dbg!("grep_file:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::GetFileOutline { path } => {
            crate::dbg!("get_file_outline", "path={:?}", path);
            if !crate::fs::access::is_jailed(std::path::Path::new(&path)) {
                return Response::err(format!(
                    "Access denied: {} is outside the mapped workspace.",
                    path
                ));
            }
            match get_file_outline(&path) {
                Ok(result) => {
                    crate::dbg!("get_file_outline:ok", "items={}", result.items.len());
                    Response::json(result)
                }
                Err(e) => {
                    crate::dbg!("get_file_outline:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }

        Request::WriteFile {
            path,
            content,
            summary,
            session_id,
        } => {
            crate::dbg!("write_file", "path={:?}", path);
            // Jail check before writing
            if !crate::fs::access::is_jailed(std::path::Path::new(&path)) {
                return Response::err(format!(
                    "Access denied: {} is outside the mapped workspace.",
                    path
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
                Ok(records) => Response::json(records),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::RevertEdit { edit_id } => {
            crate::dbg!("revert_edit", "edit_id={:?}", edit_id);
            let conn = match open_files_db(&state.data_dir) {
                Ok(c) => c,
                Err(e) => return Response::err(e.to_string()),
            };
            match fs_revert_edit(&conn, &edit_id) {
                Ok(_) => Response::ok(serde_json::json!({ "reverted": edit_id })),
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

            // 1. Capture: full PNG for CLIP, provider-sized JPEG for vision LLM.
            let capture = match capture::capture_active_screen() {
                Ok(c) => c,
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
            // Decoupled from PROVIDER_MODEL so switching the main model doesn't break vision.
            let description = if describe {
                let api_key = std::env::var("PROVIDER_API_KEY").unwrap_or_default();
                let model = std::env::var("ASHLEY_VISION_MODEL")
                    .unwrap_or_else(|_| "meta-llama/llama-4-scout-17b-16e-instruct".into());
                let base_url = std::env::var("PROVIDER_BASE_URL")
                    .unwrap_or_else(|_| "https://api.groq.com/openai/v1".into());
                let provider = OpenAiCompatibleProvider::new(api_key, base_url);

                match describe_screen(&provider, &capture.vision_jpeg, &model).await {
                    Ok(d) => d,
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
            let expanded_path = match expand_home_path(&dir_path) {
                Ok(path) => path,
                Err(e) => return Response::err(e),
            };

            let walker = walkdir::WalkDir::new(&expanded_path)
                .into_iter()
                .filter_map(|e| e.ok());
            for entry in walker {
                if !entry.file_type().is_file() {
                    continue;
                }
                let path = entry.path();
                let ext = path
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_lowercase();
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

        Request::WindowControl {
            app_name,
            action,
            x,
            y,
        } => {
            crate::dbg!("window_control", "app={app_name:?} action={action:?}");
            match window::window_control(&action, &app_name, x, y) {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::MouseAction {
            action: _,
            x,
            y,
            coordinate: _,
            button,
        } => {
            crate::dbg!("mouse_action", "x={x:?} y={y:?} button={button:?}");
            let (mx, my) = (x.unwrap_or(0), y.unwrap_or(0));
            match window::mouse_action(mx, my, &button) {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::DeleteFact { key } => {
            crate::dbg!("delete_fact", "key={:?}", key);
            match delete_fact(&state.db, &key).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetActiveApp => {
            crate::dbg!("get_active_app", "");
            match get_active_app() {
                Ok(app) => Response::ok(serde_json::json!({ "app": app })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::CreateReminder {
            title,
            body,
            remind_at,
        } => {
            crate::dbg!("create_reminder", "title={:?} at={:?}", title, remind_at);
            match create_reminder(&state.db, &title, body.as_deref(), &remind_at).await {
                Ok(id) => Response::ok(serde_json::json!({ "id": id })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::CreatePlan {
            name,
            goal,
            trigger_kind,
            steps,
        } => {
            crate::dbg!("create_plan", "name={:?} steps={}", name, steps.len());
            let step_defs = steps
                .into_iter()
                .map(|s| PlanStepDef {
                    step_id: s.step_id,
                    tool: s.tool,
                    input_json: s.input_json,
                    depends_on: s.depends_on,
                })
                .collect();
            match create_plan(&state.db, &name, &goal, &trigger_kind, step_defs).await {
                Ok(id) => Response::ok(serde_json::json!({ "id": id })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetPlan { id } => {
            crate::dbg!("get_plan", "id={:?}", id);
            match get_plan(&state.db, &id).await {
                Ok(Some(plan)) => Response::json(plan),
                Ok(None) => Response::err(format!("plan not found: {id}")),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::UpdatePlanStep {
            plan_id,
            step_id,
            status,
            result_json,
        } => {
            crate::dbg!(
                "update_plan_step",
                "plan={:?} step={:?} status={:?}",
                plan_id,
                step_id,
                status
            );
            match update_step(
                &state.db,
                &plan_id,
                &step_id,
                &status,
                result_json.as_deref(),
            )
            .await
            {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::CompletePlan { id, status } => {
            crate::dbg!("complete_plan", "id={:?} status={:?}", id, status);
            match complete_plan(&state.db, &id, &status).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ListPlans { status } => {
            crate::dbg!("list_plans", "status={:?}", status);
            match list_plans(&state.db, &status).await {
                Ok(plans) => Response::json(plans),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ResetPlan { id } => {
            crate::dbg!("reset_plan", "id={:?}", id);
            match reset_plan(&state.db, &id).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ResetPlanStep {
            plan_id,
            step_id,
            status,
        } => {
            crate::dbg!(
                "reset_plan_step",
                "plan={:?} step={:?} → {:?}",
                plan_id,
                step_id,
                status
            );
            match update_step(&state.db, &plan_id, &step_id, &status, None).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::FetchRecentTurns { n } => {
            crate::dbg!("fetch_recent_turns", "n={}", n);
            match fetch_recent(&state.db, n as usize).await {
                Ok(turns) => Response::json(turns),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetCoreProfile => {
            crate::dbg!("get_core_profile", "");
            match fetch_all_facts(&state.db).await {
                Ok(facts) => {
                    // Strip housekeeping keys and legacy tool_usage facts.
                    // Tool usage lives in its own `tool_usage` collection now.
                    let data: Vec<serde_json::Value> = facts
                        .into_iter()
                        .filter(|f| f.key != "last_session_at" && !f.key.starts_with("tool_usage:"))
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
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::PatchPlanStepInput {
            plan_id,
            step_id,
            patch_json,
        } => {
            crate::dbg!(
                "patch_plan_step_input",
                "plan={:?} step={:?}",
                plan_id,
                step_id
            );
            match patch_step_input(&state.db, &plan_id, &step_id, &patch_json).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::StorePlanCase {
            goal,
            goal_embedding,
            steps_json,
            success_count,
            fail_count,
        } => {
            crate::dbg!("store_plan_case", "goal={:?}", goal);
            match crate::memory::plan_cases::store_plan_case(
                &state.db,
                &goal,
                &goal_embedding,
                &steps_json,
                success_count.unwrap_or(1),
                fail_count.unwrap_or(0),
            )
            .await
            {
                Ok(sid) => Response::ok(serde_json::json!({ "sid": sid })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::RetrievePlanCase {
            goal_embedding,
            threshold,
        } => {
            crate::dbg!("retrieve_plan_case", "threshold={:?}", threshold);
            let threshold = threshold.unwrap_or(0.85);
            match crate::memory::plan_cases::retrieve_similar_case(
                &state.db,
                &goal_embedding,
                threshold,
            )
            .await
            {
                Ok(Some(case)) => Response::json(case),
                Ok(None) => Response::ok(serde_json::json!({ "found": false })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::UpdatePlanCaseOutcome { case_sid, success } => {
            crate::dbg!(
                "update_plan_case_outcome",
                "sid={:?} success={}",
                case_sid,
                success
            );
            match crate::memory::plan_cases::update_case_outcome(&state.db, &case_sid, success)
                .await
            {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ListPlanCases => {
            crate::dbg!("list_plan_cases", "");
            match crate::memory::plan_cases::list_plan_cases(&state.db).await {
                Ok(cases) => Response::json(cases),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ObservePersonality {
            trait_name,
            observation,
            confidence,
        } => {
            crate::dbg!(
                "observe_personality",
                "trait={:?} confidence={:?}",
                trait_name,
                confidence
            );
            match personality::insert_observation(&state.db, &trait_name, &observation, &confidence)
                .await
            {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetPersonalityProfile => {
            crate::dbg!("get_personality_profile", "");
            match personality::get_personality_profile(&state.db).await {
                Ok(profile) => {
                    let data: Vec<serde_json::Value> = profile
                        .into_iter()
                        .map(|obs| {
                            serde_json::json!({
                                "trait": obs.trait_name,
                                "observation": obs.observation,
                                "confidence": obs.confidence,
                            })
                        })
                        .collect();
                    Response::ok(serde_json::json!(data))
                }
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::UpsertContact {
            name,
            display_name,
            phone,
            email,
            aliases,
        } => {
            let key = people::normalise(&name);
            crate::dbg!("upsert_contact", "key={:?}", key);
            let contact = Contact {
                name: key,
                display_name,
                phone,
                email,
                aliases,
            };
            match people::upsert_contact(&state.db, &contact).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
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
                Ok(None) => Response::ok(serde_json::json!(null)),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ListContacts => {
            crate::dbg!("list_contacts", "");
            match people::list_contacts(&state.db).await {
                Ok(contacts) => {
                    let data: Vec<serde_json::Value> = contacts
                        .into_iter()
                        .map(|c| {
                            serde_json::json!({
                                "name":         c.name,
                                "display_name": c.display_name,
                                "phone":        c.phone,
                                "email":        c.email,
                                "aliases":      c.aliases,
                            })
                        })
                        .collect();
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
                    let detail = if !stderr.is_empty() {
                        stderr
                    } else if !stdout.is_empty() {
                        stdout
                    } else {
                        format!("exit code {:?}", out.status.code())
                    };
                    Response::err(format!("shortcut '{}' failed: {}", name, detail))
                }
                Err(e) => Response::err(format!("could not launch shortcuts CLI: {e}")),
            }
        }

        Request::CalculateExpectedUtility {
            action_type,
            action_base_utility,
            action_class,
            action_target,
        } => {
            crate::dbg!(
                "calculate_eu",
                "action={:?} utility={}",
                action_type,
                action_base_utility
            );

            // Fetch recent turns for affect/SSP analysis
            let recent_db_turns = match crate::memory::turns::fetch_recent(&state.db, 5).await {
                Ok(t) => t,
                Err(e) => return Response::err(format!("failed to fetch turns: {e}")),
            };

            // Convert to EU ConversationTurns (estimate latency from timestamps)
            let mut turns: Vec<ConversationTurn> = Vec::new();
            for (i, turn) in recent_db_turns.iter().enumerate() {
                let latency_ms = if i > 0 {
                    // Estimate latency from time gap between turns
                    match (
                        chrono::DateTime::parse_from_rfc3339(&turn.created_at),
                        chrono::DateTime::parse_from_rfc3339(&recent_db_turns[i - 1].created_at),
                    ) {
                        (Ok(curr), Ok(prev)) => {
                            let diff =
                                (curr.timestamp_millis() - prev.timestamp_millis()).abs() as u64;
                            diff.min(60000) // cap at 60s
                        }
                        _ => 5000,
                    }
                } else {
                    5000 // default for most recent
                };
                turns.push(ConversationTurn {
                    user_msg: turn.user_msg.clone(),
                    ashley_msg: turn.ashley_msg.clone(),
                    timestamp: turn.created_at.clone(),
                    latency_ms,
                });
            }

            // Fetch active goals
            let active_goals = match crate::memory::goals::list_goals(&state.db, "active").await {
                Ok(goals) => goals.into_iter().map(|g| g.title).collect::<Vec<_>>(),
                Err(e) => return Response::err(format!("failed to fetch goals: {e}")),
            };

            // Run EU calculation with persisted gatekeeper/bandit state.
            let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
            let weights_json =
                match crate::memory::facts::fetch_fact(&state.db, "eu_perceptron_weights").await {
                    Ok(Some(raw)) => serde_json::from_str::<serde_json::Value>(&raw).ok(),
                    _ => None,
                };
            let engine_json =
                match crate::memory::facts::fetch_fact(&state.db, "eu_engine_state").await {
                    Ok(Some(raw)) => serde_json::from_str::<serde_json::Value>(&raw).ok(),
                    _ => weights_json.clone(),
                };
            calc.load_from_facts(engine_json.as_ref(), weights_json.as_ref());

            // Classify the action for Phase 1 safety ceiling
            let ac: Option<crate::eu::action_class::ActionClass> = action_class
                .as_deref()
                .map(crate::eu::action_class::classify_action);
            // Load trust-unlock state
            let trust_unlock_json =
                match crate::memory::facts::fetch_fact(&state.db, "trust_unlock_state").await {
                    Ok(Some(raw)) => serde_json::from_str::<crate::eu::action_class::TrustUnlockState>(&raw).ok(),
                    _ => None,
                };
            let mut eu_result: Option<crate::eu::ExpectedUtilityResult> = None;
            match calc.calculate(
                &action_type,
                action_base_utility,
                &turns,
                &active_goals,
                None,
                ac,
                trust_unlock_json.as_ref(),
            ) {
                Ok(result) => {
                    crate::dbg!(
                        "calculate_eu:ok",
                        "score={:.3} approved={}",
                        result.eu_score,
                        result.approved
                    );
                    eu_result = Some(result);
                }
                Err(e) => return Response::err(format!("EU calculation failed: {e}")),
            }

            // Log the decision record
            if let Some(mut result) = eu_result {
                let meta = crate::eu::ssp::ConversationMeta::from_turns(&turns);
                let base = crate::eu::gatekeeper_features(
                    &result.affective_state, &meta,
                );
                // Build 30-dim features from trajectory (already updated during calculate())
                let features = calc.config.engine.trajectory.build_features(&base);
                let record_id = format!("dec_{}", chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0));
                let final_ac = crate::eu::action_class::classify_action(
                    action_class.as_deref().unwrap_or(&action_type),
                );
                let record = crate::memory::decision_log::DecisionRecord {
                    id: record_id.clone(),
                    timestamp: chrono::Utc::now().to_rfc3339(),
                    session_id: String::new(),
                    features,
                    action_type: action_type.clone(),
                    action_target: action_target.clone().unwrap_or_default(),
                    action_class: final_ac,
                    model_score: result.predictive_mean,
                    model_variance: result.predictive_std * result.predictive_std,
                    assigned_tier: result.assigned_tier,
                    policy_ceiling: result.policy_ceiling,
                    executed: result.assigned_tier <= crate::eu::perceptron::AutonomyTier::T2_Notify,
                    outcome: None,
                };
                {
                    let mut log = crate::memory::decision_log::DecisionLog::new(&state.data_dir);
                    log.append(record);
                }
                result.record_id = Some(record_id);
                Response::json(result)
            } else {
                Response::err(String::from("EU calculation returned no result"))
            }
        }

        Request::RecordFeedback {
            action_type,
            user_response,
            response_latency_ms,
            interruption_cost,
            record_id,
        } => {
            crate::dbg!(
                "record_feedback",
                "action={:?} latency={}ms cost={:.3}",
                action_type,
                response_latency_ms,
                interruption_cost
            );

            // --- Presence-aware feedback filtering ---
            // If the user is away (screen locked, no input for 2+ min), an "Ignored"
            // response is NOT a true negative signal — Ashley should NOT learn from it.
            // This prevents the bandit from incorrectly biasing against states that
            // happened while the user was at lunch or in a meeting.
            let presence = crate::presence::Presence::detect();
            let feedback = crate::eu::bandit::BanditLearner::classify_response(
                &user_response,
                response_latency_ms,
            );
            let skipped =
                !presence.is_present && feedback == crate::eu::bandit::UserFeedback::Ignored;

            if skipped {
                crate::dbg!(
                    "record_feedback:skipped",
                    "user_away idle={:.0}s locked={}",
                    presence.seconds_since_input,
                    presence.screen_locked
                );
                return Response::ok(serde_json::json!({
                    "reward": 0.0,
                    "summary": "User away — feedback skipped to avoid false-negative learning.",
                    "weights_updated": 0,
                    "skipped": true,
                    "presence": presence,
                }));
            }

            // Fetch recent turns for feature extraction
            let recent_db_turns = match crate::memory::turns::fetch_recent(&state.db, 3).await {
                Ok(t) => t,
                Err(e) => return Response::err(format!("failed to fetch turns: {e}")),
            };

            let turns: Vec<ConversationTurn> = recent_db_turns
                .iter()
                .enumerate()
                .map(|(i, turn)| {
                    let latency_ms = if i > 0 {
                        match (
                            chrono::DateTime::parse_from_rfc3339(&turn.created_at),
                            chrono::DateTime::parse_from_rfc3339(
                                &recent_db_turns[i - 1].created_at,
                            ),
                        ) {
                            (Ok(curr), Ok(prev)) => {
                                (curr.timestamp_millis() - prev.timestamp_millis()).abs() as u64
                            }
                            _ => 5000,
                        }
                    } else {
                        5000
                    };
                    ConversationTurn {
                        user_msg: turn.user_msg.clone(),
                        ashley_msg: turn.ashley_msg.clone(),
                        timestamp: turn.created_at.clone(),
                        latency_ms,
                    }
                })
                .collect();

            // Build calculator with persisted engine state.
            let weights_json =
                match crate::memory::facts::fetch_fact(&state.db, "eu_perceptron_weights").await {
                    Ok(Some(raw)) => serde_json::from_str::<serde_json::Value>(&raw).ok(),
                    _ => None,
                };
            let engine_json =
                match crate::memory::facts::fetch_fact(&state.db, "eu_engine_state").await {
                    Ok(Some(raw)) => serde_json::from_str::<serde_json::Value>(&raw).ok(),
                    _ => weights_json.clone(),
                };
            let mut calc = ExpectedUtilityCalculator::new(EuConfig::default());
            calc.load_from_facts(engine_json.as_ref(), weights_json.as_ref());

            // Load cognitive parameters for trust-weighted learning
            let mut cognitive = crate::memory::cognitive_params::load_cognitive_params(&state.db)
                .await
                .unwrap_or_default();

            // Load persisted CODA beliefs, defaulting to fresh on first use (C5)
            let mut coda_engine: crate::eu::cognitive::CodaEngine =
                match crate::memory::facts::fetch_fact(&state.db, "coda_engine").await {
                    Ok(Some(raw)) => serde_json::from_str(&raw).unwrap_or_default(),
                    _ => Default::default(),
                };

            // Load persisted drift monitor state (C5 persistence)
            if let Ok(Some(raw)) = crate::memory::facts::fetch_fact(&state.db, "drift_monitor").await {
                if let Ok(dm) = serde_json::from_str::<crate::eu::drift::DriftMonitor>(&raw) {
                    calc.drift_monitor = dm;
                }
            }

            let (reward, summary) = calc.process_feedback_cognitive(
                &action_type,
                &user_response,
                response_latency_ms,
                &turns,
                Some(&mut cognitive),
                Some(&mut coda_engine),
            );

            // Persist updated engine state back to Aurora
            let engine_json = calc.save_to_facts();
            let _ = crate::memory::facts::upsert_fact_str(
                &state.db,
                "eu_engine_state",
                &serde_json::to_string(&engine_json).unwrap_or_default(),
            )
            .await;

            // Persist updated cognitive parameters
            let _ =
                crate::memory::cognitive_params::save_cognitive_params(&state.db, &cognitive).await;

            // Persist updated CODA beliefs (C5)
            if let Ok(json) = serde_json::to_string(&coda_engine) {
                let _ = crate::memory::facts::upsert_fact_str(
                    &state.db, "coda_engine", &json,
                ).await;
            }

            // Persist updated drift monitor state (C5)
            if let Ok(json) = serde_json::to_string(&calc.drift_monitor) {
                let _ = crate::memory::facts::upsert_fact_str(
                    &state.db, "drift_monitor", &json,
                ).await;
            }

            // Record outcome in decision log if record_id was provided
            if let Some(ref rid) = record_id {
                let feedback = crate::eu::bandit::BanditLearner::classify_response(
                    &user_response, response_latency_ms,
                );
                let outcome = crate::memory::decision_log::Outcome {
                    feedback,
                    time_to_engage_ms: Some(response_latency_ms),
                    user_referenced_action: false,
                    manual_followup: false,
                    recorded_at: chrono::Utc::now().to_rfc3339(),
                };
                let mut log = crate::memory::decision_log::DecisionLog::new(&state.data_dir);
                log.record_outcome(rid, outcome);
            }

            crate::dbg!("record_feedback:ok", "reward={:.2} {}", reward, summary);
            Response::ok(serde_json::json!({
                "reward": reward,
                "summary": summary,
                "weights_updated": calc.config.engine.update_count,
                "skipped": false,
                "presence": presence,
                "epistemic_trust": cognitive.epistemic_trust,
            }))
        }

        Request::ProposeTool {
            name,
            description,
            input_schema,
            implementation_plan,
        } => {
            crate::dbg!("propose_tool", "name={}", name);
            match crate::memory::proposed_tools::propose_tool(
                &state.db,
                &name,
                &description,
                &input_schema,
                &implementation_plan,
                None,
            )
            .await
            {
                Ok(_) => {
                    Response::ok(serde_json::json!({ "status": "proposed", "mode": "dry_run" }))
                }
                Err(e) => Response::err(format!("failed to propose tool: {e}")),
            }
        }

        Request::ListProposedTools { status } => {
            crate::dbg!("list_proposed_tools", "status={:?}", status);
            match crate::memory::proposed_tools::list_proposed_tools(&state.db, status.as_deref())
                .await
            {
                Ok(tools) => Response::json(tools),
                Err(e) => Response::err(format!("failed to list tools: {e}")),
            }
        }

        Request::ApproveTool { name } => {
            crate::dbg!("approve_tool", "name={}", name);
            match crate::memory::proposed_tools::approve_tool(&state.db, &name).await {
                Ok(true) => {
                    Response::ok(serde_json::json!({ "status": "approved", "mode": "live" }))
                }
                Ok(false) => {
                    Response::err(format!("tool '{}' not found or already approved", name))
                }
                Err(e) => Response::err(format!("failed to approve tool: {e}")),
            }
        }

        Request::RejectTool { name } => {
            crate::dbg!("reject_tool", "name={}", name);
            match crate::memory::proposed_tools::reject_tool(&state.db, &name).await {
                Ok(true) => {
                    Response::ok(serde_json::json!({ "status": "rejected", "mode": "hidden" }))
                }
                Ok(false) => Response::err(format!("tool '{}' not found", name)),
                Err(e) => Response::err(format!("failed to reject tool: {e}")),
            }
        }

        Request::GetUserPresence => {
            let p = crate::presence::Presence::detect();
            crate::dbg!(
                "get_user_presence",
                "present={} idle={:.1}s locked={}",
                p.is_present,
                p.seconds_since_input,
                p.screen_locked
            );
            Response::json(p)
        }

        Request::RecordToolUsage {
            tool,
            intent,
            success,
            error_message,
        } => {
            crate::dbg!("record_tool_usage", "tool={} success={}", tool, success);
            match record_tool_usage(&state.db, &tool, &intent, success, error_message.as_deref())
                .await
            {
                Ok(usage) => Response::json(usage),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetToolUsage { tool } => {
            crate::dbg!("get_tool_usage", "tool={}", tool);
            match get_tool_usage(&state.db, &tool).await {
                Ok(Some(usage)) => Response::json(usage),
                Ok(None) => Response::ok(serde_json::json!(null)),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ListToolUsage => {
            crate::dbg!("list_tool_usage", "");
            match list_tool_usage(&state.db).await {
                Ok(usages) => Response::json(usages),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ObserveCognitive {
            observation_type,
            value,
        } => {
            crate::dbg!(
                "observe_cognitive",
                "type={} value={:.2}",
                observation_type,
                value
            );
            let _params = crate::memory::cognitive_params::load_cognitive_params(&state.db)
                .await
                .unwrap_or_default();

            let field = match observation_type.as_str() {
                "risk_aversion"
                | "loss_aversion"
                | "time_preference"
                | "epistemic_trust"
                | "interruption_tolerance"
                | "correction_rate"
                | "belief_consistency" => observation_type.as_str(),
                _ => {
                    return Response::err(format!(
                        "Unknown observation type: {}",
                        observation_type
                    ));
                }
            };

            match crate::memory::cognitive_params::update_param(&state.db, field, value).await {
                Ok(updated) => Response::json(updated),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetCognitiveProfile => {
            crate::dbg!("get_cognitive_profile", "");
            match crate::memory::cognitive_params::load_cognitive_params(&state.db).await {
                Ok(params) => Response::json(params),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::PruneMemory { query, before_iso } => {
            crate::dbg!("prune_memory", "query={:?} before={:?}", query, before_iso);
            // Prune learned patterns from Aurora facts that match the query
            let mut deleted_patterns = 0usize;
            match crate::memory::facts::fetch_all_facts(&state.db).await {
                Ok(facts) => {
                    for fact in facts {
                        if !fact.key.starts_with("learned:") {
                            continue;
                        }
                        let desc = fact
                            .value
                            .get("description")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let matches_query = desc.to_lowercase().contains(&query.to_lowercase());
                        let matches_date = if let Some(ref before) = before_iso {
                            let created = fact
                                .value
                                .get("created_at")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            created < before.as_str()
                        } else {
                            true
                        };
                        if matches_query && matches_date {
                            if crate::memory::facts::delete_fact(&state.db, &fact.key)
                                .await
                                .is_ok()
                            {
                                deleted_patterns += 1;
                            }
                        }
                    }
                }
                Err(e) => {
                    crate::dbg!("prune_memory:err", "{e}");
                    return Response::err(e.to_string());
                }
            }
            crate::dbg!("prune_memory:ok", "deleted_patterns={}", deleted_patterns);
            Response::ok(serde_json::json!({ "deleted_patterns": deleted_patterns }))
        }

        Request::GetValueDrift => {
            crate::dbg!("get_value_drift", "");
            let pending = load_pending_drifts(&state.db).await;
            match crate::memory::cognitive_params::load_cognitive_params(&state.db).await {
                Ok(params) => Response::ok(serde_json::json!({
                    "drift_count": params.drift_count,
                    "confirmed_drifts": params.confirmed_drifts,
                    "pending_drifts": pending,
                })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ConfirmDrift { preference_key } => {
            crate::dbg!("confirm_drift", "key={}", preference_key);
            let mut pending = load_pending_drifts(&state.db).await;
            let found = pending
                .iter()
                .position(|d| d.preference_key == preference_key);
            if let Some(idx) = found {
                let mut params = crate::memory::cognitive_params::load_cognitive_params(&state.db)
                    .await
                    .unwrap_or_default();
                params.confirmed_drifts += 1;
                pending.remove(idx);
                let _ = save_pending_drifts(&state.db, &pending).await;
                match crate::memory::cognitive_params::save_cognitive_params(&state.db, &params)
                    .await
                {
                    Ok(_) => Response::ok(
                        serde_json::json!({ "confirmed": true, "key": preference_key }),
                    ),
                    Err(e) => Response::err(e.to_string()),
                }
            } else {
                Response::err(format!(
                    "drift '{}' not found in pending list",
                    preference_key
                ))
            }
        }

        Request::DismissDrift { preference_key } => {
            crate::dbg!("dismiss_drift", "key={}", preference_key);
            let mut pending = load_pending_drifts(&state.db).await;
            let found = pending
                .iter()
                .position(|d| d.preference_key == preference_key);
            if let Some(idx) = found {
                pending.remove(idx);
                let _ = save_pending_drifts(&state.db, &pending).await;
                Response::ok(serde_json::json!({ "dismissed": true, "key": preference_key }))
            } else {
                Response::err(format!(
                    "drift '{}' not found in pending list",
                    preference_key
                ))
            }
        }

        // ── Theory of Mind (ToM) Handlers ──

        Request::UpdateEpistemicState {
            proposition_hash,
            description,
            agent_knows,
            user_knows,
            user_certainty,
        } => {
            crate::dbg!("update_epistemic_state", "prop={:?}", proposition_hash);
            let ep_state = crate::tom::epistemic::EpistemicState {
                proposition_hash,
                description,
                agent_knows,
                user_knows,
                user_certainty,
                updated_at: chrono::Utc::now().to_rfc3339(),
            };
            match crate::tom::epistemic::upsert_epistemic_state(&state.db, &ep_state).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetEpistemicDelta { action_description } => {
            crate::dbg!("get_epistemic_delta", "action={:?}", action_description);
            match crate::tom::epistemic::get_epistemic_delta(&state.db, &action_description).await {
                Ok(deltas) => Response::json(deltas),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::RecordTrajectory {
            action_type,
            abandoned_steps,
            successful_steps,
            context_description,
        } => {
            crate::dbg!("record_trajectory", "action={:?}", action_type);
            let pair = crate::tom::inverse_planner::TrajectoryPair {
                action_type,
                abandoned_steps,
                successful_steps,
                context_description,
                timestamp: chrono::Utc::now().to_rfc3339(),
            };

            // Compute weight deltas from the trajectory pair
            let deltas = crate::tom::inverse_planner::compute_weight_deltas(&pair);

            // Load current weights, apply deltas, save
            let mut weights = match crate::tom::inverse_planner::load_utility_weights(&state.db).await {
                Ok(w) => w,
                Err(_) => crate::tom::stereotypes::UtilityWeights::default(),
            };
            crate::tom::inverse_planner::apply_weight_deltas(&mut weights, &deltas);

            match crate::tom::inverse_planner::save_utility_weights(&state.db, &weights).await {
                Ok(_) => {
                    // Also persist the trajectory pair
                    let _ = crate::tom::inverse_planner::record_trajectory_pair(&state.db, &pair).await;
                    Response::ok(serde_json::json!({
                        "ok": true,
                        "weights": weights,
                        "deltas": deltas,
                    }))
                }
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetUtilityWeights => {
            crate::dbg!("get_utility_weights", "");
            match crate::tom::inverse_planner::load_utility_weights(&state.db).await {
                Ok(weights) => Response::json(weights),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::SetUtilityWeights {
            w_speed,
            w_thoroughness,
            w_risk_aversion,
            w_innovation,
            competence_estimate,
        } => {
            crate::dbg!("set_utility_weights", "");
            let weights = crate::tom::stereotypes::UtilityWeights {
                w_speed,
                w_thoroughness,
                w_risk_aversion,
                w_innovation,
                competence_estimate,
            };
            match crate::tom::inverse_planner::save_utility_weights(&state.db, &weights).await {
                Ok(_) => Response::json(weights),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::GetSecondOrderState => {
            crate::dbg!("get_second_order_state", "");
            match crate::tom::second_order::load_second_order(&state.db).await {
                Ok(state) => Response::json(state),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::UpdateSecondOrderCapability {
            capability,
            user_believes_capable,
            confidence,
        } => {
            crate::dbg!(
                "update_second_order",
                "cap={:?} capable={} conf={:.2}",
                capability,
                user_believes_capable,
                confidence
            );
            let mut so_state = crate::tom::second_order::load_second_order(&state.db)
                .await
                .unwrap_or_default();
            so_state.update_capability(&capability, user_believes_capable, confidence);
            match crate::tom::second_order::save_second_order(&state.db, &so_state).await {
                Ok(_) => Response::json(so_state),
                Err(e) => Response::err(e.to_string()),
            }
        }

        // ── active_intentions (BDI Intentions) ──

        Request::CreateIntention {
            id,
            description,
            desire,
            status,
        } => {
            crate::dbg!("create_intention", "id={:?} desire={:?}", id, desire);
            let intention = crate::tom::intentions::Intention {
                id,
                description,
                desire,
                status,
                created_at: chrono::Utc::now().to_rfc3339(),
            };
            match crate::tom::intentions::create_intention(&state.db, &intention).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::ListIntentions { status } => {
            crate::dbg!("list_intentions", "status={:?}", status);
            match crate::tom::intentions::list_intentions(&state.db, &status).await {
                Ok(items) => Response::json(items),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::UpdateIntentionStatus { id, status } => {
            crate::dbg!("update_intention_status", "id={:?} status={:?}", id, status);
            match crate::tom::intentions::update_intention_status(&state.db, &id, &status).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::DeleteIntention { id } => {
            crate::dbg!("delete_intention", "id={:?}", id);
            match crate::tom::intentions::delete_intention(&state.db, &id).await {
                Ok(_) => Response::ok(serde_json::json!({ "ok": true })),
                Err(e) => Response::err(e.to_string()),
            }
        }

        Request::Query { aql } => {
            crate::dbg!("query", "{}", aql.trim());
            match state.db.execute(aql).await {
                Ok(result) => {
                    crate::dbg!("query:ok", "{:?}", result);
                    Response::json(format!("{:?}", result))
                }
                Err(e) => {
                    crate::dbg!("query:err", "{e}");
                    Response::err(e.to_string())
                }
            }
        }
    }
}

/// Load pending drift signals from Aurora facts.
async fn load_pending_drifts(db: &Aurora) -> Vec<crate::eu::drift::DriftSignal> {
    match crate::memory::facts::fetch_fact(db, "drift_signals:pending").await {
        Ok(Some(raw)) => serde_json::from_str(&raw).unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// Save pending drift signals to Aurora facts.
async fn save_pending_drifts(
    db: &Aurora,
    pending: &[crate::eu::drift::DriftSignal],
) -> Result<(), String> {
    let json = serde_json::to_string(pending).map_err(|e| e.to_string())?;
    crate::memory::facts::upsert_fact_str(db, "drift_signals:pending", &json)
        .await
        .map_err(|e| e.to_string())
}

fn home_dir_string() -> Result<String, String> {
    dirs::home_dir()
        .map(|home| home.to_string_lossy().into_owned())
        .ok_or_else(|| "home directory is unavailable".to_string())
}

fn expand_home_path(path: &str) -> Result<String, String> {
    if path == "~" {
        return home_dir_string();
    }

    if let Some(rest) = path.strip_prefix("~/") {
        return home_dir_string().map(|home| format!("{home}/{rest}"));
    }

    Ok(path.to_string())
}

#[cfg(test)]
mod tests {
    use super::expand_home_path;

    #[test]
    fn test_expand_home_path_leaves_absolute_path_unchanged() {
        assert_eq!(
            expand_home_path("/tmp/photos").unwrap(),
            "/tmp/photos".to_string()
        );
    }
}

/// Calls the vision LLM with a base64-encoded screenshot and returns a description.
async fn describe_screen(
    provider: &impl LlmProvider,
    jpeg: &[u8],
    model: &str,
) -> anyhow::Result<String> {
    provider
        .describe_image(
            model,
            jpeg,
            "Analyze this screenshot in high detail. Identify every open window and its contents. If a terminal is visible, read the current command, any output, and the working directory if shown. If code is visible, identify the language and what the code appears to be doing. Describe the active application and the specific task the user is currently performing. Be precise and technical.",
            300,
        )
        .await
}
