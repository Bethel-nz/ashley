// ashley-core/src/memory/personality.rs
use anyhow::Result;
use aurora_db::{doc, Aurora};
use std::collections::{hash_map::Entry, HashMap};

pub struct PersonalityObservation {
    pub trait_name: String,
    pub observation: String,
    pub confidence: String, // "low" | "medium" | "high"
    pub created_at: String,
}

pub async fn insert_observation(
    db: &Aurora,
    trait_name: &str,
    observation: &str,
    confidence: &str,
) -> Result<()> {
    let created_at = chrono::Utc::now().to_rfc3339();
    let aql = doc!("
        mutation($trait_name: String, $observation: String, $confidence: String, $created_at: String) {
            insertInto(collection: \"personality_observations\", data: {
                trait:       $trait_name,
                observation: $observation,
                confidence:  $confidence,
                created_at:  $created_at
            }) { id }
        }
    ", {
        "trait_name": trait_name,
        "observation": observation,
        "confidence": confidence,
        "created_at": created_at
    });
    db.execute(aql).await?;
    Ok(())
}

/// Returns one representative observation per trait — the most recent high-confidence one,
/// falling back to medium then low. Accumulates over time rather than overwriting.
pub async fn get_personality_profile(db: &Aurora) -> Result<Vec<PersonalityObservation>> {
    let aql = doc!(
        "
        query {
            personality_observations {
                trait
                observation
                confidence
                created_at
            }
        }
    "
    );

    let result = db.execute(aql).await?;

    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let mut all: Vec<PersonalityObservation> = q
            .documents
            .into_iter()
            .filter_map(|doc| {
                let trait_name = doc.data.get("trait").and_then(|v| v.as_str())?.to_string();
                let observation = doc
                    .data
                    .get("observation")
                    .and_then(|v| v.as_str())?
                    .to_string();
                let confidence = doc
                    .data
                    .get("confidence")
                    .and_then(|v| v.as_str())?
                    .to_string();
                let created_at = doc
                    .data
                    .get("created_at")
                    .and_then(|v| v.as_str())?
                    .to_string();
                Some(PersonalityObservation {
                    trait_name,
                    observation,
                    confidence,
                    created_at,
                })
            })
            .collect();

        // Newest first — so first entry per trait wins on confidence ties
        all.sort_by(|a, b| b.created_at.cmp(&a.created_at));

        let rank = |c: &str| match c {
            "high" => 2u8,
            "medium" => 1,
            _ => 0,
        };

        let mut best: HashMap<String, PersonalityObservation> = HashMap::new();
        for obs in all {
            match best.entry(obs.trait_name.clone()) {
                Entry::Vacant(v) => {
                    v.insert(obs);
                }
                Entry::Occupied(mut o) => {
                    // Replace only if the new observation has strictly higher confidence;
                    // same confidence keeps the newer (already inserted) one.
                    if rank(&obs.confidence) > rank(&o.get().confidence) {
                        o.insert(obs);
                    }
                }
            }
        }

        Ok(best.into_values().collect())
    } else {
        Ok(vec![])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::schema::init_schema;
    use aurora_db::Aurora;
    use tempfile::tempdir;

    /// Convenience: open a fresh in-memory DB and run schema.
    async fn fresh_db() -> Aurora {
        let dir = tempdir().unwrap();
        // leak the dir so it lives for the test duration
        let path = Box::leak(Box::new(dir)).path().join("test.db");
        let db = Aurora::open(path.to_str().unwrap()).await.unwrap();
        init_schema(&db).await.unwrap();
        db
    }

    // ── Branch: empty tree ───────────────────────────────────────────────

    #[tokio::test]
    async fn test_empty_profile_returns_nothing() {
        let db = fresh_db().await;
        let profile = get_personality_profile(&db).await.unwrap();
        assert!(profile.is_empty());
    }

    // ── Branch: single-trait tree ────────────────────────────────────────

    #[tokio::test]
    async fn test_single_observation_surfaced() {
        let db = fresh_db().await;
        insert_observation(&db, "humor_style", "made a dry joke unprompted", "medium")
            .await
            .unwrap();

        let profile = get_personality_profile(&db).await.unwrap();
        assert_eq!(profile.len(), 1);
        assert_eq!(profile[0].trait_name, "humor_style");
        assert_eq!(profile[0].confidence, "medium");
    }

    // ── Branch: confidence ladder ────────────────────────────────────────
    //
    //  low → medium → high as signals repeat.
    //  Each observation is a new leaf; the strongest wins.

    #[tokio::test]
    async fn test_observations_accumulate_not_overwrite() {
        // Simulates three turns: first two are humor signals, third is directness.
        // All three rows must exist in the DB — the high-confidence one wins for humor.
        let db = fresh_db().await;

        // Turn 1 — weak signal
        insert_observation(
            &db,
            "humor_style",
            "deflected with a riddle instead of answering directly",
            "low",
        )
        .await
        .unwrap();
        // Turn 2 — stronger signal (same behavior repeated)
        insert_observation(
            &db,
            "humor_style",
            "led me through a playful guessing game",
            "medium",
        )
        .await
        .unwrap();
        // Turn 3 — different trait
        insert_observation(
            &db,
            "directness",
            "gave hints rather than stating answer plainly",
            "high",
        )
        .await
        .unwrap();

        let profile = get_personality_profile(&db).await.unwrap();
        assert_eq!(profile.len(), 2, "one branch per distinct trait");

        let humor = profile
            .iter()
            .find(|o| o.trait_name == "humor_style")
            .unwrap();
        assert_eq!(humor.confidence, "medium", "medium beats low");

        let directness = profile
            .iter()
            .find(|o| o.trait_name == "directness")
            .unwrap();
        assert_eq!(directness.confidence, "high");
    }

    #[tokio::test]
    async fn test_high_beats_medium_regardless_of_insertion_order() {
        let db = fresh_db().await;

        // High inserted first, medium after — high must still win
        insert_observation(
            &db,
            "tone_register",
            "very casual, uses emojis freely",
            "high",
        )
        .await
        .unwrap();
        insert_observation(
            &db,
            "tone_register",
            "seems more professional today",
            "medium",
        )
        .await
        .unwrap();

        let profile = get_personality_profile(&db).await.unwrap();
        let tone = profile
            .iter()
            .find(|o| o.trait_name == "tone_register")
            .unwrap();
        assert_eq!(tone.confidence, "high");
    }

    #[tokio::test]
    async fn test_low_is_superseded_by_medium_then_high() {
        let db = fresh_db().await;

        insert_observation(&db, "response_length", "short first reply", "low")
            .await
            .unwrap();
        insert_observation(
            &db,
            "response_length",
            "consistently terse across three messages",
            "medium",
        )
        .await
        .unwrap();
        insert_observation(
            &db,
            "response_length",
            "explicitly asked for shorter answers",
            "high",
        )
        .await
        .unwrap();

        let profile = get_personality_profile(&db).await.unwrap();
        let len = profile
            .iter()
            .find(|o| o.trait_name == "response_length")
            .unwrap();
        assert_eq!(len.confidence, "high");
        assert!(
            len.observation.contains("shorter"),
            "observation should be the high-confidence one"
        );
    }

    // ── Branch: full six-trait tree ──────────────────────────────────────
    //
    //  Each of the six defined traits gets at least one observation.
    //  Profile must return exactly one leaf per branch.

    #[tokio::test]
    async fn test_full_six_trait_profile_tree() {
        let db = fresh_db().await;

        let signals = [
            (
                "humor_style",
                "dry Babylon joke — matched my sarcasm",
                "high",
            ),
            (
                "response_length",
                "gave a one-line answer when he could have elaborated",
                "medium",
            ),
            (
                "technical_depth",
                "asked about IPC internals unprompted",
                "high",
            ),
            (
                "directness",
                "deflected with a riddle rather than answering",
                "medium",
            ),
            ("emoji_usage", "used 👀 and 🎉 in the same turn", "high"),
            (
                "tone_register",
                "casual throughout, never shifted to formal",
                "high",
            ),
        ];

        for (trait_name, obs, conf) in &signals {
            insert_observation(&db, trait_name, obs, conf)
                .await
                .unwrap();
        }

        let profile = get_personality_profile(&db).await.unwrap();
        assert_eq!(profile.len(), 6, "one branch per trait");

        // Every defined trait must appear
        for (trait_name, _, _) in &signals {
            assert!(
                profile.iter().any(|o| o.trait_name == *trait_name),
                "missing trait: {trait_name}",
            );
        }
    }

    // ── Branch: reinforcement across many turns ──────────────────────────
    //
    //  Simulates a longer conversation: 10 turns of humor signals escalating
    //  from low → medium → high as the pattern becomes undeniable.

    #[tokio::test]
    async fn test_confidence_reinforcement_across_many_turns() {
        let db = fresh_db().await;

        let turns = [
            ("humor_style", "mild deflection", "low"),
            ("humor_style", "another deflection", "low"),
            (
                "humor_style",
                "guessing game instead of direct answer",
                "medium",
            ),
            ("humor_style", "playful riddle again", "medium"),
            ("humor_style", "third guessing game — clear pattern", "high"),
        ];

        for (trait_name, obs, conf) in &turns {
            insert_observation(&db, trait_name, obs, conf)
                .await
                .unwrap();
        }

        let profile = get_personality_profile(&db).await.unwrap();
        assert_eq!(profile.len(), 1);
        assert_eq!(
            profile[0].confidence, "high",
            "high must win after reinforcement"
        );
        assert_eq!(
            profile[0].observation,
            "third guessing game — clear pattern"
        );
    }

    // ── Branch: trait isolation ──────────────────────────────────────────
    //
    //  Observations for different traits must not bleed into each other.

    #[tokio::test]
    async fn test_trait_branches_are_isolated() {
        let db = fresh_db().await;

        insert_observation(&db, "emoji_usage", "no emojis in 5 turns", "high")
            .await
            .unwrap();
        insert_observation(&db, "humor_style", "serious throughout", "high")
            .await
            .unwrap();
        insert_observation(&db, "tone_register", "formal register", "medium")
            .await
            .unwrap();

        let profile = get_personality_profile(&db).await.unwrap();
        assert_eq!(profile.len(), 3);

        let emoji = profile
            .iter()
            .find(|o| o.trait_name == "emoji_usage")
            .unwrap();
        assert!(
            emoji.observation.contains("emojis"),
            "emoji branch must hold emoji observation"
        );

        let humor = profile
            .iter()
            .find(|o| o.trait_name == "humor_style")
            .unwrap();
        assert!(
            humor.observation.contains("serious"),
            "humor branch must hold humor observation"
        );
    }
}
