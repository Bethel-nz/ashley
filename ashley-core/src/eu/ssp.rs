use super::ConversationTurn;
use serde::Serialize;
use std::process::Command;
use std::sync::Mutex;
use std::time::Instant;

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
pub struct ConversationMeta {
    pub avg_latency_ms: f32,
    pub avg_length_chars: f32,
    pub avg_word_count: f32,
    pub comma_density: f32,
    pub exclamation_density: f32,
    pub caps_ratio: f32,
    pub fragmentation: f32,
    pub system_load: f32,
}

impl Default for ConversationMeta {
    fn default() -> Self {
        Self {
            avg_latency_ms: 5000.0,
            avg_length_chars: 50.0,
            avg_word_count: 8.0,
            comma_density: 3.0,
            exclamation_density: 0.5,
            caps_ratio: 0.05,
            fragmentation: 0.1,
            system_load: 0.0,
        }
    }
}

/// Cached system load with 30-second TTL
static CACHED_LOAD: Mutex<Option<(Instant, f32)>> = Mutex::new(None);

impl ConversationMeta {
    pub fn from_turns(turns: &[ConversationTurn]) -> Self {
        if turns.is_empty() {
            return Self::default();
        }

        let n = turns.len() as f32;
        let mut total_latency = 0u64;
        let mut total_chars = 0usize;
        let mut total_words = 0usize;
        let mut total_commas = 0usize;
        let mut total_exclamations = 0usize;
        let mut total_alpha = 0usize;
        let mut total_caps = 0usize;
        let mut fragmented = 0usize;

        for turn in turns {
            total_latency += turn.latency_ms;

            let text = format!("{} {}", turn.user_msg, turn.ashley_msg);
            // chars().count() for character count (handles multi-byte Unicode)
            let chars = text.chars().count();
            let words: Vec<&str> = text.split_whitespace().collect();
            let word_count = words.len();

            total_chars += chars;
            total_words += word_count;
            total_commas += text.matches(',').count();
            total_exclamations += text.matches('!').count();

            let alpha: Vec<char> = text.chars().filter(|c| c.is_alphabetic()).collect();
            total_alpha += alpha.len();
            total_caps += alpha.iter().filter(|c| c.is_uppercase()).count();

            let user_words: Vec<&str> = turn.user_msg.split_whitespace().collect();
            if user_words.len() <= 2 && turn.user_msg.len() < 15 {
                fragmented += 1;
            }
        }

        let word_count_f = total_words.max(1) as f32;

        Self {
            avg_latency_ms: (total_latency as f32 / n).clamp(0.0, 60000.0),
            avg_length_chars: (total_chars as f32 / n).clamp(1.0, 10000.0),
            avg_word_count: (total_words as f32 / n).clamp(1.0, 500.0),
            comma_density: ((total_commas as f32 / word_count_f) * 100.0).clamp(0.0, 50.0),
            exclamation_density: ((total_exclamations as f32 / word_count_f) * 100.0)
                .clamp(0.0, 50.0),
            caps_ratio: (total_caps as f32 / total_alpha.max(1) as f32).clamp(0.0, 1.0),
            fragmentation: (fragmented as f32 / n).clamp(0.0, 1.0),
            system_load: read_system_load_cached().unwrap_or(0.0),
        }
    }

    pub fn normalized_features(&self) -> Vec<f32> {
        vec![
            (1.0 - (self.avg_latency_ms / 30000.0)).clamp(0.0, 1.0),
            (self.avg_length_chars / 1000.0).clamp(0.0, 1.0),
            (self.avg_word_count / 100.0).clamp(0.0, 1.0),
            (self.comma_density / 10.0).clamp(0.0, 1.0),
            (self.exclamation_density / 10.0).clamp(0.0, 1.0),
            self.caps_ratio,
            self.fragmentation,
            self.system_load.clamp(0.0, 1.0),
        ]
    }
}

/// Read system load with a 30-second TTL cache.
/// Avoids spawning a `sysctl` process on every call.
fn read_system_load_cached() -> Option<f32> {
    let now = Instant::now();
    if let Ok(mut cache) = CACHED_LOAD.lock() {
        if let Some((cached_at, value)) = cache.as_ref() {
            if now.duration_since(*cached_at).as_secs() < 30 {
                return Some(*value);
            }
        }
        let fresh = read_system_load()?;
        *cache = Some((now, fresh));
        Some(fresh)
    } else {
        read_system_load()
    }
}

fn read_system_load() -> Option<f32> {
    let cores = std::thread::available_parallelism().ok()?.get() as f32;
    let one_minute = read_proc_loadavg().or_else(read_sysctl_loadavg)?;
    Some((one_minute / cores).clamp(0.0, 1.0))
}

fn read_proc_loadavg() -> Option<f32> {
    let content = std::fs::read_to_string("/proc/loadavg").ok()?;
    content.split_whitespace().next()?.parse::<f32>().ok()
}

fn read_sysctl_loadavg() -> Option<f32> {
    let output = Command::new("sysctl")
        .args(["-n", "vm.loadavg"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }

    let stdout = String::from_utf8(output.stdout).ok()?;
    stdout
        .split_whitespace()
        .find_map(|token| token.trim_matches(['{', '}']).parse::<f32>().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_turn(user: &str, ashley: &str, latency: u64) -> ConversationTurn {
        ConversationTurn {
            user_msg: user.to_string(),
            ashley_msg: ashley.to_string(),
            timestamp: String::new(),
            latency_ms: latency,
        }
    }

    #[test]
    fn test_ssp_latency_normalization() {
        let turns = vec![make_turn("hello", "hi", 500)];
        let meta = ConversationMeta::from_turns(&turns);
        let feats = meta.normalized_features();
        assert!(feats[0] > 0.9, "fast latency should be near 1.0 when inverted");
    }

    #[test]
    fn test_ssp_long_message() {
        let turns = vec![
            make_turn(
                "This is a very long message with many words and complex thoughts about the system design and architecture",
                "OK noted",
                5000,
            ),
        ];
        let meta = ConversationMeta::from_turns(&turns);
        assert!(meta.avg_word_count > 10.0);
        let feats = meta.normalized_features();
        assert!(feats[2] > 0.1, "word count feature should reflect long message");
    }

    #[test]
    fn test_ssp_punctuation_density() {
        let turns = vec![make_turn(
            "Wait, stop, no, this is wrong, fix it now!",
            "OK",
            100,
        )];
        let meta = ConversationMeta::from_turns(&turns);
        assert!(meta.comma_density > 3.0, "comma density should exceed 3.2 threshold");
        assert!(meta.exclamation_density > 0.0);
    }

    #[test]
    fn test_ssp_fragmentation() {
        let turns = vec![make_turn("stop", "OK", 50), make_turn("no", "OK", 50)];
        let meta = ConversationMeta::from_turns(&turns);
        assert!(meta.fragmentation > 0.5, "short replies should be flagged as fragmented");
    }

    #[test]
    fn test_system_load_is_eighth_ssp_feature() {
        let meta = ConversationMeta {
            system_load: 0.75,
            ..ConversationMeta::default()
        };
        let feats = meta.normalized_features();
        assert_eq!(feats.len(), 8);
        assert_eq!(feats[7], 0.75);
    }

    #[test]
    fn test_ssp_empty_turns() {
        let meta = ConversationMeta::from_turns(&[]);
        assert_eq!(meta.avg_latency_ms, 5000.0);
    }

    #[test]
    fn test_system_load_cache_ttl() {
        CACHED_LOAD.lock().unwrap().take();
        let first = read_system_load_cached();
        let second = read_system_load_cached();
        assert_eq!(first, second, "cache should return same value within TTL");
    }
}
