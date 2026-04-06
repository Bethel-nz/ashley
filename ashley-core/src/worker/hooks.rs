// ashley-core/src/worker/hooks.rs
//
// Hooks are autonomous time/event-driven triggers that fire outside the
// conversation loop. Unlike Tools (called by Ashley during a turn) or Actions
// (side effects Ashley triggers inline), Hooks are owned by the Rust worker
// and run on a schedule.
//
// Current hooks:
//   - NoResponseReminder: if Ashley sent a message and the user hasn't replied
//     within REMINDER_MINUTES, send a desktop notification.

use anyhow::Result;
use aurora_db::Aurora;
use crate::memory::facts::upsert_fact;
use crate::memory::turns::fetch_recent;
use crate::memory::reminders::{list_due, mark_sent};

const REMINDER_MINUTES: i64 = 10;

/// Called by the worker loop. Checks all hook conditions and fires any that
/// are ready. Designed to be cheap — most calls are no-ops.
pub async fn run_hooks(db: &Aurora) -> Result<()> {
    check_no_response_reminder(db).await?;
    fire_due_reminders(db).await?;
    Ok(())
}

/// Stamps the current time as the last Ashley message timestamp.
pub async fn stamp_last_ashley_message(db: &Aurora) -> Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    upsert_fact(db, "_hook_last_ashley_msg_at", &serde_json::json!(now)).await
}

/// Stamps the current time as the last user message timestamp.
pub async fn stamp_last_user_message(db: &Aurora) -> Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    upsert_fact(db, "_hook_last_user_msg_at", &serde_json::json!(now)).await
}

async fn fire_due_reminders(db: &Aurora) -> Result<()> {
    let due = list_due(db).await?;
    for reminder in due {
        let body = reminder.body.as_deref().unwrap_or("");
        send_notification(&reminder.title, body);
        mark_sent(db, &reminder.id).await?;
    }
    Ok(())
}

async fn check_no_response_reminder(db: &Aurora) -> Result<()> {
    let recent = fetch_recent(db, 2).await?;
    let Some(last) = recent.last() else { return Ok(()) };

    let last_created = chrono::DateTime::parse_from_rfc3339(&last.created_at)
        .map(|dt| dt.with_timezone(&chrono::Utc))
        .unwrap_or_else(|_| chrono::Utc::now());

    let age_minutes = (chrono::Utc::now() - last_created).num_minutes();
    if age_minutes < REMINDER_MINUTES {
        return Ok(());
    }

    // Deduplicate: only fire once per turn. Store the turn's created_at as the key.
    // If we've already notified for this exact turn, skip.
    let facts = crate::memory::facts::fetch_all_facts(db).await?;
    let already_notified = facts.iter()
        .any(|f| f.key == "_hook_last_nr_notified_at"
            && f.value.as_str() == Some(last.created_at.as_str()));
    if already_notified {
        return Ok(());
    }

    let preview: String = last.ashley_msg.chars().take(80).collect();
    let preview = if last.ashley_msg.len() > 80 { format!("{}…", preview) } else { preview };
    send_notification("Ashley", &format!("Still here: \"{preview}\""));

    // Mark this turn notified — prevents re-firing on every subsequent hook cycle
    upsert_fact(db, "_hook_last_nr_notified_at", &serde_json::json!(last.created_at)).await?;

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
        // Give osascript a moment to fire before the process exits
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
}
