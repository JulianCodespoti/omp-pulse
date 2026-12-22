//! Requests to a linked desktop omp, answered over its link socket.
//!
//! The owner executes live state and command reads, settings, prompts, queue
//! control, todo edits, rename, and compaction through omp's own API. The
//! daemon never changes a session file for any of them; the caller establishes
//! ownership first so a missing link is a refusal, not a child fallback.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use super::{BOUND, RECONNECT_GRACE, SourceIdentity, in_grace, registry, same_process};

const MAX_REQUEST_BYTES: usize = 64 * 1024;
/// A phone prompt may carry up to eight 5 MiB base64 images; the extension
/// enforces the same ceiling on its side.
const MAX_PROMPT_REQUEST_BYTES: usize = 48 * 1024 * 1024;
/// An editor dialog's answer is a whole document (`ui_dialog` caps it at
/// 256 KiB); the extension enforces the same ceiling on its side.
const MAX_DIALOG_REQUEST_BYTES: usize = 512 * 1024;
/// A message to a subagent is at most 64 KiB of text (`agents`).
const MAX_AGENT_REQUEST_BYTES: usize = 128 * 1024;
const MAX_RESPONSE_BYTES: usize = 512 * 1024;
/// Queue recovery can carry the same 64 MiB frame as native child RPC.
const MAX_QUEUE_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(6);
/// Compaction runs a summarization turn inside the host, so it takes orders
/// of magnitude longer than a settings write; its timeout follows it.
const COMPACT_TIMEOUT: Duration = Duration::from_secs(300);
/// User shell runs (`!cmd` / `!!cmd`) over the desktop link can run builds/tests.
const BASH_TIMEOUT: Duration = Duration::from_secs(600);
/// Branch summary during `tree_goto` can run an LLM turn.
const TREE_GOTO_TIMEOUT: Duration = Duration::from_secs(120);
/// A prompt is an in-memory enqueue inside omp, but its body can be tens of
/// megabytes of images over loopback.
const PROMPT_TIMEOUT: Duration = Duration::from_secs(30);

/// Requests one owner may have outstanding. A phone issues them one tap at a
/// time; more than this means the owner stopped answering.
const MAX_PENDING: usize = 32;
/// Frames queued for one owner's socket.
const OUTBOUND_FRAMES: usize = 32;
/// Bytes queued for one owner's socket, beyond the frame being written. Sized
/// for one image prompt behind another; an owner that stopped reading (a
/// suspended omp) is refused past this instead of buffered without bound.
const OUTBOUND_BYTES: usize = 2 * MAX_PROMPT_REQUEST_BYTES;

static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

/// The closed set of requests an owner accepts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Method {
    GetState,
    GetAvailableCommands,
    GetPromptConfig,
    GetModelMentionChoices,
    GetSessionControls,
    SetCostCaps,
    SetAutoCompaction,
    SetCacheWarming,
    SessionCommand,
    SetModel,
    SetModelSpeed,
    SetFastMode,
    SetSlowMode,
    SetThinkingLevel,
    SetSessionName,
    SetTodos,
    SetSteeringMode,
    SetFollowUpMode,
    SetInterruptMode,
    SetAutoRetry,
    AbortRetry,
    AbortBranchSummary,
    ClearContext,
    Compact,
    Prompt,
    Abort,
    Resume,
    AbortAndDeliverQueue,
    AbortAndRestoreQueue,
    RemoveQueuedMessage,
    PromoteQueuedMessage,
    CloseIfIdle,
    AnswerDialog,
    AgentCommand,
    SteerSubagent,
    CancelSubagent,
    GetSubagents,
    GetSubagentMessages,
    SetSubagentSubscription,
    ExecuteBash,
    AbortBash,
    TreeLabel,
    TreeGoto,
    Btw,
    BtwCancel,
    GetBtwHistory,
    Goal,
    PlanMode,
    ExportHtml,
    GetModelPicker,
    GetSessionStats,
    GetAvailableThinkingLevels,
    GetLastAssistantText,
    GetMessages,
    GetMessagesPage,
}

impl Method {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "get_state" => Self::GetState,
            "get_available_commands" => Self::GetAvailableCommands,
            "get_prompt_config" => Self::GetPromptConfig,
            "get_model_mention_choices" => Self::GetModelMentionChoices,
            "get_session_controls" => Self::GetSessionControls,
            "set_cost_caps" => Self::SetCostCaps,
            "set_auto_compaction" => Self::SetAutoCompaction,
            "set_cache_warming" => Self::SetCacheWarming,
            "session_command" => Self::SessionCommand,
            "set_model" => Self::SetModel,
            "set_model_speed" => Self::SetModelSpeed,
            "set_fast_mode" => Self::SetFastMode,
            "set_slow_mode" => Self::SetSlowMode,
            "set_thinking_level" => Self::SetThinkingLevel,
            "set_session_name" => Self::SetSessionName,
            "set_todos" => Self::SetTodos,
            "set_steering_mode" => Self::SetSteeringMode,
            "set_follow_up_mode" => Self::SetFollowUpMode,
            "set_interrupt_mode" => Self::SetInterruptMode,
            "set_auto_retry" => Self::SetAutoRetry,
            "abort_retry" => Self::AbortRetry,
            "abort_branch_summary" => Self::AbortBranchSummary,
            "clear_context" => Self::ClearContext,
            "compact" => Self::Compact,
            "prompt" => Self::Prompt,
            "abort" => Self::Abort,
            "resume" => Self::Resume,
            "abort_and_deliver_queue" => Self::AbortAndDeliverQueue,
            "abort_and_restore_queue" => Self::AbortAndRestoreQueue,
            "remove_queued_message" => Self::RemoveQueuedMessage,
            "promote_queued_message" => Self::PromoteQueuedMessage,
            "close_if_idle" => Self::CloseIfIdle,
            "answer_dialog" => Self::AnswerDialog,
            "agent_command" => Self::AgentCommand,
            "steer_subagent" => Self::SteerSubagent,
            "cancel_subagent" => Self::CancelSubagent,
            "get_subagents" => Self::GetSubagents,
            "get_subagent_messages" => Self::GetSubagentMessages,
            "set_subagent_subscription" => Self::SetSubagentSubscription,
            "execute_bash" => Self::ExecuteBash,
            "abort_bash" => Self::AbortBash,
            "tree_label" => Self::TreeLabel,
            "tree_goto" => Self::TreeGoto,
            "btw" => Self::Btw,
            "btw_cancel" => Self::BtwCancel,
            "get_btw_history" => Self::GetBtwHistory,
            "goal" => Self::Goal,
            "plan_mode" => Self::PlanMode,
            "export_html" => Self::ExportHtml,
            "get_model_picker" => Self::GetModelPicker,
            "get_session_stats" => Self::GetSessionStats,
            "get_available_thinking_levels" => Self::GetAvailableThinkingLevels,
            "get_last_assistant_text" => Self::GetLastAssistantText,
            "get_messages" => Self::GetMessages,
            "get_messages_page" => Self::GetMessagesPage,
            _ => return None,
        })
    }

    fn max_request_bytes(self) -> usize {
        match self {
            Self::Prompt => MAX_PROMPT_REQUEST_BYTES,
            Self::AnswerDialog => MAX_DIALOG_REQUEST_BYTES,
            Self::AgentCommand | Self::SteerSubagent => MAX_AGENT_REQUEST_BYTES,
            _ => MAX_REQUEST_BYTES,
        }
    }

    fn max_response_bytes(self) -> usize {
        match self {
            Self::AbortAndRestoreQueue
            | Self::RemoveQueuedMessage
            | Self::GetMessages
            | Self::GetMessagesPage
            | Self::GetSubagentMessages
            | Self::GetBtwHistory => MAX_QUEUE_RESPONSE_BYTES,
            _ => MAX_RESPONSE_BYTES,
        }
    }

    fn timeout(self) -> Duration {
        match self {
            Self::Compact | Self::ExportHtml => COMPACT_TIMEOUT,
            Self::ExecuteBash => BASH_TIMEOUT,
            Self::TreeGoto | Self::SessionCommand => TREE_GOTO_TIMEOUT,
            Self::Prompt
            | Self::Resume
            | Self::AbortAndDeliverQueue
            | Self::AbortAndRestoreQueue
            | Self::Btw
            | Self::Goal
            | Self::PlanMode
            | Self::ClearContext
            | Self::GetModelPicker => PROMPT_TIMEOUT,
            _ => TIMEOUT,
        }
    }

    /// The capability an owner must have named in its hello, and what to
    /// tell the user when it did not. `None` for requests every owner serves.
    fn requirement(self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::CloseIfIdle => Some((
                "close_if_idle",
                "the desktop's omp-pulse extension lacks idle-only close; after confirming no work is running, restart omp with the updated extension",
            )),
            Self::Prompt => Some(("prompt", PREDATES_LIVE_CONTROL)),
            Self::Abort => Some(("abort", PREDATES_LIVE_CONTROL)),
            Self::Resume => Some((
                "resume",
                "This desktop omp does not support resuming a run.",
            )),
            Self::AbortAndDeliverQueue => Some((
                "abort_and_deliver_queue",
                "This desktop omp cannot interrupt and deliver queued input.",
            )),
            Self::GetAvailableCommands => Some((
                "commands",
                "The desktop command catalogue is unavailable in this omp version.",
            )),
            Self::SetTodos => Some(("set_todos", "This desktop omp cannot edit todos.")),
            Self::GetSessionControls
            | Self::SetCostCaps
            | Self::SetAutoCompaction
            | Self::SetCacheWarming
            | Self::SessionCommand => Some((
                "session_controls",
                "omp on your computer is running an older Pulse extension. Restart omp there to use these controls.",
            )),
            Self::SetModelSpeed => Some((
                "model_speed",
                "omp on your computer is running an older Pulse extension. Restart omp there to change model speed.",
            )),
            Self::SetSteeringMode
            | Self::SetFollowUpMode
            | Self::SetInterruptMode
            | Self::SetAutoRetry
            | Self::SetFastMode
            | Self::SetSlowMode => Some((
                "session_settings",
                "omp on your computer is running an older Pulse extension. Restart omp there to change these settings.",
            )),
            Self::AbortRetry => Some((
                "abort_retry",
                "omp on your computer is running an older Pulse extension. Restart omp there to cancel retries.",
            )),
            Self::AbortBranchSummary => Some((
                "abort_branch_summary",
                "omp on your computer is running an older Pulse extension. Restart omp there to cancel branch summaries.",
            )),
            Self::ClearContext => Some((
                "clear_context",
                "omp on your computer is running an older Pulse extension. Restart omp there to clear context.",
            )),
            Self::PromoteQueuedMessage => Some((
                "promote_queued_message",
                "omp on your computer is running an older Pulse extension. Restart omp there to promote queued messages.",
            )),
            Self::Btw | Self::BtwCancel | Self::GetBtwHistory => Some((
                "btw",
                "omp on your computer is running an older Pulse extension. Restart omp there to ask side questions.",
            )),
            Self::Goal => Some((
                "goal",
                "omp on your computer is running an older Pulse extension. Restart omp there to use goal mode.",
            )),
            Self::PlanMode => Some((
                "plan_mode",
                "omp on your computer is running an older Pulse extension. Restart omp there to toggle plan mode.",
            )),
            Self::ExportHtml => Some((
                "export_html",
                "omp on your computer is running an older Pulse extension. Restart omp there to export conversations.",
            )),
            Self::GetModelPicker => Some((
                "model_picker",
                "The runtime that owns this conversation does not expose a model picker.",
            )),
            Self::GetSessionStats
            | Self::GetAvailableThinkingLevels
            | Self::GetLastAssistantText
            | Self::GetMessages
            | Self::GetMessagesPage
            | Self::GetSubagents
            | Self::GetSubagentMessages
            | Self::SetSubagentSubscription => Some((
                "session_queries",
                "omp on your computer is running an older Pulse extension. Restart omp there to inspect live session state.",
            )),
            Self::ExecuteBash => Some((
                "bash",
                "omp on your computer is running an older Pulse extension. Restart omp there to run shell commands.",
            )),
            Self::AbortBash => Some((
                "abort_bash",
                "omp on your computer is running an older Pulse extension. Restart omp there to stop shell commands.",
            )),
            Self::TreeLabel => Some((
                "tree_label",
                "omp on your computer is running an older Pulse extension. Restart omp there to label messages.",
            )),
            Self::TreeGoto => Some((
                "tree_goto",
                "omp on your computer is running an older Pulse extension. Restart omp there to navigate the tree.",
            )),
            Self::AbortAndRestoreQueue => Some(("abort_and_restore_queue", CANNOT_RECOVER_PHOTOS)),
            Self::RemoveQueuedMessage => Some(("remove_queued_message", CANNOT_RECOVER_PHOTOS)),
            Self::SetSessionName => Some((
                "rename",
                "the desktop's omp-pulse extension predates rename; run `omp-pulse desktop-control install`, then restart that omp",
            )),
            Self::AgentCommand | Self::SteerSubagent | Self::CancelSubagent => Some((
                "agents",
                "the desktop's omp-pulse extension predates subagent control; run `omp-pulse desktop-control install`, then restart that omp",
            )),
            Self::GetState
            | Self::GetPromptConfig
            | Self::GetModelMentionChoices
            | Self::SetModel
            | Self::SetThinkingLevel
            | Self::Compact
            | Self::AnswerDialog => None,
        }
    }
}

const PREDATES_LIVE_CONTROL: &str = "the desktop's omp-pulse extension predates live control; run `omp-pulse desktop-control install`, then restart that omp";
const CANNOT_RECOVER_PHOTOS: &str = "the desktop's omp-pulse extension cannot recover queued photos; run `omp-pulse desktop-control install`, then restart that omp";
const UNAVAILABLE: &str = "the desktop link is unavailable for this session; restart omp and reload the omp-pulse extension";

/// The sending half of one owner's socket queue, bounded by frames and bytes.
#[derive(Clone)]
pub(crate) struct Outbound {
    frames: mpsc::Sender<String>,
    queued_bytes: Arc<AtomicUsize>,
}

/// The receiving half, held by the connection's writer.
pub(crate) struct OutboundQueue {
    frames: mpsc::Receiver<String>,
    queued_bytes: Arc<AtomicUsize>,
}

/// A bounded queue of frames for one owner's socket.
pub(crate) fn outbound() -> (Outbound, OutboundQueue) {
    let (sender, receiver) = mpsc::channel(OUTBOUND_FRAMES);
    let queued_bytes = Arc::new(AtomicUsize::new(0));
    (
        Outbound {
            frames: sender,
            queued_bytes: Arc::clone(&queued_bytes),
        },
        OutboundQueue {
            frames: receiver,
            queued_bytes,
        },
    )
}

impl Outbound {
    /// Queue `frame`, or hand it back when the owner is not draining its
    /// socket or its connection is closing.
    fn send(&self, frame: String) -> Result<(), String> {
        let bytes = frame.len();
        let queued = self.queued_bytes.fetch_add(bytes, Ordering::AcqRel);
        if queued.saturating_add(bytes) > OUTBOUND_BYTES {
            self.queued_bytes.fetch_sub(bytes, Ordering::AcqRel);
            return Err(frame);
        }
        self.frames.try_send(frame).map_err(|refused| {
            self.queued_bytes.fetch_sub(bytes, Ordering::AcqRel);
            match refused {
                mpsc::error::TrySendError::Full(frame)
                | mpsc::error::TrySendError::Closed(frame) => frame,
            }
        })
    }
}

impl OutboundQueue {
    /// The next frame to write; `None` once the link was replaced or removed.
    pub(crate) async fn next(&mut self) -> Option<String> {
        let frame = self.frames.recv().await?;
        self.queued_bytes.fetch_sub(frame.len(), Ordering::AcqRel);
        Some(frame)
    }
}

struct Pending {
    reply: oneshot::Sender<Result<Value, String>>,
    max_response_bytes: usize,
}

/// The daemon's side of one owner: its socket queue and the requests waiting
/// for its answers. Dropped with the link, which fails every waiter at once.
pub(super) struct Owner {
    outbound: Outbound,
    pending: HashMap<u64, Pending>,
}

impl Owner {
    pub(super) fn new(outbound: Outbound) -> Self {
        Self {
            outbound,
            pending: HashMap::new(),
        }
    }

    /// Queue a frame that expects no answer. `false` when the owner is not
    /// draining its socket, in which case nothing was queued.
    pub(super) fn tell(&self, frame: String) -> bool {
        self.outbound.send(frame).is_ok()
    }

    #[cfg(test)]
    pub(super) fn pending_count(&self) -> usize {
        self.pending.len()
    }

    /// Settle the request an `rpc_result` frame of `bytes` wire bytes answers.
    /// An unknown id is ignored: its caller timed out and was told so.
    pub(super) fn resolve(&mut self, frame: Value, bytes: usize) {
        let Some(id) = frame.get("id").and_then(Value::as_u64) else {
            return;
        };
        let Some(pending) = self.pending.remove(&id) else {
            return;
        };
        let result = if bytes > pending.max_response_bytes {
            Err("the desktop link response is too large".to_string())
        } else {
            match frame {
                Value::Object(mut fields) => fields
                    .remove("body")
                    .filter(|body| {
                        body.is_object() && body.get("ok").and_then(Value::as_bool).is_some()
                    })
                    .ok_or_else(|| {
                        "the desktop link returned an invalid response envelope; restart omp and reload the extension".to_string()
                    }),
                _ => Err("the desktop link returned an invalid response envelope; restart omp and reload the extension".to_string()),
            }
        };
        // The caller may have timed out between the lookup and this send.
        let _ = pending.reply.send(result);
    }
}

enum Admission {
    Sent(oneshot::Receiver<Result<Value, String>>),
    /// The owner's socket closed moments ago; it is expected back.
    Reconnecting,
    Refused(String),
}

#[derive(Debug)]
pub(crate) enum CallError {
    Unsent(String),
    Unconfirmed(String),
}

impl CallError {
    pub(super) fn reason(self) -> String {
        match self {
            Self::Unsent(reason) | Self::Unconfirmed(reason) => reason,
        }
    }
}

enum Pin {
    Binding(u64),
    Process(SourceIdentity),
}

impl Pin {
    fn matches(&self, identity: &SourceIdentity) -> bool {
        match self {
            Self::Binding(generation) => identity.source_id == *generation,
            Self::Process(previous) => {
                identity.source_id == previous.source_id || same_process(identity, previous)
            }
        }
    }
}

fn admit(
    session: &str,
    owner_pid: i32,
    method: Method,
    id: u64,
    frame: &mut Option<String>,
    pin: &Pin,
) -> Admission {
    let mut reg = registry();
    let reconnecting = matches!(pin, Pin::Process(_))
        && in_grace(&reg, session)
            .is_some_and(|lost| lost.pid == owner_pid && pin.matches(&lost.ended.identity));
    if reg
        .links
        .iter()
        .any(|(&pid, link)| pid != owner_pid && link.session == session)
    {
        return Admission::Refused(
            "conflicting live session owners; no command was dispatched".to_string(),
        );
    }
    let Some(link) = reg.links.get_mut(&owner_pid) else {
        return if reconnecting {
            Admission::Reconnecting
        } else {
            Admission::Refused(UNAVAILABLE.to_string())
        };
    };
    if link.session != session {
        return Admission::Refused("the desktop omp is attached to a different session; switch back to the active omp session or reload the extension".to_string());
    }
    if !pin.matches(&link.identity) {
        return Admission::Refused(UNAVAILABLE.to_string());
    }
    if let Some((capability, missing)) = method.requirement()
        && !link.capabilities.iter().any(|have| have == capability)
    {
        return Admission::Refused(missing.to_string());
    }
    if link.owner.pending.len() >= MAX_PENDING {
        return Admission::Refused(
            "the desktop omp has stopped answering requests; nothing was sent".to_string(),
        );
    }
    let Some(text) = frame.take() else {
        return Admission::Refused(UNAVAILABLE.to_string());
    };
    if let Err(text) = link.owner.outbound.send(text) {
        *frame = Some(text);
        return Admission::Refused(
            "the desktop omp is not reading requests; nothing was sent".to_string(),
        );
    }
    let (reply, answer) = oneshot::channel();
    link.owner.pending.insert(
        id,
        Pending {
            reply,
            max_response_bytes: method.max_response_bytes(),
        },
    );
    Admission::Sent(answer)
}

/// Keep pre-admission failures distinct from a missing acknowledgement.
pub(crate) async fn send_prompt(
    session: &str,
    owner_pid: i32,
    params: Value,
) -> Result<Value, CallError> {
    call_inner(session, owner_pid, "prompt", params, None).await
}

// A disconnected HTTP reader can drop the future before its timeout fires.
// Request ids are process-wide and never reused on a replacement link.
struct PendingGuard {
    pid: i32,
    id: Option<u64>,
}
impl Drop for PendingGuard {
    fn drop(&mut self) {
        if let Some(id) = self.id
            && let Some(link) = registry().links.get_mut(&self.pid)
        {
            link.owner.pending.remove(&id);
        }
    }
}

/// Ask the desktop omp `owner_pid`, which must be linked to `session`, to run
/// `method`, and return its `{ok, data | error, code}` reply.
///
/// A request that arrives while the owner is reconnecting waits for it, for
/// at most the reconnect grace.
///
/// # Errors
///
/// A sentence for the phone: the method is not one an owner serves, the
/// owner is not linked or lacks the capability, the request or its reply is
/// too large, or the owner did not answer in time. After a timeout or a lost
/// connection nothing confirms whether the request ran.
pub async fn call(
    session: &str,
    owner_pid: i32,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    call_inner(session, owner_pid, method, params, None)
        .await
        .map_err(CallError::reason)
}

/// Submit only to the exact binding that furnished the dialog or idle-close
/// check. A new hello may have changed the native request id or closed it.
pub(super) async fn call_bound(
    session: &str,
    owner_pid: i32,
    generation: u64,
    method: &str,
    params: Value,
) -> Result<Value, CallError> {
    call_inner(session, owner_pid, method, params, Some(generation)).await
}

/// Test-only: look up a desktop RPC method's required capability so HTTP
/// routing guardrails can verify both layers agree.
#[cfg(test)]
pub(crate) fn method_capability(name: &str) -> Option<Option<&'static str>> {
    Method::parse(name).map(|m| m.requirement().map(|(cap, _)| cap))
}

async fn call_inner(
    session: &str,
    owner_pid: i32,
    method: &str,
    params: Value,
    generation: Option<u64>,
) -> Result<Value, CallError> {
    let Some(method_kind) = Method::parse(method) else {
        return Err(CallError::Unsent(format!(
            "desktop control method {method:?} is not allowed"
        )));
    };
    if owner_pid <= 0 {
        return Err(CallError::Unsent(
            "the desktop omp's pid is invalid; restart omp and reload the extension".to_string(),
        ));
    }
    if !params.is_object() {
        return Err(CallError::Unsent(
            "desktop control params must be a JSON object".to_string(),
        ));
    }
    let pin = if let Some(generation) = generation {
        Pin::Binding(generation)
    } else {
        let reg = registry();
        let owner = reg
            .links
            .get(&owner_pid)
            .map(|link| &link.identity)
            .or_else(|| {
                in_grace(&reg, session)
                    .filter(|lost| lost.pid == owner_pid)
                    .map(|lost| &lost.ended.identity)
            })
            .ok_or_else(|| CallError::Unsent(UNAVAILABLE.to_string()))?;
        Pin::Process(owner.clone())
    };
    let id = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
    let text = serde_json::to_string(&json!({
        "type": "rpc",
        "id": id,
        "sessionPath": session,
        "method": method,
        "params": params,
    }))
    .map_err(|e| CallError::Unsent(format!("cannot serialize desktop control request: {e}")))?;
    if text.len() > method_kind.max_request_bytes() {
        return Err(CallError::Unsent(
            "desktop control request is too large".to_string(),
        ));
    }

    let mut frame = Some(text);
    let deadline = tokio::time::Instant::now() + RECONNECT_GRACE;
    let answer = loop {
        // Registered before the lookup, so a bind between the two still wakes.
        let bound = BOUND.notified();
        match admit(session, owner_pid, method_kind, id, &mut frame, &pin) {
            Admission::Sent(answer) => break answer,
            Admission::Refused(why) => return Err(CallError::Unsent(why)),
            Admission::Reconnecting => {}
        }
        if tokio::time::timeout_at(deadline, bound).await.is_err() {
            return Err(CallError::Unsent(UNAVAILABLE.to_string()));
        }
    };
    let mut guard = PendingGuard {
        pid: owner_pid,
        id: Some(id),
    };
    let started = tokio::time::Instant::now();
    let response = tokio::time::timeout(method_kind.timeout(), answer).await;
    crate::metrics::observe_ms("desktop_rpc_ms", started.elapsed().as_millis() as u64);
    crate::telemetry::record("link.rpc", || {
        json!({
            "chat": crate::telemetry::chat_id(session),
            "method": method,
            "ms": started.elapsed().as_millis() as u64,
            "ok": matches!(&response, Ok(Ok(Ok(_)))),
        })
    });
    if response.is_ok() {
        // resolve already removed the slot, or the link itself was dropped.
        // Disarm without acquiring a second exclusive registry lock.
        guard.id = None;
    }
    match response {
        Ok(Ok(result)) => result.map_err(CallError::Unconfirmed),
        Ok(Err(_)) => Err(CallError::Unconfirmed(
            "the desktop omp disconnected before answering; nothing confirms the request ran"
                .to_string(),
        )),
        Err(_) => Err(CallError::Unconfirmed(
            "the desktop omp did not answer in time; nothing confirms the request ran".to_string(),
        )),
    }
}

#[cfg(test)]
mod session_control_tests {
    use super::*;

    #[test]
    fn conversation_controls_require_an_advertised_desktop_capability() {
        for name in [
            "get_session_controls",
            "set_cost_caps",
            "set_auto_compaction",
            "set_cache_warming",
            "session_command",
        ] {
            let method = Method::parse(name).unwrap();
            assert_eq!(method.requirement().unwrap().0, "session_controls");
            let expected = if name == "session_command" {
                TREE_GOTO_TIMEOUT
            } else {
                TIMEOUT
            };
            assert_eq!(method.timeout(), expected);
        }
    }
}
