// ashley-core/src/vision/capture.rs
use anyhow::Result;
use std::io::Cursor;
use xcap::image::{codecs::jpeg::JpegEncoder, imageops::FilterType, DynamicImage, ImageFormat};
use xcap::{Monitor, Window};

/// Full-res PNG for CLIP embedding + Memvid storage.
/// Resized JPEG for the vision provider API (stays under common base64 limits).
pub struct CaptureResult {
    pub full_png: Vec<u8>,
    pub vision_jpeg: Vec<u8>,
}

/// Returns the monitor that contains the currently focused window.
/// Falls back to the first monitor if no focused window is found.
fn active_monitor() -> Result<Monitor> {
    // Find the focused window and return its monitor
    if let Ok(windows) = Window::all() {
        if let Some(focused) = windows.iter().find(|w| w.is_focused().unwrap_or(false)) {
            if let Ok(monitor) = focused.current_monitor() {
                return Ok(monitor.clone());
            }
        }
    }
    // Fallback: first available monitor
    Monitor::all()
        .map_err(|e| anyhow::anyhow!("xcap Monitor::all: {e}"))?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow::anyhow!("no monitors found"))
}

/// Scale down to ≤1920px wide while preserving aspect ratio.
/// Images already ≤1920px wide are returned unchanged.
pub fn resize_for_vision(img: DynamicImage) -> DynamicImage {
    const MAX_W: u32 = 1920;
    if img.width() <= MAX_W {
        return img;
    }
    let ratio = MAX_W as f32 / img.width() as f32;
    let new_h = (img.height() as f32 * ratio) as u32;
    img.resize(MAX_W, new_h, FilterType::Lanczos3)
}

/// Capture the screen containing the focused window.
/// Returns full-res PNG (for CLIP) and a ≤3MB JPEG (for provider vision).
/// Requires macOS Screen Recording permission.
pub fn capture_active_screen() -> Result<CaptureResult> {
    let monitor = active_monitor()?;
    let rgba = monitor
        .capture_image()
        .map_err(|e| anyhow::anyhow!("capture_image: {e}"))?;
    let dyn_img = DynamicImage::ImageRgba8(rgba);

    // Full-res PNG for CLIP + Memvid
    let mut full_png = Vec::new();
    dyn_img
        .write_to(&mut Cursor::new(&mut full_png), ImageFormat::Png)
        .map_err(|e| anyhow::anyhow!("PNG encode: {e}"))?;

    // Resized high-quality JPEG for vision LLM (quality 92, ≤1920px wide)
    let resized = resize_for_vision(dyn_img);
    let mut vision_jpeg = Vec::new();
    let mut cursor = Cursor::new(&mut vision_jpeg);
    let mut encoder = JpegEncoder::new_with_quality(&mut cursor, 92);
    encoder
        .encode_image(&resized)
        .map_err(|e| anyhow::anyhow!("JPEG encode: {e}"))?;

    Ok(CaptureResult {
        full_png,
        vision_jpeg,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_capture_returns_non_empty_png() {
        // Requires Screen Recording permission — skips gracefully in CI
        match capture_active_screen() {
            Ok(result) => {
                // PNG magic bytes: 0x89 0x50 0x4E 0x47
                assert_eq!(&result.full_png[..4], b"\x89PNG");
                assert!(result.full_png.len() > 1000);
                // JPEG magic: 0xFF 0xD8
                assert_eq!(&result.vision_jpeg[..2], &[0xFF, 0xD8]);
                // Vision JPEG must stay under common 4MB base64 limits (~3MB raw)
                assert!(
                    result.vision_jpeg.len() < 3_000_000,
                    "JPEG too large for provider vision: {} bytes",
                    result.vision_jpeg.len()
                );
            }
            Err(e) => eprintln!("[skip] capture_active_screen: {e}"),
        }
    }

    #[test]
    fn test_resize_keeps_aspect_ratio() {
        use xcap::image::{DynamicImage, RgbaImage};
        // Create a 2560×1600 synthetic image (same as Retina display)
        let img = DynamicImage::ImageRgba8(RgbaImage::new(2560, 1600));
        let resized = resize_for_vision(img);
        assert_eq!(resized.width(), 1920);
        assert_eq!(resized.height(), 1200);
    }

    #[test]
    fn test_small_image_not_upscaled() {
        use xcap::image::{DynamicImage, RgbaImage};
        let img = DynamicImage::ImageRgba8(RgbaImage::new(800, 600));
        let resized = resize_for_vision(img);
        assert_eq!(resized.width(), 800); // unchanged
    }
}
