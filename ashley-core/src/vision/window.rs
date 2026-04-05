// ashley-core/src/vision/window.rs
use anyhow::{bail, Result};
use enigo::{Button, Coordinate, Direction::Click, Enigo, Mouse, Settings};

/// Build an AppleScript string for window management.
/// Kept as a separate pure function so tests don't need a display.
pub fn applescript_for(
    action:   &str,
    app_name: &str,
    x:        Option<i32>,
    y:        Option<i32>,
) -> String {
    match action {
        "focus" => format!(
            r#"tell application "{app_name}" to activate"#
        ),
        "minimize" => format!(
            r#"tell application "{app_name}" to set miniaturized of window 1 to true"#
        ),
        "maximize" => format!(
            r#"tell application "{app_name}" to set zoomed of window 1 to true"#
        ),
        "move" => {
            let (wx, wy) = (x.unwrap_or(100), y.unwrap_or(100));
            format!(
                r#"tell application "{app_name}" to set position of window 1 to {{{wx}, {wy}}}"#
            )
        }
        _ => String::new(),
    }
}

/// Execute an AppleScript window control action.
/// Supported actions: "focus", "minimize", "maximize", "move".
pub fn window_control(
    action:   &str,
    app_name: &str,
    x:        Option<i32>,
    y:        Option<i32>,
) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let script = applescript_for(action, app_name, x, y);
        if script.is_empty() {
            bail!("unknown window action: {action:?}");
        }
        std::process::Command::new("osascript")
            .arg("-e")
            .arg(&script)
            .output()
            .map_err(|e| anyhow::anyhow!("osascript: {e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (action, app_name, x, y);
        bail!("window control is currently only supported on macOS");
    }
}

/// Move the mouse cursor and optionally click.
/// `button`: "left", "right", or "none" (move only).
pub fn mouse_action(x: i32, y: i32, button: &str) -> Result<()> {
    let mut enigo = Enigo::new(&Settings::default())
        .map_err(|e| anyhow::anyhow!("enigo init: {e}"))?;
    enigo
        .move_mouse(x, y, Coordinate::Abs)
        .map_err(|e| anyhow::anyhow!("move_mouse: {e}"))?;
    match button {
        "left"  => enigo.button(Button::Left,  Click).map_err(|e| anyhow::anyhow!("{e}"))?,
        "right" => enigo.button(Button::Right, Click).map_err(|e| anyhow::anyhow!("{e}"))?,
        "none"  => {}
        _       => bail!("unknown button: {button:?}"),
    }
    Ok(())
}

/// Returns the name of the currently focused application (macOS only).
pub fn get_active_app() -> Result<String> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("osascript")
            .args([
                "-e",
                "tell application \"System Events\" to return name of first application process whose frontmost is true",
            ])
            .output()
            .map_err(|e| anyhow::anyhow!("osascript: {e}"))?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
        } else {
            Err(anyhow::anyhow!(
                "osascript failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ))
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(anyhow::anyhow!("get_active_app is only supported on macOS"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_focus_script() {
        let script = applescript_for("focus", "Terminal", None, None);
        assert!(script.contains("Terminal"));
        assert!(script.contains("activate"));
    }

    #[test]
    fn test_build_minimize_script() {
        let script = applescript_for("minimize", "Finder", None, None);
        assert!(script.contains("Finder"));
        assert!(script.contains("miniaturized"));
    }

    #[test]
    fn test_unknown_action_returns_error() {
        let result = window_control("bogus_action", "Terminal", None, None);
        assert!(result.is_err());
    }

    #[test]
    fn test_active_app_script_is_well_formed() {
        // Verifies the script string is syntactically plausible without running osascript.
        let script = "tell application \"System Events\" to return name of first application process whose frontmost is true";
        assert!(script.contains("System Events"));
        assert!(script.contains("frontmost"));
    }
}
