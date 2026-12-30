//! ChildManager — lazy-spawned `omp --mode rpc-ui` child processes.
//!
//! Each session has at most one live RPC child, spawned on demand by the first
//! write-path call (open/rpc/prompt/bash/abort/new_session). Children speak
//! line-delimited JSON on stdin/stdout (plan §Wire protocols):
//!
//! - requests are `{id, type, ...params}` on stdin;
//! - responses are correlated strictly by `id` — bash is background-dispatched
//!   child-side, so responses may arrive out of order and FIFO ordering must
//!   never be assumed;
//! - every non-response stdout frame is a session event, fanned out verbatim on
//!   a broadcast channel (`ChildEvent::Event`);
//! - oversized frames (>1MiB) arrive as `rpc_chunk` trains and are reassembled
//!   here before re-dispatch.
//!
//! Admission: reservations and successfully spawned children consume one slot
//! until successful owned wait. Logical routing/EOF never refunds a slot. At
//! the cap, admission may request one eligible idle retirement, but refuses
//! while that physical charge remains. In-flight boots share this count, and a
//! 10 s maintenance ticker reaps children idle past `child_idle_secs`, reaps
//! sooner (`child_unwatched_secs`) when no visible `/ws` viewer has the
//! session open, reaps idle unwatched children at once (oldest first) when
//! host `MemAvailable` drops below 800 MiB, and recycles non-streaming
//! children whose resident + swapped memory reaches `child_rss_mb` —
//! children cost ~281-430 MiB and used to live until LRU eviction or shutdown.
//! A reaped session respawns lazily on its next open/prompt.

use crate::{
    metrics,
    types::{BashResult, ChildEvent, SharedConfig},
};
mod admission;
mod agents;
mod busy;
mod call;
mod catalogue;
mod ephemeral;
mod extension;
mod follow;
mod fresh;
mod gate;
#[cfg(unix)]
mod handover;
mod monitor;
mod plan_transition;
mod process;
mod reap;
mod registered;
mod retarget;
mod rpc;
mod settle;
mod spare;
mod spawn;
mod teardown;

use admission::*;
pub use follow::Chat;
use follow::Ready;
pub use fresh::{StartModel, StartWith};
use gate::*;
#[cfg(unix)]
pub use handover::{Agents, HandedOver, reap_strays};
use monitor::*;
pub(crate) use reap::mem_mb;
use reap::*;
pub use rpc::DispatchError;
use rpc::*;
pub(crate) use teardown::HandoffRetirement;
use teardown::*;

use super::ui_dialog::{ChildAnswerError, PendingDialog};
pub use busy::{BusyState, BusyWork, wait_busy_change};
use ephemeral::Reservation;

use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::process::{Child as TokioChild, ChildStdin};
use tokio::sync::{Mutex as AsyncMutex, Notify, broadcast, oneshot, watch};
use tracing::{debug, info, warn};

// --- Timeouts & caps (plan §Wire protocols) --------------------------------
/// Bounds on the stderr tail attached to an unexpected child exit.
const STDERR_TAIL_LINES: usize = 4;
const STDERR_TAIL_CHARS: usize = 200;
/// `negotiate_protocol` is the first frame written to a child, and omp reads
/// stdin only once it has booted. This deadline therefore bounds the whole
/// cold start (runtime, extensions, MCP servers, model registry), not one
/// request. Under load a Pi hit the old 10 s limit before an idle session's
/// model change could even be sent. A child that exits during startup still
/// fails immediately when the reply channel closes.
const NEGOTIATE_TIMEOUT: Duration = Duration::from_secs(60);
const SUBSCRIBE_TIMEOUT: Duration = Duration::from_secs(5); // non-fatal on failure
const SWITCH_SESSION_TIMEOUT: Duration = Duration::from_secs(30);
const GET_STATE_TIMEOUT: Duration = Duration::from_secs(30);
/// Best-effort state refresh on re-open of an already-live child (server.ts parity).
const REFRESH_STATE_TIMEOUT: Duration = Duration::from_secs(10);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
/// Compaction is an LLM summarisation turn, minutes on a long session. Under
/// RPC_TIMEOUT the phone reported "took too long" at 30 s while omp went on
/// to compact anyway. Matches desktop_control's COMPACT_TIMEOUT.
const COMPACT_TIMEOUT: Duration = Duration::from_secs(300);
const PROMPT_TIMEOUT: Duration = Duration::from_secs(30);
/// A user `!cmd` has no deadline, exactly as in the TUI (omp's BashRunner
/// sets none): `!cargo test` may run for many minutes. A deadline here only
/// abandoned the RPC while the command kept running, which also fenced off
/// the `abort_bash` that Stop sends. Stop and the child's exit end it.
/// `Duration::MAX` is safe: tokio's `timeout` maps an overflowing deadline
/// to "never".
const USER_BASH_TIMEOUT: Duration = Duration::MAX;
/// Labels and plan toggles are short controls. Tree navigation can await a
/// human ask dialog and native LLM summarization; like user Bash it has no
/// daemon deadline. Stop/UI responses remain independently routable.
const EXTENSION_TIMEOUT: Duration = Duration::from_secs(30);
const TREE_MOVE_TIMEOUT: Duration = Duration::MAX;
const ABORT_TIMEOUT: Duration = Duration::from_secs(10);
/// /api/bash output cap (bytes).
const MAX_BASH_OUTPUT: usize = 256 * 1024;
/// maxReassembledFrameBytes from the ready frame.
const MAX_REASSEMBLED_BYTES: usize = 64 * 1024 * 1024;

/// Code carried by every answer that could not get an agent because each
/// slot in the pool holds a working one (`max_children`). A prompt that hits
/// it is held and sent when a slot frees; everything else is refused.
pub const AGENTS_BUSY: &str = "agents_busy";

/// The refusal a person reads when every agent slot is working.
pub fn agents_busy_sentence(cap: usize) -> String {
    if cap == 1 {
        "1 agent is working. Send again when it finishes, or stop it.".to_string()
    } else {
        format!("{cap} agents are working. Send again when one finishes, or stop one.")
    }
}

/// What a held prompt's receipt says while it waits for a free slot.
pub fn agents_busy_waiting_sentence(cap: usize) -> String {
    if cap == 1 {
        "Waiting for a free agent. 1 agent is working; this sends when it finishes.".to_string()
    } else {
        format!("Waiting for a free agent. {cap} agents are working; this sends when one finishes.")
    }
}

/// `Some(sentence)` when `error` is the pool-full refusal from this module.
/// The error string is `agents_busy: <sentence>`, so a caller that only
/// shows it still reads as a sentence once the code is stripped.
pub fn agents_busy_message(error: &str) -> Option<&str> {
    error
        .strip_prefix(AGENTS_BUSY)
        .and_then(|rest| rest.strip_prefix(": "))
}

/// How long a `prompt_result` with `sessionSettled: false` keeps the child
/// busy without the `session_settled` that should follow. omp emits that
/// frame once background jobs drain; the bound only protects the pool from a
/// child that never says so.
const BACKGROUND_WORK_MAX_MS: u64 = 2 * 60 * 60 * 1000;

/// Whether background work omp reported (a job or subagent still running
/// after the turn's `agent_end`) still counts. `since` is 0 when settled.
fn background_pending(since: u64, now: u64) -> bool {
    since != 0 && now.saturating_sub(since) < BACKGROUND_WORK_MAX_MS
}

/// How a phone prompt joins a turn that is already running. omp's TUI steers
/// on Enter while the agent works and queues as the alternative; pulse used
/// to hard-code follow-up, so a phone could never redirect a turn in flight.
/// An idle session ignores the mode: every delivery simply starts a turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PromptDelivery {
    Steer,
    Queue,
    Interrupt,
    /// An offline reply is never a steer. Preserve the condition even in the
    /// queue handed to the next daemon during an in-place update.
    IfUnchanged(Option<u64>),
}

pub(crate) const CHAT_CHANGED: &str = "This chat changed or is still running. Read the latest reply, then edit or discard this message.";

impl PromptDelivery {
    pub(crate) async fn reply_leaf(self, file: &str) -> Result<Option<String>, String> {
        let Self::IfUnchanged(expected) = self else {
            return Ok(None);
        };
        let revision = expected.ok_or_else(|| CHAT_CHANGED.to_owned())?;
        let path = std::path::PathBuf::from(file);
        crate::task::spawn_blocking(move || crate::sessions::jsonl::reply_leaf(&path, revision))
            .await
            .ok()
            .flatten()
            .map(Some)
            .ok_or_else(|| CHAT_CHANGED.to_owned())
    }

    /// `delivery` from `/api/prompt`. Absent means steer, matching the TUI;
    /// an unknown word is refused rather than guessed, because guessing
    /// wrong either aborts work the user wanted or ignores a redirect.
    pub fn from_wire(raw: Option<&str>) -> Result<Self, String> {
        match raw {
            None | Some("steer") => Ok(Self::Steer),
            Some("queue") => Ok(Self::Queue),
            Some("interrupt") => Ok(Self::Interrupt),
            Some(_) => Err("delivery must be steer, queue or interrupt".to_string()),
        }
    }

    /// RPC command and `streamingBehavior` for a daemon-hosted child.
    /// `abort_and_prompt` aborts and then prompts under the same request id,
    /// so the receipt correlation (`pulse-prompt:<commandId>`) is unchanged.
    ///
    /// A normal `prompt` always carries `streamingBehavior`. omp reads it only while
    /// its own turn is streaming (omp 18.8.6: `if (this.isStreaming) { const _
    /// = t?.streamingBehavior; if (!_) throw … }`) and an idle omp ignores it.
    /// Our `streaming` flag lags omp's (it flips on agent_start), so always
    /// sending it closes the "Agent is already processing" race. For the same
    /// reason an interrupt we see as idle steers: aborting is only chosen when
    /// we know a turn runs, and steering is the closest non-destructive mode.
    fn child_rpc(self, streaming: bool) -> (&'static str, Option<&'static str>) {
        match self {
            Self::Interrupt if streaming => ("abort_and_prompt", None),
            Self::Steer | Self::Interrupt => ("prompt", Some("steer")),
            Self::Queue => ("prompt", Some("followUp")),
            Self::IfUnchanged(_) => ("prompt", None),
        }
    }

    /// `deliverAs` for the desktop extension (extensions/omp-pulse-control.ts).
    /// Newer extensions advertise `interrupt_prompt` and abort-and-prompt on
    /// `"interrupt"`; older extensions fall back to `"followUp"` so the message
    /// is kept without touching running work.
    pub fn bridge_deliver_as(self) -> &'static str {
        self.bridge_deliver_as_for(false)
    }

    pub fn bridge_deliver_as_for(self, supports_interrupt: bool) -> &'static str {
        match self {
            Self::Steer => "steer",
            Self::IfUnchanged(_) => "ifUnchanged",
            Self::Interrupt if supports_interrupt => "interrupt",
            Self::Queue | Self::Interrupt => "followUp",
        }
    }
}

/// Which phone control `ChildManager::phone_control` runs in the child
/// extension (src/omp/child/extension.rs).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PhoneControl {
    /// Enter/leave plan mode: `{enabled: bool}` → `{enabled, planFilePath?}`.
    Plan,
    /// Move the conversation back in place: `{entryId}` → `{cancelled, editorText?}`.
    TreeMove,
    /// Set or clear an entry label: `{entryId, label}` → `{label}`.
    Label,
    /// Read the live owner's effective keyword settings and enabled tools.
    PromptConfig,
    /// Read only models valid in this session's model-mention scope.
    ModelMentionChoices,
    /// Read spending and runtime-only settings from the live conversation.
    SessionControls,
    /// Replace the active conversation's two USD thresholds.
    CostCaps,
    /// Select a service tier for the owner's current model.
    ModelSpeed,
    /// Put what one of Director's jobs found into its conversation, without a
    /// turn: `{content, details}`.
    JobReport,
}

/// Out-of-band tree cancellation uses native UI responses, which bypass OMP's
/// serialized prompt queue. The latch covers Stop arriving before its frame.
#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
struct TreeCancellation {
    request_id: Option<String>,
    stop_requested: bool,
}

/// One live `omp --mode rpc-ui` child.
struct Child {
    /// Lock order: registry -> gate -> binding/UI/cache. Never held across await.
    gate: Mutex<ChildGate>,
    /// Session path this child is bound to; empty while a `new_session` child
    /// has not yet produced its sessionFile.
    session: Mutex<String>,
    /// The session files its conversation was in before this one, oldest first
    /// (src/omp/child/follow.rs). A phone may still have one of them open.
    came_from: Mutex<Vec<String>>,
    /// OS pid, captured at spawn (used for SIGTERM).
    pid: i32,
    source_id: u64,
    binding_epoch: AtomicU64,
    source_sequence: AtomicU64,
    process_start: u64,
    /// The `--cwd` it was spawned in (its project). Command catalogues are
    /// per project, so any live child here can answer one for a session it
    /// is not bound to (see [`Self::serves`]).
    cwd: String,
    /// Its chat has moved to another folder since.
    changed_folder: AtomicBool,
    /// A child can serve model discovery only for the credential store it booted with.
    model_inputs_at_spawn: Option<u64>,
    /// Which version of the helper extension it loaded (src/omp/child/extension.rs).
    helper: String,
    /// Ephemeral lane only: preserves its existing monitor-owned wait.
    proc: Mutex<Option<TokioChild>>,
    /// Registered handle and charge also retained by the manager registry.
    physical: Option<Arc<registered::Owner<process::Process>>>,
    /// Serializes all stdin writes so frames never interleave mid-line.
    stdin: Arc<AsyncMutex<ChildStdin>>,
    alive: AtomicBool,
    /// Boots and one-shot RPC scopes are work even between protocol frames.
    unrouted_work: AtomicBool,
    /// Its extension reports the queue, with the id of each message.
    tells_queue: AtomicBool,
    streaming: AtomicBool,
    /// Native get_state.isCompacting includes manual /handoff work, which
    /// acknowledges before finishing and need not start an agent turn.
    compacting: AtomicBool,
    /// Unix ms of a `prompt_result` with `sessionSettled: false` (a job or
    /// subagent still running after the turn ended), 0 once omp sends
    /// `session_settled`. Such a child is busy: stopping it loses the job.
    background_since: AtomicU64,
    /// Unix ms of the latest `btw_record` whose latest turn is `running` (a
    /// side question being answered), 0 once one ends. A side question runs
    /// beside the turn, so an otherwise idle child is still busy: reaping or
    /// evicting it would cut the answer off mid-stream.
    btw_since: AtomicU64,
    /// Unix ms of the latest `loop_updated` that left loop mode running, 0
    /// otherwise. omp holds a loop only in memory and re-sends its prompt
    /// between turns, so stopping such a child ends the loop unasked.
    loop_since: AtomicU64,
    /// Same for a loop waiting for its prompt or paused. Nothing is running,
    /// so the child is not busy, but idle clocks alone must not end the loop.
    loop_held_since: AtomicU64,
    /// The voice call on this child, if any. A call is busy even while
    /// everyone is quiet: stopping the child would cut it off.
    call: Mutex<call::CallLine>,
    /// Only an idle child's sole pending prompt can be correlated with an
    /// unlabelled agent lifecycle. Overlapping pre-start prompts invalidate
    /// that inference; queued follow-ups retain their RPC receipt only.
    active_prompt: Mutex<PromptLifecycle>,
    /// Monotonic-ish "last used" stamp (unix ms) for LRU eviction.
    last_active: AtomicU64,
    /// When this child was registered (unix ms). Admission control refuses to
    /// evict a child younger than `MIN_CHILD_LIFETIME_MS`: without that floor a
    /// burst of opens at the cap evicts children the other requests have just
    /// booted, and the pool thrashes instead of settling. Measured: twelve
    /// simultaneous opens at cap 3 against large sessions never converged
    /// (killed at 900 s) because every arrival evicted a 2.5 s boot.
    spawned_at: AtomicU64,
    /// Last maintenance pass (unix ms) that saw a `/ws` viewer on this
    /// child's session. The unwatched-reap clock runs from the later of this
    /// and `last_active`.
    last_viewed: AtomicU64,
    // get_state cache (ordered response application) — surfaced via cached_state()/is_streaming()
    // and, for the session listing, live_rows().
    session_name: Mutex<String>,
    model: Mutex<String>,
    /// Configured selector from native change receipts or the owner extension's
    /// lifecycle snapshot; get_state itself reports only the effective effort.
    configured_thinking: Mutex<Option<String>>,
    model_fallback: Mutex<Option<Value>>,
    retained_agents: Mutex<agents::RetainedAgents>,
    message_count: Mutex<u64>,
    /// `contextUsage.percent` from get_state (0-100, rounded; None until the
    /// child reports one — models without a context window never do). The
    /// listing's `ctxPercent` row field comes from here so the phone can warn
    /// "at 95%, about to compact" without opening the session.
    context_percent: Mutex<Option<u32>>,
    /// Still-open dialogs keyed by the native request id. Hold the questions
    /// for phone replays and, for native forms, the field map for the reply.
    /// A pipe handoff reserves the dialog but only omp settlement retires it.
    pending_ui: Mutex<HashMap<String, PendingDialog>>,
    /// Set by the monitor before rejecting any RPCs on a startup exit.
    boot_failure: OnceLock<String>,
    /// Private extension marker (`omp-pulse-dialog-scope`): every dialog raised
    /// between its begin and end belongs to that scope, so the end settles them
    /// all. Older omp versions ask one dialog per form field.
    dialog_scope: Mutex<Option<String>>,
    /// The `ask` tool call now executing, from its `tool_execution_start` to
    /// its `tool_execution_end`. It identifies the native form or all of an
    /// older omp's per-field dialogs so the result settles precisely that ask.
    ask_call: Mutex<Option<String>>,
    tree_cancel: Mutex<TreeCancellation>,
    feedback: Mutex<crate::omp::ui_feedback::Feedback>,
    /// Phone-control commands sent to the child extension, awaiting its
    /// `setStatus` reply (src/omp/child/extension.rs), keyed by request id.
    extension_replies: Mutex<HashMap<String, oneshot::Sender<Value>>>,
    /// The extension's commands were seen in this child's catalogue. Checked
    /// once per child: an unloaded extension would turn a control prompt
    /// into a message to the model.
    extension_ready: AtomicBool,
    /// Partial rpc_chunk trains, keyed by chunkId.
    chunks: Mutex<HashMap<String, ChunkAcc>>,
    /// Asks the monitor for the child's output (`monitor::fall_silent`), and
    /// says whom to give it to.
    hush: Notify,
    silence: Mutex<Option<oneshot::Sender<monitor::Output>>>,
    /// The manager's busy-watcher wake (src/omp/child/busy.rs), poked after
    /// every write that can flip [`child_busy_locked`].
    busy_wake: Arc<Notify>,
    /// Wakes this child's settler (src/omp/child/settle.rs), its only waiter.
    doubt: Notify,
    /// Wakes every send waiting for the gate to reopen, or for the child to go.
    settled: Notify,
}

impl Child {
    /// Whether it can answer for, or be switched to, another chat of project
    /// `cwd`. One that went to another folder with its chat loaded its settings,
    /// skills and tools here and works there, so it is right for neither.
    fn serves(&self, cwd: &str) -> bool {
        self.cwd == cwd && !self.changed_folder.load(Ordering::SeqCst)
    }

    /// Whether what it says of its commands holds for the chats of `cwd`.
    /// Director's own agent runs in the home folder, and without the extensions,
    /// skills and tools that a chat there has.
    fn speaks_for(&self, cwd: &str) -> bool {
        self.serves(cwd)
            && !crate::sessions::jsonl::is_director_session(std::path::Path::new(
                lock_poisoned(&self.session).as_str(),
            ))
    }
}

/// Busy = stopping or retargeting this child abandons someone's work: a live
/// turn, an accepted prompt whose turn has not started yet, background work
/// omp said is still running after the turn, a side question being answered,
/// a voice call, a dialog awaiting a phone answer, an RPC in flight (a user `bash` has no
/// deadline), or a phone control the extension is still running (`!!` runs
/// as long as a `bash`; its RPC is acknowledged before the command starts).
/// Eviction, reaping, recycling and retargeting all skip a busy child.
fn child_busy(c: &Child, now: u64) -> bool {
    let gate = lock_poisoned(&c.gate);
    child_busy_locked(c, &gate, now)
}

/// Called only while the shared gate is held: observations and admissions
/// cannot race the final eligibility decision or signal submission.
fn child_busy_locked(c: &Child, gate: &ChildGate, now: u64) -> bool {
    !gate.quiescent() || child_working_locked(c, gate, now)
}

/// The part of busy that is real work, as opposed to calls nobody answered:
/// what decides whether a child in doubt may be replaced.
fn child_working_locked(c: &Child, gate: &ChildGate, now: u64) -> bool {
    gate.call_running()
        || c.streaming.load(Ordering::SeqCst)
        || c.compacting.load(Ordering::SeqCst)
        || lock_poisoned(&c.active_prompt).outstanding(now)
        || background_pending(c.background_since.load(Ordering::SeqCst), now)
        || background_pending(c.btw_since.load(Ordering::SeqCst), now)
        || background_pending(c.loop_since.load(Ordering::SeqCst), now)
        || lock_poisoned(&c.call).busy()
        || !lock_poisoned(&c.pending_ui).is_empty()
        || !lock_poisoned(&c.extension_replies).is_empty()
}

fn child_identity(child: &Child) -> crate::authority::session_state::SourceIdentity {
    crate::authority::session_state::SourceIdentity {
        kind: crate::authority::session_state::SourceKind::Child,
        source_id: child.source_id,
        binding_epoch: child.binding_epoch.load(Ordering::SeqCst),
        pid: Some(child.pid),
        process_start: Some(child.process_start),
    }
}

fn child_source_stamp(child: &Child) -> crate::authority::session_state::SourceStamp {
    crate::authority::session_state::SourceStamp {
        identity: child_identity(child),
        sequence: child.source_sequence.fetch_add(1, Ordering::SeqCst) + 1,
    }
}

fn child_projection_stamp(child: &Child) -> crate::authority::session_state::SourceStamp {
    crate::authority::session_state::SourceStamp {
        identity: child_identity(child),
        // Reads observe, but never consume, the adapter event sequence.
        sequence: child.source_sequence.load(Ordering::SeqCst),
    }
}

fn child_bound_stamp(child: &Child) -> (String, crate::authority::session_state::SourceStamp) {
    let binding = lock_poisoned(&child.session);
    let session = binding.clone();
    let stamp = child_source_stamp(child);
    (session, stamp)
}

/// Accumulator for one `rpc_chunk` frame train.
struct ChunkAcc {
    started: Instant,
    expected: usize,
    count: usize,
    parts: Vec<Option<Vec<u8>>>,
    received: usize,
    /// Sum of decoded part lengths (cap guard).
    bytes: usize,
}

/// Lazy child process manager. All methods are safe to call concurrently;
/// internal locks are held only for brief critical sections.
pub struct ChildManager {
    config: SharedConfig,
    tx: broadcast::Sender<ChildEvent>,
    /// session_path -> live child (Arc'd so the monitor can outlive callers).
    children: Arc<Mutex<HashMap<String, Arc<Child>>>>,
    /// Coalescing gate per session path: one in-flight spawn per path
    /// (server.ts `opening` map).
    opening: Arc<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>>,
    /// One scalar for reservations and retained physical charges, including
    /// booting, routed, ephemeral and logically finished unreaped children.
    occupied: Arc<AtomicUsize>,
    /// How many agents there may be, if somebody has chosen since the start. Zero:
    /// as `Config::max_children` has it.
    chosen_cap: AtomicUsize,
    physical: Arc<registered::Registry<process::Process>>,
    /// Serialize the full-pool decision and one victim stop submission.
    admission: Mutex<()>,
    /// Serializes idle-child retargeting (`switch_session` re-use): two
    /// concurrent at-cap opens must not both pick the same child.
    retarget_lock: AsyncMutex<()>,
    /// Chats named here that no agent has opened yet, newest last
    /// (src/omp/child/fresh.rs).
    fresh: Mutex<Vec<fresh::FreshChat>>,
    /// An agent for the chat that somebody is about to begin
    /// (src/omp/child/spare.rs). Locked before `admission`, never after it.
    spare: Mutex<Option<spare::Spare>>,
    /// When another omp was last found to hold a chat somebody only looked at.
    held: Mutex<HashMap<String, Instant>>,
    /// Process-wide rpc id counter (r1, r2, …).
    next_id: AtomicU64,
    next_source_id: AtomicU64,
    shutting_down: AtomicBool,
    /// Every agent is on its way to the next daemon (src/omp/child/handover.rs).
    handing_over: AtomicBool,
    /// "Does any client have this session open?" — wired from the WS hub by
    /// main.rs. Unset means unknown, and every child counts as watched, so
    /// only the idle TTL applies.
    viewers: std::sync::OnceLock<crate::sessions::watcher::Audience>,
    /// Weak inventory of every spawned child, including boots and one-shot
    /// RPC children which never enter the session routing map.
    work_children: Arc<Mutex<Vec<std::sync::Weak<Child>>>>,
    /// Active non-OMP CPU work, currently ASR warm-up and transcription.
    extra_work: Arc<AtomicUsize>,
    /// Shared with every child: pokes the busy watcher.
    busy_wake: Arc<Notify>,
    busy_rx: watch::Receiver<BusyState>,
    /// Fired by the single route registration path to unpark maintenance.
    child_added: Notify,
    /// 256-bit internal token passed ONLY to Director children so
    /// the Director extension can call the daemon's loopback Control endpoints
    /// without storing secrets on disk or sharing the owner/admin token. Made
    /// anew by each daemon that starts, and kept by one that takes over agents.
    director_token: Mutex<String>,
    /// Bound loopback base URL (`http://127.0.0.1:<port>`) set once the HTTP
    /// listener binds in `main.rs` (or test harnesses).
    director_loopback: OnceLock<String>,
}

/// The right to open one session. Fields drop in order: the cleanup counts
/// the waiters that remain once this one has let go of the lock.
struct Opening<'a> {
    _turn: tokio::sync::OwnedMutexGuard<()>,
    _cleanup: OpenGateCleanup<'a>,
}

/// Keep the per-session lock through concurrent retries, but not after the
/// last waiter leaves (including when its HTTP request is cancelled).
struct OpenGateCleanup<'a>(&'a ChildManager, &'a str);

impl Drop for OpenGateCleanup<'_> {
    fn drop(&mut self) {
        let mut opening = lock_poisoned(&self.0.opening);
        if opening
            .get(self.1)
            .is_some_and(|gate| Arc::strong_count(gate) == 1)
        {
            opening.remove(self.1);
        }
    }
}

/// A disconnected caller drops the handshake future, including its timeout.
/// Until registration the reaper cannot see this child. Ask the monitor to
/// retire it; only its existing wait can release the physical slot.
struct BootGuard<'a>(&'a Child);

impl Drop for BootGuard<'_> {
    fn drop(&mut self) {
        let child = self.0;
        if child.unrouted_work.load(Ordering::SeqCst) {
            stop_unrouted(child);
        }
    }
}

/// Ask a child that is on no route to stop.
fn stop_unrouted(child: &Child) {
    let mut gate = lock_poisoned(&child.gate);
    if child.alive.load(Ordering::SeqCst) && term_proc(child) {
        gate.phase = ChildPhase::Terminating;
        gate.intended_exit = Some(Exit::Planned);
        if let Some(owner) = &child.physical {
            // It writes to the file as it exits. The next open waits
            // for that instead of taking it for another program.
            owner.finish(vec![lock_poisoned(&child.session).clone()]);
        }
        child.gate_changed();
    }
}

/// Where a prompt went: the agent that took it, and the session file it is in.
/// That is a copy of the one asked for when omp could not write the original.
#[derive(Debug)]
pub struct Sent {
    pub session: String,
    pub source: crate::authority::session_state::SourceIdentity,
    /// Everything since the prompt was written. Waiting for an agent first can
    /// take longer than the channel remembers.
    pub events: broadcast::Receiver<ChildEvent>,
}

/// Initial slash-command acknowledgement: text printed so far and whether the
/// command invoked the agent. Background handlers may print more afterwards.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandRun {
    pub output: String,
    pub agent_invoked: bool,
}

/// Collect only output already observed from this exact process/session
/// binding. OMP 18.10.4's command_output has no request id or completion flag:
/// this response is never evidence that a background command finished. The
/// monitor retains later output in bounded feedback for this conversation.
/// The monitor has already removed terminal escapes for live and retained output.
fn command_run(
    events: &mut broadcast::Receiver<ChildEvent>,
    identity: &crate::authority::session_state::SourceIdentity,
    response_data: &Value,
) -> CommandRun {
    let mut output = String::new();
    loop {
        match events.try_recv() {
            Ok(ChildEvent::Event {
                event,
                source: Some(source),
                ..
            }) if &source.identity == identity
                && event.get("type").and_then(Value::as_str) == Some("command_output") =>
            {
                if let Some(text) = event.get("text").and_then(Value::as_str) {
                    if !output.is_empty() {
                        output.push('\n');
                    }
                    output.push_str(text);
                }
            }
            Ok(_) | Err(broadcast::error::TryRecvError::Lagged(_)) => {}
            Err(_) => break,
        }
    }
    CommandRun {
        output,
        agent_invoked: response_data
            .get("agentInvoked")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }
}

/// Live-child enrichment for `/api/sessions`: cached model, message count and
/// context, plus running subagents for the listing's live overlay.
#[derive(Debug, Clone)]
pub struct LiveRow {
    /// Provider-qualified model id ("" until the child reports one).
    pub model: String,
    /// Cached `messageCount` (0 until the child reports one).
    pub message_count: u64,
    /// Cached `contextUsage.percent`, rounded and clamped to 0-100; None
    /// until the child reports it (models without a context window never
    /// do), in which case the row's `ctxPercent` stays omitted.
    pub ctx_percent: Option<u32>,
    /// Running workers keep the row in the live overlay after its turn ends.
    pub active_agents: u32,
}

impl ChildManager {
    pub fn new(config: SharedConfig) -> Arc<Self> {
        // Startup refile of sessions stranded at the sessions ROOT by the old
        // `--session-dir <root>` spawn override (measured: 87 real sessions,
        // largest 8.5 MB, invisible to the phone AND to `omp resume` — both
        // list one level deep). Runs synchronously here so the first
        // /api/sessions scan starts clean; a file held open by a live writer
        // is deliberately left in place and refiled on the next restart.
        let refile =
            crate::sessions::jsonl::refile_root_sessions(&config.sessions_root, &config.home);
        info!(
            moved = refile.moved,
            skipped = refile.skipped,
            "refiled root-level session files into per-project directories"
        );
        // Written now so a stale copy from an older daemon is replaced (and
        // pruned) before the first child boots; every spawn re-checks it.
        if let Some(path) = extension::materialize(&config.paths.state_dir) {
            info!(path = %path.display(), "phone-control extension ready for omp children");
        }
        let children = Arc::new(Mutex::new(HashMap::new()));
        let work_children = Arc::new(Mutex::new(Vec::new()));
        let extra_work = Arc::new(AtomicUsize::new(0));
        let busy_wake = Arc::new(Notify::new());
        let (busy_tx, busy_rx) = watch::channel(BusyState::default());
        let fresh = fresh::load(&config.state_dir);
        let mgr = Arc::new(Self {
            chosen_cap: AtomicUsize::new(0),
            config,
            tx: broadcast::channel(1024).0,
            children: Arc::clone(&children),
            opening: Arc::new(Mutex::new(HashMap::new())),
            occupied: Arc::new(AtomicUsize::new(0)),
            physical: Arc::new(registered::Registry::new()),
            admission: Mutex::new(()),
            retarget_lock: AsyncMutex::new(()),
            fresh: Mutex::new(fresh),
            spare: Mutex::new(None),
            held: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(0),
            next_source_id: AtomicU64::new(1),
            shutting_down: AtomicBool::new(false),
            handing_over: AtomicBool::new(false),
            viewers: std::sync::OnceLock::new(),
            work_children: Arc::clone(&work_children),
            extra_work: Arc::clone(&extra_work),
            busy_wake: Arc::clone(&busy_wake),
            busy_rx,
            child_added: Notify::new(),
            director_token: Mutex::new(format!(
                "{:032x}{:032x}",
                rand::random::<u128>(),
                rand::random::<u128>()
            )),
            director_loopback: OnceLock::new(),
        });
        // Self-contained maintenance ticker (cap trim / idle reap / RSS
        // recycle). main.rs is another slice's file and must not change for
        // this to run; `new` is only ever called from `main` inside the tokio
        // runtime, so spawn cannot panic here.
        tokio::spawn(maintenance_ticker(Arc::clone(&mgr)));
        tokio::spawn(busy::busy_watcher(
            work_children,
            extra_work,
            busy_wake,
            busy_tx,
        ));
        mgr
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ChildEvent> {
        self.tx.subscribe()
    }

    /// A sender into the same event stream the router consumes. The desktop
    /// bridge publishes the desktop omp's own events here, so a desktop turn
    /// reaches the phone through exactly the pipeline a child turn does
    /// (delta encoding, listing refresh, completion push).
    pub fn event_sender(&self) -> broadcast::Sender<ChildEvent> {
        self.tx.clone()
    }

    /// Install the viewer predicate the unwatched reaper consults. Called once
    /// at boot; a second call is ignored (the hub never changes).
    pub fn set_viewers(&self, viewers: crate::sessions::watcher::Audience) {
        let _ = self.viewers.set(viewers);
    }

    /// Record the daemon's bound HTTP loopback URL so Director children can reach
    /// the daemon's Control APIs even when bound to an ephemeral port.
    pub fn set_director_loopback(&self, addr: std::net::SocketAddr) {
        let host = match addr.ip() {
            std::net::IpAddr::V4(ip) if ip.is_unspecified() => "127.0.0.1".to_string(),
            std::net::IpAddr::V4(ip) => ip.to_string(),
            std::net::IpAddr::V6(ip) if ip.is_unspecified() || ip.is_loopback() => {
                "[::1]".to_string()
            }
            std::net::IpAddr::V6(ip) => format!("[{ip}]"),
        };
        let _ = self
            .director_loopback
            .set(format!("http://{host}:{}", addr.port()));
    }

    /// Constant-time check for the daemon's ephemeral internal Director token.
    pub fn matches_director_token(&self, token: &str) -> bool {
        use subtle::ConstantTimeEq;
        let own = lock_poisoned(&self.director_token);
        !own.is_empty()
            && own.len() == token.len()
            && bool::from(own.as_bytes().ct_eq(token.as_bytes()))
    }

    pub(super) fn director_base_url(&self) -> String {
        if let Some(url) = self.director_loopback.get() {
            return url.clone();
        }
        let host = if self.config.host == "0.0.0.0" || self.config.host.is_empty() {
            "127.0.0.1"
        } else if self.config.host == "::" || self.config.host == "::1" {
            "[::1]"
        } else {
            self.config.host.as_str()
        };
        format!("http://{host}:{}", self.config.port)
    }

    pub fn is_streaming(&self, session_path: &str) -> bool {
        self.child(session_path)
            .map(|c| c.streaming.load(Ordering::SeqCst))
            .unwrap_or(false)
    }

    /// Whether the agent has stopped, and work in the background may wake it.
    pub fn awaits_work(&self, session_path: &str) -> bool {
        self.child(session_path)
            .is_some_and(|c| c.background_since.load(Ordering::SeqCst) != 0)
    }

    /// Sessions whose daemon child is mid-turn or on a voice call. These are
    /// exactly what a daemon restart cuts off (desktop-bridged and terminal
    /// turns run in their own processes and survive it), so the deploy script
    /// waits on this list rather than on every "streaming" row in the listing.
    pub fn cut_off_by_restart(&self) -> Vec<String> {
        lock_poisoned(&self.children)
            .iter()
            .filter(|(_, c)| {
                c.alive.load(Ordering::SeqCst)
                    && (c.streaming.load(Ordering::SeqCst) || lock_poisoned(&c.call).busy())
            })
            .map(|(path, _)| path.clone())
            .collect()
    }

    /// Who the agent of this session is, for what it says to be told from what
    /// another one says.
    #[cfg(unix)]
    pub(crate) fn identity(
        &self,
        session_path: &str,
    ) -> Option<crate::authority::session_state::SourceIdentity> {
        self.child(session_path).map(|child| child_identity(&child))
    }

    pub fn has_child(&self, session_path: &str) -> bool {
        self.child(session_path).is_some()
    }

    /// OS pid of the live child bound to this session. The laptop handoff
    /// (`handoff.rs`) needs it to wait for the child to EXIT, not merely be
    /// told to: omp flushes the session on SIGTERM, so a TUI started before
    /// the pid is gone would be a second writer.
    pub fn pid_for(&self, session_path: &str) -> Option<i32> {
        self.child(session_path)
            .map(|c| c.pid)
            .filter(|pid| *pid > 0)
    }

    /// Number of currently alive children (feeds the `/api/status` snapshot).
    pub fn live_count(&self) -> usize {
        lock_poisoned(&self.children)
            .values()
            .filter(|c| c.alive.load(Ordering::SeqCst))
            .count()
    }

    /// OS pids of every omp of ours that has not ended (0/unset pids skipped).
    /// Feeds the session-file guard so it never mistakes our own writers for
    /// foreign owners. One that is still booting, or was given up on while it
    /// did, has declared itself in the owner file but is on no route.
    pub fn live_pids(&self) -> Vec<i32> {
        lock_poisoned(&self.work_children)
            .iter()
            .filter_map(std::sync::Weak::upgrade)
            .filter(|c| c.alive.load(Ordering::SeqCst))
            .map(|c| c.pid)
            .filter(|pid| *pid > 0)
            .collect()
    }

    /// How many agents there may be (feeds /api/status).
    pub fn cap(&self) -> usize {
        match self.chosen_cap.load(Ordering::SeqCst) {
            0 => self.config.max_children,
            chosen => chosen,
        }
    }

    /// From now on so many. With fewer than there are, the next ones wait: nobody is
    /// stopped for it.
    pub fn set_cap(&self, limit: usize) {
        self.chosen_cap.store(limit.max(1), Ordering::SeqCst);
    }

    /// The pool-full refusal, worded for a person, behind the `agents_busy`
    /// code (see [`agents_busy_message`]).
    pub fn busy_error(&self) -> String {
        format!("{AGENTS_BUSY}: {}", agents_busy_sentence(self.cap()))
    }

    /// Whether an open for this session could get a child right now: it has
    /// one, a slot is free, or some child is idle (retargeted or evicted for
    /// it). Retained stopping/EOF charges can also make the pool unavailable.
    /// Racy by nature; callers use it to skip doomed work,
    /// never as a guarantee.
    pub fn can_admit(&self, session_path: &str) -> bool {
        // A spare is given up for whoever asks (`try_reserve`).
        if self.has_child(session_path) || self.has_spare() {
            return true;
        }
        let room = self.room(Some(session_path));
        if slots_free(self.occupied.load(Ordering::SeqCst), room) > 0 {
            return true;
        }
        let map = lock_poisoned(&self.children);
        let now = now_ms();
        // Director's agent gives its place to no other chat (`retire_lru_candidate`).
        let own = admission::is_directors_own(session_path);
        map.iter().any(|(path, child)| {
            child.alive.load(Ordering::SeqCst)
                && !child_busy(child, now)
                && (own || !admission::is_directors_own(path))
        })
    }

    /// Sum of live children's (VmRSS, VmSwap) in MiB. Children dominate
    /// daemon memory (~260-430 MiB each), so this is what an operator wants on
    /// /api/status; on the phone zram holds a share of it as swap.
    pub fn total_mem_mb(&self) -> (u64, u64) {
        self.live_pids()
            .iter()
            .filter_map(|pid| mem_mb(*pid))
            .fold((0, 0), |(rss, swap), (r, s)| (rss + r, swap + s))
    }

    /// Pool snapshot for /api/status: occupancy, RSS, and the lifetime
    /// counters behind the reap/recycle/evict decisions.
    pub fn stats(&self) -> serde_json::Value {
        let counter = |name: &'static str| -> u64 {
            metrics::snapshot()["counters"][name].as_u64().unwrap_or(0)
        };
        let (rss_mb, swap_mb) = self.total_mem_mb();
        let alive = self.live_count();
        let occupied = self.occupied.load(Ordering::SeqCst);
        json!({
            "alive": alive,
            "occupied": occupied,
            // Legacy projection: charged slots outside live routes, now also
            // including stopped/EOF owners waiting for reap. Snapshots race.
            "in_flight": occupied.saturating_sub(alive),
            "cap": self.cap(),
            "rss_mb": rss_mb,
            "swap_mb": swap_mb,
            "reaped_idle": counter("child_reaped_idle"),
            "reaped_unwatched": counter("child_reaped_unwatched"),
            "reaped_pressure": counter("child_reaped_pressure"),
            "recycled_rss": counter("child_recycled_rss"),
            "cap_blocked": counter("child_cap_blocked"),
            "cap_refused": counter("child_cap_refused"),
            "evicted": counter("child_evict"),
            "retargeted": counter("child_retarget"),
        })
    }

    /// True while the child has at least one open `extension_ui_request`
    /// awaiting a phone response (feeds "needs input" push decisions). False
    /// when no child is alive for the path.
    pub fn pending_ui_request(&self, session_path: &str) -> bool {
        self.child(session_path)
            .map(|c| {
                lock_poisoned(&c.pending_ui)
                    .values()
                    .any(PendingDialog::waiting)
            })
            .unwrap_or(false)
    }

    /// Every session whose child is blocked on a phone answer. The inbox shows a
    /// waiting marker from this, so a question does not stay invisible until the
    /// user happens to open that conversation. A dialog already answered from a
    /// phone (`pulseDelivery`) is not waiting for anyone: it stays pending only
    /// until omp proves it settled, and counting it kept a session under
    /// "Needs you" after its last question was answered.
    pub fn sessions_awaiting_ui(&self) -> Vec<String> {
        let children = lock_poisoned(&self.children);
        children
            .iter()
            .filter(|(_, c)| {
                lock_poisoned(&c.pending_ui)
                    .values()
                    .any(PendingDialog::waiting)
            })
            .map(|(path, _)| path.clone())
            .collect()
    }

    /// Clone the full payloads of every still-open `extension_ui_request`
    /// dialog for the session's child, so a newly attached client can
    /// re-render dialogs that predate its connection (a phone reload must
    /// not strand a pending prompt). Empty when the child or session is
    /// unknown.
    pub fn pending_ui_requests(&self, session_path: &str) -> Vec<Value> {
        let Some(child) = self.child(session_path) else {
            return Vec::new();
        };
        let now = now_ms();
        lock_poisoned(&child.pending_ui)
            .values()
            .map(|stored| stored.replay(now))
            .collect()
    }

    /// Authoritative nonblocking feedback for this process/session binding.
    pub fn feedback_snapshot(&self, session_path: &str) -> Value {
        self.child(session_path)
            .map(|child| lock_poisoned(&child.feedback).snapshot(now_ms()))
            .unwrap_or_else(|| json!({"type": "extension_ui_snapshot", "requests": []}))
    }

    /// Cached get_state fields for /api/open enrichment:
    /// `(sessionName, model, messageCount, isStreaming)`.
    /// The session listing uses [`Self::live_rows`], which adds the context
    /// percent the phone needs for its "about to compact" warning.
    pub fn cached_state(&self, session_path: &str) -> Option<(String, String, u64, bool)> {
        let c = self.child(session_path)?;
        let name = lock_poisoned(&c.session_name).clone();
        let model = lock_poisoned(&c.model).clone();
        let message_count = *lock_poisoned(&c.message_count);
        let streaming = c.streaming.load(Ordering::SeqCst);
        Some((name, model, message_count, streaming))
    }
    pub fn source_snapshot(
        &self,
        session_path: &str,
    ) -> Option<crate::authority::session_state::SourceStamp> {
        let child = self.child(session_path)?;
        Some(child_projection_stamp(&child))
    }
    pub fn authority_snapshot(
        &self,
        session_path: &str,
    ) -> Option<(crate::authority::session_state::SourceStamp, bool, u32)> {
        let child = self.child(session_path)?;
        let binding = lock_poisoned(&child.session);
        if binding.as_str() != session_path || !child.alive.load(Ordering::SeqCst) {
            return None;
        }
        let stamp = child_projection_stamp(&child);
        let streaming = child.streaming.load(Ordering::SeqCst);
        let active_agents = lock_poisoned(&child.retained_agents).running();
        Some((stamp, streaming, active_agents))
    }

    /// Enrichment map for the session listing: session path -> [`LiveRow`] for
    /// every live child, built with ONE registry lock (O(live children)) so a
    /// listing serialization pays O(live children) total — never O(sessions)
    /// registry work. Sessions without a live child are absent from the map,
    /// and their rows omit the fields entirely.
    pub fn live_rows(&self) -> HashMap<String, LiveRow> {
        let children = lock_poisoned(&self.children);
        children
            .iter()
            .filter(|(_, c)| c.alive.load(Ordering::SeqCst))
            .map(|(path, c)| {
                (
                    path.clone(),
                    LiveRow {
                        model: lock_poisoned(&c.model).clone(),
                        message_count: *lock_poisoned(&c.message_count),
                        ctx_percent: *lock_poisoned(&c.context_percent),
                        active_agents: lock_poisoned(&c.retained_agents).running(),
                    },
                )
            })
            .collect()
    }

    /// Sending a prompt or querying state already has its own RPC. Going through
    /// open's UI refresh first serialized a second state read ahead of both.
    async fn ensure_child(&self, chat: &Chat) -> Result<Ready, String> {
        match self.ready_child(chat.file()).await? {
            Some(child) if !self.owes_start(chat) => Ok(Ready {
                child,
                session: chat.file().to_string(),
            }),
            _ => self.open_child(chat).await,
        }
    }

    /// The session's child, once nothing about it is in doubt. `None` means
    /// one has to be booted: there was none, or it ended while in doubt.
    async fn ready_child(&self, session_path: &str) -> Result<Option<Arc<Child>>, String> {
        let until = tokio::time::Instant::now() + settle::READY_TIMEOUT;
        while let Some(child) = self.child(session_path) {
            match settle::ready(&child, session_path, until).await {
                settle::Readiness::Ready => return Ok(Some(child)),
                settle::Readiness::Gone => {}
                settle::Readiness::Unsettled => return Err(UNAVAILABLE.to_string()),
            }
        }
        Ok(None)
    }

    /// Lazy spawn/reuse. Coalesces concurrent opens for the same path so only
    /// one child is ever spawned for it (server.ts `opening` map). Sequence:
    /// spawn → negotiate_protocol{protocolVersion:2} (60s: includes the cold boot) →
    /// set_subagent_subscription{level:"progress"} (5s, non-fatal) →
    /// switch_session{sessionPath} (30s) → get_state (30s).
    ///
    /// Returns the session file the child writes: this one, or the copy its
    /// conversation went on in.
    pub async fn open(&self, chat: &Chat) -> Result<String, String> {
        let session_path = chat.file();
        if let Some(child) = self.ready_child(session_path).await? {
            // Reuse: refresh cached state best-effort (server.ts openChild); a
            // stale cache is preferable to a failed open.
            match self
                .rpc_on_bound(
                    &child,
                    session_path,
                    "get_state",
                    Value::Null,
                    REFRESH_STATE_TIMEOUT,
                )
                .await
            {
                Ok(_) => touch(&child),
                Err(e) => debug!("get_state refresh on re-open failed: {e}"),
            }
            // The refresh may be what found the agent silent. Say the chat is
            // open only when it can take a send, or once another agent can.
            if self.ready_child(session_path).await?.is_some() {
                return Ok(session_path.to_string());
            }
        }
        Ok(self.open_child(chat).await?.session)
    }

    async fn open_child(&self, chat: &Chat) -> Result<Ready, String> {
        // Single in-flight spawn per path: the first caller spawns; concurrent
        // callers await their turn, then find its child.
        let _file = self.opening(chat.file()).await;
        // The one before may have gone on in a copy, and this call goes there
        // too. A second look, because the first was before that.
        let session = if chat.is_row() {
            chat.file().to_string()
        } else {
            self.current_file(chat.file()).await
        };
        // Its own opener may be at work. A copy is always newer than what it
        // was made from, so no two openers wait for each other.
        let _copy = if session == chat.file() {
            None
        } else {
            Some(self.opening(&session).await)
        };
        let ready = match self.ready_child(&session).await? {
            Some(child) => Ready {
                child,
                session: session.clone(),
            },
            None => self.do_open(chat, &session).await?,
        };
        if self.owes_start(chat) {
            self.begin(chat, &ready).await?;
        }
        Ok(ready)
    }

    async fn opening<'a>(&'a self, session_path: &'a str) -> Opening<'a> {
        // Declared before the Arc so cleanup sees only the remaining waiters.
        let cleanup = OpenGateCleanup(self, session_path);
        let gate = {
            let mut opening = lock_poisoned(&self.opening);
            Arc::clone(
                opening
                    .entry(session_path.to_string())
                    .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
            )
        };
        Opening {
            _turn: gate.lock_owned().await,
            _cleanup: cleanup,
        }
    }

    /// Wait out an open already in flight for this session (a boot measured
    /// 1.3-2.7 s). The laptop handoff needs a settled answer: a child that is
    /// still booting has the file, and is on no route yet.
    pub async fn settle_open(&self, session_path: &str) {
        let _cleanup = OpenGateCleanup(self, session_path);
        let gate = lock_poisoned(&self.opening).get(session_path).cloned();
        if let Some(gate) = gate {
            drop(gate.lock().await);
        }
    }

    /// omp reads its model list at startup and its RPC commands never ask
    /// again, so a child kept busy or watched for hours neither listed nor
    /// accepted a model released since. Best effort: whatever list the child
    /// has is still an answer.
    async fn refresh_models(&self, child: &Arc<Child>, session_path: &str, params: Value) {
        if let Err(error) = self
            .extension_call(
                child,
                session_path,
                "pulse-refresh-models",
                params,
                EXTENSION_TIMEOUT,
            )
            .await
        {
            tracing::debug!(%error, "model list not refreshed");
        }
    }

    /// A model released since the child started is looked up first.
    async fn set_model(
        &self,
        child: &Arc<Child>,
        session_path: &str,
        params: Value,
    ) -> Result<Value, String> {
        let send = |params| {
            self.rpc_on_bound(
                child,
                session_path,
                "set_model",
                params,
                rpc_timeout("set_model"),
            )
        };
        match send(params.clone()).await {
            Err(error) if error.starts_with("Model not found:") => {
                let provider = json!({ "provider": params["provider"] });
                self.refresh_models(child, session_path, provider).await;
                send(params).await
            }
            result => result,
        }
    }

    /// Auto-opens. Returns response `data`. Timeout per [`rpc_timeout`].
    pub async fn rpc(&self, chat: &Chat, command: &str, params: Value) -> Result<Value, String> {
        // Only open/retarget may switch a child: they admit the destination
        // and own its registry binding. Reject before auto-open, so even an
        // unbound source cannot spawn a writer for an unsupported raw switch.
        if command == "switch_session" {
            return Err("command not allowed".to_string());
        }
        if matches!(command, "remove_queued_message" | "promote_queued_message") {
            let Ready { child, session } = self
                .running(chat)
                .ok_or_else(|| "agent process not running".to_string())?;
            let mut params = params;
            let name = if command == "remove_queued_message" {
                // The phone names an item, never the receipt to retire. Ignore
                // any association it supplied, including on an unknown item.
                if let Some(args) = params.as_object_mut() {
                    args.remove("commandId");
                    if let Some(item) = args.get("itemId").and_then(Value::as_str)
                        && let Some(Some(command)) = lock_poisoned(&child.gate).held.get(item)
                    {
                        args.insert("commandId".into(), json!(command));
                    }
                }
                "pulse-queue-remove"
            } else {
                "pulse-queue-promote"
            };
            return self
                .extension_call(&child, &session, name, params, EXTENSION_TIMEOUT)
                .await;
        }
        // A child booted for this request already has the current list.
        let running_picker = command == "get_model_picker"
            && params["query"].as_str().is_none_or(str::is_empty)
            && self.has_child(chat.file());
        let choice = self.choose(chat.file(), command, &params);
        // A new child knows nothing of the agents an earlier one started, and
        // must not be started merely to say so. Word prediction must also stay
        // cold if the child retired between HTTP admission and this lookup.
        let ready = if matches!(
            command,
            "get_subagents" | "predict_word" | "predict_word_feedback"
        ) {
            self.running(chat)
                .ok_or_else(|| "agent process not running".to_string())?
        } else {
            self.ensure_child(chat)
                .await
                .inspect_err(|_| self.take_back(chat.file(), choice))?
        };
        let Ready { child, session } = ready;
        self.lead(chat, &session, Some(child_identity(&child)));
        let session_path = session.as_str();
        let epoch = child.binding_epoch.load(Ordering::SeqCst);
        let request_sequence = child.source_sequence.load(Ordering::SeqCst);
        let context_measured_after = (command == "get_state").then(now_ms);
        if running_picker {
            self.refresh_models(&child, session_path, json!({})).await;
        }
        let mut data = if command == "set_model" {
            self.set_model(&child, session_path, params).await?
        } else {
            self.rpc_on_bound(&child, session_path, command, params, rpc_timeout(command))
                .await?
        };
        if let Some(at) = context_measured_after
            && data.is_object()
        {
            data["contextMeasuredAfter"] = json!(at);
        }
        if command == "get_state"
            && let Ok(queue) = self
                .extension_call(
                    &child,
                    session_path,
                    "pulse-queue-state",
                    json!({}),
                    EXTENSION_TIMEOUT,
                )
                .await
            && data.is_object()
        {
            data["queuedMessages"] = queue;
        }
        // The owner extension reports selectable speeds and distinguishes
        // priority from ultrafast where native get_state has only a boolean.
        if command == "get_state"
            && let Ok(Value::Object(mut config)) = self
                .extension_call(
                    &child,
                    session_path,
                    "pulse-prompt-config",
                    json!({}),
                    EXTENSION_TIMEOUT,
                )
                .await
            && data.is_object()
        {
            if let Some(tier) = config.remove("fastModeTier") {
                data["fastModeTier"] = tier;
            }
            if let Some(speed) = config.remove("modelSpeed")
                && speed.get("provider") == data.pointer("/model/provider")
                && speed.get("modelId") == data.pointer("/model/id")
            {
                data["modelSpeed"] = speed;
            }
        }
        if matches!(command, "get_state" | "get_subagents") {
            let _gate = lock_poisoned(&child.gate);
            let binding = lock_poisoned(&child.session);
            if !child.alive.load(Ordering::SeqCst)
                || child.binding_epoch.load(Ordering::SeqCst) != epoch
                || binding.as_str() != session_path
            {
                return Err("agent process session binding changed".to_string());
            }
            if command == "get_subagents" {
                let mut agents = lock_poisoned(&child.retained_agents);
                let before = agents.running();
                agents.merge(epoch, request_sequence, &mut data);
                let after = agents.running();
                if before != after {
                    // Send under the binding and gate, like a progress event,
                    // so a newer roster cannot get an earlier sequence.
                    let source = child_source_stamp(&child);
                    let _ = self.tx.send(ChildEvent::Event {
                        session: session_path.to_owned(),
                        event: json!({"type": "subagent_activity", "activeAgents": after}),
                        source: Some(source),
                    });
                }
            }
        }
        Ok(data)
    }

    /// Send a prompt and await the RPC response. A successful response is the
    /// child transport's receipt that it accepted the prompt; it is not a
    /// completion signal. Correlated prompt responses and generation lifecycle
    /// evidence are broadcast with commandId; message_end is never turn end.
    /// `delivery` decides how the prompt joins a turn already streaming.
    ///
    /// `into` is told which session file the message is about to be written to.
    /// Nothing is sent when it fails: only that file can prove a delivery whose
    /// answer is lost.
    pub async fn prompt<F: Future<Output = Result<(), String>> + Send>(
        &self,
        chat: &Chat,
        command_id: &str,
        text: &str,
        images: &[Value],
        delivery: PromptDelivery,
        into: impl Fn(String) -> F,
    ) -> Result<Sent, DispatchError> {
        let mut retried = false;
        loop {
            let warm = self.has_child(chat.file());
            let start = std::time::Instant::now();
            let Ready { child, session } = self.ensure_child(chat).await?;
            crate::metrics::observe_ms(
                if warm {
                    "prompt_ready_warm_ms"
                } else {
                    "prompt_ready_cold_ms"
                },
                start.elapsed().as_millis() as u64,
            );
            into(session.clone()).await?;
            // Recheck the actual writer's file, not the one first named in
            // the request. Boot, waiting for a slot and switching can all
            // have given another device time to finish the work.
            if delivery.reply_leaf(&session).await?.is_some()
                && child.streaming.load(Ordering::SeqCst)
            {
                return Err(DispatchError::Unsent(CHAT_CHANGED.to_owned()));
            }
            let events = self.tx.subscribe();
            let sent =
                Self::prompt_child(&child, &session, command_id, text, images, delivery).await;
            // Nothing was sent. The agent ended after it was found ready (an
            // idle reap, or a desktop took the session), or omp moved it to a
            // copy: find out again who can take the message.
            let gone =
                || !child.alive.load(Ordering::SeqCst) || *lock_poisoned(&child.session) != session;
            if matches!(sent, Err(DispatchError::Unsent(_)))
                && gone()
                && !std::mem::replace(&mut retried, true)
            {
                continue;
            }
            if !matches!(
                sent,
                Err(DispatchError::Unsent(_) | DispatchError::Rejected(_))
            ) {
                self.lead(chat, &session, Some(child_identity(&child)));
            }
            return sent.map(|source| Sent {
                session,
                source,
                events,
            });
        }
    }

    async fn prompt_child(
        child: &Arc<Child>,
        session_path: &str,
        command_id: &str,
        text: &str,
        images: &[Value],
        delivery: PromptDelivery,
    ) -> Result<crate::authority::session_state::SourceIdentity, DispatchError> {
        let source = {
            let _gate = lock_poisoned(&child.gate);
            let binding = lock_poisoned(&child.session);
            if binding.as_str() != session_path {
                return Err(DispatchError::Unsent(
                    "agent process session binding changed".to_string(),
                ));
            }
            child_identity(child)
        };
        let mut params = serde_json::Map::<String, Value>::with_capacity(3);
        params.insert("message".to_string(), Value::String(text.to_string()));
        if !images.is_empty() {
            let converted: Vec<Value> = images
                .iter()
                .map(|img| {
                    json!({
                        "type": "image",
                        "data": img.get("data").cloned().unwrap_or(Value::Null),
                        "mimeType": img.get("mimeType").cloned().unwrap_or(Value::Null),
                    })
                })
                .collect();
            params.insert("images".to_string(), Value::Array(converted));
        }
        let (command, streaming_behavior) =
            delivery.child_rpc(child.streaming.load(Ordering::SeqCst));
        if matches!(delivery, PromptDelivery::IfUnchanged(_)) {
            // A missing mode normally defaults to followUp in rpc_frame.
            // Tell omp to reject if it has started a turn ahead of us.
            params.insert("streamingBehavior".to_owned(), Value::Null);
        } else if let Some(behavior) = streaming_behavior {
            params.insert(
                "streamingBehavior".to_string(),
                Value::String(behavior.to_string()),
            );
        }
        let result = Self::dispatch_rpc(
            child,
            &format!("pulse-prompt:{command_id}"),
            command,
            Value::Object(params),
            PROMPT_TIMEOUT,
            RpcAccess::Bound(session_path, source.binding_epoch),
        )
        .await;
        result.map(|_| source)
    }

    /// Blocking with no deadline (see [`USER_BASH_TIMEOUT`]); Stop sends
    /// `abort_bash`. Output capped at 256*1024 bytes with
    /// truncated=true. Also broadcasts ChildEvent::BashResult on completion.
    /// `exclude_from_context` is the TUI's `!!`: the output is recorded in the
    /// transcript but never sent to the model. Older RPC children lack this
    /// option, and both variants need the configured user shell and streaming
    /// output on every version. They run through the child extension, which
    /// streams the output as ChildEvent::BashOutput keyed `stream` (the RPC
    /// id when the caller names none). Without this extension, refuse instead
    /// of silently falling back to the agent tool's different shell environment.
    pub async fn bash(
        &self,
        chat: &Chat,
        command: &str,
        exclude_from_context: bool,
        stream: Option<&str>,
    ) -> Result<BashResult, String> {
        let Ready { child, session } = self.ensure_child(chat).await?;
        self.lead(chat, &session, Some(child_identity(&child)));
        let session_path = session.as_str();
        let id = self.next_rpc_id();
        let reply = self
            .extension_call(
                &child,
                session_path,
                "pulse-bash",
                json!({
                    "command": command,
                    "excludeFromContext": exclude_from_context,
                    "stream": stream.unwrap_or(&id),
                }),
                USER_BASH_TIMEOUT,
            )
            .await?;
        let data = reply.get("result").cloned().unwrap_or(Value::Null);
        let result = bash_result_from_data(&data);
        let _ = self.tx.send(ChildEvent::BashResult {
            session: session_path.to_string(),
            id,
            command: command.to_string(),
            result: serde_json::to_value(&result).unwrap_or(Value::Null),
            source: Some(child_source_stamp(&child)),
        });
        touch(&child);
        Ok(result)
    }

    /// Run one phone control (plan mode, a tree move, a label) in the
    /// session's child and return the extension's reply data.
    pub async fn phone_control(
        &self,
        chat: &Chat,
        control: PhoneControl,
        payload: Value,
    ) -> Result<Value, String> {
        let (name, timeout) = match control {
            PhoneControl::Plan => ("pulse-plan", EXTENSION_TIMEOUT),
            PhoneControl::TreeMove => ("pulse-goto", TREE_MOVE_TIMEOUT),
            PhoneControl::Label => ("pulse-label", EXTENSION_TIMEOUT),
            PhoneControl::PromptConfig => ("pulse-prompt-config", EXTENSION_TIMEOUT),
            PhoneControl::ModelMentionChoices => ("pulse-model-mention-choices", EXTENSION_TIMEOUT),
            PhoneControl::SessionControls => ("pulse-session-controls", EXTENSION_TIMEOUT),
            PhoneControl::CostCaps => ("pulse-cost-caps", EXTENSION_TIMEOUT),
            PhoneControl::ModelSpeed => ("pulse-set-model-speed", EXTENSION_TIMEOUT),
            PhoneControl::JobReport => ("pulse-job-report", EXTENSION_TIMEOUT),
        };
        let choice = self.choose(chat.file(), name, &payload);
        let Ready { child, session } = self
            .ensure_child(chat)
            .await
            .inspect_err(|_| self.take_back(chat.file(), choice))?;
        self.lead(chat, &session, Some(child_identity(&child)));
        self.extension_call(&child, &session, name, payload, timeout)
            .await
    }

    /// Send extension command `name` as an RPC prompt and await its
    /// `setStatus` reply (src/omp/child/extension.rs). The prompt's RPC response
    /// only says omp routed the command; the reply says what it did.
    async fn extension_call(
        &self,
        child: &Arc<Child>,
        session_path: &str,
        name: &str,
        payload: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        // INVARIANT: never send a control prompt to a child whose catalogue
        // lacks the extension: omp would hand the text to the model as an
        // ordinary message.
        if !self.extension_available(child, session_path, name).await? {
            return Err(
                "Phone controls didn't load in this agent, so this isn't available here."
                    .to_string(),
            );
        }
        // Stop can identify a tree wait even after its prompt acknowledges.
        let req_id = format!(
            "{}x{}",
            if name == "pulse-goto" { "tree-" } else { "" },
            self.next_id.fetch_add(1, Ordering::SeqCst)
        );
        let (tx, rx) = oneshot::channel();
        {
            let mut replies = lock_poisoned(&child.extension_replies);
            if replies.keys().any(|id| id.starts_with("tree-"))
                && !matches!(
                    name,
                    "pulse-prompt-config"
                        | "pulse-model-mention-choices"
                        | "pulse-session-controls"
                        | "pulse-command-templates"
                        | "pulse-model-speed-catalogue"
                        | "pulse-refresh-models"
                        | "pulse-queue-state"
                )
            {
                return Err("Finish or cancel the current tree move first.".to_string());
            }
            if name == "pulse-goto" {
                *lock_poisoned(&child.tree_cancel) = TreeCancellation::default();
            }
            replies.insert(req_id.clone(), tx);
        }
        child.busy_may_have_changed();
        let _pending = ExtensionReplyGuard {
            child: Arc::clone(child),
            req_id: req_id.clone(),
        };
        let admission = Self::rpc_with_id(
            child,
            &format!("{}{req_id}", extension::RPC_ID_PREFIX),
            "prompt",
            json!({ "message": extension::command_text(name, &req_id, &payload) }),
            if name == "pulse-goto" {
                TREE_MOVE_TIMEOUT
            } else {
                PROMPT_TIMEOUT
            },
            RpcAccess::Bound(session_path, child.binding_epoch.load(Ordering::SeqCst)),
        )
        .await?;
        // Native RPC can cancel a queued prompt before its command handler
        // runs. That response has no agentInvoked field and no status reply
        // will follow; do not leave Stop waiting on an uncreated UI channel.
        if name == "pulse-goto"
            && admission.get("agentInvoked").is_none()
            && lock_poisoned(&child.tree_cancel).stop_requested
        {
            return Ok(json!({ "cancelled": true }));
        }
        let reply = match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => return Err("rpc channel closed (agent process terminated)".to_string()),
            Err(_) => return Err("The agent didn't answer in time.".to_string()),
        };
        touch(child);
        extension_reply_result(reply)
    }

    /// Older controls retain the per-child extension probe cache. Metadata
    /// always proves its exact command, since older extensions lack those reads.
    async fn extension_available(
        &self,
        child: &Arc<Child>,
        session_path: &str,
        name: &str,
    ) -> Result<bool, String> {
        let metadata = matches!(
            name,
            "pulse-prompt-config"
                | "pulse-model-mention-choices"
                | "pulse-command-templates"
                | "pulse-model-speed-catalogue"
                | "pulse-queue-state"
                | "pulse-queue-remove"
                | "pulse-queue-promote"
                | "pulse-set-model-speed"
                | "pulse-job-report"
        );
        if !metadata && child.extension_ready.load(Ordering::SeqCst) {
            return Ok(true);
        }
        let catalogue = self
            .rpc_on_bound(
                child,
                session_path,
                "get_available_commands",
                json!({}),
                RPC_TIMEOUT,
            )
            .await?;
        let loaded = extension::catalogue_has_command(&catalogue, name);
        if loaded && !metadata {
            child.extension_ready.store(true, Ordering::SeqCst);
        }
        Ok(loaded)
    }

    /// Abort the session's running turn. Without a live child nothing of ours
    /// is running, so this is a no-op rather than a ~300-430 MiB boot that
    /// would only abort an idle session (a reaped child was idle by
    /// definition). An open already in flight is waited out first, so a Stop
    /// pressed during a cold boot still reaches the child it was meant for.
    ///
    /// `Ok(None)` means no agent of ours was there to stop: no child, or the
    /// child died before answering. The caller settles a turn that still
    /// looks running, since nothing will ever end it otherwise.
    ///
    /// With `restore_queue`, the child runs `abort_and_restore_queue` and
    /// `Ok(Some(data))` is its `{steering[], followUp[]}` of `{text, images?}`:
    /// the queued messages withdrawn before the abort. A plain `abort`
    /// requeues stranded input and drains it into a fresh turn once the
    /// session settles, so Stop with a queued follow-up started the agent
    /// again (omp rpc.md "abort"). Only a caller that hands the withdrawn text
    /// back to the user may ask for it: the notification Stop action ignores
    /// the reply, and withdrawing there would lose the messages.
    pub async fn abort(&self, chat: &Chat, restore_queue: bool) -> Result<Option<Value>, String> {
        self.settle_open(chat.file()).await;
        let Some(Ready { child, session }) = self.running(chat) else {
            return Ok(None);
        };
        let session_path = session.as_str();
        let tree_pending = lock_poisoned(&child.extension_replies)
            .keys()
            .any(|id| id.starts_with("tree-"));
        let cancel_id = {
            let mut cancel = lock_poisoned(&child.tree_cancel);
            if tree_pending || cancel.request_id.is_some() {
                cancel.stop_requested = true;
            }
            cancel.request_id.clone()
        };
        if let Some(id) = cancel_id {
            forward_ui_response_to_child(
                &self.tx,
                Arc::clone(&child),
                session_path,
                &json!({
                    "type":"extension_ui_response", "id":id, "cancelled":true,
                }),
            );
        }
        // Historical AskTool.execute runs outside an agent turn, so native
        // abort has no tool-call signal to close its UI. Cancel pending input
        // explicitly through the normal response path; this never holds the
        // gate while a human is answering.
        let dialog_ids: Vec<String> = lock_poisoned(&child.pending_ui).keys().cloned().collect();
        for id in dialog_ids {
            forward_ui_response_to_child(
                &self.tx,
                Arc::clone(&child),
                session_path,
                &json!({
                    "type": "extension_ui_response", "id": id, "cancelled": true,
                }),
            );
        }
        let command = if restore_queue {
            "abort_and_restore_queue"
        } else {
            "abort"
        };
        match Self::rpc_with_id(
            &child,
            &self.next_rpc_id(),
            command,
            Value::Null,
            ABORT_TIMEOUT,
            RpcAccess::Stop(session_path, child.binding_epoch.load(Ordering::SeqCst)),
        )
        .await
        {
            Ok(data) => Ok(Some(data)),
            Err(_) if !child.alive.load(Ordering::SeqCst) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Run a slash command on the session's own child and return what it
    /// printed. The command goes straight to omp's prompt handler, which runs
    /// builtins locally: nothing is queued, no user message is written, and the
    /// phone shows the output in a sheet. `agent_invoked` is true when the
    /// command went on to start a model turn (some do), which then streams like
    /// any other.
    pub async fn run_command(&self, chat: &Chat, text: &str) -> Result<CommandRun, String> {
        let ready = self.ensure_child(chat).await?;
        self.lead(chat, &ready.session, Some(child_identity(&ready.child)));
        self.command_on(&ready, text).await
    }

    async fn command_on(&self, ready: &Ready, text: &str) -> Result<CommandRun, String> {
        let Ready { child, session } = ready;
        let mut events = self.tx.subscribe();
        let id = format!("{COMMAND_ID_PREFIX}{}", self.next_rpc_id());
        let identity = child_identity(child);
        let data = Self::rpc_with_id(
            child,
            &id,
            "prompt",
            json!({ "message": text }),
            PROMPT_TIMEOUT,
            RpcAccess::Bound(session, identity.binding_epoch),
        )
        .await?;
        touch(child);
        Ok(command_run(&mut events, &identity, &data))
    }

    /// Best-effort write of a raw client frame (extension_ui_response) to the
    /// child's stdin, serialized through the same stdin mutex as rpc writes.
    /// A pipe write only reserves the matching request. OMP cancellation,
    /// its ask tool result or turn termination provides closure evidence.
    pub fn forward_ui_response(&self, chat: &Chat, frame: &Value) {
        if let Some(Ready { child, session }) = self.running(chat) {
            forward_ui_response_to_child(&self.tx, child, &session, frame);
        }
    }

    /// Report pipe handoff to an HTTP answer caller; never claim callback acceptance.
    pub(crate) async fn answer_ui_response(
        &self,
        chat: &Chat,
        frame: &Value,
    ) -> Result<(), ChildAnswerError> {
        let Ready { child, session } = self.running(chat).ok_or_else(|| {
            ChildAnswerError::Undelivered("the session is no longer running".to_string())
        })?;
        start_ui_response_to_child(&self.tx, child, &session, frame)?
            .await
            .map_err(|_| {
                ChildAnswerError::Undelivered(
                    "answer delivery is unknown; the session connection ended".to_string(),
                )
            })?
            .map_err(ChildAnswerError::Undelivered)
    }

    /// Stop all live children (abort-first so no session is left with an
    /// unfinished turn) and tear down their registries.
    pub async fn shutdown(&self) {
        if self.shutting_down.swap(true, Ordering::SeqCst) {
            return;
        }
        self.drop_spare();
        // Maintenance may be parked on an empty route map.
        self.child_added.notify_one();
        let children: Vec<Arc<Child>> = lock_poisoned(&self.children).values().cloned().collect();
        info!("shutdown: terminating {} child process(es)", children.len());
        for c in children {
            self.graceful_terminate(&c, "shutdown", Exit::Planned).await;
        }
    }

    /// Stop the child for ONE session and drop it from the registry.
    ///
    /// Used when a desktop TUI adopts a session file we were writing: from that
    /// moment our child is a second writer to a file whose owner rewrites it
    /// wholesale from memory, so it must stop immediately. Abort-first, so a
    /// streaming turn ends on a clean boundary instead of mid-message. No-op
    /// when no live child exists.
    pub async fn close(&self, session_path: &str) {
        let Some(child) = self.child(session_path) else {
            return;
        };
        // Unexpected on purpose: the phone's laptop-handoff notice keys on
        // this exit's error frame.
        self.graceful_terminate(&child, "session adopted by a terminal", Exit::Unexpected)
            .await;
    }

    /// Stop the agent of a session that is Director's own: the run of a job that
    /// is over, or a conversation whose agent does not answer. Nobody is told.
    pub async fn end(&self, session_path: &str) {
        if let Some(child) = self.child(session_path) {
            self.graceful_terminate(&child, "Director is done with it", Exit::Planned)
                .await;
        }
    }

    /// Delete a session file through omp, which closes its writer first and
    /// takes the artifacts along. `Ok(Err(reason))` when omp refused.
    ///
    /// The agent that did it is stopped, whatever file it is on by then. omp's
    /// session manager still named the deleted path in 18.10.4, so the next
    /// prompt would resurrect the file (builtin-session.ts), and newer ones have
    /// started an empty session nobody asked for. This returns once the process
    /// is reaped (SIGKILL after [`DELETED_EXIT_GRACE`]): an exiting writer can
    /// flush one last entry and put the file back, so what is left of it is
    /// removed only then.
    pub async fn delete_session(&self, session: &str) -> Result<Result<(), String>, String> {
        let ready = self.ensure_child(&Chat::row(session)).await?;
        let run = self.command_on(&ready, "/session delete").await?;
        // omp answers a refusal ("Cannot delete the session while streaming.")
        // as printed text too; only its success line means the file is gone.
        let said = run.output.trim();
        if !said.starts_with("Session deleted:") {
            return Ok(Err(if said.is_empty() {
                "omp did not delete the session".to_string()
            } else {
                said.to_string()
            }));
        }
        self.graceful_terminate(&ready.child, "session deleted", Exit::Planned)
            .await;
        let exited = match &ready.child.physical {
            Some(owner) => ensure_exited(owner, DELETED_EXIT_GRACE).await,
            None => true,
        };
        if !exited {
            warn!(%session, "deleted session's agent process did not exit in time");
        }
        self.forget_fresh(session);
        let file = std::path::Path::new(session);
        if file.exists() && !self.has_child(session) {
            let _ = tokio::fs::remove_file(file).await;
        }
        if file.exists() {
            return Err("omp reported the session deleted, but its file is still there".into());
        }
        Ok(Ok(()))
    }

    // --- internal -----------------------------------------------------------

    /// The live (alive) child for a session, if any.
    fn child(&self, session_path: &str) -> Option<Arc<Child>> {
        let map = lock_poisoned(&self.children);
        let c = map.get(session_path)?;
        if c.alive.load(Ordering::SeqCst) {
            Some(Arc::clone(c))
        } else {
            None
        }
    }
}

// --- state mapping -----------------------------------------------------------

/// Map the child's bash response to the phone wire shape. The real bash data
/// has output/exitCode/cancelled/truncated (and totalLines/…/artifactId) but
/// NO workingDir — populate it with "" to keep the wire shape. Output is
/// capped at MAX_BASH_OUTPUT with truncated=true.
fn bash_result_from_data(data: &Value) -> BashResult {
    let raw = data
        .get("output")
        .and_then(|o| o.as_str())
        .unwrap_or("")
        .to_string();
    let child_truncated = data
        .get("truncated")
        .and_then(|t| t.as_bool())
        .unwrap_or(false);
    let truncated = child_truncated || raw.len() > MAX_BASH_OUTPUT;
    let output = if raw.len() > MAX_BASH_OUTPUT {
        // Never split a UTF-8 char at the cap.
        let mut end = MAX_BASH_OUTPUT;
        while end > 0 && !raw.is_char_boundary(end) {
            end -= 1;
        }
        raw[..end].to_string()
    } else {
        raw
    };
    BashResult {
        exit_code: data
            .get("exitCode")
            .and_then(|c| c.as_i64())
            .map(|c| c as i32),
        output,
        working_dir: String::new(),
        cancelled: data
            .get("cancelled")
            .and_then(|c| c.as_bool())
            .unwrap_or(false),
        truncated,
    }
}

// --- small helpers -----------------------------------------------------------

fn touch(child: &Child) {
    let _gate = lock_poisoned(&child.gate);
    touch_locked(child);
}

/// Caller holds the child gate.
fn touch_locked(child: &Child) {
    child.last_active.store(now_ms(), Ordering::SeqCst);
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Lock a std Mutex, recovering from poisoning so one panicked task can never
/// cascade into the rest of the daemon.
fn lock_poisoned<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

#[cfg(test)]
pub(crate) mod tests;
