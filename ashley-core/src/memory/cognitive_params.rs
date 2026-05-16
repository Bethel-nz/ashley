// ashley-core/src/memory/cognitive_params.rs
// Cognitive Parameters + Epistemic Overlay
//
// Stores per-user cognitive parameters learned from interaction history.
// These parameters model the user's decision-making style (prospect theory)
// and epistemic reliability (how much to trust their corrections).

use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde::{Deserialize, Serialize};

/// User cognitive parameters — learned from feedback patterns over time.
///
/// All parameters are clamped to [0.0, 1.0] except loss_aversion which uses
/// prospect theory bounds [1.0, 3.0].
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct CognitiveParams {
    /// How risk-averse the user is (0.0 = risk-seeking, 1.0 = highly risk-averse).
    pub risk_aversion: f64,
    /// Prospect theory loss aversion coefficient λ (1.0 = neutral, 3.0 = extreme).
    pub loss_aversion: f64,
    /// Present bias / time discounting (0.0 = future-oriented, 1.0 = highly present-biased).
    pub time_preference: f64,
    /// How much to weight user corrections vs. learned patterns (0.0 = ignore user, 1.0 = full trust).
    pub epistemic_trust: f64,
    /// Baseline tolerance for interruptions (0.0 = never interrupt, 1.0 = always OK).
    pub interruption_tolerance: f64,
    /// Rolling rate of corrections per 100 turns (0.0 = never corrects, 1.0 = always corrects).
    pub correction_rate: f64,
    /// Consistency between stated preferences and observed behavior (0.0 = contradictory, 1.0 = aligned).
    pub belief_consistency: f64,
    /// Number of value drifts detected since last reset.
    pub drift_count: u32,
    /// Number of drifts that have been explicitly confirmed by the user.
    pub confirmed_drifts: u32,
    /// ISO timestamp of last parameter update.
    pub updated_at: String,
}

impl Default for CognitiveParams {
    fn default() -> Self {
        Self {
            risk_aversion: 0.5,
            loss_aversion: 2.0,
            time_preference: 0.5,
            epistemic_trust: 0.5,
            interruption_tolerance: 0.5,
            correction_rate: 0.0,
            belief_consistency: 0.5,
            drift_count: 0,
            confirmed_drifts: 0,
            updated_at: chrono::Utc::now().to_rfc3339(),
        }
    }
}

impl CognitiveParams {
    /// Clamp all fields to their valid ranges.
    pub fn clamp(&mut self) {
        self.risk_aversion = self.risk_aversion.clamp(0.0, 1.0);
        self.loss_aversion = self.loss_aversion.clamp(1.0, 3.0);
        self.time_preference = self.time_preference.clamp(0.0, 1.0);
        self.epistemic_trust = self.epistemic_trust.clamp(0.0, 1.0);
        self.interruption_tolerance = self.interruption_tolerance.clamp(0.0, 1.0);
        self.correction_rate = self.correction_rate.clamp(0.0, 1.0);
        self.belief_consistency = self.belief_consistency.clamp(0.0, 1.0);
    }
}

/// Load cognitive parameters from Aurora. Returns defaults if none stored.
pub async fn load_cognitive_params(db: &Aurora) -> Result<CognitiveParams> {
    let aql = doc!("query { cognitive_params { value_json } }");

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let params = q
            .documents
            .into_iter()
            .next()
            .and_then(|doc| {
                let json_str = doc.data.get("value_json")?.as_str()?;
                serde_json::from_str::<CognitiveParams>(json_str).ok()
            })
            .unwrap_or_default();
        Ok(params)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

/// Upsert cognitive parameters into Aurora.
pub async fn save_cognitive_params(db: &Aurora, params: &CognitiveParams) -> Result<()> {
    let value_json = serde_json::to_string(params)?;

    let aql = doc!(
        "mutation($value_json: String) {
            upsert(
                collection: \"cognitive_params\",
                where: { _sid: { ne: null } },
                data: { value_json: $value_json }
            ) { _sid }
        }",
        {
            "value_json": value_json,
        }
    );

    db.execute(aql).await?;
    Ok(())
}

/// Update a single cognitive parameter field by name.
/// Valid field names: risk_aversion, loss_aversion, time_preference,
/// epistemic_trust, interruption_tolerance, correction_rate, belief_consistency.
pub async fn update_param(db: &Aurora, field: &str, delta: f64) -> Result<CognitiveParams> {
    let mut params = load_cognitive_params(db).await?;

    match field {
        "risk_aversion" => params.risk_aversion += delta,
        "loss_aversion" => params.loss_aversion += delta,
        "time_preference" => params.time_preference += delta,
        "epistemic_trust" => params.epistemic_trust += delta,
        "interruption_tolerance" => params.interruption_tolerance += delta,
        "correction_rate" => params.correction_rate += delta,
        "belief_consistency" => params.belief_consistency += delta,
        _ => return Err(anyhow::anyhow!("Unknown cognitive parameter: {}", field)),
    }

    params.clamp();
    params.updated_at = chrono::Utc::now().to_rfc3339();
    save_cognitive_params(db, &params).await?;
    Ok(params)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::schema::init_schema;
    use aurora_db::Aurora;
    use tempfile::tempdir;

    async fn fresh_db() -> Aurora {
        let dir = tempdir().unwrap();
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();
        db
    }

    #[tokio::test]
    async fn test_load_default_when_empty() {
        let db = fresh_db().await;
        let params = load_cognitive_params(&db).await.unwrap();
        assert_eq!(params.risk_aversion, 0.5);
        assert_eq!(params.epistemic_trust, 0.5);
    }

    #[tokio::test]
    async fn test_save_and_load_roundtrip() {
        let db = fresh_db().await;
        let mut params = CognitiveParams::default();
        params.risk_aversion = 0.8;
        params.epistemic_trust = 0.9;
        save_cognitive_params(&db, &params).await.unwrap();

        let loaded = load_cognitive_params(&db).await.unwrap();
        assert_eq!(loaded.risk_aversion, 0.8);
        assert_eq!(loaded.epistemic_trust, 0.9);
    }

    #[tokio::test]
    async fn test_update_param_clamps() {
        let db = fresh_db().await;
        // Try to push risk_aversion way above 1.0
        let params = update_param(&db, "risk_aversion", 10.0).await.unwrap();
        assert_eq!(params.risk_aversion, 1.0);

        // Try to push loss_aversion below 1.0
        let params = update_param(&db, "loss_aversion", -10.0).await.unwrap();
        assert_eq!(params.loss_aversion, 1.0);
    }

    #[tokio::test]
    async fn test_update_param_delta_applies() {
        let db = fresh_db().await;
        let params = update_param(&db, "epistemic_trust", 0.2).await.unwrap();
        assert!((params.epistemic_trust - 0.7).abs() < 0.001);
    }

    #[test]
    fn test_clamp_ranges() {
        let mut p = CognitiveParams::default();
        p.risk_aversion = 999.0;
        p.loss_aversion = -999.0;
        p.epistemic_trust = -5.0;
        p.clamp();
        assert_eq!(p.risk_aversion, 1.0);
        assert_eq!(p.loss_aversion, 1.0);
        assert_eq!(p.epistemic_trust, 0.0);
    }
}
