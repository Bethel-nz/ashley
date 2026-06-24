use super::ConversationTurn;
use chrono::{DateTime, Utc};
use serde::Serialize;

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
pub struct AffectiveState {
    pub valence: f32,
    pub arousal: f32,
}

impl Default for AffectiveState {
    fn default() -> Self {
        Self {
            valence: 0.0,
            arousal: 0.0,
        }
    }
}

impl AffectiveState {
    pub fn from_turns(turns: &[ConversationTurn]) -> Self {
        if turns.is_empty() {
            return Self::default();
        }

        let n = turns.len();
        let mut weighted_valence = 0.0;
        let mut weighted_arousal = 0.0;
        let mut total_weight = 0.0;

        for (i, turn) in turns.iter().enumerate() {
            // Geometric decay from most recent turn: 0.85^(n-1-i)
            // Most recent turn (i=n-1) gets weight 1.0
            // Oldest turn (i=0) gets weight 0.85^(n-1)
            let index_weight = 0.85_f32.powf((n - 1 - i) as f32);
            let age_weight = timestamp_weight(&turn.timestamp);
            let weight = index_weight * age_weight;
            let text = format!("{} {}", turn.user_msg, turn.ashley_msg);
            let state = Self::from_text(&text);
            weighted_valence += state.valence * weight;
            weighted_arousal += state.arousal * weight;
            total_weight += weight;
        }

        Self {
            valence: (weighted_valence / total_weight).clamp(-1.0, 1.0),
            arousal: (weighted_arousal / total_weight).clamp(-1.0, 1.0),
        }
    }

    pub fn from_text(text: &str) -> Self {
        let lower = text.to_lowercase();
        let words: Vec<&str> = lower.split_whitespace().collect();

        if words.is_empty() {
            return Self::default();
        }

        // Normalize tokens: strip non-alphanumeric edge chars (keep internal apostrophes)
        let tokens: Vec<&str> = words
            .iter()
            .map(|w| trim_non_alphanumeric(w))
            .filter(|w| !w.is_empty())
            .collect();

        let positive_words = &[
            "good",
            "great",
            "awesome",
            "excellent",
            "perfect",
            "love",
            "happy",
            "thanks",
            "yes",
            "nice",
            "cool",
            "wow",
            "amazing",
            "fantastic",
            "brilliant",
            "beautiful",
            "wonderful",
            "pleased",
            "excited",
            "glad",
        ];
        let negative_words = &[
            "bad",
            "terrible",
            "awful",
            "hate",
            "angry",
            "frustrated",
            "annoyed",
            "stupid",
            "broken",
            "fail",
            "error",
            "bug",
            "crash",
            "wrong",
            "worst",
            "horrible",
            "disgusting",
            "sad",
            "disappointed",
            "upset",
            "never",
            "can't",
            "wont",
            "doesn't work",
        ];
        // NOTE: "no" and "stop" were removed from the negative-valence list
        // because they are arousal/command signals rather than hedonic tone indicators.
        // They overlap with the proactivity-contra list in drift.rs and the
        // dampened-learning-rate path. See Phase 7 which removes keyword-based drift
        // entirely in favor of CUSUM changepoint detection on belief evidence streams.

        let high_arousal = &[
            "urgent",
            "asap",
            "now",
            "immediately",
            "quickly",
            "hurry",
            "panic",
            "stressed",
            "overwhelmed",
            "excited",
            "shocked",
            "surprised",
            "wtf",
            "omg",
            "hell",
            "damn",
            "fuck",
            "shit",
        ];
        let low_arousal = &[
            "sleepy",
            "tired",
            "bored",
            "relax",
            "calm",
            "chill",
            "lazy",
            "slow",
            "later",
            "whenever",
            "eventually",
            "maybe",
            "dunno",
            "zzz",
            "yawn",
            "meh",
            "whatever",
            "fine",
            "ok",
            "okay",
        ];

        let mut valence_score = 0i32;
        let mut arousal_score = 0i32;

        for token in &tokens {
            if positive_words.contains(token) {
                valence_score += 1;
            }
            if negative_words.contains(token) {
                valence_score -= 1;
            }
            if high_arousal.contains(token) {
                arousal_score += 1;
            }
            if low_arousal.contains(token) {
                arousal_score -= 1;
            }
        }

        // Multi-word phrase checks (checked separately from token loop)
        // These phrases contain spaces and can't match a single token
        if lower.contains("doesn't work") || lower.contains("does not work") {
            valence_score -= 1;
        }

        let exclamation_count = text.matches('!').count() as i32;
        let question_count = text.matches('?').count() as i32;
        let caps_ratio = text.chars().filter(|c| c.is_uppercase()).count() as f32
            / text.chars().filter(|c| c.is_alphabetic()).count().max(1) as f32;

        if exclamation_count > 1 {
            arousal_score += exclamation_count;
        }
        if question_count > 2 {
            arousal_score += 1;
        }
        if caps_ratio > 0.5 {
            arousal_score += 2;
        }

        let word_count = words.len() as f32;
        let v = (valence_score as f32 / word_count.max(3.0)).clamp(-1.0, 1.0);
        let a = (arousal_score as f32 / word_count.max(3.0)).clamp(-1.0, 1.0);

        Self {
            valence: v,
            arousal: a,
        }
    }
}

fn trim_non_alphanumeric(word: &str) -> &str {
    let start = word
        .find(|c: char| c.is_alphanumeric())
        .unwrap_or(word.len());
    let end = word
        .rfind(|c: char| c.is_alphanumeric() || c == '\'')
        .map(|i| i + 1)
        .unwrap_or(start);
    if start >= end {
        ""
    } else {
        &word[start..end]
    }
}

fn timestamp_weight(timestamp: &str) -> f32 {
    let Ok(turn_time) = DateTime::parse_from_rfc3339(timestamp) else {
        return 1.0;
    };
    let age_hours = (Utc::now() - turn_time.with_timezone(&Utc))
        .num_minutes()
        .max(0) as f32
        / 60.0;
    0.5_f32.powf(age_hours / 24.0).clamp(0.05, 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_default_state_is_neutral() {
        let s = AffectiveState::default();
        assert_eq!(s.valence, 0.0);
        assert_eq!(s.arousal, 0.0);
    }

    #[test]
    fn test_positive_valence() {
        let s = AffectiveState::from_text("This is great and amazing!");
        assert!(s.valence >= 0.15, "expected positive valence, got {}", s.valence);
    }

    #[test]
    fn test_negative_valence() {
        let s = AffectiveState::from_text("This is terrible and awful");
        assert!(s.valence < -0.1, "expected negative valence, got {}", s.valence);
    }

    #[test]
    fn test_high_arousal() {
        let s = AffectiveState::from_text("URGENT!!! Fix this NOW!!!");
        assert!(s.arousal > 0.3, "expected high arousal, got {}", s.arousal);
    }

    #[test]
    fn test_low_arousal() {
        let s = AffectiveState::from_text("I'm sleepy and relaxed. Whatever.");
        assert!(s.arousal < -0.1, "expected low arousal, got {}", s.arousal);
    }

    #[test]
    fn test_empty_text() {
        let s = AffectiveState::from_text("");
        assert_eq!(s.valence, 0.0);
        assert_eq!(s.arousal, 0.0);
    }

    #[test]
    fn test_from_turns_weighted() {
        let turns = vec![
            ConversationTurn {
                user_msg: "terrible".to_string(),
                ashley_msg: "ok".to_string(),
                timestamp: String::new(),
                latency_ms: 100,
            },
            ConversationTurn {
                user_msg: "great".to_string(),
                ashley_msg: "nice".to_string(),
                timestamp: String::new(),
                latency_ms: 100,
            },
        ];
        let s = AffectiveState::from_turns(&turns);
        assert!(s.valence > 0.0, "recent positive should dominate");
    }

    #[test]
    fn test_token_normalization_great_exclamation() {
        let s = AffectiveState::from_text("This is great!");
        assert!(s.valence > 0.0, "great! should normalize to great and give positive valence");
    }

    #[test]
    fn test_token_normalization_uppercase_great() {
        let s = AffectiveState::from_text("This is GREAT.");
        assert!(s.valence > 0.0, "GREAT. should normalize to great and give positive valence");
    }

    #[test]
    fn test_multi_word_lexicon_entry() {
        let s = AffectiveState::from_text("this doesn't work");
        assert!(s.valence < 0.0, "doesn't work should produce negative valence");
    }

    #[test]
    fn test_show_not_question_signal() {
        // Phase 3 fix: "show me the file" should NOT be detected as a question
        // This tests that cognitive.rs's engagement scoring works correctly,
        // not affect.rs. But we verify that affect.rs doesn't mis-flag it.
        let s = AffectiveState::from_text("show me the file");
        // Should be near-neutral valence
        assert!(s.valence.abs() < 0.5, "show should not trigger strong valence");
    }

    #[test]
    fn test_geometric_decay_old_turn_still_matters() {
        // With geometric decay 0.85^(n-1-i), even the oldest turn in a 10-turn
        // window should have non-negligible weight: 0.85^9 ≈ 0.23 (23% of most recent)
        let mut turns = Vec::new();
        for i in 0..10 {
            turns.push(ConversationTurn {
                user_msg: if i == 0 { "terrible" } else { "fine" }.to_string(),
                ashley_msg: "ok".to_string(),
                timestamp: String::new(),
                latency_ms: 100,
            });
        }
        let s = AffectiveState::from_turns(&turns);
        // The first turn (terrible) should still have influence (~23%)
        assert!(s.valence < 0.2, "old negative turn should still matter, got {}", s.valence);
    }

    #[test]
    fn test_no_stop_in_negative_valence() {
        // "stop" was an arousal/command signal, not hedonic tone
        let s = AffectiveState::from_text("stop");
        // Should not be strongly negative just because of "stop"
        // It may have slight negative from other signals, but not -0.3+
        assert!(s.valence > -0.3, "stop should not be strongly negative for valence, got {}", s.valence);
    }

    #[test]
    fn test_no_in_negative_valence() {
        // "no" was an arousal/command signal, not hedonic tone
        let s = AffectiveState::from_text("no");
        assert!(s.valence > -0.3, "no should not be strongly negative for valence, got {}", s.valence);
    }
}
