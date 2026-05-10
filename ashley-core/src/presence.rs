// ashley-core/src/presence.rs
//
// User presence detection — platform-specific idle time + screen lock status.
//
// macOS: uses CoreGraphics CGEventSourceSecondsSinceLastEventType to get seconds
// since last HID input (mouse, keyboard). No extra crates needed.
//
// Other platforms: fallback to always-present (conservative — assumes user is there).

use serde::Serialize;

#[derive(Serialize, Debug, Clone, Copy)]
pub struct Presence {
    /// Seconds since last detected mouse or keyboard input.
    pub seconds_since_input: f64,
    /// Whether the user is considered "present" based on idle threshold.
    pub is_present: bool,
    /// Whether screen is locked (macOS only; false on other platforms).
    pub screen_locked: bool,
}

impl Presence {
    /// Presence threshold: if user has been idle longer than this, consider them away.
    pub const IDLE_THRESHOLD_SECONDS: f64 = 120.0; // 2 minutes

    /// Detect current presence state.
    pub fn detect() -> Self {
        #[cfg(target_os = "macos")]
        {
            let seconds = macos::seconds_since_last_input();
            let locked = macos::is_screen_locked();
            Self {
                seconds_since_input: seconds,
                is_present: seconds < Self::IDLE_THRESHOLD_SECONDS && !locked,
                screen_locked: locked,
            }
        }

        #[cfg(not(target_os = "macos"))]
        {
            // Conservative fallback: assume user is present.
            // TODO: Linux (X11/Wayland idle) and Windows (GetLastInputInfo)
            Self {
                seconds_since_input: 0.0,
                is_present: true,
                screen_locked: false,
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
    }

    const K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE: i32 = 0;
    const K_CG_EVENT_MOUSE_MOVED: u32 = 5;
    const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
    const K_CG_EVENT_KEY_DOWN: u32 = 10;

    /// Seconds since last mouse or keyboard input.
    pub fn seconds_since_last_input() -> f64 {
        unsafe {
            let mouse = CGEventSourceSecondsSinceLastEventType(
                K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE,
                K_CG_EVENT_MOUSE_MOVED,
            );
            let key = CGEventSourceSecondsSinceLastEventType(
                K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE,
                K_CG_EVENT_KEY_DOWN,
            );
            let click = CGEventSourceSecondsSinceLastEventType(
                K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE,
                K_CG_EVENT_LEFT_MOUSE_DOWN,
            );
            mouse.min(key).min(click)
        }
    }

    /// Check if the screen is locked using `CGSessionCopyCurrentDictionary`.
    /// Returns true if the OnConsoleKey is false (user switched out / screen locked).
    pub fn is_screen_locked() -> bool {
        // We use a shell command to check CGSession because doing it via FFI
        // requires linking against CoreFoundation and handling CFDictionary,
        // which is significantly more code. This is a pragmatic one-liner.
        match std::process::Command::new("python3")
            .args([
                "-c",
                r#"import Quartz; d=Quartz.CGSessionCopyCurrentDictionary(); print(d.get('OnConsoleKey', True))"#,
            ])
            .output()
        {
            Ok(out) if out.status.success() => {
                let text = String::from_utf8_lossy(&out.stdout).trim().to_lowercase();
                text == "false" || text == "0"
            }
            _ => false, // Assume unlocked if we can't determine
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_presence_detect_does_not_panic() {
        let p = Presence::detect();
        assert!(p.seconds_since_input >= 0.0);
        // Note: is_present may be false in CI/automated test environments
        // where there is no actual HID input. We only verify the function
        // returns a valid struct without panicking.
    }
}
