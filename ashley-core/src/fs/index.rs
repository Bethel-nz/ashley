// ashley-core/src/fs/index.rs
use anyhow::Result;
use rusqlite::{params, Connection};
use serde::Serialize;
use walkdir::WalkDir;

#[derive(Serialize, Debug, Clone)]
pub struct FileEntry {
    pub id: String,
    pub path: String,
    pub name: String,
    pub zone: String,
    pub size_bytes: u64,
    pub modified_at: String,
}

const IGNORE_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "dist",
    "target",
    ".DS_Store",
    ".ssh",
    ".aws",
    "build",
    "__pycache__",
    ".venv",
    ".cache",
];
const IGNORE_EXTS: &[&str] = &["sh", "exe", "bin", "dylib", "so", "dll"];
const MAX_FILE_SIZE: u64 = 50 * 1024 * 1024; // 50 MB

fn generate_id() -> String {
    let ts = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
    format!("{:x}", ts)
}

/// Clears all entries for `zone` then walks `zone_path`, inserting each file.
/// Returns count of files indexed.
pub fn scan_zone(conn: &Connection, zone_name: &str, zone_path: &str) -> Result<usize> {
    // Clear stale entries for this zone
    conn.execute("DELETE FROM file_index WHERE zone = ?1", params![zone_name])?;

    let mut count = 0usize;

    for entry in WalkDir::new(zone_path)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            // Skip ignored directory names
            if e.file_type().is_dir() {
                let name = e.file_name().to_string_lossy();
                return !IGNORE_DIRS.iter().any(|ig| *ig == name.as_ref());
            }
            true
        })
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file())
    {
        let path = entry.path();

        // Skip ignored extensions
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if IGNORE_EXTS.contains(&ext) {
            continue;
        }

        let meta = match std::fs::metadata(path) {
            Ok(m) => m,
            Err(_) => continue,
        };

        if meta.len() > MAX_FILE_SIZE {
            continue;
        }

        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| {
                t.duration_since(std::time::UNIX_EPOCH).ok().map(|d| {
                    chrono::DateTime::from_timestamp(d.as_secs() as i64, 0)
                        .unwrap_or_default()
                        .to_rfc3339()
                })
            })
            .unwrap_or_default();

        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        let full_path = path.to_string_lossy().to_string();
        let id = generate_id();

        let res = conn.execute(
            "INSERT OR REPLACE INTO file_index (id, path, name, zone, size_bytes, modified_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                id,
                full_path,
                name,
                zone_name,
                meta.len() as i64,
                modified_at
            ],
        );

        if res.is_ok() {
            count += 1;
        }
    }

    Ok(count)
}

/// Fuzzy-search the index by filename. Returns up to `top_k` matches.
pub fn find_file(conn: &Connection, query: &str, top_k: usize) -> Result<Vec<FileEntry>> {
    let mut stmt = conn.prepare(
        "SELECT id, path, name, zone, size_bytes, modified_at
         FROM file_index
         WHERE name LIKE ?1
         LIMIT ?2",
    )?;

    let pattern = format!("%{}%", query);
    let rows = stmt.query_map(params![pattern, top_k], |row| {
        Ok(FileEntry {
            id: row.get(0)?,
            path: row.get(1)?,
            name: row.get(2)?,
            zone: row.get(3)?,
            size_bytes: row.get::<_, i64>(4)? as u64,
            modified_at: row.get(5)?,
        })
    })?;

    let mut entries = Vec::new();
    for row in rows {
        entries.push(row?);
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::fs;
    use tempfile::tempdir;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE file_index (
                id          TEXT PRIMARY KEY,
                path        TEXT UNIQUE NOT NULL,
                name        TEXT NOT NULL,
                zone        TEXT NOT NULL,
                size_bytes  INTEGER NOT NULL,
                modified_at TEXT NOT NULL
            );
        "#,
        )
        .unwrap();
        conn
    }

    #[test]
    fn test_scan_zone_indexes_files() {
        let conn = test_conn();

        let zone_dir = tempdir().unwrap();
        fs::write(zone_dir.path().join("hello.txt"), "hello world").unwrap();
        fs::write(zone_dir.path().join("notes.md"), "# notes").unwrap();

        let count = scan_zone(&conn, "documents", zone_dir.path().to_str().unwrap()).unwrap();

        assert_eq!(count, 2, "should index both files");
    }

    #[test]
    fn test_scan_zone_skips_ignored_dirs() {
        let conn = test_conn();

        let zone_dir = tempdir().unwrap();
        let node_modules = zone_dir.path().join("node_modules");
        fs::create_dir(&node_modules).unwrap();
        fs::write(node_modules.join("package.json"), "{}").unwrap();
        fs::write(zone_dir.path().join("index.js"), "console.log('hi')").unwrap();

        let count = scan_zone(&conn, "dev", zone_dir.path().to_str().unwrap()).unwrap();

        assert_eq!(count, 1, "node_modules contents should be skipped");
    }

    #[test]
    fn test_find_file_returns_matches() {
        let conn = test_conn();

        let zone_dir = tempdir().unwrap();
        fs::write(zone_dir.path().join("auth_service.rs"), "// auth").unwrap();
        fs::write(zone_dir.path().join("main.rs"), "// main").unwrap();

        scan_zone(&conn, "dev", zone_dir.path().to_str().unwrap()).unwrap();

        let hits = find_file(&conn, "auth", 5).unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits[0].name.contains("auth"));
    }

    #[test]
    fn test_scan_zone_clears_stale_entries() {
        let conn = test_conn();

        let zone_dir = tempdir().unwrap();
        fs::write(zone_dir.path().join("readme.txt"), "hello").unwrap();

        scan_zone(&conn, "documents", zone_dir.path().to_str().unwrap()).unwrap();
        scan_zone(&conn, "documents", zone_dir.path().to_str().unwrap()).unwrap();

        let hits = find_file(&conn, "readme", 10).unwrap();
        assert_eq!(hits.len(), 1, "should not duplicate on rescan");
    }
}
