// ashley-core/src/fs/edits.rs
use anyhow::Result;
use rusqlite::{params, Connection};
use serde::Serialize;
use sha2::{Digest, Sha256};

#[derive(Serialize, Debug, Clone)]
pub struct EditRecord {
    pub id: String,
    pub file_path: String,
    pub backup_path: String,
    pub content_hash: String,
    pub summary: Option<String>,
    pub session_id: Option<String>,
    pub applied_at: String,
    pub reverted_at: Option<String>,
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    format!("{:x}", hasher.finalize())
}

fn generate_id() -> String {
    let ts = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
    format!("{:x}", ts)
}

/// Snapshot the current file, write `content` to `path`, record in SQLite.
/// Returns the edit_id (used for revert). If the file doesn't exist yet,
/// no backup is created but the record is still inserted.
pub fn snapshot_and_write(
    conn: &Connection,
    edits_dir: &str,
    path: &str,
    content: &str,
    summary: Option<&str>,
    session_id: Option<&str>,
) -> Result<String> {
    std::fs::create_dir_all(edits_dir)?;

    let edit_id = generate_id();
    let applied_at = chrono::Utc::now().to_rfc3339();

    // Snapshot original if it exists
    let content_hash = if std::path::Path::new(path).exists() {
        let original = std::fs::read(path)?;
        let hash = sha256_hex(&original);
        let backup_path = format!("{}/{}", edits_dir, edit_id);
        std::fs::write(&backup_path, &original)?;
        hash
    } else {
        String::new()
    };

    let backup_path = format!("{}/{}", edits_dir, edit_id);

    conn.execute(
        "INSERT INTO file_edits (id, file_path, backup_path, content_hash, summary, session_id, applied_at, reverted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)",
        params![edit_id, path, backup_path, content_hash, summary, session_id, applied_at],
    )?;

    // Write new content
    if let Some(parent) = std::path::Path::new(path).parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, content)?;

    Ok(edit_id)
}

/// List recent edits, newest first.
pub fn list_edits(conn: &Connection, limit: usize) -> Result<Vec<EditRecord>> {
    let mut stmt = conn.prepare(
        "SELECT id, file_path, backup_path, content_hash, summary, session_id, applied_at, reverted_at
         FROM file_edits
         ORDER BY applied_at DESC
         LIMIT ?1"
    )?;

    let rows = stmt.query_map(params![limit], |row| {
        Ok(EditRecord {
            id: row.get(0)?,
            file_path: row.get(1)?,
            backup_path: row.get(2)?,
            content_hash: row.get(3)?,
            summary: row.get(4)?,
            session_id: row.get(5)?,
            applied_at: row.get(6)?,
            reverted_at: row.get(7)?,
        })
    })?;

    let mut records = Vec::new();
    for row in rows {
        records.push(row?);
    }
    Ok(records)
}

/// Restore the original file content from backup and mark the edit as reverted.
pub fn revert_edit(conn: &Connection, edit_id: &str) -> Result<()> {
    let record: EditRecord = conn.query_row(
        "SELECT id, file_path, backup_path, content_hash, summary, session_id, applied_at, reverted_at
         FROM file_edits
         WHERE id = ?1",
        params![edit_id],
        |row| {
            Ok(EditRecord {
                id:           row.get(0)?,
                file_path:    row.get(1)?,
                backup_path:  row.get(2)?,
                content_hash: row.get(3)?,
                summary:      row.get(4)?,
                session_id:   row.get(5)?,
                applied_at:   row.get(6)?,
                reverted_at:  row.get(7)?,
            })
        },
    )?;

    if record.reverted_at.is_some() {
        return Err(anyhow::anyhow!(
            "Edit {} has already been reverted",
            edit_id
        ));
    }

    if !crate::fs::access::is_jailed(std::path::Path::new(&record.file_path)) {
        return Err(anyhow::anyhow!(
            "Access denied: {} is outside the mapped workspace.",
            record.file_path
        ));
    }

    if record.content_hash.is_empty() {
        // File was new when this edit ran — revert means delete it
        std::fs::remove_file(&record.file_path).ok();
    } else {
        // Restore from backup
        if !std::path::Path::new(&record.backup_path).exists() {
            return Err(anyhow::anyhow!(
                "Backup file missing at {}",
                record.backup_path
            ));
        }
        std::fs::copy(&record.backup_path, &record.file_path)?;
    }

    // Mark reverted
    let reverted_at = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE file_edits SET reverted_at = ?1 WHERE id = ?2",
        params![reverted_at, edit_id],
    )?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::fs;
    use tempfile::tempdir;
    use tempfile::TempDir;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE file_edits (
                id           TEXT PRIMARY KEY,
                file_path    TEXT NOT NULL,
                backup_path  TEXT NOT NULL,
                content_hash TEXT NOT NULL,
                summary      TEXT,
                session_id   TEXT,
                applied_at   TEXT NOT NULL,
                reverted_at  TEXT
            );
        "#,
        )
        .unwrap();
        conn
    }

    fn tempdir_in_allowed_zone() -> TempDir {
        tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap()
    }

    #[test]
    fn test_snapshot_and_write_creates_file() {
        let conn = test_conn();
        let tmp = tempdir().unwrap();
        let edits_dir = tmp.path().join("edits");
        let edits_dir_str = edits_dir.to_str().unwrap();

        let target = tmp.path().join("target.txt");
        fs::write(&target, "original content").unwrap();

        let edit_id = snapshot_and_write(
            &conn,
            edits_dir_str,
            target.to_str().unwrap(),
            "new content",
            Some("updated text"),
            Some("sess-1"),
        )
        .unwrap();

        // Target file should have new content
        let written = fs::read_to_string(&target).unwrap();
        assert_eq!(written, "new content");

        // Backup should exist
        let backup = edits_dir.join(&edit_id);
        assert!(
            backup.exists(),
            "backup file should exist at edits_dir/{}",
            edit_id
        );
        let backup_content = fs::read_to_string(&backup).unwrap();
        assert_eq!(backup_content, "original content");
    }

    #[test]
    fn test_revert_edit_restores_original() {
        let conn = test_conn();
        let tmp = tempdir_in_allowed_zone();
        let edits_dir = tmp.path().join("edits");
        let edits_dir_str = edits_dir.to_str().unwrap();

        let target = tmp.path().join("target.txt");
        fs::write(&target, "original").unwrap();

        let edit_id = snapshot_and_write(
            &conn,
            edits_dir_str,
            target.to_str().unwrap(),
            "changed",
            None,
            None,
        )
        .unwrap();

        assert_eq!(fs::read_to_string(&target).unwrap(), "changed");

        revert_edit(&conn, &edit_id).unwrap();

        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "original",
            "revert should restore original content"
        );
    }

    #[test]
    fn test_list_edits_returns_records() {
        let conn = test_conn();
        let tmp = tempdir().unwrap();
        let edits_dir = tmp.path().join("edits");
        let edits_dir_str = edits_dir.to_str().unwrap();

        let target = tmp.path().join("a.txt");
        fs::write(&target, "v1").unwrap();
        snapshot_and_write(
            &conn,
            edits_dir_str,
            target.to_str().unwrap(),
            "v2",
            Some("first edit"),
            None,
        )
        .unwrap();

        fs::write(&target, "v2").unwrap();
        snapshot_and_write(
            &conn,
            edits_dir_str,
            target.to_str().unwrap(),
            "v3",
            Some("second edit"),
            None,
        )
        .unwrap();

        let edits = list_edits(&conn, 10).unwrap();
        assert_eq!(edits.len(), 2);
    }

    #[test]
    fn test_snapshot_new_file_no_backup() {
        let conn = test_conn();
        let tmp = tempdir().unwrap();
        let edits_dir = tmp.path().join("edits");
        let edits_dir_str = edits_dir.to_str().unwrap();

        let target = tmp.path().join("new_file.txt");
        assert!(!target.exists());

        let _edit_id = snapshot_and_write(
            &conn,
            edits_dir_str,
            target.to_str().unwrap(),
            "brand new content",
            None,
            None,
        )
        .unwrap();

        assert_eq!(fs::read_to_string(&target).unwrap(), "brand new content");
    }

    #[test]
    fn test_revert_rejects_outside_jail_record() {
        let conn = test_conn();
        conn.execute(
            "INSERT INTO file_edits (id, file_path, backup_path, content_hash, summary, session_id, applied_at, reverted_at)
             VALUES (?1, ?2, ?3, ?4, NULL, NULL, ?5, NULL)",
            rusqlite::params![
                "poisoned",
                "/tmp/ashley-outside-jail-test",
                "/tmp/backup",
                "",
                chrono::Utc::now().to_rfc3339()
            ],
        )
        .unwrap();

        let err = revert_edit(&conn, "poisoned").unwrap_err().to_string();

        assert!(
            err.contains("Access denied"),
            "outside-jail revert should be rejected, got {err}"
        );
    }
}
