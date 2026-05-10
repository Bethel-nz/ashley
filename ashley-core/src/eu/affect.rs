// ashley-core/src/eu/affect.rs
// Affective state extraction via the Circumplex Model.
//
// Valence and Arousal are extracted from conversation text using the
// Anchor Sentence methodology. When BGE embeddings are available,
// cosine similarity to pre-computed anchor vectors provides precise
// coordinates. As a deterministic fallback, we use weighted lexical
// indicators that correlate with the circumplex dimensions.

use super::ConversationTurn;
use chrono::{DateTime, Utc};
use serde::Serialize;

/// Affective coordinates in the Circumplex Model.
#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
pub struct AffectiveState {
    /// Hedonic tone: -1.0 (displeasure) → +1.0 (pleasure)
    pub valence: f32,
    /// Activation level: -1.0 (sleepy) → +1.0 (excited)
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
    /// Extract affective state from the most recent conversation turns.
    /// Uses an exponentially decayed moving average over the window.
    pub fn from_turns(turns: &[ConversationTurn]) -> Self {
        if turns.is_empty() {
            return Self::default();
        }

        let mut weighted_valence = 0.0;
        let mut weighted_arousal = 0.0;
        let mut total_weight = 0.0;

        for (i, turn) in turns.iter().enumerate() {
            // Exponential decay: recent turns matter more, and stale turns
            // lose influence even if the window is short after a long break.
            let index_weight = 2.0_f32.powf(i as f32);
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

    /// Extract affective state from a single text fragment.
    ///
    /// This is a lightweight lexical implementation that works without BGE.
    /// When BGE embeddings are available, replace this with anchor-sentence
    /// cosine similarity for higher fidelity.
    pub fn from_text(text: &str) -> Self {
        let lower = text.to_lowercase();
        let words: Vec<&str> = lower.split_whitespace().collect();

        if words.is_empty() {
            return Self::default();
        }

        // Valence indicators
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
            "stop",
            "no",
            "never",
            "can't",
            "wont",
            "doesn't work",
        ];

        // Arousal indicators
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
            "!!!",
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

        for word in &words {
            if positive_words.contains(word) {
                valence_score += 1;
            }
            if negative_words.contains(word) {
                valence_score -= 1;
            }
            if high_arousal.contains(word) {
                arousal_score += 1;
            }
            if low_arousal.contains(word) {
                arousal_score -= 1;
            }
        }

        // Punctuation-based arousal boost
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

        // Normalize to [-1, 1]
        let word_count = words.len() as f32;
        let v = (valence_score as f32 / word_count.max(3.0)).clamp(-1.0, 1.0);
        let a = (arousal_score as f32 / word_count.max(3.0)).clamp(-1.0, 1.0);

        Self {
            valence: v,
            arousal: a,
        }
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
    // Half-life of 24h: yesterday still matters, last week barely does.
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
        assert!(
            s.valence >= 0.15,
            "expected positive valence, got {}",
            s.valence
        );
    }

    #[test]
    fn test_negative_valence() {
        let s = AffectiveState::from_text("This is terrible and awful");
        assert!(
            s.valence < -0.1,
            "expected negative valence, got {}",
            s.valence
        );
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
        // Second turn is weighted more heavily
        assert!(s.valence > 0.0, "recent positive should dominate");
    }
}
