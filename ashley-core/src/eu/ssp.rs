// ashley-core/src/eu/ssp.rs
// Social Signal Processing — non-semantic conversational metadata.
//
// Extracts cognitive-load indicators from recent turns:
//   - Response latency (ms between agent output and user input)
//   - Message length (character and word count)
//   - Punctuation density (commas, exclamations per 100 words)
//   - Deletion ratio proxy (fragmented inputs, repeated words)
//   - System load proxy (best-effort CPU load, normalized to [0, 1])

use super::ConversationTurn;
use serde::Serialize;
use std::process::Command;

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
pub struct ConversationMeta {
    /// Average response latency in ms (lower = higher engagement/arousal)
    pub avg_latency_ms: f32,
    /// Average message length in characters
    pub avg_length_chars: f32,
    /// Average word count per message
    pub avg_word_count: f32,
    /// Punctuation density: commas per 100 words
    pub comma_density: f32,
    /// Punctuation density: exclamations per 100 words
    pub exclamation_density: f32,
    /// Caps ratio: fraction of alphabetic chars that are uppercase
    pub caps_ratio: f32,
    /// Fragmentation score: short single-word replies indicate stress/correction
    pub fragmentation: f32,
    /// System load normalized to [0, 1]; high load raises interruption cost.
    pub system_load: f32,
}

impl Default for ConversationMeta {
    fn default() -> Self {
        Self {
            avg_latency_ms: 5000.0,   // neutral: 5s
            avg_length_chars: 50.0,   // neutral
            avg_word_count: 8.0,      // neutral
            comma_density: 3.0,       // neutral ~3 per 100 words
            exclamation_density: 0.5, // neutral
            caps_ratio: 0.05,         // neutral
            fragmentation: 0.1,       // low fragmentation
            system_load: 0.0,         // unavailable/idle
        }
    }
}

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
            let chars = text.len();
            let words: Vec<&str> = text.split_whitespace().collect();
            let word_count = words.len();

            total_chars += chars;
            total_words += word_count;
            total_commas += text.matches(',').count();
            total_exclamations += text.matches('!').count();

            let alpha: Vec<char> = text.chars().filter(|c| c.is_alphabetic()).collect();
            total_alpha += alpha.len();
            total_caps += alpha.iter().filter(|c| c.is_uppercase()).count();

            // Fragmentation: single-word or very short user messages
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
            system_load: read_system_load().unwrap_or(0.0),
        }
    }

    /// Normalize all features to [0, 1] range for perceptron input.
    /// Higher values generally indicate higher cognitive load / lower interruptibility.
    pub fn normalized_features(&self) -> Vec<f32> {
        vec![
            // Latency: invert so fast responses = high arousal
            // 0ms → 1.0, 30000ms → 0.0
            (1.0 - (self.avg_latency_ms / 30000.0)).clamp(0.0, 1.0),
            // Message length: long messages = high cognitive load
            // 0 chars → 0.0, 1000 chars → 1.0
            (self.avg_length_chars / 1000.0).clamp(0.0, 1.0),
            // Word count: many words = high load
            (self.avg_word_count / 100.0).clamp(0.0, 1.0),
            // Comma density: > 3.2 per 100 words = high load (per research)
            (self.comma_density / 10.0).clamp(0.0, 1.0),
            // Exclamation density: high = high arousal/stress
            (self.exclamation_density / 10.0).clamp(0.0, 1.0),
            // Caps ratio: high = high arousal
            self.caps_ratio,
            // Fragmentation: high = stress/correction state
            self.fragmentation,
            // System load: high = machine is busy; avoid piling on.
            self.system_load.clamp(0.0, 1.0),
        ]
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
        // Fast latency (500ms) should give high inverted score
        assert!(
            feats[0] > 0.9,
            "fast latency should be near 1.0 when inverted"
        );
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
        assert!(
            feats[2] > 0.1,
            "word count feature should reflect long message"
        );
    }

    #[test]
    fn test_ssp_punctuation_density() {
        let turns = vec![make_turn(
            "Wait, stop, no, this is wrong, fix it now!",
            "OK",
            100,
        )];
        let meta = ConversationMeta::from_turns(&turns);
        assert!(
            meta.comma_density > 3.0,
            "comma density should exceed 3.2 threshold"
        );
        assert!(meta.exclamation_density > 0.0);
    }

    #[test]
    fn test_ssp_fragmentation() {
        let turns = vec![make_turn("stop", "OK", 50), make_turn("no", "OK", 50)];
        let meta = ConversationMeta::from_turns(&turns);
        assert!(
            meta.fragmentation > 0.5,
            "short replies should be flagged as fragmented"
        );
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
        assert_eq!(meta.avg_latency_ms, 5000.0); // default
    }
}
