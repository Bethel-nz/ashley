// ashley-core/src/ipc/protocol.rs
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct StepDef {
    pub step_id: String,
    pub tool: String,
    pub input_json: String,
    pub depends_on: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Recall {
        query: String,
        top_k: u8,
    },
    AppendTurn {
        session_id: String,
        user_msg: String,
        ashley_msg: String,
        tools_used: Vec<String>,
    },
    UpsertFact {
        key: String,
        value: serde_json::Value,
    },
    CreateCommitment {
        action: String,
        logic: String,
        deadline: Option<String>,
    },
    ListCommitments {
        status: String,
    },
    UpdateCommitment {
        id: String,
        status: String,
    },
    SearchChats {
        query: String,
        limit: u8,
    },
    Notify {
        title: String,
        body: String,
    },
    /// Deep Memvid search returning raw conversation turns.
    /// Used by the agent's long-context tool when standard recall isn't enough.
    RecallFull {
        query: String,
        top_k: u8,
    },
    /// Search Memvid frames within a UTC timestamp range.
    /// `start_iso` and `end_iso` are ISO 8601 (e.g. "2026-04-06T00:00:00Z").
    RecallByDate {
        query: String,
        start_iso: String,
        end_iso: String,
        top_k: u8,
    },
    /// Return frames from the time index in a UTC timestamp range, oldest-first.
    /// No semantic scoring — pure chronological scan.
    /// `since_iso` and `until_iso` are ISO 8601 (e.g. "2026-04-06T00:00:00Z").
    /// `limit` caps results (0 = 50).
    BrowseHistory {
        since_iso: String,
        until_iso: String,
        limit: u8,
    },
    /// Search memory restricted to a URI-prefix scope.
    /// `scope` is a URI prefix like "mv2://conversations/", "mv2://documents/",
    /// "mv2://summaries/", or a specific session "mv2://conversations/{session_id}".
    RecallScoped {
        query: String,
        scope: String,
        top_k: u8,
    },
    /// Scan safe filesystem zones and rebuild the shadow index.
    IndexFilesystem {
        force: bool,
    },
    /// Search the shadow index for files matching `query` in their name.
    FindFile {
        query: String,
        top_k: u8,
    },
    /// Read a file (must be inside a safe zone). Returns up to `max_lines` lines.
    ReadFile {
        path: String,
        max_lines: Option<u32>,
    },
    /// Search inside a file for a pattern with context lines.
    GrepFile {
        path: String,
        pattern: String,
        context_lines: u32,
        max_matches: u32,
        case_sensitive: bool,
    },
    /// Return structural outline of a code file (signatures only, no bodies).
    GetFileOutline {
        path: String,
    },
    /// Snapshot the current file, write `content`, record the edit.
    WriteFile {
        path: String,
        content: String,
        summary: Option<String>,
        session_id: Option<String>,
    },
    /// List recent file edits, newest first.
    ListEdits {
        limit: u8,
    },
    /// Restore a file to its pre-edit state using the stored backup.
    RevertEdit {
        edit_id: String,
    },
    /// Ingest a file on disk (PDF, text, etc.) into Memvid as searchable memory.
    IngestDocument {
        path: String,
        title: Option<String>,
    },
    /// Capture the primary screen, embed with CLIP, store in Memvid.
    /// If `describe` is true, also calls the vision LLM and returns a text description.
    CaptureScreen {
        describe: bool,
    },
    /// Start the background screen watcher (CLIP-embed only, no LLM calls).
    StartScreenWatch {
        interval_secs: u32,
    },
    /// Stop the background screen watcher.
    StopScreenWatch,
    /// Scan a directory for photos, embed with CLIP, and store in Memvid.
    ScanPhotos {
        dir_path: String,
    },
    /// AppleScript-based window control (macOS only).
    WindowControl {
        app_name: String,
        action: String, // "focus" | "minimize" | "maximize" | "move"
        x: Option<i32>,
        y: Option<i32>,
    },
    /// Move the mouse cursor and optionally click.
    MouseAction {
        action: String, // "move" | "click"
        x: Option<i32>,
        y: Option<i32>,
        coordinate: String, // "abs" | "rel"
        button: String,     // "left" | "right" | "none"
    },
    /// Delete a fact from persistent memory by key.
    DeleteFact {
        key: String,
    },
    /// Returns the name of the currently focused application.
    GetActiveApp,
    /// Schedule a reminder notification for a specific time.
    CreateReminder {
        title: String,
        body: Option<String>,
        remind_at: String, // ISO 8601, e.g. "2026-04-06T09:00:00Z"
    },
    /// Create an ongoing goal.
    CreateGoal {
        title: String,
    },
    /// Update a goal's progress note and/or status.
    UpdateGoalProgress {
        id: String,
        status: String,
        progress_note: Option<String>,
    },
    /// List goals by status (empty string for all).
    ListGoals {
        status: String,
    },
    /// Retrieve the combined agenda (pending reminders, pending commitments, active goals).
    GetAgenda,
    /// Create a multi-step execution plan and persist all steps.
    CreatePlan {
        name: String,
        goal: String,
        trigger_kind: String,
        steps: Vec<StepDef>,
    },
    /// Load a plan with all its steps (via lookup join).
    GetPlan {
        id: String,
    },
    /// Mark a step as running/done/failed and write its result.
    UpdatePlanStep {
        plan_id: String,
        step_id: String,
        status: String,
        result_json: Option<String>,
    },
    /// Mark the overall plan as completed/failed/cancelled.
    CompletePlan {
        id: String,
        status: String,
    },
    /// List plans by status ("pending", "running", "completed", "failed", or "" for all).
    ListPlans {
        status: String,
    },
    /// Reset a plan's status to "running" so the executor can resume it.
    ResetPlan {
        id: String,
    },
    /// Reset a single step's status (used by resume to clear stuck "running" steps).
    ResetPlanStep {
        plan_id: String,
        step_id: String,
        /// Target status — typically "pending" to re-run, or "failed" to mark abandoned.
        status: String,
    },
    /// Mark a step as skipped — treated like done for dependency resolution.
    SkipPlanStep {
        plan_id: String,
        step_id: String,
    },
    /// Merge a JSON patch into a pending step's stored input_json.
    PatchPlanStepInput {
        plan_id: String,
        step_id: String,
        patch_json: String,
    },
    /// Store a successful plan DAG as a retrievable case for Case-Based Planning.
    StorePlanCase {
        goal: String,
        goal_embedding: Vec<f32>,
        steps_json: String,
        success_count: Option<i64>,
        fail_count: Option<i64>,
    },
    /// Retrieve the most similar past plan case by goal embedding cosine similarity.
    RetrievePlanCase {
        goal_embedding: Vec<f32>,
        /// Minimum cosine similarity threshold (default: 0.85).
        threshold: Option<f32>,
    },
    /// Increment success/fail counter on a stored plan case.
    UpdatePlanCaseOutcome {
        case_sid: String,
        success: bool,
    },
    /// List all stored plan cases (for debugging / introspection).
    ListPlanCases,
    /// Fetch the last N turns (oldest-first). Used at startup for warm greeting.
    FetchRecentTurns {
        n: u8,
    },
    /// Fetch all stored facts — injected as the guaranteed identity block every turn.
    /// Unlike `Recall`, this is key-based (not semantic) so identity facts are never
    /// query-gated out of context.
    GetCoreProfile,
    /// Return the current core telemetry snapshot. Live updates are produced by
    /// the core telemetry subsystem and may be visualized by any IPC client.
    GetCoreTelemetry,
    Query {
        aql: String,
    },
    /// Record a behavioral observation about the user's communication style.
    /// Accumulates over time — does not overwrite; confidence determines which
    /// observation surfaces in the profile block.
    ObservePersonality {
        trait_name: String,  // e.g. "humor_style"
        observation: String, // free-text behavioural note
        confidence: String,  // "low" | "medium" | "high"
    },
    /// Return the best observation per personality trait for prompt injection.
    GetPersonalityProfile,
    /// Create or update a contact. `name` is auto-normalised to snake_case.
    UpsertContact {
        name: String,
        display_name: String,
        phone: Option<String>,
        email: Option<String>,
        aliases: Vec<String>,
    },
    /// Find a contact by name key, display name, or alias. Case-insensitive.
    LookupContact {
        query: String,
    },
    /// Return all stored contacts.
    ListContacts,
    /// Run an Apple Shortcut by name with an optional input string.
    RunShortcut {
        name: String,
        input: Option<String>,
    },
    /// Calculate Expected Utility for a proposed agent action.
    /// Used by the idle engine and action dispatcher to gate expensive operations.
    /// v2: added action_class for Phase 1 safety ceiling enforcement.
    /// v3: added action_target for decision log counterfactual matching.
    CalculateExpectedUtility {
        action_type: String,
        action_base_utility: f32,
        action_class: Option<String>,
        action_target: Option<String>,
    },
    /// Record user feedback after a proactive idle action.
    /// The bandit learner uses this to update perceptron weights over time.
    /// v2: added record_id for decision log outcome recording.
    RecordFeedback {
        action_type: String,
        user_response: String,
        response_latency_ms: u64,
        interruption_cost: f32,
        record_id: Option<String>,
    },
    /// Propose a new tool definition for Ashley to learn.
    /// Stores the spec in Aurora as a proposed tool (dry_run mode).
    /// The user must approve before it becomes live.
    ProposeTool {
        name: String,
        description: String,
        input_schema: serde_json::Value,
        implementation_plan: String,
    },
    /// List all proposed tools (both dry_run and live).
    /// Used by the agent on startup to dynamically register dry_run tools.
    ListProposedTools {
        status: Option<String>, // "dry_run", "live", or None for all
    },
    /// Approve a proposed tool, flipping it from dry_run to live.
    /// Requires human confirmation (HITL).
    ApproveTool {
        name: String,
    },
    /// Reject a proposed tool, hiding it from future dynamic registration.
    RejectTool {
        name: String,
    },
    /// Detect user presence: seconds since last input, screen lock status.
    /// Used by the idle engine to avoid false-negative bandit feedback when
    /// the user is simply away from their computer.
    GetUserPresence,

    /// Record a tool execution in the dedicated tool_usage collection.
    /// Separated from facts to keep identity context lean.
    RecordToolUsage {
        tool: String,
        intent: String,
        success: bool,
        error_message: Option<String>,
    },

    /// Get usage stats for a specific tool.
    GetToolUsage {
        tool: String,
    },

    /// List all tool usage records.
    ListToolUsage,

    /// Record a cognitive observation about the user's decision-making style.
    /// Updates CODA beliefs and epistemic trust parameters.
    ObserveCognitive {
        observation_type: String,
        /// Numeric value for the observation (e.g. 1.0 for positive, -1.0 for negative).
        value: f64,
    },

    /// Retrieve the current cognitive parameter profile.
    GetCognitiveProfile,

    /// Prune memory frames matching a query, optionally restricted to before a timestamp.
    /// Used for user-driven forgetting ("forget that conversation").
    PruneMemory {
        query: String,
        /// ISO 8601 timestamp — only prune frames older than this.
        before_iso: Option<String>,
    },

    /// Get all currently flagged value drifts awaiting user confirmation.
    GetValueDrift,

    /// Confirm a flagged value drift, allowing the system to update its beliefs.
    ConfirmDrift {
        preference_key: String,
    },

    /// Dismiss a flagged value drift as noise / temporary.
    DismissDrift {
        preference_key: String,
    },

    // ── Theory of Mind (ToM) IPC endpoints ──

    /// Upsert an epistemic state proposition (belief tracking).
    UpdateEpistemicState {
        proposition_hash: String,
        description: String,
        agent_knows: bool,
        user_knows: bool,
        user_certainty: f32,
    },

    /// Get the epistemic delta for a given action description
    /// (propositions where user_knows == false but agent_knows == true).
    GetEpistemicDelta {
        action_description: String,
    },

    /// Record a trajectory pair (abandoned vs. successful) for IRL learning.
    RecordTrajectory {
        action_type: String,
        abandoned_steps: Vec<String>,
        successful_steps: Vec<String>,
        context_description: String,
    },

    /// Get the user's current utility weight vector.
    GetUtilityWeights,

    /// Set utility weights from stereotype or learned values.
    SetUtilityWeights {
        w_speed: f32,
        w_thoroughness: f32,
        w_risk_aversion: f32,
        w_innovation: f32,
        competence_estimate: f32,
    },

    /// Get second-order ToM state (user's model of Ashley).
    GetSecondOrderState,

    /// Update a capability belief in the second-order model.
    UpdateSecondOrderCapability {
        capability: String,
        user_believes_capable: bool,
        confidence: f32,
    },

    // ── active_intentions (BDI Intentions) IPC endpoints ──

    /// Create a new active intention mapping a current task to its desire.
    CreateIntention {
        id: String,
        description: String,
        desire: String,
        status: String,
    },

    /// List intentions, optionally filtered by status.
    ListIntentions {
        status: Option<String>,
    },

    /// Update an intention's status (active, completed, abandoned, paused).
    UpdateIntentionStatus {
        id: String,
        status: String,
    },

    /// Delete an intention.
    DeleteIntention {
        id: String,
    },
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Response {
    pub ok: bool,
    pub data: Option<serde_json::Value>,
    pub error: Option<String>,
}

/// Unsolicited push frame sent from Rust → TypeScript without a corresponding request.
/// Distinguished from `Response` by the `push: true` field.
/// The TypeScript bridge routes frames with `push == true` to registered push handlers
/// instead of the FIFO response queue.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct PushEvent {
    /// Always true — discriminator so TypeScript can tell this apart from a Response.
    pub push: bool,
    /// Event type (e.g. "research_ready", "wiki_compiled").
    pub op: String,
    pub data: serde_json::Value,
}

impl Response {
    pub fn ok(data: serde_json::Value) -> Self {
        Self {
            ok: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn err(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            data: None,
            error: Some(msg.into()),
        }
    }

    pub fn json(data: impl Serialize) -> Self {
        match serde_json::to_value(data) {
            Ok(value) => Self::ok(value),
            Err(e) => Self::err(format!("response serialization failed: {e}")),
        }
    }
}

/// Encodes a payload with a 4-byte big-endian length prefix.
pub fn encode_frame(payload: &[u8]) -> Vec<u8> {
    let len = (payload.len() as u32).to_be_bytes();
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&len);
    frame.extend_from_slice(payload);
    frame
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_recall_request_roundtrip() {
        let req = Request::Recall {
            query: "past tasks".into(),
            top_k: 8,
        };
        let bytes = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::Recall { query, top_k } => {
                assert_eq!(query, "past tasks");
                assert_eq!(top_k, 8);
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn test_recall_by_date_roundtrip() {
        let req = Request::RecallByDate {
            query: "project discussion".into(),
            start_iso: "2026-04-01T00:00:00Z".into(),
            end_iso: "2026-04-07T23:59:59Z".into(),
            top_k: 5,
        };
        let bytes = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::RecallByDate {
                query,
                start_iso,
                end_iso,
                top_k,
            } => {
                assert_eq!(query, "project discussion");
                assert_eq!(start_iso, "2026-04-01T00:00:00Z");
                assert_eq!(end_iso, "2026-04-07T23:59:59Z");
                assert_eq!(top_k, 5);
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn test_recall_scoped_roundtrip() {
        let req = Request::RecallScoped {
            query: "JWT tokens".into(),
            scope: "mv2://documents/".into(),
            top_k: 5,
        };
        let bytes = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::RecallScoped {
                query,
                scope,
                top_k,
            } => {
                assert_eq!(query, "JWT tokens");
                assert_eq!(scope, "mv2://documents/");
                assert_eq!(top_k, 5);
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn test_response_roundtrip() {
        let resp = Response {
            ok: true,
            data: Some(serde_json::json!({ "episodes": [] })),
            error: None,
        };
        let bytes = rmp_serde::to_vec_named(&resp).unwrap();
        let decoded: Response = rmp_serde::from_slice(&bytes).unwrap();
        assert!(decoded.ok);
    }

    #[test]
    fn test_response_json_serialization_error_becomes_error_response() {
        use serde::ser::{Serialize, Serializer};

        struct FailingPayload;

        impl Serialize for FailingPayload {
            fn serialize<S>(&self, _serializer: S) -> Result<S::Ok, S::Error>
            where
                S: Serializer,
            {
                Err(serde::ser::Error::custom("intentional failure"))
            }
        }

        let resp = Response::json(FailingPayload);

        assert!(!resp.ok);
        assert!(resp.data.is_none());
        assert!(resp
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("response serialization failed"));
    }

    #[test]
    fn test_frame_encode_decode() {
        let payload = b"hello world";
        let frame = encode_frame(payload);
        assert_eq!(&frame[..4], &(payload.len() as u32).to_be_bytes());
        assert_eq!(&frame[4..], payload);
    }

    #[test]
    fn test_notify_request_roundtrip() {
        let req = Request::Notify {
            title: "Ashley".into(),
            body: "Time to drink water".into(),
        };
        let bytes = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::Notify { title, body } => {
                assert_eq!(title, "Ashley");
                assert_eq!(body, "Time to drink water");
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn test_capture_screen_request_roundtrip() {
        let req = Request::CaptureScreen { describe: true };
        let bytes = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::CaptureScreen { describe } => assert!(describe),
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn test_mouse_action_roundtrip() {
        let req = Request::MouseAction {
            action: "move".into(),
            x: Some(100),
            y: Some(200),
            coordinate: "abs".into(),
            button: "none".into(),
        };
        let bytes = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::MouseAction { x, y, .. } => {
                assert_eq!(x, Some(100));
                assert_eq!(y, Some(200));
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn test_create_plan_roundtrip() {
        let req = Request::CreatePlan {
            name: "morning".into(),
            goal: "Start the day".into(),
            trigger_kind: "user_request".into(),
            steps: vec![StepDef {
                step_id: "s1".into(),
                tool: "get_date_time".into(),
                input_json: "{}".into(),
                depends_on: vec![],
            }],
        };
        let bytes = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::CreatePlan { name, steps, .. } => {
                assert_eq!(name, "morning");
                assert_eq!(steps.len(), 1);
                assert_eq!(steps[0].step_id, "s1");
            }
            _ => panic!("wrong variant"),
        }
    }
}
