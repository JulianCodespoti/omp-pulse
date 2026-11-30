//! Desktop link: every interactive omp on this machine dials the daemon and
//! streams its OWN agent events here.
//!
//! The omp-pulse extension (`extensions/omp-pulse-control.ts`) runs inside each
//! interactive omp, whatever terminal hosts it (herdr, Tern, kitty, tmux, a
//! bare tty). It opens ONE loopback WebSocket to the daemon (`endpoint`) and
//! says `hello`, naming its pid and the exact session file it has open. From
//! then the socket carries the owner's agent events in RPC form, dialog and
//! catalogue updates, and requests from the phone (`rpc`). This module
//! republishes events into the router's child-event channel, so a turn typed
//! on the laptop reaches the phone through the SAME pipeline as a turn the daemon's
//! own RPC child runs: delta encoding, listing refresh, activity, the
//! completion buzz. No relay, no pty, no screen scraping, no inference from
//! the file tail, and nothing that depends on which terminal omp runs in.
//!
//! It is also the strongest ownership proof the daemon has: the hello is sent
//! by the owning process itself and names the session file it has open.
//! `http::write_path` routes phone prompts to a linked session through the
//! owner, which executes them via omp's own API, so the owner stays the only
//! writer.
//!
//! A run waiting on outside work remains resumable but is not streaming. The
//! link keeps the owner's distinction across reconnects so the phone can
//! restore its background-work state without announcing another run.
//!
//! Dialogs the terminal shows (the `ask` tool, a tool approval, any
//! extension's select or confirm) come the same way, as the
//! `extension_ui_request`s a daemon child would send (`dialogs`), and a
//! phone's answer goes back as an `rpc`. The terminal and the phone race and
//! the owner settles it. This replaced typing answers into a herdr pane and
//! joining the omp's Collab room as a guest, which both worked only in some
//! terminals and knew a question only as text.
//!
//! The owner dials, the daemon listens. The connection is the liveness: an
//! omp that exits or crashes closes its socket, so there is no descriptor
//! directory to watch, no dead-pid rescan and no retry backoff (the earlier
//! design had all three, plus one blocking reader thread per omp).
//! Everything learnt from a socket is published through a lock held for map
//! operations only.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use tokio::sync::{Notify, broadcast};

use crate::authority::session_state::{SourceIdentity, SourceKind, SourceStamp};
use crate::server::http::AppState;
use crate::types::ChildEvent;

mod agents;
mod dialogs;
mod endpoint;
mod install;
mod rpc;
mod stream;

pub use agents::{Chunk, MAX_SAFE_CURSOR, TranscriptError, read_chunk, valid_request};
pub use endpoint::{clear_endpoint, serve};
pub(crate) use install::{read_file_bounded, write_private_atomic};
pub use install::{
    EXTENSION_SOURCE, MANAGED_MARKER, QUEUE_HELPER_SOURCE, extension_status, install_extension,
    refresh_extension,
};
pub use rpc::call;

/// The link protocol this daemon speaks. The extension states its own in the
/// hello; an older or newer one is refused with the command that fixes it,
/// because a long-lived omp keeps running whatever extension it loaded.
/// 3: assistant `message_update`s travel as one snapshot plus deltas
/// (`stream`), and the daemon tells the owner when nobody watches.
pub const PROTOCOL: u32 = 3;

/// How long a closed link counts as "reconnecting" rather than gone. The
/// owner drops and re-opens its socket on its own (a session switch, a daemon
/// it lost for a moment); within this window the phone sees nothing: the turn
/// is not ended and restarted, and writes wait for the owner to return.
/// Measured reconnects take 20-50 ms; a dead desktop is declared gone after
/// this, which only delays the "turn ended" signal of a crashed omp.
const RECONNECT_GRACE: Duration = Duration::from_secs(3);

/// The first frame of every connection.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Hello {
    protocol: u32,
    pid: i32,
    session_path: String,
    #[serde(default)]
    is_streaming: bool,
    #[serde(default)]
    awaiting_async_work: bool,
    /// What this owner can do beyond streaming events; a method it does not
    /// name is refused with the command that updates the extension.
    #[serde(default)]
    capabilities: Vec<String>,
    #[serde(default)]
    feedback_requests: Value,
    #[serde(default)]
    dialog_requests: Value,
    /// The owner's subagents, as `live_agents` rows.
    #[serde(default)]
    agents: Value,
}

#[derive(Clone, Copy)]
enum RunState {
    Idle,
    Streaming,
    AwaitingWork,
}

impl RunState {
    fn is_streaming(self) -> bool {
        matches!(self, Self::Streaming)
    }

    /// A hello can restore display state, but never completes a conversation.
    fn hello_event(self, reconnecting: bool) -> Option<Value> {
        match self {
            Self::Streaming => Some(json!({"type": "agent_start", "bridgeResumed": true})),
            Self::AwaitingWork => Some(json!({
                "type": "agent_end", "messages": [], "isTerminal": false,
                "yielded": true, "awaitingAsyncWork": true, "bridgeResumed": true,
            })),
            Self::Idle if reconnecting => Some(json!({
                "type": "agent_end", "messages": [], "isTerminal": false, "bridgeResumed": true,
            })),
            Self::Idle => None,
        }
    }
}

struct Link {
    session: String,
    run: RunState,
    identity: SourceIdentity,
    sequence: u64,
    feedback: crate::omp::ui_feedback::Feedback,
    dialogs: dialogs::Dialogs,
    agents: agents::Roster,
    capabilities: Vec<String>,
    /// Whether the owner was last told that a phone watches this session. It
    /// starts true because a fresh hello makes the owner assume so.
    watching: bool,
    owner: rpc::Owner,
}

#[derive(Default)]
struct Registry {
    /// pid -> bound session, present only while its socket is open. A newer
    /// connection from the same pid replaces the entry; the older connection
    /// then finds its generation superseded and ends.
    links: HashMap<i32, Link>,
    /// session -> the link that just closed, while inside RECONNECT_GRACE.
    lost: HashMap<String, Lost>,
}

#[derive(Clone)]
struct Lost {
    pid: i32,
    at: Instant,
    streaming: bool,
    generation: u64,
}

/// One accepted connection after its hello: what its reader needs to stamp
/// and fence everything it forwards.
#[derive(Clone)]
pub(crate) struct Binding {
    pid: i32,
    session: String,
    generation: u64,
    /// An assistant `message_update` with no open message (joined mid-stream)
    /// needs a `message_start` first.
    assistant_open: bool,
    /// The assistant message the owner is streaming, as its last snapshot and
    /// deltas left it; `message_delta`s apply to this and to nothing else.
    stream: Option<stream::Base>,
    /// A snapshot was asked for and has not arrived: later deltas are dropped
    /// without asking again.
    resync_asked: bool,
}

static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(|| Mutex::new(Registry::default()));
/// Woken whenever a link binds, so a write that arrived during a reconnect
/// goes out the moment the owner is back instead of being refused.
static BOUND: LazyLock<Notify> = LazyLock::new(Notify::new);
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);
static NEXT_BINDING_EPOCH: AtomicU64 = AtomicU64::new(1);

fn registry() -> std::sync::MutexGuard<'static, Registry> {
    REGISTRY.lock().unwrap_or_else(|p| p.into_inner())
}

fn current_link<'a>(reg: &'a Registry, session: &str) -> Option<(i32, &'a Link)> {
    reg.links
        .iter()
        .find(|(_, link)| link.session == session)
        .map(|(pid, link)| (*pid, link))
}

fn in_grace<'a>(reg: &'a Registry, session: &str) -> Option<&'a Lost> {
    reg.lost
        .get(session)
        .filter(|lost| lost.at.elapsed() < RECONNECT_GRACE)
}

/// One-lock link authority snapshot for HTTP. Only an open socket is
/// authoritative; reconnect grace is not a connected source.
pub fn authority_snapshot(session: &str) -> Option<(SourceStamp, bool, u32)> {
    let reg = registry();
    current_link(&reg, session).map(|(_, link)| {
        (
            SourceStamp {
                identity: link.identity.clone(),
                sequence: link.sequence,
            },
            link.run.is_streaming(),
            link.agents.running(),
        )
    })
}

/// Current owner feedback only; a dead/replaced desktop must not replay stale keys.
pub fn feedback_snapshot(session: &str) -> Option<Value> {
    let mut reg = registry();
    let pid = current_link(&reg, session)?.0;
    Some(
        reg.links
            .get_mut(&pid)?
            .feedback
            .snapshot(crate::authority::activity::now_ms()),
    )
}

/// The desktop pid driving session: a connected link, or one that closed
/// moments ago and is reconnecting. A write routed to it during a reconnect
/// waits for the owner (`rpc::call`); treating the gap as no owner refused it
/// as "open on the desktop" instead.
pub fn live_pid(session: &str) -> Option<i32> {
    let reg = registry();
    current_link(&reg, session)
        .map(|(pid, _)| pid)
        .or_else(|| in_grace(&reg, session).map(|lost| lost.pid))
}

/// Whether the linked desktop is mid-turn for session (a reconnecting link
/// keeps its last known state).
pub fn is_streaming(session: &str) -> bool {
    let reg = registry();
    current_link(&reg, session).is_some_and(|(_, link)| link.run.is_streaming())
        || in_grace(&reg, session).is_some_and(|lost| lost.streaming)
}

/// True only when a known owner is idle; absence is not evidence of idle.
pub(crate) fn is_idle(session: &str) -> bool {
    let reg = registry();
    let mut owned = false;
    for link in reg.links.values().filter(|link| link.session == session) {
        if link.run.is_streaming() {
            return false;
        }
        owned = true;
    }
    if let Some(lost) = in_grace(&reg, session) {
        if lost.streaming {
            return false;
        }
        owned = true;
    }
    owned
}

/// Every linked session with its (pid, streaming), taken under ONE lock for
/// the listing scan. Reconnecting links are included so a routine reconnect
/// does not flip the listing's live/running chips.
pub fn live_sessions() -> HashMap<String, (i32, bool)> {
    let reg = registry();
    let mut out: HashMap<String, (i32, bool)> = reg
        .lost
        .iter()
        .filter(|(_, lost)| lost.at.elapsed() < RECONNECT_GRACE)
        .map(|(session, lost)| (session.clone(), (lost.pid, lost.streaming)))
        .collect();
    out.extend(
        reg.links
            .iter()
            .map(|(pid, link)| (link.session.clone(), (*pid, link.run.is_streaming()))),
    );
    out
}

/// Aggregate desktop-link state for `/api/status`: `"attached"` while at least
/// one desktop omp holds an open link, `"reconnecting"` while a dropped link
/// is inside [`RECONNECT_GRACE`], otherwise `"none"`.
pub fn link_state_summary() -> &'static str {
    let reg = registry();
    if !reg.links.is_empty() {
        "attached"
    } else if reg
        .lost
        .values()
        .any(|lost| lost.at.elapsed() < RECONNECT_GRACE)
    {
        "reconnecting"
    } else {
        "none"
    }
}

/// One omp process linked to a session, and what it said it can do.
#[derive(Debug, Clone)]
pub struct Owner {
    pub pid: i32,
    capabilities: Vec<String>,
}

impl Owner {
    pub fn has(&self, capability: &str) -> bool {
        self.capabilities.iter().any(|have| have == capability)
    }
}

/// Every omp process with an open link to `session`. More than one means two
/// processes report the same conversation; callers that act on "the" owner
/// must refuse rather than pick.
pub fn owners(session: &str) -> Vec<Owner> {
    registry()
        .links
        .iter()
        .filter(|(_, link)| link.session == session)
        .map(|(pid, link)| Owner {
            pid: *pid,
            capabilities: link.capabilities.clone(),
        })
        .collect()
}

/// Whether `pid` is running and, when a platform layer can read it, when it
/// started. The start time fences a later process that inherited the pid.
enum Process {
    Gone,
    Running { started: Option<u64> },
}

fn process(pid: i32) -> Process {
    let Ok(raw) = u32::try_from(pid) else {
        return Process::Gone;
    };
    let target = Pid::from_u32(raw);
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[target]),
        true,
        ProcessRefreshKind::nothing(),
    );
    match sys.process(target) {
        None => Process::Gone,
        Some(found) => Process::Running {
            started: crate::authority::session_state::process_start_time(pid)
                .or_else(|| Some(found.start_time()).filter(|start| *start != 0)),
        },
    }
}

/// Why a phone's answer to a desktop dialog did not land.
#[derive(Debug, PartialEq, Eq)]
pub enum AnswerError {
    /// Nothing was delivered: the dialog is gone, or the answer does not fit it.
    Refused(String),
    /// The owner did not confirm; the answer may or may not have applied.
    Undelivered(String),
}

/// Dialogs the owner of `session` is showing, as stored: what a phone's reply
/// is checked against (`ui_dialog::reply_frame`).
pub fn stored_dialogs(session: &str) -> Vec<Value> {
    let reg = registry();
    current_link(&reg, session)
        .map(|(_, link)| link.dialogs.stored())
        .unwrap_or_default()
}

/// Dialogs the owner of `session` is showing, for a phone that just attached.
pub fn pending_dialogs(session: &str) -> Vec<Value> {
    let reg = registry();
    current_link(&reg, session)
        .map(|(_, link)| link.dialogs.replay(crate::authority::activity::now_ms()))
        .unwrap_or_default()
}

/// Sessions whose desktop owner is showing a dialog a phone can answer.
pub fn sessions_awaiting_dialog() -> Vec<String> {
    registry()
        .links
        .values()
        .filter(|link| !link.dialogs.is_empty())
        .map(|link| link.session.clone())
        .collect()
}

/// Deliver `reply`, a response `ui_dialog` checked against one of
/// [`stored_dialogs`], to the owner of `session`.
///
/// # Errors
///
/// [`AnswerError::Refused`] when the owner or the form behind the dialog
/// turned the answer down, [`AnswerError::Undelivered`] when nothing confirms
/// it arrived.
pub async fn answer_dialog(session: &str, reply: &Value) -> Result<(), AnswerError> {
    let (pid, response) = {
        let reg = registry();
        let Some((pid, link)) = current_link(&reg, session) else {
            return Err(AnswerError::Refused(
                "that question is no longer waiting".to_string(),
            ));
        };
        let response = link
            .dialogs
            .owner_response(reply)
            .map_err(AnswerError::Refused)?;
        (pid, response)
    };
    let body = call(
        session,
        pid,
        "answer_dialog",
        json!({ "response": response }),
    )
    .await
    .map_err(AnswerError::Undelivered)?;
    if body.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(());
    }
    Err(AnswerError::Refused(
        body.get("error")
            .and_then(Value::as_str)
            .unwrap_or("the desktop omp did not take that answer")
            .to_string(),
    ))
}

/// Running and recent subagents of the omp that holds `session`, for a phone
/// that opened after the last `live_agents` event. Never an inferred empty
/// roster: no link is an error.
pub fn agent_roster(session: &str) -> Result<Value, TranscriptError> {
    let reg = registry();
    let (_, link) = current_link(&reg, session).ok_or(TranscriptError::HostUnavailable)?;
    Ok(json!({
        "ok": true,
        "agents": link.agents.rows(),
        "connectionId": connection_id(link),
        "runningCount": link.agents.running(),
    }))
}

/// Which link a roster came from: a phone holding rows from an earlier one
/// is told its agent changed instead of reading a namesake.
fn connection_id(link: &Link) -> String {
    format!("link-{}", link.identity.source_id)
}

/// One page of a subagent's transcript, read from the file the owner named.
///
/// # Errors
///
/// [`TranscriptError`] when the request is malformed, no link holds the
/// session, the agent changed since the phone listed it, or the file cannot
/// be read.
pub async fn agent_transcript(
    session: &str,
    agent_id: &str,
    from_byte: u64,
    expected_created_at: Option<f64>,
    expected_connection_id: Option<&str>,
) -> Result<Chunk, TranscriptError> {
    if !valid_request(agent_id, from_byte) {
        return Err(TranscriptError::InvalidRequest);
    }
    let (file, connection) = {
        let reg = registry();
        let (_, link) = current_link(&reg, session).ok_or(TranscriptError::HostUnavailable)?;
        let connection = connection_id(link);
        if expected_connection_id.is_some_and(|expected| expected != connection) {
            return Err(TranscriptError::AgentChanged);
        }
        (
            link.agents.transcript(agent_id, expected_created_at)?,
            connection,
        )
    };
    let read = tokio::task::spawn_blocking(move || read_chunk(&file, from_byte))
        .await
        .map_err(|_| TranscriptError::Host)?;
    match read {
        Ok((text, next_byte, reset)) => Ok(Chunk {
            ok: true,
            agent_id: agent_id.to_owned(),
            connection_id: connection,
            from_byte,
            next_byte,
            text,
            reset,
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Err(TranscriptError::Unavailable)
        }
        Err(_) => Err(TranscriptError::Host),
    }
}

/// Whether the subagent a phone listed (by `created_at`, from the roster of
/// `connection_id`) can take a message now.
///
/// # Errors
///
/// Why not, as a sentence for the phone.
pub fn agent_follow_up(
    session: &str,
    agent_id: &str,
    created_at: f64,
    connection_id: &str,
) -> Result<(), String> {
    let reg = registry();
    let Some((_, link)) = current_link(&reg, session) else {
        return Err("no linked desktop omp holds this conversation".to_string());
    };
    if self::connection_id(link) != connection_id {
        return Err("the desktop session binding changed; reopen this agent".to_string());
    }
    link.agents
        .follow_up(agent_id, created_at)
        .map_err(str::to_string)
}

/// A message to a subagent (`chat`) or a stop (`kill`), executed by the omp
/// that holds `session`. `Ok` carries the owner's `data`.
///
/// # Errors
///
/// A sentence for the phone: a malformed command, no link, or the owner's
/// refusal or silence.
pub async fn agent_command(
    session: &str,
    cmd: &str,
    agent_id: &str,
    text: Option<&str>,
) -> Result<Value, String> {
    if !matches!(cmd, "chat" | "kill") || !valid_request(agent_id, 0) {
        return Err(format!("unsupported agent command {cmd:?}"));
    }
    let Some(pid) = live_pid(session) else {
        return Err("no linked desktop omp holds this conversation".to_string());
    };
    let mut params = json!({ "cmd": cmd, "agentId": agent_id });
    if let Some(text) = text {
        params["text"] = json!(text);
    }
    let body = call(session, pid, "agent_command", params).await?;
    if body.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(body.get("data").cloned().unwrap_or(Value::Null));
    }
    Err(body
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("the desktop omp refused that agent command")
        .to_string())
}

/// How a hello reached the daemon.
pub(crate) enum Arrival<'a> {
    /// The first frame of a new connection, with the queue for its socket.
    Connected(rpc::Outbound),
    /// A later hello on the connection behind this binding: the same omp
    /// moved to another conversation (`/resume`, `/new`, a branch). The
    /// socket and the requests already waiting on it carry over, so a prompt
    /// in flight across the switch still gets its owner's answer.
    Rebound(&'a Binding),
}

/// What is left of a link once it stops being the owner of its session.
struct Ended {
    session: String,
    streaming: bool,
    identity: SourceIdentity,
    sequence: u64,
    dialogs: dialogs::Dialogs,
}

impl Link {
    fn end(self) -> (rpc::Owner, Ended) {
        (
            self.owner,
            Ended {
                session: self.session,
                streaming: self.run.is_streaming(),
                identity: self.identity,
                sequence: self.sequence,
                dialogs: self.dialogs,
            },
        )
    }

    fn next_source_stamp(&mut self) -> SourceStamp {
        self.sequence = self.sequence.saturating_add(1);
        SourceStamp {
            identity: self.identity.clone(),
            sequence: self.sequence,
        }
    }

    fn send_event(&mut self, tx: &broadcast::Sender<ChildEvent>, event: Value) {
        let source = self.next_source_stamp();
        let _ = tx.send(ChildEvent::Event {
            session: self.session.clone(),
            event,
            source: Some(source),
        });
    }

    fn send_current_run(&mut self, tx: &broadcast::Sender<ChildEvent>) {
        // Keep snapshot and publication under the registry lock. Otherwise a
        // live wake could reach the phone before a newer-stamped stale pause.
        if let Some(event) = self.run.hello_event(true) {
            self.send_event(tx, event);
        }
    }
}

const SUPERSEDED: &str = "a newer connection from this omp replaced this one";

/// Remove whatever link `pid` has and decide who owns the socket from here:
/// a new connection brings its own queue, a rebind keeps the one it has.
///
/// # Errors
///
/// A rebind from a connection that a newer one already replaced; the newer
/// link is left in place.
fn take_over(
    reg: &mut Registry,
    pid: i32,
    arrival: Arrival<'_>,
) -> Result<(rpc::Owner, Option<Ended>), String> {
    match (arrival, reg.links.remove(&pid)) {
        (Arrival::Connected(outbound), previous) => Ok((
            rpc::Owner::new(outbound),
            // Dropping the older connection's owner fails the requests
            // waiting on it and closes its socket.
            previous.map(|link| link.end().1),
        )),
        (Arrival::Rebound(binding), Some(previous))
            if previous.identity.source_id == binding.generation =>
        {
            let (owner, ended) = previous.end();
            Ok((owner, Some(ended)))
        }
        (Arrival::Rebound(_), newer) => {
            if let Some(newer) = newer {
                reg.links.insert(pid, newer);
            }
            Err(SUPERSEDED.to_string())
        }
    }
}

/// Make the connection that sent `hello` the owner link of the session it
/// names, superseding an earlier connection from the same omp.
///
/// # Errors
///
/// A sentence for the owner when the hello cannot be trusted: another
/// protocol, no session file, a pid that is not running, a rebind from a
/// connection that was replaced, or one of the daemon's own processes (those
/// are driven over their stdio; a link there would deliver every event to
/// the phone twice).
pub(crate) fn bind(
    state: &Arc<AppState>,
    hello: Hello,
    arrival: Arrival<'_>,
) -> Result<Binding, String> {
    if hello.protocol != PROTOCOL {
        return Err(format!(
            "desktop link protocol {} is not the daemon's {PROTOCOL}; run `omp-pulse desktop-control install`, then restart this omp",
            hello.protocol
        ));
    }
    if hello.session_path.is_empty() {
        return Err("desktop link hello names no session file".to_string());
    }
    // Chrome side-panel conversations are not desktop chats. Fence the link
    // as well as discovery so a connected panel cannot republish one.
    if crate::sessions::jsonl::parse_header(std::path::Path::new(&hello.session_path)).is_chrome() {
        return Err("Chrome side-panel sessions cannot link to omp-pulse.".to_string());
    }
    let pid = hello.pid;
    if let Arrival::Rebound(binding) = &arrival
        && binding.pid != pid
    {
        return Err("a desktop link cannot change the process it speaks for".to_string());
    }
    let me = i32::try_from(std::process::id()).ok();
    if Some(pid) == me || state.children.live_pids().contains(&pid) {
        return Err("the daemon's own omp processes do not link".to_string());
    }
    let Process::Running {
        started: process_start,
    } = process(pid)
    else {
        return Err(format!(
            "desktop link hello names pid {pid}, which is not running"
        ));
    };
    let generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
    let session = hello.session_path;
    let run = if hello.awaiting_async_work {
        RunState::AwaitingWork
    } else if hello.is_streaming {
        RunState::Streaming
    } else {
        RunState::Idle
    };
    let streaming = run.is_streaming();
    let identity = SourceIdentity {
        kind: SourceKind::Desktop,
        source_id: generation,
        binding_epoch: NEXT_BINDING_EPOCH.fetch_add(1, Ordering::Relaxed),
        pid: Some(pid),
        process_start,
    };
    let mut feedback = crate::omp::ui_feedback::Feedback::default();
    feedback.replace(
        &hello.feedback_requests,
        crate::authority::activity::now_ms(),
    );
    // Every hello offers the owner's open dialogs under ids of its own, so a
    // phone never mistakes one for a copy it already saw close.
    let mut offered = dialogs::Dialogs::default();
    let requests: Vec<Value> = hello
        .dialog_requests
        .as_array()
        .map(|listed| {
            let now = crate::authority::activity::now_ms();
            listed
                .iter()
                .filter_map(|frame| offered.open(frame, now))
                .collect()
        })
        .unwrap_or_default();
    let mut roster = agents::Roster::default();
    roster.replace(&session, &hello.agents);
    let roster_event = roster.event(None);
    let (replaced, resumed) = {
        let mut reg = registry();
        let (owner, replaced) = take_over(&mut reg, pid, arrival)?;
        reg.links.insert(
            pid,
            Link {
                session: session.clone(),
                run,
                watching: true,
                identity,
                sequence: 0,
                feedback,
                dialogs: offered,
                agents: roster,
                capabilities: hello.capabilities,
                owner,
            },
        );
        (replaced, reg.lost.remove(&session))
    };
    // The same omp moved to another conversation: the old one has no owner
    // now, and says so at once rather than after the reconnect grace.
    let mut withdrawn = Vec::new();
    let was_streaming = match replaced {
        Some(mut ended) if ended.session == session => {
            withdrawn = ended.dialogs.withdraw_all();
            Some(ended.streaming)
        }
        Some(ended) => {
            announce_lost(state, pid, ended, None);
            resumed.map(|lost| lost.streaming)
        }
        None => resumed.map(|lost| lost.streaming),
    };
    match was_streaming {
        Some(_) => tracing::debug!(pid, %session, streaming, "desktop link reconnected"),
        None => tracing::info!(pid, %session, streaming, "desktop link connected"),
    }
    BOUND.notify_waiters();

    // INVARIANT: one writer per session file (omp rewrites it wholesale from
    // memory). A link must retire a daemon child before its events can affect
    // the session.
    let hosted = state.children.has_child(&session);
    if was_streaming != Some(streaming) {
        // The link is now the session's live path; the listing should say so
        // at once.
        crate::sessions::index::trigger_refresh(state);
    }
    let binding = Binding {
        pid,
        session,
        generation,
        assistant_open: false,
        stream: None,
        resync_asked: false,
    };
    // The owner assumes it is watched until told otherwise, so a session a
    // phone has open streams from its first token; an unwatched one is told
    // now, not after a message of tokens.
    audience_changed(&binding.session, || {
        state.hub.client_count(&binding.session)
    });
    let tx = state.children.event_sender();
    // Start the generation with its roster, even if empty, so a reconnect
    // never briefly shows the new owner with the old owner's count (or zero).
    emit_event(&tx, &binding, roster_event);
    // A new source generation restores connected state even after a quick
    // reconnect, without making an idle or paused owner look like a new run.
    if let Some(event) = run.hello_event(was_streaming.is_some()) {
        emit_event(&tx, &binding, event);
    }
    if let Some(snapshot) = feedback_snapshot(&binding.session) {
        emit_event(&tx, &binding, snapshot);
    }
    for frame in withdrawn.into_iter().chain(requests) {
        emit_event(&tx, &binding, frame);
    }
    if hosted {
        tracing::warn!(pid, session = %binding.session,
            "desktop link connected to a session we host — shutting our writer down");
        let state = Arc::clone(state);
        let binding = binding.clone();
        tokio::spawn(async move {
            state.children.close(&binding.session).await;
            // While the child lived the session had two owners, and the
            // session registry refuses events from either rather than pick
            // one: everything published above was dropped. Say it again now
            // that the link is the only owner, or the phone keeps
            // "conflicting owners" (and misses an open dialog) until the
            // desktop's next turn. Seen with an omp that took seconds to
            // start while the phone already had the conversation open.
            announce_owner(&state, &binding);
        });
    }
    Ok(binding)
}

/// Publish what a phone must know about the link behind `binding`: whether a
/// turn is running, its notices and its open dialogs. Nothing when a newer
/// connection has replaced it.
fn announce_owner(state: &Arc<AppState>, binding: &Binding) {
    let tx = state.children.event_sender();
    let dialogs = {
        let mut reg = registry();
        if !is_current(&reg, binding) {
            return;
        }
        let Some(link) = reg.links.get_mut(&binding.pid) else {
            return;
        };
        let roster = link.agents.event(None);
        link.send_event(&tx, roster);
        link.send_current_run(&tx);
        link.dialogs.replay(crate::authority::activity::now_ms())
    };
    if let Some(snapshot) = feedback_snapshot(&binding.session) {
        emit_event(&tx, binding, snapshot);
    }
    for request in dialogs {
        emit_event(&tx, binding, request);
    }
    crate::sessions::index::trigger_refresh(state);
}

/// The connection behind `binding` ended. Its session keeps its owner for
/// RECONNECT_GRACE, unless a newer connection already replaced it.
pub(crate) fn unbind(state: &Arc<AppState>, binding: &Binding, reason: &str) {
    let closed = {
        let mut reg = registry();
        let ours = reg
            .links
            .get(&binding.pid)
            .is_some_and(|link| link.identity.source_id == binding.generation);
        if !ours {
            None
        } else {
            reg.links.remove(&binding.pid).map(|link| {
                let at = Instant::now();
                reg.lost.insert(
                    link.session.clone(),
                    Lost {
                        pid: binding.pid,
                        at,
                        streaming: link.run.is_streaming(),
                        generation: binding.generation,
                    },
                );
                (link.end().1, at)
            })
        }
    };
    tracing::debug!(pid = binding.pid, %reason, "desktop link closed");
    if let Some((ended, at)) = closed {
        announce_lost(state, binding.pid, ended, Some(at));
    }
}

/// Tell the phone a link is gone. With `grace` the session keeps its turn
/// until RECONNECT_GRACE passes without the owner returning.
fn announce_lost(state: &Arc<AppState>, pid: i32, mut ended: Ended, grace: Option<Instant>) {
    let tx = state.children.event_sender();
    let generation = ended.identity.source_id;
    // Notices and dialogs close before the turn ends: nothing of the owner's
    // may outlive it on the phone.
    let mut closing = vec![json!({"type": "extension_ui_snapshot", "requests": []})];
    closing.extend(ended.dialogs.withdraw_all());
    closing.push(json!({
        "type": "agent_end", "messages": [], "isTerminal": false, "bridgeLost": true,
        "reconnectGrace": grace.is_some(),
    }));
    let session = ended.session;
    let identity = ended.identity;
    for (offset, event) in (1u64..).zip(closing) {
        let _ = tx.send(ChildEvent::Event {
            session: session.clone(),
            event,
            source: Some(SourceStamp {
                identity: identity.clone(),
                sequence: ended.sequence.saturating_add(offset),
            }),
        });
    }

    let Some(at) = grace else {
        crate::authority::activity::end(&session);
        crate::sessions::index::trigger_refresh(state);
        return;
    };

    let state = Arc::clone(state);
    tokio::spawn(async move {
        tokio::time::sleep(RECONNECT_GRACE).await;
        let expired = {
            let mut reg = registry();
            match reg.lost.get(&session) {
                Some(lost) if lost.at == at && lost.generation == generation => {
                    reg.lost.remove(&session)
                }
                _ => None,
            }
        };
        if expired.is_some() {
            tracing::info!(pid, session = %session, "desktop link gone");
            if state.session_states.retire_source(&session, &identity) {
                publish_agent_authority(&state, &session);
            }
            crate::authority::activity::end(&session);
            crate::sessions::index::trigger_refresh(&state);
        }
    });
}

fn publish_agent_authority(state: &AppState, session: &str) {
    if state.hub.client_count(session) == 0 && state.hub.client_count("__sessions__") == 0 {
        return;
    }
    // Expiry can happen with an idle parent and no turn activity to publish.
    let frame = crate::authority::activity::sessions_frame(session, &Value::Null);
    state.hub.broadcast(session, &frame);
    state.hub.broadcast("__sessions__", &frame);
}

fn is_current(reg: &Registry, binding: &Binding) -> bool {
    reg.links.get(&binding.pid).is_some_and(|link| {
        link.session == binding.session && link.identity.source_id == binding.generation
    })
}

fn next_source_stamp(binding: &Binding) -> Option<SourceStamp> {
    let mut reg = registry();
    if !is_current(&reg, binding) {
        return None;
    }
    reg.links.get_mut(&binding.pid).map(Link::next_source_stamp)
}

fn emit_event(tx: &broadcast::Sender<ChildEvent>, binding: &Binding, event: Value) -> bool {
    let Some(source) = next_source_stamp(binding) else {
        return false;
    };
    let _ = tx.send(ChildEvent::Event {
        session: binding.session.clone(),
        event,
        source: Some(source),
    });
    true
}

fn set_run(binding: &Binding, run: RunState) -> bool {
    let mut reg = registry();
    if !is_current(&reg, binding) {
        return false;
    }
    let Some(link) = reg.links.get_mut(&binding.pid) else {
        return false;
    };
    link.run = run;
    true
}

/// Handle one frame of `bytes` wire bytes that the owner sent.
///
/// # Errors
///
/// Why the connection must end: a newer one replaced it (a superseded owner
/// may neither publish nor end a turn), or it sent a hello that cannot be
/// trusted.
pub(crate) fn receive(
    state: &Arc<AppState>,
    binding: &mut Binding,
    frame: Value,
    bytes: usize,
) -> Result<(), String> {
    match frame.get("type").and_then(Value::as_str) {
        Some("hello") => {
            let hello = serde_json::from_value::<Hello>(frame)
                .map_err(|e| format!("desktop link hello is not valid: {e}"))?;
            *binding = bind(state, hello, Arrival::Rebound(binding))?;
            Ok(())
        }
        Some("rpc_result") => {
            let mut reg = registry();
            if !is_current(&reg, binding) {
                return Err(SUPERSEDED.to_string());
            }
            if let Some(link) = reg.links.get_mut(&binding.pid) {
                link.owner.resolve(frame, bytes);
            }
            Ok(())
        }
        Some("message_mark") => {
            // An owner that sends marks believes nobody watches. When a
            // phone does, the signal that said so never arrived: say it again.
            if let Some(link) = registry().links.get_mut(&binding.pid)
                && link.identity.source_id == binding.generation
            {
                link.watching = false;
            }
            audience_changed(&binding.session, || {
                state.hub.client_count(&binding.session)
            });
            forward(state, binding, frame)
        }
        _ => forward(state, binding, frame),
    }
}

/// Publish one owner event. A dialog opening or closing changes what the
/// listing says the session is waiting for; a notice does not.
fn forward(state: &Arc<AppState>, binding: &mut Binding, frame: Value) -> Result<(), String> {
    let method = frame.get("method").and_then(Value::as_str);
    let about_dialog = frame.get("type").and_then(Value::as_str) == Some("extension_ui_request")
        && (dialogs::is_dialog(method) || method == Some("cancel"));
    if !forward_event(&state.children.event_sender(), binding, frame) {
        return Err(SUPERSEDED.to_string());
    }
    if about_dialog {
        crate::sessions::index::trigger_refresh(state);
    }
    Ok(())
}

/// Apply one decoded owner event before publishing it to the shared pipeline.
fn forward_event(
    tx: &broadcast::Sender<ChildEvent>,
    binding: &mut Binding,
    mut event: Value,
) -> bool {
    // The owner's delta and mark frames stand for a `message_update` the
    // router must see whole, exactly as omp emitted it (`stream`).
    match event.get("type").and_then(Value::as_str) {
        Some("message_delta") => match stream::rebuild(&mut binding.stream, event) {
            Ok(rebuilt) => event = rebuilt,
            Err(why) => return refuse_delta(binding, &why),
        },
        Some("message_mark") => {
            binding.stream = None;
            let Some(mark) = stream::mark_event(&event) else {
                return registry_is_current(binding);
            };
            event = mark;
        }
        _ => {}
    }
    // `linkSeq` is the link's own bookkeeping and must not reach the router.
    let link_seq = event
        .as_object_mut()
        .and_then(|fields| fields.remove("linkSeq"))
        .and_then(|seq| seq.as_u64());
    let etype = event.get("type").and_then(Value::as_str).unwrap_or("");
    if etype == "live_agents" {
        let mut reg = registry();
        if !is_current(&reg, binding) {
            return false;
        }
        let Some(link) = reg.links.get_mut(&binding.pid) else {
            return false;
        };
        let previous_running = link.agents.running();
        link.agents.replace(&link.session, &event["agents"]);
        // The count and stamp are one observation, including for HTTP reads
        // racing this update or the replay after a child owner goes away.
        let roster = link.agents.event(Some(previous_running));
        link.send_event(tx, roster);
        return true;
    }
    if etype == "extension_ui_snapshot" {
        let snapshot = {
            let mut reg = registry();
            if !is_current(&reg, binding) {
                return false;
            }
            let Some(link) = reg.links.get_mut(&binding.pid) else {
                return false;
            };
            let now = crate::authority::activity::now_ms();
            link.feedback.replace(&event["requests"], now);
            link.feedback.snapshot(now)
        };
        return emit_event(tx, binding, snapshot);
    }
    if etype == "extension_ui_request" {
        if crate::omp::ui_feedback::is_internal(&event) {
            return registry_is_current(binding);
        }
        let method = event.get("method").and_then(Value::as_str);
        let shown = {
            let mut reg = registry();
            if !is_current(&reg, binding) {
                return false;
            }
            let Some(link) = reg.links.get_mut(&binding.pid) else {
                return false;
            };
            let now = crate::authority::activity::now_ms();
            if dialogs::is_dialog(method) {
                // `None`: a dialog the phone is not offered stays in the terminal.
                Some(link.dialogs.open(&event, now))
            } else {
                let withdrawn = method == Some("cancel")
                    && event
                        .get("targetId")
                        .and_then(Value::as_str)
                        .is_some_and(|target| link.dialogs.close(target));
                if !withdrawn {
                    link.feedback.apply(&event, now);
                }
                None
            }
        };
        match shown {
            Some(Some(request)) => return emit_event(tx, binding, request),
            Some(None) => return true,
            None => {}
        }
    }
    let is_assistant = event
        .get("message")
        .and_then(|message| message.get("role"))
        .and_then(Value::as_str)
        == Some("assistant");
    match etype {
        "" => return registry_is_current(binding),
        "agent_start" => {
            if !set_run(binding, RunState::Streaming) {
                return false;
            }
        }
        "agent_end" => {
            binding.stream = None;
            let run = if event.get("isTerminal").and_then(Value::as_bool) != Some(false) {
                Some(RunState::Idle)
            } else if event.get("awaitingAsyncWork").and_then(Value::as_bool) == Some(true) {
                Some(RunState::AwaitingWork)
            } else {
                // Compaction, retries and queued continuations still belong
                // to active generation. Only an outside-work wait is idle.
                None
            };
            if run.is_some_and(|run| !set_run(binding, run)) {
                return false;
            }
        }
        "message_start" if is_assistant => {
            binding.assistant_open = true;
            binding.stream = None;
        }
        "message_end" if is_assistant => {
            binding.assistant_open = false;
            binding.stream = None;
        }
        "message_update" if is_assistant && !binding.assistant_open => {
            if let Some(message) = event.get("message")
                && !emit_event(
                    tx,
                    binding,
                    json!({"type": "message_start", "message": message.clone()}),
                )
            {
                return false;
            }
            binding.assistant_open = true;
        }
        _ => {}
    }
    if let Some(seq) = link_seq
        && etype == "message_update"
        && is_assistant
        && let Some(message) = event.get("message")
    {
        // The snapshot every later delta of this message builds on.
        binding.stream = Some(stream::Base::new(seq, message.clone()));
        binding.resync_asked = false;
    }
    emit_event(tx, binding, event)
}

/// A delta the daemon cannot apply: drop it, and ask the owner for a snapshot
/// once. Dropping rather than publishing is the point: a delta applied to the
/// wrong text would show the phone a message that never existed.
fn refuse_delta(binding: &mut Binding, why: &stream::Refused) -> bool {
    binding.stream = None;
    crate::metrics::inc(match why {
        stream::Refused::Gap => "link_delta_gap",
        stream::Refused::Patch => "link_delta_patch",
        stream::Refused::TooLarge => "link_delta_too_large",
    });
    if binding.resync_asked {
        return registry_is_current(binding);
    }
    let reg = registry();
    if !is_current(&reg, binding) {
        return false;
    }
    if let Some(link) = reg.links.get(&binding.pid) {
        // A refused request is retried by the next delta that cannot apply.
        binding.resync_asked = link.owner.tell(stream::RESYNC_FRAME.to_string());
    }
    true
}

/// Tell the owner of `session` whether anyone watches it, when that differs
/// from what it was last told. An unwatched owner sends no per-token frames.
///
/// `viewers` is read under the registry lock so concurrent attaches and
/// detaches converge: whichever call runs last sees the final count, and an
/// earlier "nobody" can never overwrite a later "somebody". A signal the
/// owner's queue refuses stays unsent and is retried by the next change.
pub fn audience_changed(session: &str, viewers: impl FnOnce() -> usize) {
    let mut reg = registry();
    if !reg.links.values().any(|link| link.session == session) {
        return;
    }
    let watching = viewers() > 0;
    for link in reg
        .links
        .values_mut()
        .filter(|link| link.session == session)
    {
        if link.watching != watching && link.owner.tell(stream::watch_frame(watching)) {
            link.watching = watching;
        }
    }
}

fn registry_is_current(binding: &Binding) -> bool {
    is_current(&registry(), binding)
}
#[cfg(test)]
mod tests;
