use anyhow::Result;
use rusqlite::Connection;

pub fn open_files_db(data_dir: &str) -> Result<Connection> {
    let path = format!("{}/files.db", data_dir);
    let conn = Connection::open(&path)?;
    conn.execute_batch("PRAGMA journal_mode=WAL;")?;
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS file_index (
            id          TEXT PRIMARY KEY,
            path        TEXT UNIQUE NOT NULL,
            name        TEXT NOT NULL,
            zone        TEXT NOT NULL,
            size_bytes  INTEGER NOT NULL,
            modified_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_fi_name ON file_index(name);
        CREATE INDEX IF NOT EXISTS idx_fi_zone ON file_index(zone);

        CREATE TABLE IF NOT EXISTS file_edits (
            id           TEXT PRIMARY KEY,
            file_path    TEXT NOT NULL,
            backup_path  TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            summary      TEXT,
            session_id   TEXT,
            applied_at   TEXT NOT NULL,
            reverted_at  TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_fe_applied ON file_edits(applied_at);
    "#,
    )?;
    Ok(conn)
}
