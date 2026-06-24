use anyhow::Result;
use aurora_db::{doc, Aurora};
use serde::{Deserialize, Serialize};
use crate::tom::stereotypes::UtilityWeights;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct TrajectoryPair {
    pub action_type: String,
    pub abandoned_steps: Vec<String>,
    pub successful_steps: Vec<String>,
    pub context_description: String,
    pub timestamp: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct WeightedTrajectory {
    pub action_type: String,
    pub weight_delta_speed: f32,
    pub weight_delta_thoroughness: f32,
    pub weight_delta_risk_aversion: f32,
    pub weight_delta_innovation: f32,
    pub timestamp: String,
}

pub async fn record_trajectory_pair(db: &Aurora, pair: &TrajectoryPair) -> Result<()> {
    let value_json = serde_json::to_string(pair)?;
    let aql = doc!("
        mutation($id: String, $value_json: String) {
            upsert(
                collection: \"trajectory_pairs\",
                where: { id: { eq: $id } },
                data: { id: $id, value_json: $value_json }
            ) { id }
        }
    ", {
        "id": format!("tp_{}", chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)),
        "value_json": value_json
    });
    db.execute(aql).await?;
    Ok(())
}

pub async fn list_trajectory_pairs(db: &Aurora, limit: usize) -> Result<Vec<TrajectoryPair>> {
    let aql = doc!("
        query {
            trajectory_pairs(limit: $limit, order: { created_at: desc }) {
                value_json
            }
        }
    ", { "limit": limit as i64 });

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        let pairs = q.documents.into_iter().filter_map(|doc| {
            let value_json = doc.data.get("value_json")?.as_str()?;
            serde_json::from_str(value_json).ok()
        }).collect();
        Ok(pairs)
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

pub fn compute_weight_deltas(pair: &TrajectoryPair) -> WeightedTrajectory {
    let abandoned_count = pair.abandoned_steps.len() as f32;
    let successful_count = pair.successful_steps.len() as f32;

    let total = abandoned_count + successful_count;
    if total == 0.0 {
        return WeightedTrajectory {
            action_type: pair.action_type.clone(),
            weight_delta_speed: 0.0,
            weight_delta_thoroughness: 0.0,
            weight_delta_risk_aversion: 0.0,
            weight_delta_innovation: 0.0,
            timestamp: chrono::Utc::now().to_rfc3339(),
        };
    }

    let speed_ratio = abandoned_count / total;
    let thoroughness_ratio = successful_count / total;

    let w_speed_delta = -0.1 * speed_ratio;
    let w_thoroughness_delta = 0.1 * thoroughness_ratio;

    let w_risk_aversion_delta = if thoroughness_ratio > 0.6 {
        0.05
    } else {
        -0.05
    };

    let w_innovation_delta = if speed_ratio > 0.6 {
        0.05
    } else {
        -0.03
    };

    WeightedTrajectory {
        action_type: pair.action_type.clone(),
        weight_delta_speed: w_speed_delta,
        weight_delta_thoroughness: w_thoroughness_delta,
        weight_delta_risk_aversion: w_risk_aversion_delta,
        weight_delta_innovation: w_innovation_delta,
        timestamp: chrono::Utc::now().to_rfc3339(),
    }
}

pub fn apply_weight_deltas(weights: &mut UtilityWeights, deltas: &WeightedTrajectory) {
    weights.w_speed = (weights.w_speed + deltas.weight_delta_speed).clamp(0.0, 1.0);
    weights.w_thoroughness = (weights.w_thoroughness + deltas.weight_delta_thoroughness).clamp(0.0, 1.0);
    weights.w_risk_aversion = (weights.w_risk_aversion + deltas.weight_delta_risk_aversion).clamp(0.0, 1.0);
    weights.w_innovation = (weights.w_innovation + deltas.weight_delta_innovation).clamp(0.0, 1.0);
}

pub async fn save_utility_weights(db: &Aurora, weights: &UtilityWeights) -> Result<()> {
    let value_json = serde_json::to_string(weights)?;
    let aql = doc!("
        mutation($value_json: String) {
            upsert(
                collection: \"utility_weights\",
                where: { _sid: { ne: null } },
                data: { value_json: $value_json }
            ) { _sid }
        }
    ", { "value_json": value_json });
    db.execute(aql).await?;
    Ok(())
}

pub async fn load_utility_weights(db: &Aurora) -> Result<UtilityWeights> {
    let aql = doc!("query { utility_weights { value_json } }");
    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        Ok(q.documents.into_iter().next().and_then(|doc| {
            let value_json = doc.data.get("value_json")?.as_str()?;
            serde_json::from_str(value_json).ok()
        }).unwrap_or_default())
    } else {
        Err(anyhow::anyhow!("Expected query result"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compute_weight_deltas_equal_steps() {
        let pair = TrajectoryPair {
            action_type: "research".into(),
            abandoned_steps: vec!["step1".into()],
            successful_steps: vec!["step1".into(), "step2".into(), "step3".into()],
            context_description: "test".into(),
            timestamp: String::new(),
        };
        let deltas = compute_weight_deltas(&pair);
        assert!(deltas.weight_delta_speed < 0.0);
        assert!(deltas.weight_delta_thoroughness > 0.0);
    }

    #[test]
    fn test_apply_weight_deltas() {
        let mut weights = UtilityWeights::default();
        let deltas = WeightedTrajectory {
            action_type: "test".into(),
            weight_delta_speed: -0.1,
            weight_delta_thoroughness: 0.15,
            weight_delta_risk_aversion: 0.05,
            weight_delta_innovation: -0.03,
            timestamp: String::new(),
        };
        apply_weight_deltas(&mut weights, &deltas);
        assert!((weights.w_speed - 0.4).abs() < 0.001);
        assert!((weights.w_thoroughness - 0.65).abs() < 0.001);
        assert!((weights.w_risk_aversion - 0.55).abs() < 0.001);
        assert!((weights.w_innovation - 0.47).abs() < 0.001);
    }

    #[test]
    fn test_apply_weight_deltas_clamps() {
        let mut weights = UtilityWeights::default();
        let deltas = WeightedTrajectory {
            action_type: "test".into(),
            weight_delta_speed: -10.0,
            weight_delta_thoroughness: 10.0,
            weight_delta_risk_aversion: 10.0,
            weight_delta_innovation: -10.0,
            timestamp: String::new(),
        };
        apply_weight_deltas(&mut weights, &deltas);
        assert!((weights.w_speed - 0.0).abs() < 0.001);
        assert!((weights.w_thoroughness - 1.0).abs() < 0.001);
    }

    #[test]
    fn test_empty_trajectory_returns_zeros() {
        let pair = TrajectoryPair {
            action_type: "test".into(),
            abandoned_steps: vec![],
            successful_steps: vec![],
            context_description: "empty".into(),
            timestamp: String::new(),
        };
        let deltas = compute_weight_deltas(&pair);
        assert_eq!(deltas.weight_delta_speed, 0.0);
        assert_eq!(deltas.weight_delta_thoroughness, 0.0);
    }
}
