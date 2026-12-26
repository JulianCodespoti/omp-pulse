//! Canonical session owner, turn, approval and activity state with revisioned projections.
//! Source bindings fence retired events before lifecycle effects; snapshot reads
//! do not consume event sequence numbers or infer completion from disconnects.
use crate::sessions::jsonl::PendingToolApproval;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SourceKind {
    Child,
    Desktop,
}

impl SourceKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Child => "child",
            // Phone wire value kept as `"bridge"` so existing client checks do not break.
            Self::Desktop => "bridge",
        }
    }
}

/// Daemon-observed source identity. `source_id` identifies one transport
/// instance; `binding_epoch` identifies its session binding. Neither field
/// establishes upstream event order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceIdentity {
    pub kind: SourceKind,
    pub source_id: u64,
    pub binding_epoch: u64,
    pub pid: Option<i32>,
    pub process_start: Option<u64>,
}

impl SourceIdentity {
    fn same_owner(&self, other: &Self) -> bool {
        self.pid.is_some()
            && self.pid == other.pid
            && self.process_start.is_some()
            && self.process_start == other.process_start
    }

    pub(crate) fn wire_owner(&self) -> Owner {
        Owner {
            kind: self.kind.as_str().to_owned(),
            pid: self.pid,
            process_start: self.process_start,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SourceStamp {
    pub identity: SourceIdentity,
    /// Sequence assigned when the daemon adapter receives/emits the event.
    /// This fences queued work within that adapter; it is not an upstream
    /// sequence and cannot repair reordering that occurred before receipt.
    pub sequence: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Owner {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_start: Option<u64>,
}
impl Owner {
    pub(crate) fn matches_source(&self, source: &SourceIdentity) -> bool {
        if matches!(self.kind.as_str(), "unknown" | "none") {
            return true;
        }
        self.pid.is_some()
            && self.pid == source.pid
            && self.process_start.is_some()
            && self.process_start == source.process_start
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Turn {
    Running,
    Idle,
    Unknown,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Confidence {
    Confirmed,
    Inferred,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Connection {
    Connected,
    Reconnecting,
    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub read: bool,
    pub stream: bool,
    pub control: bool,
    pub send: bool,
    pub stop: bool,
    pub answer: bool,
    pub settings: bool,
    pub bash: bool,
    /// The owner can hold a mid-turn prompt as a follow-up instead of
    /// steering it.
    pub queue: bool,
    /// The owner can abort the running turn and prompt in one step. Only
    /// a daemon-hosted child has `abort_and_prompt`.
    pub interrupt: bool,
}

impl Default for Capabilities {
    fn default() -> Self {
        Self {
            read: true,
            stream: false,
            control: false,
            send: false,
            stop: false,
            answer: false,
            settings: false,
            bash: false,
            queue: false,
            interrupt: false,
        }
    }
}

impl Capabilities {
    /// What a person can do with a chat that nobody runs: write to it and change its
    /// settings, as the daemon starts an agent for either. There is nothing to stop,
    /// answer or join. Confirmed as unable to send, Director's chat refused every word
    /// after its agent had been idle for a quarter of an hour: the listing corrects
    /// that for the chats it has, and Director's is not one of them.
    fn unowned() -> Self {
        Self {
            send: true,
            settings: true,
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    pub daemon_instance_id: String,
    pub revision: u64,
    pub owner: Owner,
    pub binding_epoch: u64,
    pub turn: Turn,
    pub confidence: Confidence,
    pub connection: Connection,
    pub observed_at: u64,
    pub activity: Option<Value>,
    pub pending_input: Option<Value>,
    /// A tool approval recorded in the transcript, not a dialog to answer over Pulse.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_approval: Option<PendingToolApproval>,
    /// omp reported work that outlives the turn (`prompt_result` with
    /// `sessionSettled: false`: a background job or subagent that can still
    /// wake the session) and has not yet sent `session_settled`. The phone
    /// shows a quiet "Background job running" line from this. Omitted when
    /// false so idle records stay byte-identical to before.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub background_work: bool,
    /// Live subagents belong to the owner binding, not the current parent turn.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub active_agents: u32,
    pub capabilities: Capabilities,
}

impl SessionState {
    /// Compatibility projection for the former per-session activity `now` object.
    pub fn legacy_now(&self) -> Value {
        if self.turn != Turn::Running {
            return Value::Null;
        }
        let Some(activity) = self.activity.as_ref() else {
            return Value::Null;
        };
        let at = activity
            .get("observedAt")
            .and_then(Value::as_u64)
            .unwrap_or(self.observed_at);
        let mut now = json!({
            "state": activity.get("kind").and_then(Value::as_str).unwrap_or("thinking"),
            "since": activity.get("since").and_then(Value::as_u64).unwrap_or(at),
            "turnStartedAt": activity.get("turnStartedAt").and_then(Value::as_u64).unwrap_or(at),
            "tools": activity.get("tools").and_then(Value::as_u64).unwrap_or(0),
            "title": activity.get("title").and_then(Value::as_str).unwrap_or(""),
        });
        for key in ["tool", "label", "step", "todo"] {
            if let Some(value) = activity.get(key) {
                now[key] = value.clone();
            }
        }
        now
    }
}

fn is_zero(count: &u32) -> bool {
    *count == 0
}

#[derive(Debug, Clone)]
pub struct Seed {
    pub owner: Owner,
    pub turn: Turn,
    pub confidence: Confidence,
    pub connection: Connection,
    pub activity: Option<Value>,
    pub active_agents: u32,
    pub capabilities: Capabilities,
    pub source: Option<SourceIdentity>,
    pub sequence: u64,
}

#[derive(Debug, Clone)]
struct Record {
    state: SessionState,
    source: Option<SourceIdentity>,
    source_active: bool,
    sequence: u64,
    // Snapshot reads may see a sequence before its queued event is routed.
    event_sequence: u64,
    retired_sources: HashSet<SourceKey>,
    approval: ApprovalFence,
}

#[derive(Debug, Clone, Default)]
struct ApprovalFence {
    last_read: Option<Instant>,
    ended_at: Option<u64>,
    resolved: Option<PendingToolApproval>,
}

impl ApprovalFence {
    fn allows(&self, pending: &PendingToolApproval) -> bool {
        self.ended_at
            .is_none_or(|end| pending.requested_at_ms > end)
            && self.resolved.as_ref() != Some(pending)
    }

    fn end(&mut self, state: &mut SessionState) {
        self.ended_at = Some(state.observed_at);
        self.resolved = None;
        state.pending_approval = None;
    }

    fn observe_result(&mut self, state: &mut SessionState, event: &Value) {
        let call = match event.get("type").and_then(Value::as_str) {
            Some("tool_execution_end") => event.get("toolCallId"),
            Some("message_end")
                if event.pointer("/message/role").and_then(Value::as_str) == Some("toolResult") =>
            {
                event.pointer("/message/toolCallId")
            }
            _ => None,
        }
        .and_then(Value::as_str);
        if let Some(call) = call
            && state.pending_approval.as_ref().is_some_and(|approval| {
                approval.tool_call_id == call
                    || approval.parent_tool_call_id.as_deref() == Some(call)
            })
        {
            self.resolved = state.pending_approval.take();
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct SourceKey {
    kind: SourceKind,
    source_id: u64,
    binding_epoch: u64,
}

impl From<&SourceIdentity> for SourceKey {
    fn from(source: &SourceIdentity) -> Self {
        Self {
            kind: source.kind,
            source_id: source.source_id,
            binding_epoch: source.binding_epoch,
        }
    }
}
/// A session's record on its way to the next daemon.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarriedState {
    state: SessionState,
    source: SourceIdentity,
    sequence: u64,
}

/// In-memory per-daemon authority. Lock scope is limited to map/reducer work;
/// adapters do file, process, and network operations before calling it.
pub struct SessionStateRegistry {
    daemon_instance_id: String,
    sessions: Mutex<HashMap<String, Record>>,
}

impl Default for SessionStateRegistry {
    fn default() -> Self {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or_default();
        Self {
            daemon_instance_id: format!("{}-{now:x}", std::process::id()),
            sessions: Mutex::new(HashMap::new()),
        }
    }
}

impl SessionStateRegistry {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Record>> {
        self.sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// How things stand in `sessions`, whose agents live on under the next daemon.
    pub fn carry(&self, sessions: &HashSet<String>) -> HashMap<String, CarriedState> {
        let records = self.lock();
        let carried = sessions.iter().filter_map(|session| {
            let record = records.get(session).filter(|record| record.source_active)?;
            let mut state = record.state.clone();
            // Read from the file again, and fenced there by what was read.
            state.pending_approval = None;
            let carried = CarriedState {
                state,
                source: record.source.clone()?,
                sequence: record.sequence.max(record.event_sequence),
            };
            Some((session.clone(), carried))
        });
        carried.collect()
    }

    /// Take over what the daemon before this one knew. Its agents go on, and
    /// say only once that a turn started or what they left running. Revisions
    /// compare within one daemon, so clients read these as new ones.
    pub fn take(&self, carried: HashMap<String, CarriedState>) {
        let records = carried.into_iter().map(|(session, carried)| {
            let mut state = carried.state;
            state
                .daemon_instance_id
                .clone_from(&self.daemon_instance_id);
            let record = Record {
                state,
                source: Some(carried.source),
                source_active: true,
                sequence: carried.sequence,
                event_sequence: carried.sequence,
                retired_sources: HashSet::new(),
                approval: ApprovalFence::default(),
            };
            (session, record)
        });
        self.lock().extend(records);
    }

    /// Project a single observation into the lifetime record. Repeated reads
    /// with unchanged evidence do not churn revisions or ETags.
    pub fn project(&self, session: &str, seed: Seed) -> SessionState {
        let mut sessions = self.lock();
        let Some(record) = sessions.get_mut(session) else {
            let source = seed.source.clone();
            let sequence = seed.sequence;
            let source_active = source.is_some();
            let state = self.initial(seed);
            sessions.insert(
                session.to_owned(),
                Record {
                    source,
                    source_active,
                    sequence,
                    event_sequence: 0,
                    retired_sources: HashSet::new(),
                    approval: ApprovalFence::default(),
                    state: state.clone(),
                },
            );
            return state;
        };

        if let Some(incoming) = seed.source.as_ref() {
            if record.retired_sources.contains(&SourceKey::from(incoming)) {
                return record.state.clone();
            }
            if record.source.as_ref() == Some(incoming) {
                if seed.sequence < record.sequence {
                    return record.state.clone();
                }
                record.sequence = seed.sequence;
                record.source_active = true;
                self.apply_seed(&mut record.state, seed, false);
            } else if Self::can_rebind(record, incoming) {
                if let Some(current) = record.source.replace(incoming.clone()) {
                    record.retired_sources.insert(SourceKey::from(&current));
                }
                record.source_active = true;
                record.sequence = seed.sequence;
                record.event_sequence = 0;
                record.state.binding_epoch = record.state.binding_epoch.saturating_add(1);
                self.apply_seed(&mut record.state, seed, true);
            } else {
                self.mark_ambiguous(&mut record.state);
            }
        } else if record.source.is_none() {
            self.apply_seed(&mut record.state, seed, false);
        } else if !record.source_active
            // A positive last roster survives the desktop's reconnect grace.
            // An older scan must not erase it before the link expires.
            && seed.owner.kind == "none"
            && record.state.active_agents == 0
            && seed.turn == Turn::Idle
            && seed.connection == Connection::Connected
        {
            // Retirement alone is not completion. A subsequent owner scan
            // must also find no writer before historical chats can stop
            // reconnecting to an exited process or a switched-away binding.
            // Keep the retired-source fence so delayed events stay rejected.
            record.source = None;
            record.sequence = 0;
            record.event_sequence = 0;
            record.state.binding_epoch = record.state.binding_epoch.saturating_add(1);
            self.apply_seed(&mut record.state, seed, true);
        }
        record.state.clone()
    }
    fn can_rebind(record: &Record, incoming: &SourceIdentity) -> bool {
        if record.source.as_ref() == Some(incoming) {
            return true;
        }
        if record.source.is_some()
            && (!record.source_active || record.state.connection != Connection::Connected)
        {
            return true;
        }
        if let Some(current) = record.source.as_ref() {
            if current.same_owner(incoming) {
                if incoming.kind == current.kind
                    && (incoming.source_id < current.source_id
                        || (incoming.source_id == current.source_id
                            && incoming.binding_epoch < current.binding_epoch))
                {
                    return false;
                }
                return true;
            }
            false
        } else {
            record.state.owner.matches_source(incoming)
        }
    }

    pub(crate) fn capabilities_for(source: &SourceIdentity) -> Capabilities {
        match source.kind {
            SourceKind::Child => Capabilities {
                read: true,
                stream: true,
                control: true,
                send: true,
                stop: true,
                answer: true,
                settings: true,
                bash: true,
                queue: true,
                interrupt: true,
            },
            SourceKind::Desktop => Capabilities {
                read: true,
                stream: true,
                control: true,
                send: true,
                stop: true,
                answer: true,
                settings: true,
                bash: true,
                queue: true,
                interrupt: true,
            },
        }
    }

    /// Accept a source event only for the current source binding and in
    /// adapter-receive order. `false` means no broadcast, activity mutation,
    /// receipt completion, or notification may be caused by this event.
    pub fn observe_event(&self, session: &str, stamp: &SourceStamp, event: &Value) -> bool {
        self.observe_frame(session, stamp, event).is_some()
    }

    /// Pin the event's accepted authority while the binding lock is held. A
    /// separate current() after admission could label a retired writer's last
    /// update with its successor's epoch. Rejected events have no snapshot.
    pub fn observe_frame(
        &self,
        session: &str,
        stamp: &SourceStamp,
        event: &Value,
    ) -> Option<SessionState> {
        let mut sessions = self.lock();
        let Some(record) = sessions.get_mut(session) else {
            let seed = Seed {
                owner: stamp.identity.wire_owner(),
                turn: Turn::Unknown,
                confidence: Confidence::Confirmed,
                connection: Connection::Connected,
                activity: None,
                active_agents: 0,
                capabilities: Self::capabilities_for(&stamp.identity),
                source: Some(stamp.identity.clone()),
                sequence: stamp.sequence,
            };
            let mut state = self.initial(seed);
            let mut approval = ApprovalFence::default();
            if reduce_state(&mut state, &stamp.identity, event) {
                approval.end(&mut state);
            }
            sessions.insert(
                session.to_owned(),
                Record {
                    source: Some(stamp.identity.clone()),
                    source_active: true,
                    sequence: stamp.sequence,
                    event_sequence: stamp.sequence,
                    retired_sources: HashSet::new(),
                    approval,
                    state: state.clone(),
                },
            );
            return Some(state);
        };

        if record
            .retired_sources
            .contains(&SourceKey::from(&stamp.identity))
        {
            return None;
        }
        if record.state.owner.kind == "ambiguous" && record.source_active {
            return None;
        }
        let previous = record.state.clone();
        if record.source.as_ref() == Some(&stamp.identity) {
            if !record.source_active
                || stamp.sequence < record.sequence
                || stamp.sequence <= record.event_sequence
            {
                return None;
            }
            record.sequence = stamp.sequence;
            record.event_sequence = stamp.sequence;
        } else if Self::can_rebind(record, &stamp.identity) {
            if let Some(current) = record.source.replace(stamp.identity.clone()) {
                record.retired_sources.insert(SourceKey::from(&current));
            }
            record.source_active = true;
            record.sequence = stamp.sequence;
            record.event_sequence = stamp.sequence;
            record.state.binding_epoch = record.state.binding_epoch.saturating_add(1);
            record.state.owner = stamp.identity.wire_owner();
            record.state.capabilities = Self::capabilities_for(&stamp.identity);
            record.state.active_agents = 0;
            record.state.confidence = Confidence::Confirmed;
        } else {
            self.mark_ambiguous(&mut record.state);
            return None;
        }

        record.state.connection = Connection::Connected;
        record.state.observed_at = now_ms();
        if reduce_state(&mut record.state, &stamp.identity, event) {
            record.approval.end(&mut record.state);
        } else if record.state.pending_approval.is_some() {
            record.approval.observe_result(&mut record.state, event);
        }
        if semantic_eq(&previous, &record.state) {
            record.state = previous;
        } else {
            record.state.revision = previous.revision.saturating_add(1);
        }
        Some(record.state.clone())
    }

    /// Fence the old desktop transport during its reconnect grace. Its last
    /// roster remains until a replacement binds or expiry retires the owner.
    pub fn suspend_source(&self, session: &str, identity: &SourceIdentity) {
        self.deactivate_source(session, identity, SourceLoss::Reconnecting);
    }

    /// Fence a source that went away for good without completing its turn.
    /// Returns whether retiring the owner cleared running subagents.
    pub fn retire_source(&self, session: &str, identity: &SourceIdentity) -> bool {
        self.deactivate_source(session, identity, SourceLoss::Retired)
    }

    fn deactivate_source(
        &self,
        session: &str,
        identity: &SourceIdentity,
        loss: SourceLoss,
    ) -> bool {
        let mut sessions = self.lock();
        let Some(record) = sessions.get_mut(session) else {
            return false;
        };
        if record.source.as_ref() != Some(identity) {
            return false;
        }
        let cleared_agents = loss == SourceLoss::Retired && record.state.active_agents != 0;
        if !record.source_active && !cleared_agents {
            return false;
        }
        record.retired_sources.insert(SourceKey::from(identity));
        record.source_active = false;
        let previous = record.state.clone();
        record.state.connection = Connection::Reconnecting;
        // Background work uses the turn's settlement protocol, whereas
        // agents can keep running through a brief transport outage.
        record.state.background_work = false;
        if cleared_agents {
            record.state.active_agents = 0;
        }
        if let Some(activity) = &mut record.state.activity
            && let Some(object) = activity.as_object_mut()
        {
            object.insert("stale".to_owned(), Value::Bool(true));
        }
        record.state.observed_at = now_ms();
        if !semantic_eq(&previous, &record.state) {
            record.state.revision = previous.revision.saturating_add(1);
        }
        cleared_agents
    }

    /// A source the daemon stopped on purpose while idle (reap, eviction,
    /// recycle): unlike `retire_source`, the end is known, so the session is
    /// unowned, idle and connected at once instead of "reconnecting" to a
    /// process that is gone. Delayed events from it stay fenced. `true` when
    /// the record changed.
    pub fn release_source(&self, session: &str, identity: &SourceIdentity) -> bool {
        let mut sessions = self.lock();
        let Some(record) = sessions.get_mut(session) else {
            return false;
        };
        if record.source.as_ref() != Some(identity) {
            return false;
        }
        Self::release(record);
        true
    }

    /// Stop pressed while the record still shows a turn running for one of
    /// our children that has already exited (crash, or killed mid-turn): no
    /// event will ever end that turn, so it ends here. Only a retired child
    /// source qualifies; a live owner or a desktop/collab one is never
    /// overridden. `true` when the record changed.
    pub fn release_retired_child(&self, session: &str) -> bool {
        let mut sessions = self.lock();
        let Some(record) = sessions.get_mut(session) else {
            return false;
        };
        let retired_child = !record.source_active
            && record
                .source
                .as_ref()
                .is_some_and(|source| source.kind == SourceKind::Child);
        if !retired_child || record.state.turn == Turn::Idle {
            return false;
        }
        Self::release(record);
        true
    }

    fn release(record: &mut Record) {
        if let Some(source) = record.source.take() {
            record.retired_sources.insert(SourceKey::from(&source));
        }
        record.source_active = false;
        record.sequence = 0;
        record.event_sequence = 0;
        let state = &mut record.state;
        state.binding_epoch = state.binding_epoch.saturating_add(1);
        state.owner = Owner {
            kind: "none".to_owned(),
            pid: None,
            process_start: None,
        };
        state.turn = Turn::Idle;
        state.confidence = Confidence::Confirmed;
        state.connection = Connection::Connected;
        state.activity = None;
        state.pending_input = None;
        state.background_work = false;
        state.active_agents = 0;
        state.capabilities = Capabilities::unowned();
        state.observed_at = now_ms();
        record.approval.end(state);
        state.revision = state.revision.saturating_add(1);
    }

    /// Apply the bounded file observation after seeding the session. A read
    /// that raced a live result/end cannot re-open the approval it just closed.
    pub(crate) fn project_pending_approval(
        &self,
        session: &str,
        pending: Option<PendingToolApproval>,
        started_read: Instant,
    ) -> Option<SessionState> {
        let mut sessions = self.lock();
        let record = sessions.get_mut(session)?;
        if record
            .approval
            .last_read
            .is_none_or(|last| started_read >= last)
        {
            record.approval.last_read = Some(started_read);
            let pending = pending.filter(|pending| record.approval.allows(pending));
            if record.state.pending_approval != pending {
                record.state.pending_approval = pending;
                record.state.observed_at = now_ms();
                record.state.revision = record.state.revision.saturating_add(1);
            }
        }
        Some(record.state.clone())
    }

    pub fn current(&self, session: &str) -> Option<SessionState> {
        self.lock().get(session).map(|record| record.state.clone())
    }

    pub fn source_snapshot(&self, session: &str) -> Option<SourceStamp> {
        let sessions = self.lock();
        let record = sessions.get(session)?;
        if !record.source_active {
            return None;
        }
        Some(SourceStamp {
            identity: record.source.clone()?,
            sequence: record.sequence,
        })
    }

    pub fn daemon_instance_id(&self) -> &str {
        &self.daemon_instance_id
    }

    fn initial(&self, seed: Seed) -> SessionState {
        SessionState {
            daemon_instance_id: self.daemon_instance_id.clone(),
            revision: 1,
            owner: seed.owner,
            binding_epoch: u64::from(seed.source.is_some()),
            turn: seed.turn,
            confidence: seed.confidence,
            connection: seed.connection,
            observed_at: now_ms(),
            activity: seed.activity,
            pending_input: None,
            pending_approval: None,
            background_work: false,
            active_agents: seed.active_agents,
            capabilities: seed.capabilities,
        }
    }

    fn apply_seed(&self, state: &mut SessionState, seed: Seed, rebind: bool) {
        let changed = state.owner != seed.owner
            || state.turn != seed.turn
            || state.confidence != seed.confidence
            || state.connection != seed.connection
            || state.activity != seed.activity
            || state.capabilities != seed.capabilities;
        if changed || state.active_agents != seed.active_agents || rebind {
            state.owner = seed.owner;
            state.turn = seed.turn;
            state.confidence = seed.confidence;
            state.connection = seed.connection;
            state.activity = seed.activity;
            state.active_agents = seed.active_agents;
            if rebind || (changed && seed.turn == Turn::Idle) {
                state.pending_input = None;
            }
            // A new binding is a different process; its jobs are its own.
            if rebind {
                state.background_work = false;
            }
            state.capabilities = seed.capabilities;
            state.observed_at = now_ms();
            state.revision = state.revision.saturating_add(1);
        }
    }

    fn mark_ambiguous(&self, state: &mut SessionState) {
        if state.owner.kind == "ambiguous" {
            return;
        }
        state.owner = Owner {
            kind: "ambiguous".to_owned(),
            pid: None,
            process_start: None,
        };
        state.turn = Turn::Unknown;
        state.confidence = Confidence::Inferred;
        state.connection = Connection::Connected;
        state.activity = None;
        state.pending_input = None;
        state.background_work = false;
        state.active_agents = 0;
        state.capabilities = Capabilities::default();
        state.observed_at = now_ms();
        state.revision = state.revision.saturating_add(1);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SourceLoss {
    Reconnecting,
    Retired,
}

fn semantic_eq(a: &SessionState, b: &SessionState) -> bool {
    a.owner == b.owner
        && a.binding_epoch == b.binding_epoch
        && a.turn == b.turn
        && a.confidence == b.confidence
        && a.connection == b.connection
        && a.activity == b.activity
        && a.pending_input == b.pending_input
        && a.pending_approval == b.pending_approval
        && a.background_work == b.background_work
        && a.active_agents == b.active_agents
        && a.capabilities == b.capabilities
}

/// Read the count stamped by the adapter after accepting a roster change.
/// No parent turn event, stale or current, is evidence about its subagents.
pub fn reported_active_agents(source: SourceKind, event: &Value) -> Option<u32> {
    let count = event.get("activeAgents")?.as_u64()?;
    match (source, event.get("type")?.as_str()?) {
        (SourceKind::Child, "subagent_lifecycle" | "subagent_progress" | "subagent_activity")
        | (SourceKind::Desktop, "live_agents") => u32::try_from(count).ok(),
        _ => None,
    }
}

/// Apply owner events and report whether the run boundary closes approvals.
fn reduce_state(state: &mut SessionState, source: &SourceIdentity, event: &Value) -> bool {
    let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
    if let Some(count) = reported_active_agents(source.kind, event) {
        state.active_agents = count;
    }
    let at = now_ms();
    let mut ended = false;
    match event_type {
        "agent_start" => {
            state.turn = Turn::Running;
            state.confidence = Confidence::Confirmed;
            if source.kind == SourceKind::Desktop {
                state.background_work = false;
            }
            state.activity = Some(
                json!({"source": source.kind.as_str(), "kind": "thinking", "observedAt": at, "since":at, "turnStartedAt":at, "tools":0, "stale": false}),
            );
        }
        "agent_end"
            if event.get("isTerminal").and_then(Value::as_bool) != Some(false)
                && event.get("bridgeLost").and_then(Value::as_bool) != Some(true) =>
        {
            state.turn = Turn::Idle;
            state.confidence = Confidence::Confirmed;
            state.activity = None;
            state.pending_input = None;
            if source.kind == SourceKind::Desktop {
                state.background_work = false;
            }
            ended = true;
        }
        "agent_end" if event.get("bridgeLost").and_then(Value::as_bool) == Some(true) => {
            state.connection = Connection::Reconnecting;
            if let Some(activity) = &mut state.activity
                && let Some(object) = activity.as_object_mut()
            {
                object.insert("stale".to_owned(), Value::Bool(true));
            }
        }
        // The desktop extension presents omp's agent_pause as a nonterminal
        // agent_end. The model is not streaming; a background job may wake it.
        "agent_end" if source.kind == SourceKind::Desktop => {
            let awaiting = event.get("awaitingAsyncWork").and_then(Value::as_bool) == Some(true);
            if awaiting || event.get("bridgeResumed").and_then(Value::as_bool) == Some(true) {
                state.turn = Turn::Idle;
                state.confidence = Confidence::Confirmed;
                state.activity = None;
                state.background_work = awaiting;
            }
        }
        "session_settled" => {
            state.turn = Turn::Idle;
            state.confidence = Confidence::Confirmed;
            state.activity = None;
            state.pending_input = None;
            state.background_work = false;
            ended = true;
        }
        // omp's turn outcome: the prompt resolved, so the run it started is
        // over, as in the TUI, whose editor frees up while a background job
        // runs. `sessionSettled: false` means a job can still wake the
        // session; `session_settled` follows when it drains, and a woken run
        // announces itself with `agent_start`. A printing slash command
        // (`/api/command`, request id `pulse-command:*`, `agentInvoked:
        // false`) resolves without having run the agent: it must not end a
        // real turn that happens to be running beside it.
        "prompt_result" => {
            let printing = event.get("agentInvoked").and_then(Value::as_bool) == Some(false)
                || event
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| id.starts_with("pulse-command:"));
            if !printing {
                if let Some(settled) = event.get("sessionSettled").and_then(Value::as_bool) {
                    state.background_work = !settled;
                }
                state.turn = Turn::Idle;
                state.confidence = Confidence::Confirmed;
                state.activity = None;
                ended = true;
            }
        }
        "tool_execution_start" => {
            let label = crate::authority::activity::tool_label(event);
            update_activity(state, source, "tool", label.as_deref(), at);
            if let Some(activity) = state.activity.as_mut() {
                activity["tool"] = event.get("toolName").cloned().unwrap_or(Value::Null);
                if let Some(step) = crate::authority::activity::intent(event) {
                    activity["step"] = json!(step);
                }
            }
        }
        "tool_execution_end" => {
            update_activity(state, source, "thinking", None, at);
            if let Some(activity) = state.activity.as_mut() {
                activity["tools"] =
                    json!(activity.get("tools").and_then(Value::as_u64).unwrap_or(0) + 1);
            }
            if event.get("toolName").and_then(Value::as_str) == Some("todo") {
                take_todo(state, event.pointer("/result/details/phases"));
            }
        }
        // omp's own frame for `/todo`, and the one of Pulse's desktop link.
        "todo_updated" => take_todo(state, event.get("phases")),
        "todo_update" => take_todo(state, event.get("todoPhases")),
        // The newest of what the agent says and what it says about a call. A command
        // on its own tells nobody what it is for, and was replaced within 3 s two
        // times in five (4 days of chats, 2026-12-24).
        "message_end" => {
            if event.pointer("/message/role").and_then(Value::as_str) == Some("assistant")
                && let Some(activity) = state.activity.as_mut()
                && let Some(text) =
                    crate::sessions::jsonl::extract_message_text(event.pointer("/message/content"))
                && let Some(step) = crate::sessions::jsonl::gist(&text)
            {
                activity["step"] = json!(step);
            }
        }
        "message_update" => {
            if event.pointer("/message/role").and_then(Value::as_str) == Some("assistant") {
                match event
                    .pointer("/assistantMessageEvent/type")
                    .and_then(Value::as_str)
                {
                    Some("text_delta" | "text_start" | "toolcall_start" | "toolcall_delta") => {
                        update_activity(state, source, "writing", None, at)
                    }
                    Some("thinking_delta" | "thinking_start") => {
                        update_activity(state, source, "thinking", None, at)
                    }
                    _ => {}
                }
            }
        }
        "extension_ui_request" => match event.get("method").and_then(Value::as_str) {
            method if crate::omp::ui_dialog::is_blocking(method) => {
                state.pending_input = Some(event.clone())
            }
            Some("cancel")
                if state
                    .pending_input
                    .as_ref()
                    .and_then(|pending| pending.get("id"))
                    == event.get("targetId") =>
            {
                state.pending_input = None
            }
            _ => {}
        },
        _ => {}
    }
    state.observed_at = at;
    ended
}

fn update_activity(
    state: &mut SessionState,
    source: &SourceIdentity,
    kind: &str,
    label: Option<&str>,
    at: u64,
) {
    if state.turn != Turn::Running {
        return;
    }
    let previous = state.activity.as_ref();
    let same = previous.and_then(|v| v.get("kind")).and_then(Value::as_str) == Some(kind)
        && kind != "tool";
    let since = if same {
        previous
            .and_then(|v| v.get("since"))
            .and_then(Value::as_u64)
            .unwrap_or(at)
    } else {
        at
    };
    let started = previous
        .and_then(|v| v.get("turnStartedAt"))
        .and_then(Value::as_u64)
        .unwrap_or(at);
    let tools = previous
        .and_then(|v| v.get("tools"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let observed = if same {
        previous
            .and_then(|v| v.get("observedAt"))
            .and_then(Value::as_u64)
            .unwrap_or(at)
    } else {
        at
    };
    let mut activity = json!({"source":source.kind.as_str(), "kind":kind, "observedAt":observed, "since":since, "turnStartedAt":started, "tools":tools, "stale":false});
    if let Some(label) = label.filter(|label| !label.is_empty()) {
        activity["label"] = json!(label);
    }
    // These last longer than the call that they came with.
    for key in ["step", "todo"] {
        if let Some(value) = previous.and_then(|v| v.get(key)) {
            activity[key] = value.clone();
        }
    }
    state.activity = Some(activity);
}

/// The task that the agent is on, and which of how many it is. Only what it noted down
/// in this turn: a list from an earlier one is often finished work nobody ticked off.
fn take_todo(state: &mut SessionState, phases: Option<&Value>) {
    let (Some(activity), Some(phases)) =
        (state.activity.as_mut(), phases.and_then(Value::as_array))
    else {
        return;
    };
    let status = |task: &Value| {
        task.get("status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned()
    };
    let tasks: Vec<&Value> = phases
        .iter()
        .filter_map(|phase| phase.get("tasks").and_then(Value::as_array))
        .flatten()
        .collect();
    let current = tasks
        .iter()
        .find(|task| status(task) == "in_progress")
        .and_then(|task| task.get("content").and_then(Value::as_str))
        .and_then(crate::sessions::jsonl::gist);
    // As the phone counts them (`todoProgress`): an abandoned task is closed too.
    let done = tasks
        .iter()
        .filter(|task| matches!(status(task).as_str(), "completed" | "done" | "abandoned"))
        .count();
    if let Some(text) = current {
        activity["todo"] = json!({"text": text, "at": done + 1, "total": tasks.len()});
    } else if let Some(activity) = activity.as_object_mut() {
        activity.remove("todo");
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

/// Linux process start time as Unix epoch milliseconds. PID alone is reusable;
/// combining it with this value fences a later process that inherited the PID.
pub fn process_start_time(pid: i32) -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let close = stat.rfind(')')?;
        let start_ticks = stat[close + 1..]
            .split_whitespace()
            .nth(19)?
            .parse::<u64>()
            .ok()?;
        let boot_seconds = std::fs::read_to_string("/proc/stat")
            .ok()?
            .lines()
            .find_map(|line| line.strip_prefix("btime "))?
            .parse::<u64>()
            .ok()?;
        let ticks_per_second = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
        if ticks_per_second <= 0 {
            return None;
        }
        Some(
            boot_seconds
                .saturating_mul(1000)
                .saturating_add(start_ticks.saturating_mul(1000) / ticks_per_second as u64),
        )
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(id: u64, pid: i32) -> SourceIdentity {
        SourceIdentity {
            kind: SourceKind::Desktop,
            source_id: id,
            binding_epoch: 1,
            pid: Some(pid),
            process_start: Some(100 + pid as u64),
        }
    }

    #[test]
    fn approval_snapshots_do_not_reopen_an_ended_or_matching_completed_tool_call() {
        let registry = SessionStateRegistry::default();
        let stamp = |sequence| SourceStamp {
            identity: source(1, 41),
            sequence,
        };
        let pending = PendingToolApproval {
            tool_call_id: "call".into(),
            tool_name: "bash".into(),
            parent_tool_call_id: Some("parent".into()),
            requested_at_ms: 1,
        };
        assert!(registry.observe_event("s", &stamp(1), &json!({"type":"agent_start"})));
        let seen = registry
            .project_pending_approval("s", Some(pending.clone()), Instant::now())
            .unwrap();
        assert_eq!(
            json!(seen)["pendingApproval"],
            json!({"toolCallId":"call", "toolName":"bash"})
        );
        assert!(registry.observe_event(
            "s",
            &stamp(2),
            &json!({"type":"tool_execution_end","toolCallId":"other"}),
        ));
        assert_eq!(
            registry.current("s").unwrap().pending_approval,
            Some(pending.clone())
        );
        assert!(registry.observe_event(
            "s",
            &stamp(3),
            &json!({"type":"message_end","message":{"role":"toolResult","toolCallId":"parent"}}),
        ));
        assert!(
            registry
                .project_pending_approval("s", Some(pending), Instant::now())
                .unwrap()
                .pending_approval
                .is_none()
        );

        let later = PendingToolApproval {
            tool_call_id: "later".into(),
            tool_name: "edit".into(),
            parent_tool_call_id: None,
            requested_at_ms: 2,
        };
        assert!(
            registry
                .project_pending_approval("s", Some(later.clone()), Instant::now())
                .unwrap()
                .pending_approval
                .is_some()
        );
        assert!(registry.observe_event("s", &stamp(4), &json!({"type":"agent_end"})));
        assert!(
            registry
                .project_pending_approval("s", Some(later), Instant::now())
                .unwrap()
                .pending_approval
                .is_none()
        );
    }

    #[test]
    fn desktop_pause_projects_background_work_until_wake_end_or_idle_reconnect() {
        let registry = SessionStateRegistry::default();
        let stamp = |sequence| SourceStamp {
            identity: source(1, 41),
            sequence,
        };
        let pause =
            json!({"type":"agent_end","isTerminal":false,"yielded":true,"awaitingAsyncWork":true});
        assert!(registry.observe_event("s", &stamp(1), &json!({"type":"agent_start"})));
        for ending in [
            json!({"type":"agent_start"}),
            json!({"type":"agent_end"}),
            json!({"type":"agent_end","isTerminal":false,"bridgeResumed":true}),
        ] {
            let sequence = registry.source_snapshot("s").unwrap().sequence;
            assert!(registry.observe_event("s", &stamp(sequence + 1), &pause));
            let waiting = registry.current("s").unwrap();
            assert_eq!(waiting.turn, Turn::Idle);
            assert!(waiting.background_work);
            assert!(waiting.activity.is_none());
            assert!(registry.observe_event("s", &stamp(sequence + 2), &ending));
            assert!(!registry.current("s").unwrap().background_work);
        }
    }

    /// The phone hides Queue / Stop and send from these flags, so each owner
    /// must report exactly what its prompt path can express: the desktop link
    /// has `deliverAs` but no abort-and-prompt, the child has both.
    #[test]
    fn send_mode_capabilities_follow_what_each_owner_can_express() {
        let with_kind = |kind| SourceIdentity {
            kind,
            ..source(1, 41)
        };
        let child = SessionStateRegistry::capabilities_for(&with_kind(SourceKind::Child));
        assert!(child.queue && child.interrupt && child.bash);
        let desktop = SessionStateRegistry::capabilities_for(&with_kind(SourceKind::Desktop));
        assert!(desktop.queue && desktop.interrupt && desktop.bash);
        let unowned = Capabilities::default();
        assert!(!unowned.queue && !unowned.interrupt);
        let wire = serde_json::to_value(&child).unwrap();
        assert_eq!(wire["queue"], json!(true));
        assert_eq!(wire["interrupt"], json!(true));
    }

    #[test]
    fn retired_owner_releases_to_unowned_history_without_reviving_old_events() {
        let registry = SessionStateRegistry::default();
        let identity = source(1, 41);
        let stamp = SourceStamp {
            identity: identity.clone(),
            sequence: 1,
        };
        assert!(registry.observe_event("s", &stamp, &json!({"type":"agent_end"})));
        let unowned = || Seed {
            owner: Owner {
                kind: "none".to_owned(),
                pid: None,
                process_start: None,
            },
            turn: Turn::Idle,
            confidence: Confidence::Inferred,
            connection: Connection::Connected,
            activity: None,
            active_agents: 0,
            capabilities: Capabilities::default(),
            source: None,
            sequence: 0,
        };
        // An inferred scan cannot displace a live source.
        assert_eq!(registry.project("s", unowned()).owner.kind, "bridge");
        registry.retire_source("s", &identity);
        let retired = registry.current("s").unwrap();
        let mut still_owned = unowned();
        still_owned.owner = retired.owner.clone();
        assert_eq!(
            registry.project("s", still_owned).connection,
            Connection::Reconnecting
        );
        let mut unknown = unowned();
        unknown.turn = Turn::Unknown;
        assert_eq!(
            registry.project("s", unknown).connection,
            Connection::Reconnecting
        );
        let mut unavailable = unowned();
        unavailable.connection = Connection::Unavailable;
        assert_eq!(
            registry.project("s", unavailable).connection,
            Connection::Reconnecting
        );
        let recovered = registry.project("s", unowned());
        assert_eq!(recovered.owner.kind, "none");
        assert_eq!(recovered.connection, Connection::Connected);
        assert_eq!(recovered.turn, Turn::Idle);
        assert!(recovered.revision > retired.revision);
        assert!(!recovered.capabilities.control);
        assert!(!registry.observe_event(
            "s",
            &SourceStamp {
                identity,
                sequence: 2
            },
            &json!({"type":"agent_start"})
        ));
        assert_eq!(registry.current("s").unwrap().turn, Turn::Idle);
        let replacement = source(2, 42);
        assert!(registry.observe_event(
            "s",
            &SourceStamp {
                identity: replacement,
                sequence: 1
            },
            &json!({"type":"agent_start"})
        ));
        assert_eq!(registry.current("s").unwrap().turn, Turn::Running);
    }

    #[test]
    fn a_running_turn_says_what_it_is_on_until_it_says_something_else() {
        let registry = SessionStateRegistry::default();
        let identity = source(1, 7);
        let mut sequence = 0;
        let mut now = |event: Value| {
            sequence += 1;
            let identity = identity.clone();
            let stamp = SourceStamp { identity, sequence };
            registry.observe_event("s", &stamp, &event);
            registry.current("s").unwrap().legacy_now()
        };
        let says = |text: &str| {
            let content = json!([{"type": "text", "text": text}, {"type": "toolCall"}]);
            json!({"type": "message_end", "message": {"role": "assistant", "content": content}})
        };
        let runs = |command: &str, intent: &str| json!({"type": "tool_execution_start", "toolName": "bash", "intent": intent, "args": {"command": command}});
        let plans = |tasks: &[(&str, &str)]| {
            let task =
                |(status, content): &(&str, &str)| json!({"status": status, "content": content});
            let tasks: Vec<Value> = tasks.iter().map(task).collect();
            json!({"type": "tool_execution_end", "toolName": "todo", "result": {"details": {"phases": [{"tasks": tasks}]}}})
        };

        assert_eq!(now(json!({"type": "agent_start"}))["step"], Value::Null);
        assert_eq!(
            now(runs("ls -la", ""))["step"],
            Value::Null,
            "a command says nothing"
        );
        now(says("**I'll run the checkout tests.** Then the rest."));
        assert_eq!(
            now(runs("npm test", ""))["step"],
            "I'll run the checkout tests."
        );
        let thinking = now(json!({"type": "tool_execution_end", "toolName": "bash"}));
        assert_eq!(thinking["step"], "I'll run the checkout tests.");
        assert_eq!(
            now(runs("npm test", "Running them again"))["step"],
            "Running them again"
        );
        let asked = json!({"type": "message_end", "message": {"role": "user", "content": "Hurry"}});
        assert_eq!(now(asked)["step"], "Running them again");

        let planned = now(plans(&[
            ("completed", "a"),
            ("abandoned", "b"),
            ("in_progress", "Fix `cart.ts`"),
            ("pending", "d"),
        ]));
        assert_eq!(
            planned["todo"],
            json!({"text": "Fix cart.ts", "at": 3, "total": 4})
        );
        assert_eq!(now(runs("npm test", ""))["todo"], planned["todo"]);
        assert_eq!(now(plans(&[("completed", "a")]))["todo"], Value::Null);
        now(plans(&[("in_progress", "Ship it")]));

        now(json!({"type": "agent_end"}));
        let next = now(json!({"type": "agent_start"}));
        assert_eq!((&next["step"], &next["todo"]), (&Value::Null, &Value::Null));
    }

    #[test]
    fn run_status_events_pass_the_relay_gate_without_touching_the_turn() {
        // `observe_event` is the only gate between child/bridge/collab adapters
        // and the phone socket (main.rs handle_child_event). The phone's retry
        // countdown, compaction line and header model depend on these frames.
        let registry = SessionStateRegistry::default();
        let mut stamp = SourceStamp {
            identity: source(1, 41),
            sequence: 1,
        };
        assert!(registry.observe_event("s", &stamp, &json!({"type":"agent_start"})));
        let before = registry.current("s").unwrap();
        for event in [
            json!({"type":"auto_retry_start","attempt":2,"maxAttempts":5,"delayMs":8000,"errorMessage":"529 overloaded"}),
            json!({"type":"auto_retry_end","success":true,"attempt":2}),
            json!({"type":"auto_compaction_start","reason":"threshold","action":"context-full"}),
            json!({"type":"auto_compaction_end","action":"context-full","aborted":false,"willRetry":false}),
            json!({"type":"model_changed"}),
            json!({"type":"thinking_level_changed","thinkingLevel":"high"}),
        ] {
            stamp.sequence += 1;
            assert!(
                registry.observe_event("s", &stamp, &event),
                "{event} must be relayed"
            );
        }
        let after = registry.current("s").unwrap();
        assert_eq!(after.turn, Turn::Running);
        assert_eq!(
            after.activity.unwrap()["kind"],
            before.activity.unwrap()["kind"]
        );
    }

    #[test]
    fn tool_progress_and_pending_question_survive_snapshot_reads() {
        let registry = SessionStateRegistry::default();
        let identity = source(1, 41);
        let mut stamp = SourceStamp {
            identity: identity.clone(),
            sequence: 1,
        };
        assert!(registry.observe_event("s", &stamp, &json!({"type":"agent_start"})));
        let started = registry.current("s").unwrap().activity.unwrap()["turnStartedAt"].clone();
        stamp.sequence += 1;
        assert!(registry.observe_event("s", &stamp, &json!({"type":"tool_execution_start", "toolName":"bash", "args":{"command":"cargo check"}})));
        stamp.sequence += 1;
        assert!(registry.observe_event("s", &stamp, &json!({"type":"tool_execution_end"})));
        stamp.sequence += 1;
        assert!(registry.observe_event(
            "s",
            &stamp,
            &json!({"type":"extension_ui_request", "method":"input", "id":"question"})
        ));
        let current = registry.current("s").unwrap();
        let projected = registry.project(
            "s",
            Seed {
                owner: identity.wire_owner(),
                turn: Turn::Running,
                confidence: Confidence::Confirmed,
                connection: Connection::Connected,
                activity: current.activity.clone(),
                active_agents: 0,
                capabilities: current.capabilities,
                source: Some(identity),
                sequence: stamp.sequence,
            },
        );
        assert_eq!(projected.pending_input.unwrap()["id"], "question");
        let activity = projected.activity.unwrap();
        assert_eq!(activity["turnStartedAt"], started);
        assert_eq!(activity["tools"], 1);
        stamp.sequence += 1;
        assert!(registry.observe_event(
            "s",
            &stamp,
            &json!({"type":"agent_end", "isTerminal":true})
        ));
        let settled = registry.current("s").unwrap();
        assert_eq!(settled.turn, Turn::Idle);
        assert!(settled.pending_input.is_none());
        assert!(settled.activity.is_none());
    }

    #[test]
    fn snapshot_does_not_consume_the_matching_terminal_event() {
        let registry = SessionStateRegistry::default();
        let identity = source(1, 41);
        registry.project(
            "s",
            Seed {
                owner: identity.wire_owner(),
                turn: Turn::Idle,
                confidence: Confidence::Confirmed,
                connection: Connection::Connected,
                activity: None,
                active_agents: 0,
                capabilities: SessionStateRegistry::capabilities_for(&identity),
                source: Some(identity.clone()),
                sequence: 4,
            },
        );
        let stamp = SourceStamp {
            identity,
            sequence: 4,
        };
        assert!(registry.observe_event("s", &stamp, &json!({"type":"agent_end"})));
        assert!(!registry.observe_event("s", &stamp, &json!({"type":"agent_end"})));
    }

    /// A job outliving the turn shows from the turn's unsettled outcome until
    /// omp says the session settled, survives a new turn it wakes, and is
    /// dropped with the process that held it. The wire field appears only
    /// while true.
    #[test]
    fn background_work_tracks_prompt_result_until_session_settled() {
        let registry = SessionStateRegistry::default();
        // `prompt_result` comes only from a daemon child; the desktop link
        // reports background waits as a paused `agent_end` instead.
        let identity = SourceIdentity {
            kind: SourceKind::Child,
            ..source(1, 41)
        };
        let mut sequence = 0;
        let mut observe = |event: Value| {
            sequence += 1;
            assert!(registry.observe_event(
                "s",
                &SourceStamp {
                    identity: identity.clone(),
                    sequence
                },
                &event
            ));
            registry.current("s").unwrap()
        };
        let running = observe(json!({"type":"agent_start"}));
        assert_eq!(running.turn, Turn::Running);
        assert!(!running.background_work);
        assert!(
            serde_json::to_value(&running)
                .unwrap()
                .get("backgroundWork")
                .is_none()
        );
        // A printing slash command resolving beside the run changes nothing.
        let printed = observe(
            json!({"type":"prompt_result","id":"pulse-command:r9","agentInvoked":false,"status":"completed","sessionSettled":false}),
        );
        assert_eq!(printed.turn, Turn::Running);
        assert!(!printed.background_work);
        // The prompt resolves with a job still running: the run is over.
        let pending =
            observe(json!({"type":"prompt_result","status":"completed","sessionSettled":false}));
        assert_eq!(pending.turn, Turn::Idle);
        assert!(pending.activity.is_none());
        assert!(pending.background_work);
        assert!(pending.revision > running.revision);
        assert_eq!(
            serde_json::to_value(&pending).unwrap()["backgroundWork"],
            true
        );
        // The job wakes the agent: a turn runs, the job is still pending.
        let woke = observe(json!({"type":"agent_start"}));
        assert_eq!(woke.turn, Turn::Running);
        assert!(woke.background_work);
        let settled = observe(json!({"type":"session_settled"}));
        assert!(!settled.background_work);
        assert_eq!(settled.turn, Turn::Idle);
        // A settled outcome never marks work.
        let clean =
            observe(json!({"type":"prompt_result","status":"completed","sessionSettled":true}));
        assert!(!clean.background_work);
        // The process holding the job goes away: so does the job.
        observe(json!({"type":"prompt_result","status":"completed","sessionSettled":false}));
        registry.retire_source("s", &identity);
        assert!(!registry.current("s").unwrap().background_work);
    }

    #[test]
    fn loss_without_terminal_flag_preserves_running() {
        let registry = SessionStateRegistry::default();
        let identity = source(1, 41);
        assert!(registry.observe_event(
            "s",
            &SourceStamp {
                identity: identity.clone(),
                sequence: 1
            },
            &json!({"type":"agent_start"})
        ));
        assert!(registry.observe_event(
            "s",
            &SourceStamp {
                identity,
                sequence: 2
            },
            &json!({"type":"agent_end","bridgeLost":true})
        ));
        let state = registry.current("s").unwrap();
        assert_eq!(state.turn, Turn::Running);
        assert_eq!(state.connection, Connection::Reconnecting);
    }

    #[test]
    fn checkpoint_authority_is_captured_before_a_rebind() {
        let registry = SessionStateRegistry::default();
        let path = "chat";
        let first = SourceStamp {
            identity: source(1, 41),
            sequence: 1,
        };
        let second = SourceStamp {
            identity: source(2, 42),
            sequence: 1,
        };
        let event = json!({"type":"agent_start"});
        let accepted = registry.observe_frame(path, &first, &event).unwrap();
        registry.retire_source(path, &first.identity);
        let newer = registry.observe_frame(path, &second, &event).unwrap();
        assert!(newer.binding_epoch > accepted.binding_epoch);
        assert_ne!(accepted.owner, newer.owner);
        assert!(registry.observe_frame(path, &first, &event).is_none());
    }

    #[test]
    fn retired_and_out_of_order_source_events_cannot_restore_running() {
        let registry = SessionStateRegistry::default();
        let path = "/tmp/session.jsonl";
        let first = source(1, 41);
        assert!(registry.observe_event(
            path,
            &SourceStamp {
                identity: first.clone(),
                sequence: 2
            },
            &json!({"type":"agent_end"})
        ));
        let idle = registry.current(path).unwrap();
        assert_eq!(idle.turn, Turn::Idle);
        assert!(!registry.observe_event(
            path,
            &SourceStamp {
                identity: first.clone(),
                sequence: 1
            },
            &json!({"type":"agent_start"})
        ));
        assert_eq!(registry.current(path).unwrap().turn, Turn::Idle);

        registry.retire_source(path, &first);
        let second = source(2, 42);
        assert!(registry.observe_event(
            path,
            &SourceStamp {
                identity: second.clone(),
                sequence: 1
            },
            &json!({"type":"agent_start"})
        ));
        let current = registry.current(path).unwrap();
        assert_eq!(current.turn, Turn::Running);
        assert!(current.binding_epoch > idle.binding_epoch);
        assert!(!registry.observe_event(
            path,
            &SourceStamp {
                identity: first,
                sequence: 3
            },
            &json!({"type":"agent_end"})
        ));
        assert_eq!(registry.current(path).unwrap().turn, Turn::Running);
    }

    #[test]
    fn nonterminal_agent_end_and_transport_loss_do_not_complete_turn() {
        let registry = SessionStateRegistry::default();
        let path = "/tmp/session.jsonl";
        let source = source(1, 41);
        let stamp = |sequence| SourceStamp {
            identity: source.clone(),
            sequence,
        };
        assert!(registry.observe_event(path, &stamp(1), &json!({"type":"agent_start"})));
        assert!(registry.observe_event(
            path,
            &stamp(2),
            &json!({"type":"agent_end","isTerminal":false})
        ));
        assert_eq!(registry.current(path).unwrap().turn, Turn::Running);
        registry.retire_source(path, &source);
        let state = registry.current(path).unwrap();
        assert_eq!(state.turn, Turn::Running);
        assert_eq!(state.connection, Connection::Reconnecting);
        assert!(state.activity.as_ref().unwrap()["stale"].as_bool().unwrap());
    }

    #[test]
    fn conflicting_live_processes_become_ambiguous() {
        let registry = SessionStateRegistry::default();
        let path = "/tmp/session.jsonl";
        let first = source(1, 41);
        let second = source(2, 42);
        assert!(registry.observe_event(
            path,
            &SourceStamp {
                identity: first,
                sequence: 1
            },
            &json!({"type":"agent_start"})
        ));
        assert!(!registry.observe_event(
            path,
            &SourceStamp {
                identity: second,
                sequence: 1
            },
            &json!({"type":"agent_start"})
        ));
        let state = registry.current(path).unwrap();
        assert_eq!(state.owner.kind, "ambiguous");
        assert_eq!(state.turn, Turn::Unknown);
    }

    fn child_source(id: u64, pid: i32) -> SourceIdentity {
        SourceIdentity {
            kind: SourceKind::Child,
            ..source(id, pid)
        }
    }

    /// A desktop omp linked while our child still held the session: two live
    /// owners, so the record goes ambiguous and refuses both. Once the child
    /// is gone (the router retires it from its death notice even though that
    /// notice is refused too), the link's next event makes it the owner.
    #[test]
    fn a_retired_child_hands_an_ambiguous_session_to_the_desktop_link() {
        let registry = SessionStateRegistry::default();
        let path = "/tmp/session.jsonl";
        let child = child_source(1, 41);
        let link = source(2, 42);
        let event = |identity: &SourceIdentity, sequence| {
            registry.observe_event(
                path,
                &SourceStamp {
                    identity: identity.clone(),
                    sequence,
                },
                &json!({"type":"agent_start"}),
            )
        };
        assert!(event(&child, 1));
        assert!(!event(&link, 1));
        assert!(!event(&child, 2), "the death notice is refused");
        assert_eq!(registry.current(path).unwrap().owner.kind, "ambiguous");

        registry.retire_source(path, &child);
        assert!(event(&link, 2));
        let state = registry.current(path).unwrap();
        assert_eq!(state.owner.kind, "bridge");
        assert_eq!(state.owner.pid, Some(42));
        assert!(state.capabilities.answer);
        assert!(!event(&child, 3), "the dead child stays fenced");
    }

    #[test]
    fn planned_stop_leaves_an_unowned_idle_connected_session() {
        let registry = SessionStateRegistry::default();
        let path = "/tmp/session.jsonl";
        let child = child_source(1, 41);
        let stamp = |sequence| SourceStamp {
            identity: child.clone(),
            sequence,
        };
        assert!(registry.observe_event(path, &stamp(1), &json!({"type":"agent_start"})));
        assert!(registry.observe_event(path, &stamp(2), &json!({"type":"agent_end"})));
        let before = registry.current(path).unwrap();
        // Another source's stop changes nothing.
        assert!(!registry.release_source(path, &child_source(9, 49)));
        assert!(registry.release_source(path, &child));
        let released = registry.current(path).unwrap();
        assert_eq!(released.owner.kind, "none");
        assert_eq!(released.turn, Turn::Idle);
        assert_eq!(released.connection, Connection::Connected);
        assert!(released.activity.is_none());
        assert!(!released.capabilities.stop);
        // The next message starts an agent, and no listing has to say so first.
        assert!(released.capabilities.send && released.capabilities.settings);
        // The phone accepts it: newer revision, binding epoch moved forward.
        assert!(released.revision > before.revision);
        assert!(released.binding_epoch > before.binding_epoch);
        // The stopped child's late frames stay fenced.
        assert!(!registry.observe_event(path, &stamp(3), &json!({"type":"agent_start"})));
        assert_eq!(registry.current(path).unwrap().turn, Turn::Idle);
        // A new child for the session binds normally.
        assert!(registry.observe_event(
            path,
            &SourceStamp {
                identity: child_source(2, 42),
                sequence: 1
            },
            &json!({"type":"agent_start"})
        ));
        let rebound = registry.current(path).unwrap();
        assert_eq!(rebound.owner.kind, "child");
        assert_eq!(rebound.turn, Turn::Running);
    }

    #[test]
    fn stop_settles_a_turn_whose_child_died_but_never_a_live_or_desktop_one() {
        let registry = SessionStateRegistry::default();
        let path = "/tmp/session.jsonl";
        let child = child_source(1, 41);
        assert!(registry.observe_event(
            path,
            &SourceStamp {
                identity: child.clone(),
                sequence: 1
            },
            &json!({"type":"agent_start"})
        ));
        // Still live: Stop must reach the child, not rewrite the record.
        assert!(!registry.release_retired_child(path));
        registry.retire_source(path, &child);
        let stuck = registry.current(path).unwrap();
        assert_eq!(stuck.turn, Turn::Running);
        assert_eq!(stuck.connection, Connection::Reconnecting);
        assert!(registry.release_retired_child(path));
        let settled = registry.current(path).unwrap();
        assert_eq!(settled.turn, Turn::Idle);
        assert_eq!(settled.connection, Connection::Connected);
        assert_eq!(settled.owner.kind, "none");
        assert!(settled.revision > stuck.revision);
        // Already idle: nothing to do.
        assert!(!registry.release_retired_child(path));

        // A retired desktop bridge is not ours to settle.
        let desktop = source(3, 43);
        let other = "/tmp/desktop.jsonl";
        assert!(registry.observe_event(
            other,
            &SourceStamp {
                identity: desktop.clone(),
                sequence: 1
            },
            &json!({"type":"agent_start"})
        ));
        registry.retire_source(other, &desktop);
        assert!(!registry.release_retired_child(other));
        assert_eq!(registry.current(other).unwrap().turn, Turn::Running);
    }
}
