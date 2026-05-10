use aurora_db::Aurora;
use std::env;
/// ashley-dump — export every Aurora collection to JSON files in the current directory.
///
/// Usage:
///   cargo run --bin dump              # exports to ./ashley-dump/
///   cargo run --bin dump -- --out /tmp/ashley-export
///
/// Each collection becomes its own <collection>.json file.
/// All files are written to the output directory (created if needed).
use std::path::PathBuf;

const COLLECTIONS: &[&str] = &[
    "facts",
    "conversation_turns",
    "commitments",
    "reminders",
    "plans",
    "plan_steps",
    "goals",
    "personality_observations",
    "people",
    "summary_state",
];

#[tokio::main]
async fn main() {
    // Parse --out <dir> flag, default to ./ashley-dump
    let args: Vec<String> = env::args().collect();
    let out_dir = args
        .windows(2)
        .find(|w| w[0] == "--out")
        .map(|w| PathBuf::from(&w[1]))
        .unwrap_or_else(|| PathBuf::from("ashley-dump"));

    std::fs::create_dir_all(&out_dir).expect("failed to create output directory");

    // Default DB path: ~/.ashley/ashley.db
    let db_path = dirs::home_dir()
        .expect("cannot determine home directory")
        .join(".ashley")
        .join("ashley.db");

    println!("Opening DB at: {}", db_path.display());

    let db = Aurora::open(db_path.to_str().unwrap())
        .await
        .expect("failed to open Aurora DB");

    for collection in COLLECTIONS {
        let out_file = out_dir.join(format!("{}.json", collection));
        let out_str = out_file.to_string_lossy().to_string();

        match db.export_as_json(collection, &out_str) {
            Ok(_) => println!("  ✓ {}", out_str),
            Err(e) => eprintln!("  ✗ {} — {}", collection, e),
        }
    }

    println!("\nDone. Files in: {}", out_dir.display());
}
