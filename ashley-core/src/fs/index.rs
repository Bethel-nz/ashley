// ashley-core/src/fs/index.rs
use anyhow::Result;
use aurora_db::Aurora;
use serde::Serialize;
use walkdir::WalkDir;
use crate::memory::aql_escape;

#[derive(Serialize, Debug, Clone)]
pub struct FileEntry {
    pub id:          String,
    pub path:        String,
    pub name:        String,
    pub zone:        String,
    pub size_bytes:  u64,
    pub modified_at: String,
}

const IGNORE_DIRS: &[&str] = &[
    "node_modules", ".git", "dist", "target", ".DS_Store",
    ".ssh", ".aws", "build", "__pycache__", ".venv", ".cache",
];
const IGNORE_EXTS: &[&str] = &["sh", "exe", "bin", "dylib", "so", "dll"];
const MAX_FILE_SIZE: u64 = 50 * 1024 * 1024; // 50 MB

/// Clears all entries for `zone` then walks `zone_path`, inserting each file.
/// Returns count of files indexed.
pub async fn scan_zone(db: &Aurora, zone_name: &str, zone_path: &str) -> Result<usize> {
    // Clear stale entries for this zone
    let del_aql = format!(r#"
        mutation {{
            deleteFrom(collection: "file_index", where: {{ zone: {{ eq: "{}" }} }}) {{ _sid }}
        }}
    "#, aql_escape(zone_name));
    db.execute(del_aql).await.ok();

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
        let ext = path.extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");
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

        let modified_at = meta.modified()
            .ok()
            .and_then(|t| {
                t.duration_since(std::time::UNIX_EPOCH).ok()
                    .map(|d| chrono::DateTime::from_timestamp(d.as_secs() as i64, 0)
                        .unwrap_or_default()
                        .to_rfc3339())
            })
            .unwrap_or_default();

        let name      = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
        let full_path = path.to_string_lossy().to_string();
        let size_str  = meta.len().to_string();

        let aql = format!(r#"
            mutation {{
                insertInto(collection: "file_index", data: {{
                    path:        "{}",
                    name:        "{}",
                    zone:        "{}",
                    size_bytes:  "{}",
                    modified_at: "{}"
                }}) {{ _sid }}
            }}
        "#,
            aql_escape(&full_path),
            aql_escape(&name),
            aql_escape(zone_name),
            aql_escape(&size_str),
            aql_escape(&modified_at),
        );

        if db.execute(aql).await.is_ok() {
            count += 1;
        }
    }

    Ok(count)
}

/// Fuzzy-search the index by filename. Returns up to `top_k` matches.
pub async fn find_file(db: &Aurora, query: &str, top_k: usize) -> Result<Vec<FileEntry>> {
    let aql = format!(r#"
        query {{
            file_index(
                where: {{ name: {{ contains: "{}" }} }},
                limit: {}
            ) {{
                _sid path name zone size_bytes modified_at
            }}
        }}
    "#, aql_escape(query), top_k);

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let entries = q.documents.into_iter().filter_map(|doc| {
            let d = &doc.data;
            Some(FileEntry {
                id:          doc._sid.clone(),
                path:        d.get("path")?.as_str()?.to_string(),
                name:        d.get("name")?.as_str()?.to_string(),
                zone:        d.get("zone")?.as_str()?.to_string(),
                size_bytes:  d.get("size_bytes")?.as_str()?.parse().unwrap_or(0),
                modified_at: d.get("modified_at")?.as_str()?.to_string(),
            })
        }).collect();
        Ok(entries)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;
    use tempfile::tempdir;
    use std::fs;

    async fn test_db() -> (Aurora, tempfile::TempDir) {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        crate::memory::schema::init_schema(&db).await.unwrap();
        (db, dir)
    }

    #[tokio::test]
    async fn test_scan_zone_indexes_files() {
        let (db, _dir) = test_db().await;

        // Create a temp zone with two files
        let zone_dir = tempdir().unwrap();
        fs::write(zone_dir.path().join("hello.txt"), "hello world").unwrap();
        fs::write(zone_dir.path().join("notes.md"),  "# notes").unwrap();

        let count = scan_zone(&db, "documents", zone_dir.path().to_str().unwrap())
            .await
            .unwrap();

        assert_eq!(count, 2, "should index both files");
    }

    #[tokio::test]
    async fn test_scan_zone_skips_ignored_dirs() {
        let (db, _dir) = test_db().await;

        let zone_dir = tempdir().unwrap();
        let node_modules = zone_dir.path().join("node_modules");
        fs::create_dir(&node_modules).unwrap();
        fs::write(node_modules.join("package.json"), "{}").unwrap();
        fs::write(zone_dir.path().join("index.js"), "console.log('hi')").unwrap();

        let count = scan_zone(&db, "dev", zone_dir.path().to_str().unwrap())
            .await
            .unwrap();

        assert_eq!(count, 1, "node_modules contents should be skipped");
    }

    #[tokio::test]
    async fn test_find_file_returns_matches() {
        let (db, _dir) = test_db().await;

        let zone_dir = tempdir().unwrap();
        fs::write(zone_dir.path().join("auth_service.rs"), "// auth").unwrap();
        fs::write(zone_dir.path().join("main.rs"),         "// main").unwrap();

        scan_zone(&db, "dev", zone_dir.path().to_str().unwrap()).await.unwrap();

        let hits = find_file(&db, "auth", 5).await.unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits[0].name.contains("auth"));
    }

    #[tokio::test]
    async fn test_scan_zone_clears_stale_entries() {
        // Scanning a zone twice should not duplicate entries
        let (db, _dir) = test_db().await;

        let zone_dir = tempdir().unwrap();
        fs::write(zone_dir.path().join("readme.txt"), "hello").unwrap();

        scan_zone(&db, "documents", zone_dir.path().to_str().unwrap()).await.unwrap();
        scan_zone(&db, "documents", zone_dir.path().to_str().unwrap()).await.unwrap();

        let hits = find_file(&db, "readme", 10).await.unwrap();
        assert_eq!(hits.len(), 1, "should not duplicate on rescan");
    }
}
