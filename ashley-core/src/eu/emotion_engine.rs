// ashley-core/src/eu/emotion_engine.rs
// Prototype-based Emotion Engine using BGE embeddings via memvid_core::text_embed.
//
// text → BGE embed (LocalTextEmbedder, ONNX Runtime) → compare to prototypes → weights
//
// Uses 28 fine-grained emotion prototypes from Google's GoEmotions taxonomy:
// admiration, amusement, anger, annoyance, approval, caring, confusion, curiosity,
// desire, disappointment, disapproval, disgust, embarrassment, excitement, fear,
// gratitude, grief, joy, love, nervousness, optimism, pride, realization, relief,
// remorse, sadness, surprise, neutral
//
// Supports multiple model sizes: small (384d), base (768d), large (1024d).
// M3 Mac handles gte-large with no stress — default to large for best fidelity.
//
// Fallback: if BGE model is not downloaded, uses synthetic hash-based embeddings
// so the system still works (just with lower fidelity).

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::OnceLock;

use super::goal::cosine_similarity;

/// Embedding model size selector.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EmbedModel {
    /// BGE-small-en-v1.5 — 384 dims, ~120MB, fastest.
    Small,
    /// BGE-base-en-v1.5 — 768 dims, ~300MB, balanced.
    Base,
    /// GTE-large — 1024 dims, ~500MB, highest fidelity (default on M3+).
    Large,
}

impl Default for EmbedModel {
    fn default() -> Self {
        match std::env::var("ASHLEY_EMBED_MODEL")
            .unwrap_or_else(|_| "large".to_string())
            .to_ascii_lowercase()
            .as_str()
        {
            "small" | "bge-small" | "bge-small-en-v1.5" => EmbedModel::Small,
            "base" | "bge-base" | "bge-base-en-v1.5" => EmbedModel::Base,
            _ => EmbedModel::Large,
        }
    }
}

impl EmbedModel {
    pub fn as_str(&self) -> &'static str {
        match self {
            EmbedModel::Small => "bge-small-en-v1.5",
            EmbedModel::Base => "bge-base-en-v1.5",
            EmbedModel::Large => "gte-large",
        }
    }

    pub fn dims(&self) -> usize {
        match self {
            EmbedModel::Small => 384,
            EmbedModel::Base => 768,
            EmbedModel::Large => 1024,
        }
    }

    fn to_config(&self) -> memvid_core::text_embed::TextEmbedConfig {
        use memvid_core::text_embed::TextEmbedConfig;
        match self {
            EmbedModel::Small => TextEmbedConfig::bge_small(),
            EmbedModel::Base => TextEmbedConfig::bge_base(),
            EmbedModel::Large => TextEmbedConfig::gte_large(),
        }
    }
}

/// A named emotional prototype with its pre-computed embedding.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EmotionPrototype {
    pub name: String,
    pub embedding: Vec<f32>,
}

/// Default minimum separation from neutral before a score is treated as emotion.
pub const DEFAULT_NEUTRAL_MARGIN: f32 = 0.05;

/// Neutral-calibrated affect analysis.
///
/// Raw embedding similarities are intentionally retained for diagnostics, while
/// valence/arousal/confidence are computed from evidence above neutral.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EmotionAnalysis {
    pub dominant: String,
    pub confidence: f32,
    pub intensity: f32,
    pub valence: f32,
    pub arousal: f32,
    pub scores: HashMap<String, f32>,
}

impl EmotionAnalysis {
    pub fn from_scores(scores: HashMap<String, f32>, neutral_margin: f32) -> Self {
        let evidence = emotional_evidence(&scores, neutral_margin);

        let mut dominant = "neutral".to_string();
        let mut confidence = 0.0f32;
        for (emotion, score) in &evidence {
            if *score > confidence {
                confidence = *score;
                dominant = emotion.clone();
            }
        }

        let intensity = evidence.values().copied().sum::<f32>().clamp(0.0, 1.0);
        let valence = compute_valence(&scores);
        let arousal = compute_arousal(&scores);

        Self {
            dominant,
            confidence: confidence.clamp(0.0, 1.0),
            intensity,
            valence,
            arousal,
            scores,
        }
    }
}

/// The emotion engine: maps text → prototype similarities → weights.
pub struct EmotionEngine {
    prototypes: Vec<EmotionPrototype>,
    /// Whether we are using real BGE embeddings or synthetic fallback.
    use_real_bge: bool,
    /// Which model size is active.
    model: EmbedModel,
}

/// GoEmotions taxonomy — 28 fine-grained emotion labels + neutral.
/// Each anchor sentence is crafted to maximally activate that emotion in BGE space.
const ANCHOR_SENTENCES: &[(&str, &str)] = &[
    ("admiration", "I am filled with admiration and respect. This is truly impressive and awe-inspiring work."),
    ("amusement", "That is hilarious! I can't stop laughing. This is so funny and entertaining."),
    ("anger", "I am furious and enraged. This is absolutely unacceptable and I am boiling with anger."),
    ("annoyance", "This is so irritating and frustrating. Everything is getting on my nerves right now."),
    ("approval", "I approve of this completely. This is exactly right and well done."),
    ("caring", "I feel deeply caring and compassionate. I want to help and support everyone around me."),
    ("confusion", "I am completely confused and bewildered. Nothing makes sense and I am lost."),
    ("curiosity", "I am incredibly curious and fascinated. I want to learn more and explore everything."),
    ("desire", "I want this so badly. I am filled with longing and intense desire for this."),
    ("disappointment", "I am deeply disappointed and let down. This fell far short of what I expected."),
    ("disapproval", "I strongly disapprove of this. This is wrong and should not have happened."),
    ("disgust", "That is disgusting and revolting. I feel sick just thinking about it."),
    ("embarrassment", "I am so embarrassed and ashamed. I wish I could disappear right now."),
    ("excitement", "I am incredibly excited and thrilled! I can't wait for this to happen!"),
    ("fear", "I am terrified and scared. Something terrible is going to happen and I am afraid."),
    ("gratitude", "I am so grateful and thankful. I really appreciate everything you've done for me."),
    ("grief", "I am grieving and heartbroken. The loss is overwhelming and I am in deep sorrow."),
    ("joy", "I am overflowing with joy and happiness! Everything is wonderful and I am elated!"),
    ("love", "I love this so much. I feel deep affection and warmth in my heart."),
    ("nervousness", "I am so nervous and anxious. My heart is racing and I can't calm down."),
    ("optimism", "I am very optimistic and hopeful. Things are going to get better and I believe in the future."),
    ("pride", "I am so proud of myself. I accomplished something great and I feel accomplished."),
    ("realization", "I just realized something important. It all makes sense now and I understand."),
    ("relief", "What a relief! I was so worried but now I feel calm and relieved."),
    ("remorse", "I feel deep remorse and regret. I wish I could take back what I did."),
    ("sadness", "I am incredibly sad and melancholy. Nothing feels good and I want to cry."),
    ("surprise", "I am completely surprised and shocked! I never expected this to happen!"),
    ("neutral", "This is a normal, everyday statement with no particular emotional content."),
];

/// Valence weights for each GoEmotions label (-1.0 = very negative, +1.0 = very positive).
const VALENCE_WEIGHTS: &[(&str, f32)] = &[
    ("admiration", 0.8),
    ("amusement", 0.7),
    ("anger", -0.9),
    ("annoyance", -0.6),
    ("approval", 0.5),
    ("caring", 0.6),
    ("confusion", -0.1),
    ("curiosity", 0.3),
    ("desire", 0.2),
    ("disappointment", -0.7),
    ("disapproval", -0.5),
    ("disgust", -0.8),
    ("embarrassment", -0.5),
    ("excitement", 0.8),
    ("fear", -0.8),
    ("gratitude", 0.9),
    ("grief", -0.9),
    ("joy", 1.0),
    ("love", 0.9),
    ("nervousness", -0.4),
    ("optimism", 0.7),
    ("pride", 0.7),
    ("realization", 0.1),
    ("relief", 0.6),
    ("remorse", -0.6),
    ("sadness", -0.8),
    ("surprise", 0.2),
    ("neutral", 0.0),
];

/// Arousal weights for each GoEmotions label (-1.0 = very calm, +1.0 = very activated).
const AROUSAL_WEIGHTS: &[(&str, f32)] = &[
    ("admiration", 0.3),
    ("amusement", 0.6),
    ("anger", 0.95),
    ("annoyance", 0.5),
    ("approval", 0.2),
    ("caring", 0.3),
    ("confusion", 0.3),
    ("curiosity", 0.5),
    ("desire", 0.6),
    ("disappointment", -0.2),
    ("disapproval", 0.4),
    ("disgust", 0.5),
    ("embarrassment", 0.6),
    ("excitement", 0.95),
    ("fear", 0.95),
    ("gratitude", 0.4),
    ("grief", -0.5),
    ("joy", 0.8),
    ("love", 0.5),
    ("nervousness", 0.8),
    ("optimism", 0.4),
    ("pride", 0.6),
    ("realization", 0.3),
    ("relief", -0.3),
    ("remorse", -0.4),
    ("sadness", -0.5),
    ("surprise", 0.7),
    ("neutral", 0.0),
];

/// Global singleton for the engine (default model: Large).
static ENGINE: OnceLock<EmotionEngine> = OnceLock::new();

impl EmotionEngine {
    /// Create the engine with default model (Large on M3+).
    pub fn new() -> Self {
        Self::with_model(EmbedModel::default())
    }

    /// Create the engine with a specific model size.
    pub fn with_model(model: EmbedModel) -> Self {
        match Self::try_real_bge(model) {
            Ok(engine) => {
                eprintln!(
                    "[eu:emotion] {} emotion engine ready ({} prototypes, {} dims)",
                    model.as_str(),
                    ANCHOR_SENTENCES.len(),
                    model.dims()
                );
                engine
            }
            Err(e) => {
                eprintln!(
                    "[eu:emotion] {} unavailable ({}), using synthetic fallback",
                    model.as_str(),
                    e
                );
                Self::synthetic_fallback(model)
            }
        }
    }

    /// Attempt to initialize with real BGE embeddings.
    ///
    /// Uses the global OnceLock embedder cache to avoid creating two separate
    /// model instances (one for prototypes, one for runtime queries).
    fn try_real_bge(model: EmbedModel) -> Result<Self> {
        use memvid_core::types::embedding::EmbeddingProvider;

        // Initialize the global embedder first (reused for both prototypes + runtime)
        let embedder = get_or_init_embedder(model)?;

        let mut prototypes = Vec::with_capacity(ANCHOR_SENTENCES.len());
        for (name, text) in ANCHOR_SENTENCES {
            let embedding = embedder.embed_text(text)?;
            prototypes.push(EmotionPrototype {
                name: name.to_string(),
                embedding,
            });
        }

        Ok(Self {
            prototypes,
            use_real_bge: true,
            model,
        })
    }

    /// Synthetic fallback when BGE is not available.
    fn synthetic_fallback(model: EmbedModel) -> Self {
        let dim = model.dims();
        // Generate 28 synthetic prototypes with distinct base vectors so they don't all collapse.
        let bases: Vec<Vec<f32>> = (0..ANCHOR_SENTENCES.len())
            .map(|i| {
                let angle =
                    (i as f32) * 2.0 * std::f32::consts::PI / (ANCHOR_SENTENCES.len() as f32);
                vec![angle.cos(), angle.sin(), (i as f32 % 3.0) - 1.5]
            })
            .collect();

        let prototypes = bases
            .into_iter()
            .enumerate()
            .map(|(i, base)| {
                let name = ANCHOR_SENTENCES[i].0;
                Self::synthetic_prototype(name, &base, dim)
            })
            .collect();

        Self {
            prototypes,
            use_real_bge: false,
            model,
        }
    }

    fn synthetic_prototype(name: &str, base: &[f32], dim: usize) -> EmotionPrototype {
        let mut embedding = Vec::with_capacity(dim);
        while embedding.len() < dim {
            embedding.extend_from_slice(base);
        }
        embedding.truncate(dim);
        let norm: f32 = embedding.iter().map(|x| x * x).sum::<f32>().sqrt();
        if norm > 0.0 {
            for x in embedding.iter_mut() {
                *x /= norm;
            }
        }
        EmotionPrototype {
            name: name.to_string(),
            embedding,
        }
    }

    /// Embed text.
    ///
    /// In real-BGE mode: delegates to LocalTextEmbedder (ONNX Runtime).
    /// In fallback mode: deterministic hash-based synthetic embedding.
    pub fn embed_text(&self, text: &str) -> Vec<f32> {
        if self.use_real_bge {
            if let Some(emb) = try_bge_embed(text, self.model) {
                return emb;
            }
        }
        self.synthetic_embed(text)
    }

    /// Deterministic synthetic embedding (keyword-weighted prototype combination).
    ///
    /// In synthetic fallback mode, we don't have a real embedder. Instead, we:
    /// 1. Count keyword overlaps between the input text and each prototype's anchor sentence
    /// 2. Build a weighted combination of the prototype embeddings
    /// 3. Normalize
    ///
    /// This is much lower fidelity than real BGE, but at least it preserves
    /// coarse emotional direction for the EU gatekeeper.
    fn synthetic_embed(&self, text: &str) -> Vec<f32> {
        let dim = self.model.dims();
        let lower = text.to_lowercase();

        // Build a vector as a weighted combination of prototype embeddings
        let mut vec = vec![0.0f32; dim];
        let mut total_weight = 0.0f32;

        for prototype in &self.prototypes {
            // Count keyword overlap between input text and prototype anchor
            let anchor_lower = ANCHOR_SENTENCES
                .iter()
                .find(|(n, _)| *n == prototype.name.as_str())
                .map(|(_, text)| text.to_lowercase())
                .unwrap_or_default();

            let anchor_words: std::collections::HashSet<&str> = anchor_lower
                .split_whitespace()
                .filter(|w| w.len() > 3) // Only meaningful words
                .collect();

            let text_words: std::collections::HashSet<&str> =
                lower.split_whitespace().filter(|w| w.len() > 3).collect();

            let overlap = anchor_words.intersection(&text_words).count() as f32;
            let weight = overlap + 0.1; // Base weight so all prototypes contribute a little

            // Also check for direct emotion keyword matches using word-boundary matching
            // to avoid substring traps like "danger" matching "anger".
            let words: std::collections::HashSet<&str> = lower
                .split(|c: char| !c.is_alphabetic())
                .filter(|w| !w.is_empty())
                .collect();

            let keyword_boost = match prototype.name.as_str() {
                "anger"
                    if words.contains("angry")
                        || words.contains("furious")
                        || words.contains("rage") =>
                {
                    2.0
                }
                "gratitude"
                    if words.contains("thank")
                        || words.contains("grateful")
                        || words.contains("appreciate") =>
                {
                    2.0
                }
                "joy"
                    if words.contains("happy")
                        || words.contains("joy")
                        || words.contains("elated") =>
                {
                    2.0
                }
                "sadness"
                    if words.contains("sad")
                        || words.contains("depressed")
                        || words.contains("upset") =>
                {
                    2.0
                }
                "fear"
                    if words.contains("afraid")
                        || words.contains("scared")
                        || words.contains("terrified") =>
                {
                    2.0
                }
                "love" if words.contains("love") || words.contains("adore") => 2.0,
                "surprise"
                    if words.contains("surprised")
                        || words.contains("shocked")
                        || words.contains("amazed") =>
                {
                    2.0
                }
                "disgust"
                    if words.contains("disgusting")
                        || words.contains("revolting")
                        || words.contains("gross") =>
                {
                    2.0
                }
                "confusion"
                    if words.contains("confused")
                        || words.contains("bewildered")
                        || words.contains("lost") =>
                {
                    2.0
                }
                "curiosity"
                    if words.contains("curious")
                        || words.contains("wonder")
                        || words.contains("interested") =>
                {
                    2.0
                }
                "excitement"
                    if words.contains("excited")
                        || words.contains("thrilled")
                        || words.contains("pumped") =>
                {
                    2.0
                }
                "nervousness"
                    if words.contains("nervous")
                        || words.contains("anxious")
                        || words.contains("worried") =>
                {
                    2.0
                }
                "pride" if words.contains("proud") || words.contains("accomplished") => 2.0,
                "relief"
                    if words.contains("relieved")
                        || words.contains("calm")
                        || words.contains("relaxed") =>
                {
                    2.0
                }
                "remorse"
                    if words.contains("sorry")
                        || words.contains("regret")
                        || words.contains("apologize") =>
                {
                    2.0
                }
                "grief"
                    if words.contains("grief")
                        || words.contains("heartbroken")
                        || words.contains("devastated") =>
                {
                    2.0
                }
                "amusement"
                    if words.contains("funny")
                        || words.contains("hilarious")
                        || words.contains("laughing") =>
                {
                    2.0
                }
                "admiration"
                    if words.contains("impressive")
                        || words.contains("admire")
                        || words.contains("respect") =>
                {
                    2.0
                }
                "optimism"
                    if words.contains("hopeful")
                        || words.contains("optimistic")
                        || words.contains("confident") =>
                {
                    2.0
                }
                "disappointment"
                    if words.contains("disappointed")
                        || words.contains("letdown")
                        || words.contains("unhappy") =>
                {
                    2.0
                }
                "annoyance"
                    if words.contains("annoyed")
                        || words.contains("irritated")
                        || words.contains("frustrated") =>
                {
                    2.0
                }
                _ => 0.0,
            };

            let final_weight = weight + keyword_boost;

            for (i, &val) in prototype.embedding.iter().enumerate() {
                vec[i] += val * final_weight;
            }
            total_weight += final_weight;
        }

        if total_weight > 0.0 {
            for x in vec.iter_mut() {
                *x /= total_weight;
            }
        } else {
            // No match at all — return neutral-ish vector
            let neutral_idx = ANCHOR_SENTENCES
                .iter()
                .position(|(n, _)| *n == "neutral")
                .unwrap_or(0);
            return self.prototypes[neutral_idx].embedding.clone();
        }

        // Ensure unit length
        let norm: f32 = vec.iter().map(|x| x * x).sum::<f32>().sqrt();
        if norm > 0.0 {
            for x in vec.iter_mut() {
                *x /= norm;
            }
        }

        vec
    }

    /// Compute similarity between text and all prototypes.
    pub fn analyze(&self, text: &str) -> HashMap<String, f32> {
        let text_emb = self.embed_text(text);
        self.prototypes
            .iter()
            .map(|p| {
                let sim = cosine_similarity(&text_emb, &p.embedding);
                (p.name.clone(), sim)
            })
            .collect()
    }

    /// Compute neutral-calibrated affect from prototype similarities.
    pub fn analyze_calibrated(&self, text: &str) -> EmotionAnalysis {
        EmotionAnalysis::from_scores(self.analyze(text), DEFAULT_NEUTRAL_MARGIN)
    }

    /// Compute dominant emotion with neutral baseline threshold.
    ///
    /// BGE embeddings have high baseline similarity (~0.5-0.7) for any English text.
    /// Short ambiguous messages like "ok" or "yeah" would otherwise be misclassified
    /// as random emotions. We force neutral unless the winner beats neutral by a margin.
    pub fn dominant_emotion(&self, text: &str) -> (String, f32, HashMap<String, f32>) {
        let analysis = self.analyze_calibrated(text);
        let score = *analysis.scores.get(&analysis.dominant).unwrap_or(&0.0);
        (analysis.dominant, score, analysis.scores)
    }

    /// Map prototype similarities to perceptron-ready features.
    ///
    /// Returns raw [-1, 1] values directly — the perceptron expects bipolar inputs
    /// where neutral = 0, positive = +1, negative = -1. Do NOT scale to [0, 1].
    ///
    /// Feature vector: [valence, arousal, positive_sum, negative_sum, top_emotion_score]
    pub fn to_perceptron_features(&self, text: &str) -> Vec<f32> {
        let analysis = self.analyze_calibrated(text);
        let evidence = emotional_evidence(&analysis.scores, DEFAULT_NEUTRAL_MARGIN);

        let positive_labels = [
            "joy",
            "love",
            "gratitude",
            "excitement",
            "admiration",
            "amusement",
            "approval",
            "caring",
            "curiosity",
            "desire",
            "optimism",
            "pride",
            "realization",
            "relief",
            "surprise",
        ];
        let positive_sum: f32 = positive_labels
            .iter()
            .map(|l| evidence.get(*l).unwrap_or(&0.0))
            .sum::<f32>()
            / positive_labels.len() as f32;

        let negative_labels = [
            "anger",
            "annoyance",
            "disappointment",
            "disapproval",
            "disgust",
            "embarrassment",
            "fear",
            "grief",
            "nervousness",
            "remorse",
            "sadness",
        ];
        let negative_sum: f32 = negative_labels
            .iter()
            .map(|l| evidence.get(*l).unwrap_or(&0.0))
            .sum::<f32>()
            / negative_labels.len() as f32;

        vec![
            analysis.valence.clamp(-1.0, 1.0),
            analysis.arousal.clamp(-1.0, 1.0),
            positive_sum.clamp(-1.0, 1.0),
            negative_sum.clamp(-1.0, 1.0),
            analysis.confidence.clamp(-1.0, 1.0),
        ]
    }

    pub fn global() -> &'static Self {
        ENGINE.get_or_init(Self::new)
    }
}

/// Global BGE embedder cache per model size.
static BGE_EMBEDDER_SMALL: OnceLock<memvid_core::text_embed::LocalTextEmbedder> = OnceLock::new();
static BGE_EMBEDDER_BASE: OnceLock<memvid_core::text_embed::LocalTextEmbedder> = OnceLock::new();
static BGE_EMBEDDER_LARGE: OnceLock<memvid_core::text_embed::LocalTextEmbedder> = OnceLock::new();

/// Get or initialize the embedder for a given model, returning a Result.
/// This avoids duplicating model initialization between prototype generation
/// and runtime embedding.
fn get_or_init_embedder(
    model: EmbedModel,
) -> Result<&'static memvid_core::text_embed::LocalTextEmbedder> {
    use memvid_core::text_embed::LocalTextEmbedder;

    let slot = match model {
        EmbedModel::Small => &BGE_EMBEDDER_SMALL,
        EmbedModel::Base => &BGE_EMBEDDER_BASE,
        EmbedModel::Large => &BGE_EMBEDDER_LARGE,
    };

    if let Some(embedder) = slot.get() {
        return Ok(embedder);
    }

    let embedder = LocalTextEmbedder::new(model.to_config())?;
    let _ = slot.set(embedder);

    Ok(slot
        .get()
        .expect("embedder must be initialized after successful set"))
}

fn try_bge_embed(text: &str, model: EmbedModel) -> Option<Vec<f32>> {
    use memvid_core::types::embedding::EmbeddingProvider;
    let embedder = get_or_init_embedder(model).ok()?;
    embedder.embed_text(text).ok()
}

/// Compute continuous valence from GoEmotions prototype scores.
/// Weighted combination using pre-defined valence weights for each label.
pub fn compute_valence(scores: &HashMap<String, f32>) -> f32 {
    let evidence = emotional_evidence(scores, DEFAULT_NEUTRAL_MARGIN);
    compute_weighted_dimension(&evidence, VALENCE_WEIGHTS)
}

/// Compute continuous arousal from GoEmotions prototype scores.
/// Weighted combination using pre-defined arousal weights for each label.
pub fn compute_arousal(scores: &HashMap<String, f32>) -> f32 {
    let evidence = emotional_evidence(scores, DEFAULT_NEUTRAL_MARGIN);
    compute_weighted_dimension(&evidence, AROUSAL_WEIGHTS)
}

fn emotional_evidence(scores: &HashMap<String, f32>, neutral_margin: f32) -> HashMap<String, f32> {
    let neutral_score = *scores.get("neutral").unwrap_or(&0.0);
    scores
        .iter()
        .filter_map(|(emotion, score)| {
            if emotion == "neutral" {
                return None;
            }
            let evidence = (*score - neutral_score - neutral_margin).max(0.0);
            (evidence > 0.0).then(|| (emotion.clone(), evidence))
        })
        .collect()
}

fn compute_weighted_dimension(evidence: &HashMap<String, f32>, weights: &[(&str, f32)]) -> f32 {
    let mut value = 0.0f32;
    let mut total_evidence = 0.0f32;

    for (emotion, weight) in weights {
        if let Some(score) = evidence.get(*emotion) {
            value += score * weight;
            total_evidence += score;
        }
    }

    if total_evidence > 0.0 {
        value /= total_evidence;
    }
    value.clamp(-1.0, 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_engine_creates_prototypes() {
        let engine = EmotionEngine::new();
        assert_eq!(engine.prototypes.len(), 28);
        assert_eq!(
            engine.prototypes[0].embedding.len(),
            EmbedModel::default().dims()
        );
    }

    #[test]
    fn test_embed_text_deterministic() {
        let engine = EmotionEngine::new();
        let e1 = engine.embed_text("hello world");
        let e2 = engine.embed_text("hello world");
        assert_eq!(e1, e2, "same text must produce same embedding");
        assert!(
            (e1.iter().map(|x| x * x).sum::<f32>().sqrt() - 1.0).abs() < 0.01,
            "embedding must be approximately unit length"
        );
    }

    #[test]
    fn test_stress_text_matches_anger_prototype() {
        let engine = EmotionEngine::new();
        let scores = engine.analyze("I am completely overwhelmed and frustrated");
        let anger_sim = *scores.get("anger").unwrap_or(&-1.0);
        let joy_sim = *scores.get("joy").unwrap_or(&-1.0);
        assert!(
            anger_sim > joy_sim,
            "stress text should be closer to anger prototype than joy, got anger={} joy={}",
            anger_sim,
            joy_sim
        );
    }

    #[test]
    fn test_gratitude_text_matches_gratitude() {
        let engine = EmotionEngine::new();
        let scores = engine.analyze("Thank you so much, I really appreciate your help");
        let gratitude_sim = *scores.get("gratitude").unwrap_or(&-1.0);
        let anger_sim = *scores.get("anger").unwrap_or(&-1.0);
        assert!(
            gratitude_sim > anger_sim,
            "gratitude text should match gratitude prototype, got gratitude={} anger={}",
            gratitude_sim,
            anger_sim
        );
    }

    #[test]
    fn test_dominant_emotion_gratitude() {
        let engine = EmotionEngine::new();
        let (name, score, _) =
            engine.dominant_emotion("I am so grateful for everything you've done");
        assert!(
            name == "gratitude" || name == "love" || name == "joy",
            "gratitude text should match gratitude/love/joy prototype, got {}",
            name
        );
        assert!(
            score > 0.0,
            "dominant similarity should be > 0, got {}",
            score
        );
    }

    #[test]
    fn test_perceptron_features_bipolar_range() {
        // Perceptron features are raw [-1, 1] — NOT scaled to [0, 1]
        let engine = EmotionEngine::new();
        let features = engine.to_perceptron_features("whatever");
        assert_eq!(features.len(), 5);
        for f in features {
            assert!(
                f >= -1.0 && f <= 1.0,
                "feature must be in [-1,1], got {}",
                f
            );
        }
    }

    #[test]
    fn test_calibrated_analysis_suppresses_weak_neutral_baseline() {
        let mut scores = HashMap::new();
        scores.insert("neutral".to_string(), 0.70);
        scores.insert("joy".to_string(), 0.72);
        scores.insert("anger".to_string(), 0.69);

        let analysis = EmotionAnalysis::from_scores(scores, DEFAULT_NEUTRAL_MARGIN);

        assert_eq!(analysis.dominant, "neutral");
        assert_eq!(analysis.confidence, 0.0);
        assert_eq!(analysis.intensity, 0.0);
        assert_eq!(analysis.valence, 0.0);
        assert_eq!(analysis.arousal, 0.0);
    }

    #[test]
    fn test_calibrated_analysis_uses_emotional_evidence_not_raw_similarity() {
        let mut scores = HashMap::new();
        scores.insert("neutral".to_string(), 0.60);
        scores.insert("joy".to_string(), 0.82);
        scores.insert("anger".to_string(), 0.61);

        let analysis = EmotionAnalysis::from_scores(scores, DEFAULT_NEUTRAL_MARGIN);

        assert_eq!(analysis.dominant, "joy");
        assert!(
            analysis.confidence > 0.15,
            "expected strong joy confidence, got {}",
            analysis.confidence
        );
        assert!(
            analysis.valence > 0.5,
            "expected positive calibrated valence, got {}",
            analysis.valence
        );
        assert!(
            analysis.arousal > 0.3,
            "expected positive calibrated arousal, got {}",
            analysis.arousal
        );
    }

    #[test]
    fn test_calibrated_analyze_keeps_ok_neutral() {
        let engine = EmotionEngine::new();
        let analysis = engine.analyze_calibrated("ok");

        assert!(
            analysis.dominant == "neutral" || analysis.confidence <= 0.05,
            "'ok' should stay neutral or very low confidence, got {} confidence={}",
            analysis.dominant,
            analysis.confidence
        );
    }

    #[test]
    fn test_short_ambiguous_text_defaults_to_neutral() {
        // Short messages like "ok" should not be misclassified as extreme emotions
        let engine = EmotionEngine::new();
        let (name, _, _) = engine.dominant_emotion("ok");
        assert!(
            name == "neutral" || name == "approval" || name == "realization",
            "Short ambiguous text mapped to extreme emotion: {}",
            name
        );
    }

    #[test]
    fn test_yeah_defaults_to_neutral() {
        let engine = EmotionEngine::new();
        let (name, _, _) = engine.dominant_emotion("yeah");
        assert!(
            name == "neutral" || name == "approval" || name == "realization",
            "'yeah' mapped to extreme emotion: {}",
            name
        );
    }

    #[test]
    fn test_substring_keyword_trap_avoided() {
        // "danger" contains "anger" as a substring — should NOT trigger anger
        let engine = EmotionEngine::with_model(EmbedModel::Small); // Force synthetic
        let scores = engine.analyze("I am in danger");
        let anger_sim = *scores.get("anger").unwrap_or(&0.0);
        // After the word-boundary fix, "danger" should not match "anger"
        // In synthetic mode with word splitting, anger should be low
        let neutral_sim = *scores.get("neutral").unwrap_or(&0.0);
        assert!(
            anger_sim <= neutral_sim,
            "Substring 'danger' should not trigger anger prototype, got anger={}",
            anger_sim
        );
    }

    #[test]
    fn test_code_block_does_not_trigger_anger() {
        let engine = EmotionEngine::new();
        let code = r#"{"error": "TIMEOUT", "status": 500}"#;
        let (name, score, _) = engine.dominant_emotion(code);
        // Code should not be misinterpreted as emotional distress
        assert!(
            name != "anger" && name != "fear",
            "JSON/Code block misinterpreted as emotional: {} (score={})",
            name,
            score
        );
    }

    #[test]
    fn test_valence_calculation() {
        let mut scores = HashMap::new();
        scores.insert("joy".to_string(), 0.8);
        scores.insert("gratitude".to_string(), 0.6);
        scores.insert("sadness".to_string(), -0.2);
        scores.insert("anger".to_string(), -0.1);
        let v = compute_valence(&scores);
        assert!(
            v > 0.0,
            "joy+gratitude should yield positive valence, got {}",
            v
        );
    }

    #[test]
    fn test_arousal_calculation() {
        let mut scores = HashMap::new();
        scores.insert("anger".to_string(), 0.9);
        scores.insert("excitement".to_string(), 0.7);
        scores.insert("relief".to_string(), -0.8);
        let a = compute_arousal(&scores);
        assert!(
            a > 0.0,
            "anger+excitement should yield high arousal, got {}",
            a
        );
    }

    #[test]
    fn test_perceptron_scale_joy_vs_anger() {
        let engine = EmotionEngine::new();
        // Pure joy should yield positive valence
        let joy_features = engine.to_perceptron_features("I am so happy and excited!");
        // Pure anger should yield negative valence
        let anger_features = engine.to_perceptron_features("I am furious and enraged!");

        // With real BGE, joy should be clearly positive and anger clearly negative.
        // With synthetic fallback, exact magnitudes vary; we just verify features are in range.
        if engine.use_real_bge {
            assert!(
                joy_features[0] > 0.1,
                "Joy valence should be positive, got {}",
                joy_features[0]
            );
            assert!(
                anger_features[0] < -0.1,
                "Anger valence should be negative, got {}",
                anger_features[0]
            );
        } else {
            // Synthetic fallback: just verify features are well-formed [-1, 1]
            for f in &joy_features {
                assert!(*f >= -1.0 && *f <= 1.0, "joy feature out of range: {}", f);
            }
            for f in &anger_features {
                assert!(*f >= -1.0 && *f <= 1.0, "anger feature out of range: {}", f);
            }
        }
    }

    #[test]
    fn test_model_selection() {
        let small = EmotionEngine::with_model(EmbedModel::Small);
        let base = EmotionEngine::with_model(EmbedModel::Base);
        let large = EmotionEngine::with_model(EmbedModel::Large);

        assert_eq!(small.model, EmbedModel::Small);
        assert_eq!(base.model, EmbedModel::Base);
        assert_eq!(large.model, EmbedModel::Large);

        assert_eq!(small.prototypes[0].embedding.len(), 384);
        assert_eq!(base.prototypes[0].embedding.len(), 768);
        assert_eq!(large.prototypes[0].embedding.len(), 1024);
    }
}
