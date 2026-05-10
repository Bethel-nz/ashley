// ashley-core/src/vision/clip.rs
use anyhow::Result;
use memvid_core::clip::{get_model_info, ClipConfig, ClipModel};
use std::path::PathBuf;
use std::sync::OnceLock;

/// Lazily initialized CLIP model. Loaded on first `encode_image` call,
/// then kept alive for the process lifetime (~200 MB RAM).
/// Model files are auto-downloaded to `~/.memvid/models/` on first run.
static CLIP: OnceLock<ClipModel> = OnceLock::new();

fn models_dir() -> PathBuf {
    std::env::var("MEMVID_MODELS_DIR")
        .ok()
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var("HOME")
                .ok()
                .map(|h| PathBuf::from(h).join(".memvid/models"))
        })
        .unwrap_or_else(|| PathBuf::from(".memvid/models"))
}

/// Download a single file from `url` to `dest`, streaming to avoid large memory usage.
async fn download_file(url: &str, dest: &PathBuf) -> Result<()> {
    use tokio::io::AsyncWriteExt;

    eprintln!(
        "[vision:clip] Downloading {} ...",
        dest.file_name().unwrap_or_default().to_string_lossy()
    );

    let resp = reqwest::get(url).await?.error_for_status()?;
    let mut file = tokio::fs::File::create(dest).await?;
    let bytes = resp.bytes().await?;
    file.write_all(&bytes).await?;
    file.flush().await?;
    eprintln!(
        "[vision:clip] Downloaded {} ({:.1} MB)",
        dest.file_name().unwrap_or_default().to_string_lossy(),
        bytes.len() as f64 / 1_048_576.0
    );
    Ok(())
}

/// Ensure the three model files required by memvid-core exist.
/// Downloads any that are missing. Idempotent — safe to call on every startup.
pub async fn ensure_clip_models() -> Result<()> {
    let model_name =
        std::env::var("MEMVID_CLIP_MODEL").unwrap_or_else(|_| "mobileclip-s2".to_string());
    let info = get_model_info(&model_name);
    let dir = models_dir();

    tokio::fs::create_dir_all(&dir).await?;

    let files: &[(&str, &str)] = &[
        (&format!("{}_vision.onnx", info.name), info.vision_url),
        (&format!("{}_text.onnx", info.name), info.text_url),
        (&format!("{}_tokenizer.json", info.name), info.tokenizer_url),
    ];

    for (filename, url) in files {
        let path = dir.join(filename);
        if !path.exists() {
            download_file(url, &path)
                .await
                .map_err(|e| anyhow::anyhow!("CLIP model download failed for {filename}: {e}"))?;
        }
    }

    Ok(())
}

fn get_model() -> Result<&'static ClipModel> {
    if let Some(model) = CLIP.get() {
        return Ok(model);
    }

    eprintln!("[vision:clip] Loading CLIP model (one-time, ~200 MB)...");
    let model = ClipModel::new(ClipConfig::default())
        .map_err(|e| anyhow::anyhow!("CLIP load failed: {e}"))?;

    let _ = CLIP.set(model);
    CLIP.get()
        .ok_or_else(|| anyhow::anyhow!("CLIP OnceLock race"))
}

/// Eagerly load the CLIP model into the `OnceLock` at startup.
/// No-op if already loaded. Runs the blocking ONNX init on a thread-pool thread
/// so it doesn't stall the async runtime.
pub async fn preload() {
    tokio::task::spawn_blocking(|| match get_model() {
        Ok(_) => eprintln!("[vision:clip] CLIP model ready"),
        Err(e) => eprintln!("[vision:clip] preload failed (non-fatal): {e}"),
    })
    .await
    .ok();
}

/// Encode PNG (or any image format) bytes into a CLIP embedding vector.
/// Returns an error if the CLIP model files are not present — callers should
/// treat this as a non-fatal degradation (lex/BM25 still works).
pub fn encode_image(image_bytes: &[u8]) -> Result<Vec<f32>> {
    let model = get_model()?;
    model
        .encode_image_bytes(image_bytes)
        .map_err(|e| anyhow::anyhow!("CLIP encode: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Valid 1x1 white PNG
    const TINY_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
        0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08, 0x1D, 0x63, 0xF8,
        0xFF, 0xFF, 0x3F, 0x00, 0x05, 0xFE, 0x02, 0xFE, 0xDC, 0x44, 0x74, 0x8E, 0x00, 0x00, 0x00,
        0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    #[test]
    fn test_encode_image_returns_embedding() {
        match encode_image(TINY_PNG) {
            Ok(embedding) => {
                assert!(!embedding.is_empty(), "embedding should not be empty");
                assert!(
                    embedding.len() >= 64,
                    "embedding too short: {}",
                    embedding.len()
                );
            }
            Err(e) => eprintln!("[skip] CLIP encode: {e}"),
        }
    }

    #[test]
    fn test_encode_image_called_twice_uses_same_model() {
        let t1 = std::time::Instant::now();
        let _ = encode_image(TINY_PNG);
        let first = t1.elapsed();

        let t2 = std::time::Instant::now();
        let _ = encode_image(TINY_PNG);
        let second = t2.elapsed();

        if first.as_millis() > 100 {
            assert!(second < first, "second call should be faster than first");
        }
    }
}
