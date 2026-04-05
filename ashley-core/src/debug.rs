// ashley-core/src/debug.rs
use std::sync::OnceLock;

static DEBUG: OnceLock<bool> = OnceLock::new();

fn is_debug() -> bool {
    *DEBUG.get_or_init(|| std::env::var("ASHLEY_DEBUG").is_ok())
}

/// Print a dim debug line to stderr. No-op unless ASHLEY_DEBUG is set.
pub fn dbg_log(label: &str, detail: impl std::fmt::Display) {
    if is_debug() {
        eprintln!("\x1b[2m[dbg:{label}] {detail}\x1b[0m");
    }
}

/// Convenience macro — same as dbg_log but with format! style args.
#[macro_export]
macro_rules! dbg {
    ($label:expr, $($arg:tt)*) => {
        $crate::debug::dbg_log($label, format!($($arg)*))
    };
}
