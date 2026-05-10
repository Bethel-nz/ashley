// ashley-core/src/worker/hooks.rs
//
// Hooks are autonomous time/event-driven triggers that fire outside the
// conversation loop. Unlike Tools (called by Ashley during a turn) or Actions
// (side effects Ashley triggers inline), Hooks are owned by the Rust worker
// and run on a schedule.
//
// Current hooks:
//   - DueReminders: fires user-created reminders. If a client is connected,
//     pushes a "due_reminder" event so the TypeScript agent can handle it with
//     context (Ashley decides how to notify). Falls back to direct osascript
//     notification if no client is connected.
//   - NoResponseReminder: if Ashley sent the last message and the user hasn't
//     replied within REMINDER_MINUTES, sends a direct desktop notification.
//     (This one is always direct — no LLM needed for a "still here" ping.)

use crate::ipc::handler::AppState;
use crate::ipc::push_event;
use crate::memory::facts::upsert_fact;
use crate::memory::reminders::{list_due, mark_sent};
use crate::memory::turns::fetch_recent;
use anyhow::Result;
use std::sync::Arc;

const REMINDER_MINUTES: i64 = 10;

/// Called by the worker loop. Checks all hook conditions and fires any that are ready.
pub async fn run_hooks(state: &Arc<AppState>) -> Result<()> {
    fire_due_reminders(state).await?;
    check_no_response_reminder(&state.db).await?;
    Ok(())
}

/// Stamps the current time as the last Ashley message timestamp.
pub async fn stamp_last_ashley_message(db: &aurora_db::Aurora) -> Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    upsert_fact(db, "_hook_last_ashley_msg_at", &serde_json::json!(now)).await
}

/// Stamps the current time as the last user message timestamp.
pub async fn stamp_last_user_message(db: &aurora_db::Aurora) -> Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    upsert_fact(db, "_hook_last_user_msg_at", &serde_json::json!(now)).await
}

/// Fire user-created reminders that are now due.
///
/// If a TypeScript client is connected, push a "due_reminder" event so the agent
/// can handle it intelligently (e.g. call `notify` with context). Falls back to
/// a direct osascript notification if no client is connected.
async fn fire_due_reminders(state: &Arc<AppState>) -> Result<()> {
    let due = list_due(&state.db).await?;
    for reminder in due {
        let body = reminder.body.as_deref().unwrap_or("");

        // Check if the TypeScript client is connected
        let client_connected = state.conn_tx.lock().await.is_some();

        if client_connected {
            // Push to TypeScript — agent handles the notification with context
            push_event(
                state,
                "due_reminder",
                serde_json::json!({
                    "id":    reminder.id,
                    "title": reminder.title,
                    "body":  body,
                }),
            )
            .await;
        } else {
            // No client — fall back to direct desktop notification
            send_notification(&reminder.title, body);
        }

        mark_sent(&state.db, &reminder.id).await?;
    }
    Ok(())
}

async fn check_no_response_reminder(db: &aurora_db::Aurora) -> Result<()> {
    let recent = fetch_recent(db, 2).await?;
    let Some(last) = recent.last() else {
        return Ok(());
    };

    // Only fire if Ashley sent the last message (user hasn't responded yet).
    // Checking that ashley_msg is non-empty and user_msg is from this same turn.
    // Since turns store both sides of a single exchange, we check the raw created_at age.
    let last_created = chrono::DateTime::parse_from_rfc3339(&last.created_at)
        .map(|dt| dt.with_timezone(&chrono::Utc))
        .unwrap_or_else(|_| chrono::Utc::now());

    let age_minutes = (chrono::Utc::now() - last_created).num_minutes();
    if age_minutes < REMINDER_MINUTES {
        return Ok(());
    }

    // Deduplicate: only fire once per turn.
    let facts = crate::memory::facts::fetch_all_facts(db).await?;
    let already_notified = facts.iter().any(|f| {
        f.key == "_hook_last_nr_notified_at" && f.value.as_str() == Some(last.created_at.as_str())
    });
    if already_notified {
        return Ok(());
    }

    let preview: String = last.ashley_msg.chars().take(80).collect();
    let preview = if last.ashley_msg.len() > 80 {
        format!("{}…", preview)
    } else {
        preview
    };
    send_notification("Ashley", &format!("Still here: \"{preview}\""));

    upsert_fact(
        db,
        "_hook_last_nr_notified_at",
        &serde_json::json!(last.created_at),
    )
    .await?;

    Ok(())
}

/// Fire-and-forget desktop notification. Never blocks or fails the caller.
pub fn send_notification(title: &str, body: &str) {
    #[cfg(target_os = "macos")]
    {
        let script = format!(
            "display notification {} with title {} sound name \"Glass\"",
            applescript_quote(body),
            applescript_quote(title),
        );
        let _ = std::process::Command::new("osascript")
            .args(["-e", &script])
            .spawn();
    }

    #[cfg(target_os = "windows")]
    {
        let script = format!(
            "New-BurntToastNotification -Text '{}', '{}'",
            title.replace('\'', "\\'"),
            body.replace('\'', "\\'"),
        );
        let _ = std::process::Command::new("powershell")
            .args(["-Command", &script])
            .spawn();
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        eprintln!("\n\x1b[33m[{title}]\x1b[0m {body}");
    }
}

#[cfg(target_os = "macos")]
fn applescript_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn test_applescript_quote_plain() {
        assert_eq!(applescript_quote("hello"), r#""hello""#);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_applescript_quote_escapes_double_quotes() {
        assert_eq!(applescript_quote(r#"say "hi""#), r#""say \"hi\"""#);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_applescript_quote_escapes_backslash() {
        assert_eq!(applescript_quote(r"C:\path"), r#""C:\\path""#);
    }

    /// cargo test -p ashley-core notify_sends -- --ignored --nocapture
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn test_notify_sends_macos_notification() {
        send_notification("Ashley test", "If you see this, notifications work!");
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
}
