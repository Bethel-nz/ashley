// ashley-core/src/browser.rs
//
// Ensures PinchTab is running and Ashley's browser profile exists.
// Called once at startup — non-blocking, errors are non-fatal.

use anyhow::Result;

const PINCHTAB_BASE: &str = "http://127.0.0.1:9867";
const PROFILE_NAME: &str = "ashley";

pub async fn ensure_pinchtab_ready() -> Result<()> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()?;

    // Check if already running
    if client
        .get(format!("{}/health", PINCHTAB_BASE))
        .send()
        .await
        .is_err()
    {
        // Try to start it (fire-and-forget — user must have pinchtab installed)
        tokio::process::Command::new("pinchtab")
            .args(["server"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| {
                anyhow::anyhow!(
                    "pinchtab not found on PATH: {e}. Install: brew install pinchtab/tap/pinchtab"
                )
            })?;

        // Give it a moment to bind
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    }

    // Ensure ashley profile exists
    let profiles: serde_json::Value = client
        .get(format!("{}/profiles", PINCHTAB_BASE))
        .send()
        .await?
        .json()
        .await?;

    let exists = profiles
        .as_array()
        .map(|arr| arr.iter().any(|p| p["name"].as_str() == Some(PROFILE_NAME)))
        .unwrap_or(false);

    if !exists {
        client
            .post(format!("{}/profiles", PINCHTAB_BASE))
            .json(&serde_json::json!({
                "name":        PROFILE_NAME,
                "description": "Ashley's isolated browser profile"
            }))
            .send()
            .await?;
        eprintln!("[pinchtab] created '{}' profile", PROFILE_NAME);
    }

    Ok(())
}
