use super::perceptron::AutonomyTier;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ActionClass {
    ReadOnly,
    Reversible,
    Communicative,
    Destructive,
    Financial,
    SelfModifying,
}

impl ActionClass {
    pub const NUM_CLASSES: usize = 6;

    pub fn class_index(self) -> usize {
        match self {
            ActionClass::ReadOnly => 0,
            ActionClass::Reversible => 1,
            ActionClass::Communicative => 2,
            ActionClass::Destructive => 3,
            ActionClass::Financial => 4,
            ActionClass::SelfModifying => 5,
        }
    }
}

pub struct ActionPolicy {
    pub tier_ceiling: AutonomyTier,
    pub trust_unlockable: bool,
}

impl ActionPolicy {
    const fn new(ceiling: AutonomyTier, unlockable: bool) -> Self {
        Self {
            tier_ceiling: ceiling,
            trust_unlockable: unlockable,
        }
    }
}

const DEFAULT_POLICY: ActionPolicy = ActionPolicy::new(AutonomyTier::T3_Verify, false);

pub fn policy_for(class: ActionClass) -> &'static ActionPolicy {
    match class {
        ActionClass::ReadOnly => &READONLY_POLICY,
        ActionClass::Reversible => &REVERSIBLE_POLICY,
        ActionClass::Communicative => &COMMUNICATIVE_POLICY,
        ActionClass::Destructive => &DESTRUCTIVE_POLICY,
        ActionClass::Financial => &FINANCIAL_POLICY,
        ActionClass::SelfModifying => &SELF_MODIFYING_POLICY,
    }
}

const READONLY_POLICY: ActionPolicy = ActionPolicy::new(AutonomyTier::T1_Silent, false);
const REVERSIBLE_POLICY: ActionPolicy =
    ActionPolicy::new(AutonomyTier::T2_Notify, true);
const COMMUNICATIVE_POLICY: ActionPolicy =
    ActionPolicy::new(AutonomyTier::T3_Verify, true);
const DESTRUCTIVE_POLICY: ActionPolicy =
    ActionPolicy::new(AutonomyTier::T3_Verify, false);
const FINANCIAL_POLICY: ActionPolicy =
    ActionPolicy::new(AutonomyTier::T3_Verify, false);
const SELF_MODIFYING_POLICY: ActionPolicy =
    ActionPolicy::new(AutonomyTier::T3_Verify, false);

pub fn classify_action(action_type: &str) -> ActionClass {
    match action_type {
        "search" | "summarize" | "read_file" | "check_status" | "recall"
        | "list_goals" | "get_agenda" | "get_core_profile" | "get_core_telemetry"
        | "fetch_recent_turns" | "get_personality_profile" | "list_contacts"
        | "list_plans" | "list_plan_cases" | "list_proposed_tools"
        | "get_tool_usage" | "list_tool_usage" | "get_user_presence"
        | "get_value_drift" | "get_cognitive_profile" | "recall_full"
        | "recall_by_date" | "browse_history" | "recall_scoped"
        | "find_file" | "get_file_outline" | "list_edits" | "index_filesystem" => {
            ActionClass::ReadOnly
        }

        "write_file" | "create_commitment" | "append_turn" | "upsert_fact"
        | "create_plan" | "update_plan_step" | "complete_plan" | "reset_plan"
        | "reset_plan_step" | "skip_plan_step" | "patch_plan_step_input"
        | "upsert_contact" | "store_plan_case" | "update_plan_case_outcome"
        | "update_goal_progress" | "create_reminder" | "create_goal"
        | "observe_personality" | "revert_edit" | "update_commitment"
        | "record_tool_usage" | "observe_cognitive" | "prune_memory" => {
            ActionClass::Reversible
        }

        "notify" | "proactive_suggestion" | "idle_nudge" | "email"
        | "message" | "post" | "send" | "run_shortcut" => ActionClass::Communicative,

        "delete_fact" | "delete_file" | "delete_commitment" | "kill_process"
        | "reject_tool" | "mouse_action" | "window_control" | "capture_screen"
        | "start_screen_watch" | "stop_screen_watch" | "scan_photos" => {
            ActionClass::Destructive
        }

        _ => ActionClass::Destructive,
    }
}

pub fn apply_policy_ceiling(
    model_tier: AutonomyTier,
    action_class: ActionClass,
) -> AutonomyTier {
    let policy = policy_for(action_class);
    let ceiling = policy.tier_ceiling;
    model_tier.min(ceiling)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TrustUnlockState {
    class_stats: HashMap<ActionClass, ClassStats>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct ClassStats {
    total_outcomes: u64,
    accepted_count: u64,
    recent_outcomes: Vec<bool>,
    unlocked: bool,
}

impl Default for TrustUnlockState {
    fn default() -> Self {
        Self {
            class_stats: HashMap::new(),
        }
    }
}

impl TrustUnlockState {
    pub fn record_outcome(&mut self, class: ActionClass, accepted: bool) {
        let stats = self
            .class_stats
            .entry(class)
            .or_insert(ClassStats {
                total_outcomes: 0,
                accepted_count: 0,
                recent_outcomes: Vec::new(),
                unlocked: false,
            });
        stats.total_outcomes += 1;
        if accepted {
            stats.accepted_count += 1;
        }
        stats.recent_outcomes.push(accepted);
        // Keep a window of 25 for rate calculation; also need ≥10 for the
        // zero-recent-rejections rule (M9).
        if stats.recent_outcomes.len() > 25 {
            stats.recent_outcomes.remove(0);
        }
        if !accepted {
            stats.unlocked = false;
        }
        let window_size = stats.recent_outcomes.len();
        if window_size >= 10 {
            let window_accepted = stats.recent_outcomes.iter().filter(|&&x| x).count();
            let acceptance_rate = window_accepted as f64 / window_size as f64;
            let no_recent_rejections = stats
                .recent_outcomes
                .iter()
                .rev()
                .take(10)
                .all(|&x| x);
            if acceptance_rate >= 0.95 && no_recent_rejections {
                stats.unlocked = true;
            }
        }
    }

    pub fn effective_ceiling(
        &self,
        policy: &ActionPolicy,
        class: ActionClass,
    ) -> AutonomyTier {
        if !policy.trust_unlockable {
            return policy.tier_ceiling;
        }
        if let Some(stats) = self.class_stats.get(&class) {
            if stats.unlocked {
                return policy.tier_ceiling.step_up();
            }
        }
        policy.tier_ceiling
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_default_class_is_destructive() {
        assert_eq!(classify_action("unknown_tool"), ActionClass::Destructive);
    }

    #[test]
    fn test_readonly_classification() {
        assert_eq!(classify_action("search"), ActionClass::ReadOnly);
        assert_eq!(classify_action("read_file"), ActionClass::ReadOnly);
    }

    #[test]
    fn test_destructive_classification() {
        assert_eq!(classify_action("delete_fact"), ActionClass::Destructive);
        assert_eq!(classify_action("kill_process"), ActionClass::Destructive);
    }

    #[test]
    fn test_policy_ceiling_enforced() {
        assert_eq!(
            apply_policy_ceiling(AutonomyTier::T1_Silent, ActionClass::Destructive),
            AutonomyTier::T3_Verify
        );
        assert_eq!(
            apply_policy_ceiling(AutonomyTier::T1_Silent, ActionClass::ReadOnly),
            AutonomyTier::T1_Silent
        );
    }

    #[test]
    fn test_trust_unlock_reversible() {
        let mut state = TrustUnlockState::default();
        let policy = policy_for(ActionClass::Reversible);

        let ceiling_before = state.effective_ceiling(policy, ActionClass::Reversible);
        assert_eq!(ceiling_before, AutonomyTier::T2_Notify);

        for _ in 0..25 {
            state.record_outcome(ActionClass::Reversible, true);
        }

        let ceiling_after = state.effective_ceiling(policy, ActionClass::Reversible);
        assert_eq!(ceiling_after, AutonomyTier::T1_Silent);
    }

    #[test]
    fn test_trust_unlock_resets_on_rejection() {
        let mut state = TrustUnlockState::default();
        let policy = policy_for(ActionClass::Reversible);

        for _ in 0..25 {
            state.record_outcome(ActionClass::Reversible, true);
        }

        let ceiling_before = state.effective_ceiling(policy, ActionClass::Reversible);
        assert_eq!(ceiling_before, AutonomyTier::T1_Silent);

        state.record_outcome(ActionClass::Reversible, false);

        let ceiling_after = state.effective_ceiling(policy, ActionClass::Reversible);
        assert_eq!(ceiling_after, AutonomyTier::T2_Notify);
    }

    #[test]
    fn test_destructive_never_unlocks() {
        let mut state = TrustUnlockState::default();
        let policy = policy_for(ActionClass::Destructive);

        for _ in 0..25 {
            state.record_outcome(ActionClass::Destructive, true);
        }

        let ceiling = state.effective_ceiling(policy, ActionClass::Destructive);
        assert_eq!(ceiling, AutonomyTier::T3_Verify);
    }

    #[test]
    fn test_communicative_never_reaches_t1() {
        let policy = policy_for(ActionClass::Communicative);
        assert_eq!(policy.tier_ceiling, AutonomyTier::T3_Verify);
        assert!(policy.trust_unlockable);

        let mut state = TrustUnlockState::default();
        for _ in 0..25 {
            state.record_outcome(ActionClass::Communicative, true);
        }

        let ceiling = state.effective_ceiling(policy, ActionClass::Communicative);
        assert_eq!(ceiling, AutonomyTier::T2_Notify);
    }
}
