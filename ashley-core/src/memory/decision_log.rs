use crate::eu::action_class::ActionClass;
use crate::eu::bandit::UserFeedback;
use crate::eu::perceptron::AutonomyTier;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::time::{Duration, Instant};

const MAX_RECORDS: usize = 5000;
const MIN_AGE_DAYS: f64 = 7.0;
const COUNTERFACTUAL_WINDOW_MINUTES: u64 = 10;
const IN_MEMORY_TAIL: usize = 200;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DecisionRecord {
    pub id: String,
    pub timestamp: String,
    pub session_id: String,
    pub features: Vec<f32>,
    pub action_type: String,
    pub action_target: String,
    pub action_class: ActionClass,
    pub model_score: f32,
    pub model_variance: f32,
    pub assigned_tier: AutonomyTier,
    pub policy_ceiling: AutonomyTier,
    pub executed: bool,
    pub outcome: Option<Outcome>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Outcome {
    pub feedback: UserFeedback,
    pub time_to_engage_ms: Option<u64>,
    pub user_referenced_action: bool,
    pub manual_followup: bool,
    pub recorded_at: String,
}

pub struct DecisionLog {
    file_path: PathBuf,
    records: Vec<DecisionRecord>,
    open_records: HashMap<String, Instant>,
}

impl DecisionLog {
    pub fn new(data_dir: &str) -> Self {
        let file_path = PathBuf::from(data_dir).join("decisions.jsonl");
        let records = load_records(&file_path);
        let tail = if records.len() > IN_MEMORY_TAIL {
            records[records.len() - IN_MEMORY_TAIL..].to_vec()
        } else {
            records.clone()
        };
        Self {
            file_path,
            records: tail,
            open_records: HashMap::new(),
        }
    }

    pub fn append(&mut self, record: DecisionRecord) {
        let id = record.id.clone();
        let suppressed = !record.executed;

        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.file_path)
        {
            if let Ok(line) = serde_json::to_string(&record) {
                let _ = writeln!(file, "{}", line);
            }
        }

        self.records.push(record);
        if self.records.len() > IN_MEMORY_TAIL {
            self.records.remove(0);
        }

        // Only track suppressed (non-executed) records for counterfactual matching.
        // Executed records already received user attention — no need to match.
        // Audit C4: gate on `executed` flag.
        if !id.is_empty() && suppressed {
            self.open_records.insert(id, Instant::now());
        }
    }

    pub fn record_outcome(&mut self, record_id: &str, outcome: Outcome) {
        self.open_records.remove(record_id);

        let mut updated = false;
        if let Some(rec) = self.records.iter_mut().find(|r| r.id == record_id) {
            rec.outcome = Some(outcome.clone());
            updated = true;
        }
        if !updated {
            if let Ok(file) = std::fs::read_to_string(&self.file_path) {
                if let Some(line) = file.lines().find(|l| {
                    serde_json::from_str::<DecisionRecord>(l)
                        .map(|r| r.id == record_id)
                        .unwrap_or(false)
                }) {
                    if let Ok(mut rec) = serde_json::from_str::<DecisionRecord>(&line) {
                        rec.outcome = Some(outcome.clone());
                        self.records.push(rec);
                        if self.records.len() > IN_MEMORY_TAIL {
                            self.records.remove(0);
                        }
                    }
                }
            }
        }
        // Persist outcome to disk by rewriting the full JSONL file
        let all = load_records(&self.file_path);
        let tmp_path = self.file_path.with_extension("jsonl.tmp");
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&tmp_path)
        {
            for mut rec in all {
                if rec.id == record_id {
                    rec.outcome = Some(outcome.clone());
                }
                if let Ok(line) = serde_json::to_string(&rec) {
                    let _ = writeln!(file, "{}", line);
                }
            }
            let _ = file.flush();
        }
        let _ = std::fs::rename(&tmp_path, &self.file_path);
    }

    pub fn check_counterfactual(&mut self, action_type: &str, args: &str) {
        let now = Instant::now();
        let window = Duration::from_secs(COUNTERFACTUAL_WINDOW_MINUTES * 60);
        let expired: Vec<String> = self
            .open_records
            .iter()
            .filter(|(_, time)| now.duration_since(**time) > window)
            .map(|(id, _)| id.clone())
            .collect();

        for id in &expired {
            self.open_records.remove(id);
            if let Some(rec) = self.records.iter_mut().find(|r| &r.id == id) {
                if rec.outcome.is_none() && !rec.executed {
                    let weak_positive = Outcome {
                        feedback: UserFeedback::Neutral,
                        time_to_engage_ms: None,
                        user_referenced_action: false,
                        manual_followup: false,
                        recorded_at: chrono::Utc::now().to_rfc3339(),
                    };
                    rec.outcome = Some(weak_positive);
                }
            }
        }

        for (id, _) in self.open_records.clone() {
            if let Some(rec) = self.records.iter().find(|r| r.id == id) {
                // Audit C4: match on same tool name + Jaccard ≥ 0.5 over argument tokens.
                if !rec.executed && rec.action_type == action_type {
                    let jaccard = jaccard_similarity(&rec.action_target, args);
                    if jaccard >= 0.5 {
                        if let Some(rec) = self.records.iter_mut().find(|r| r.id == id) {
                            rec.outcome = Some(Outcome {
                                feedback: UserFeedback::Accepted,
                                time_to_engage_ms: None,
                                user_referenced_action: false,
                                manual_followup: true,
                                recorded_at: chrono::Utc::now().to_rfc3339(),
                            });
                        }
                        self.open_records.remove(&id);
                    }
                }
            }
        }
    }

    pub fn records(&self) -> &[DecisionRecord] {
        &self.records
    }

    pub fn open_record_count(&self) -> usize {
        self.open_records.len()
    }

    pub fn load_all(&self) -> Vec<DecisionRecord> {
        load_records(&self.file_path)
    }

    pub fn consolidate(&mut self) {
        let full_records = load_records(&self.file_path);
        let sampled = reservoir_sample_with_retention(&full_records, MAX_RECORDS);
        let new_tail = if sampled.len() > IN_MEMORY_TAIL {
            sampled[sampled.len() - IN_MEMORY_TAIL..].to_vec()
        } else {
            sampled.clone()
        };
        self.records = new_tail;

        let tmp_path = self.file_path.with_extension("jsonl.tmp");
        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&tmp_path)
        {
            for rec in &sampled {
                if let Ok(line) = serde_json::to_string(rec) {
                    let _ = writeln!(file, "{}", line);
                }
            }
            let _ = file.flush();
            // fsync before rename for crash safety (M2)
            let _ = file.sync_all();
        }
        let _ = std::fs::rename(&tmp_path, &self.file_path);
    }
}

fn load_records(path: &PathBuf) -> Vec<DecisionRecord> {
    let content = match std::fs::read_to_string(path) {
        Ok(c) => c,
        Err(_) => return Vec::new(),
    };
    content
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            serde_json::from_str::<DecisionRecord>(trimmed).ok()
        })
        .collect()
}

pub fn reservoir_sample_with_retention(
    records: &[DecisionRecord],
    max_cap: usize,
) -> Vec<DecisionRecord> {
    if records.len() <= max_cap {
        return records.to_vec();
    }

    let now = chrono::Utc::now();
    let min_age = chrono::Duration::hours((MIN_AGE_DAYS * 24.0) as i64);

    let mut keep: Vec<DecisionRecord> = Vec::new();
    let mut candidates: Vec<DecisionRecord> = Vec::new();

    for r in records {
        let is_young = chrono::DateTime::parse_from_rfc3339(&r.timestamp)
            .map(|t| now.signed_duration_since(t.with_timezone(&now.timezone())) < min_age)
            .unwrap_or(false);

        if is_young {
            keep.push(r.clone());
        } else {
            let is_critical = r
                .outcome
                .as_ref()
                .map(|o| matches!(o.feedback, UserFeedback::Rejected) || o.manual_followup)
                .unwrap_or(false);
            if is_critical {
                keep.push(r.clone());
            } else {
                candidates.push(r.clone());
            }
        }
    }

    if keep.len() < max_cap {
        let remaining = max_cap - keep.len();
        if remaining < candidates.len() {
            shuffle_vec(&mut candidates);
            keep.extend(candidates.into_iter().take(remaining));
        } else {
            keep.extend(candidates);
        }
    } else if keep.len() > max_cap {
        keep.truncate(max_cap);
    }

    keep.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));
    keep
}

fn shuffle_vec<T>(v: &mut [T]) {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    "ashley_shuffle".hash(&mut hasher);
    let mut seed = hasher.finish();
    for i in (1..v.len()).rev() {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let j = (seed >> 33) as usize % (i + 1);
        v.swap(i, j);
    }
}

fn jaccard_similarity(a: &str, b: &str) -> f32 {
    let tokens_a: std::collections::HashSet<&str> =
        a.split_whitespace().collect();
    let tokens_b: std::collections::HashSet<&str> =
        b.split_whitespace().collect();
    let intersection = tokens_a.intersection(&tokens_b).count();
    let union = tokens_a.union(&tokens_b).count();
    if union == 0 {
        0.0
    } else {
        intersection as f32 / union as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn make_record(id: &str, executed: bool, action_type: &str) -> DecisionRecord {
        DecisionRecord {
            id: id.to_string(),
            timestamp: chrono::Utc::now().to_rfc3339(),
            session_id: "test-session".to_string(),
            features: vec![0.1, 0.2],
            action_type: action_type.to_string(),
            action_target: format!("{} some_path.txt", action_type),
            action_class: ActionClass::ReadOnly,
            model_score: 0.5,
            model_variance: 0.1,
            assigned_tier: AutonomyTier::T2_Notify,
            policy_ceiling: AutonomyTier::T1_Silent,
            executed,
            outcome: None,
        }
    }

    #[test]
    fn test_round_trip_serialize() {
        let dir = tempdir().unwrap();
        let mut log = DecisionLog::new(dir.path().to_str().unwrap());
        let rec = make_record("test-1", true, "search");
        log.append(rec);

        let log2 = DecisionLog::new(dir.path().to_str().unwrap());
        assert_eq!(log2.records().len(), 1);
        assert_eq!(log2.records()[0].id, "test-1");
    }

    #[test]
    fn test_crash_safety_partial_last_line() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("decisions.jsonl");
        let rec = make_record("test-1", true, "search");
        let json = serde_json::to_string(&rec).unwrap();

        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        use std::io::Write;
        writeln!(file, "{}", json).unwrap();
        write!(file, "{{\"truncated\": ").unwrap();
        file.flush().unwrap();

        let log = DecisionLog::new(dir.path().to_str().unwrap());
        assert_eq!(log.records().len(), 1);
        assert_eq!(log.records()[0].id, "test-1");
    }

    #[test]
    fn test_suppressed_record_manual_followup() {
        let dir = tempdir().unwrap();
        let mut log = DecisionLog::new(dir.path().to_str().unwrap());

        let rec = make_record("sup-1", false, "delete_file");
        log.append(rec);

        assert_eq!(log.open_record_count(), 1);

        log.check_counterfactual("delete_file", "delete_file some_path.txt");

        let outcome = log.records().iter().find(|r| r.id == "sup-1")
            .and_then(|r| r.outcome.as_ref());
        assert!(outcome.is_some(), "outcome should be set");
        assert!(outcome.unwrap().manual_followup, "should be marked as manual followup");
    }

    #[test]
    fn test_window_expiry_closes_record() {
        let dir = tempdir().unwrap();
        let mut log = DecisionLog::new(dir.path().to_str().unwrap());

        let rec = make_record("exp-1", false, "delete_file");
        log.append(rec);

        let expired_key = "exp-1".to_string();
        let old_time = Instant::now() - Duration::from_secs(COUNTERFACTUAL_WINDOW_MINUTES * 60 + 1);
        log.open_records.insert(expired_key, old_time);

        log.check_counterfactual("delete_file", "whatever");

        let outcome = log.records().iter().find(|r| r.id == "exp-1")
            .and_then(|r| r.outcome.as_ref());
        assert!(outcome.is_some(), "expired record should get weak-positive outcome");
        assert_eq!(outcome.unwrap().manual_followup, false);
    }

    #[test]
    fn test_reservoir_keeps_all_rejected() {
        let mut records = Vec::new();
        for i in 0..20 {
            let mut rec = make_record(&format!("rec-{}", i), true, "search");
            if i < 3 {
                rec.outcome = Some(Outcome {
                    feedback: UserFeedback::Rejected,
                    time_to_engage_ms: None,
                    user_referenced_action: false,
                    manual_followup: false,
                    recorded_at: chrono::Utc::now().to_rfc3339(),
                });
            }
            records.push(rec);
        }

        let sampled = reservoir_sample_with_retention(&records, 10);
        let rejected_count = sampled
            .iter()
            .filter(|r| {
                r.outcome
                    .as_ref()
                    .map(|o| matches!(o.feedback, UserFeedback::Rejected))
                    .unwrap_or(false)
            })
            .count();
        assert_eq!(rejected_count, 3, "all 3 rejected records should be kept");
    }
}
