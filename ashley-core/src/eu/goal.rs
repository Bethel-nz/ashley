// ashley-core/src/eu/goal.rs
// Goal probability calculation P(G|S) using cosine similarity.
//
// P(G|S) = (cos_sim(goal_embed, context_embed) + 1.0) / 2.0
//
// Maps cosine similarity from [-1, 1] to a probability [0, 1].
// When no BGE embeddings are available, falls back to uniform distribution.

/// Compute cosine similarity between two embedding vectors.
/// Returns a value in [-1, 1].
pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || b.is_empty() || a.len() != b.len() {
        return 0.0;
    }

    let dot: f32 = a.iter().zip(b.iter()).map(|(x, y)| x * y).sum();
    let norm_a: f32 = a.iter().map(|x| x * x).sum::<f32>().sqrt();
    let norm_b: f32 = b.iter().map(|x| x * x).sum::<f32>().sqrt();

    if norm_a == 0.0 || norm_b == 0.0 {
        return 0.0;
    }

    (dot / (norm_a * norm_b)).clamp(-1.0, 1.0)
}

/// Map cosine similarity to probability scale [0, 1].
pub fn similarity_to_probability(sim: f32) -> f32 {
    ((sim + 1.0) / 2.0).clamp(0.0, 1.0)
}

/// Goal probability calculator.
pub struct GoalProbability;

impl GoalProbability {
    /// Calculate the total goal alignment score:
    /// Σ_G P(G|S) · U(A,G)
    ///
    /// When BGE embeddings are unavailable, distributes utility uniformly.
    pub fn alignment_score(
        active_goals: &[String],
        context_embedding: &[f32],
        action_base_utility: f32,
    ) -> f32 {
        if active_goals.is_empty() {
            return 0.0;
        }

        let engine = crate::eu::emotion_engine::EmotionEngine::global();
        let goal_embeddings = active_goals
            .iter()
            .map(|goal| engine.embed_text(goal))
            .collect::<Vec<_>>();
        if context_embedding.is_empty()
            || goal_embeddings
                .iter()
                .any(|embedding| embedding.len() != context_embedding.len())
        {
            return action_base_utility;
        }

        let probabilities =
            Self::goal_probabilities(active_goals, &goal_embeddings, context_embedding);
        probabilities
            .iter()
            .map(|(_, probability)| probability * action_base_utility)
            .sum::<f32>()
            / active_goals.len() as f32
    }

    /// Calculate individual goal probabilities when embeddings are available.
    pub fn goal_probabilities(
        active_goals: &[String],
        goal_embeddings: &[Vec<f32>],
        context_embedding: &[f32],
    ) -> Vec<(String, f32)> {
        active_goals
            .iter()
            .zip(goal_embeddings.iter())
            .map(|(goal, emb)| {
                let sim = cosine_similarity(emb, context_embedding);
                let prob = similarity_to_probability(sim);
                (goal.clone(), prob)
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_cosine_similarity_identical() {
        let a = vec![1.0, 2.0, 3.0];
        let b = vec![1.0, 2.0, 3.0];
        assert!((cosine_similarity(&a, &b) - 1.0).abs() < 0.0001);
    }

    #[test]
    fn test_cosine_similarity_opposite() {
        let a = vec![1.0, 0.0];
        let b = vec![-1.0, 0.0];
        assert!((cosine_similarity(&a, &b) - (-1.0)).abs() < 0.0001);
    }

    #[test]
    fn test_cosine_similarity_orthogonal() {
        let a = vec![1.0, 0.0];
        let b = vec![0.0, 1.0];
        assert!(cosine_similarity(&a, &b).abs() < 0.0001);
    }

    #[test]
    fn test_similarity_to_probability() {
        assert!((similarity_to_probability(-1.0) - 0.0).abs() < 0.0001);
        assert!((similarity_to_probability(0.0) - 0.5).abs() < 0.0001);
        assert!((similarity_to_probability(1.0) - 1.0).abs() < 0.0001);
    }

    #[test]
    fn test_alignment_score_uniform() {
        let goals = vec!["goal1".to_string(), "goal2".to_string()];
        let ctx = vec![0.1, 0.2, 0.3];
        let score = GoalProbability::alignment_score(&goals, &ctx, 0.8);
        // Uniform: 2 goals * 0.5 * 0.8 = 0.8
        assert!((score - 0.8).abs() < 0.0001);
    }

    #[test]
    fn test_alignment_score_empty() {
        let score = GoalProbability::alignment_score(&[], &[1.0], 0.8);
        assert_eq!(score, 0.0);
    }
}
