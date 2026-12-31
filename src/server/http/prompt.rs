//! The send path: opening and pre-warming sessions, then admitting a prompt and
//! dispatching it to the writer that owns the session.

use super::*;
use crate::{
    authority::command_ledger::{CommandLedger, CommandReceipt, ReceiptState},
    metrics,
    omp::{
        child::{CHAT_CHANGED, ChildManager, DispatchError, PromptDelivery, Sent},
        desktop::CallError,
    },
    sessions::index,
    sessions::jsonl,
};
use axum::{
    Json,
    extract::{Extension, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

mod sending;
pub(super) use sending::Sending;
#[cfg(unix)]
pub use sending::Unfinished;
#[cfg(unix)]
pub(crate) use sending::{held_sends, sends_under_way};

/// How long `/api/prompt` waits for the child to take the prompt before it
/// answers with the in-flight receipt (dispatch continues in the background).
const PROMPT_ACK_WAIT: Duration = Duration::from_secs(5);

pub(super) async fn open(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(raw) = session_path_from_body(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "sessionPath required");
    };
    let Some(path) = resolve_session_path(&state, raw) else {
        return err("invalid session path");
    };
    // LAZY: no child spawn.
    if !path.is_file() {
        return err_status(StatusCode::NOT_FOUND, "session file not found");
    }
    let Ok(session) = session_str(&path) else {
        return err("invalid session path");
    };
    let header = jsonl::parse_header(&path);
    // `messageCount` is only what a live child reported: counting the lines of
    // a 343 MB transcript held this reply for 13 s on a Raspberry Pi.
    let (session_name, model, message_count) = match state.children.cached_state(&session) {
        Some((name, model, count, _)) => (name, model, Some(count)),
        None => (header.title.unwrap_or_default(), String::new(), None),
    };

    // PRE-WARM — gated behind cfg.prewarm_on_attach (default false): merely
    // OPENING a conversation must not cost a ~281 MiB child (measured F1/F8
    // in docs/internals/performance.md). The phone signals intent explicitly via
    // POST /api/prewarm on composer focus, where the 1.3-2.7 s child boot
    // (measured) hides inside human typing latency. Set
    // OMP_REMOTE_PREWARM_ON_ATTACH=1 to restore the old eager behavior.
    // Fire-and-forget either way: `open` returns immediately.
    if context.can_control() && state.cfg.prewarm_on_attach {
        warm_up(&state, &session);
    }
    let authority = session_authority(&state, &session);
    ok(json!({
        "sessionState": authority,
        "ok": true,
        "state": {
            "sessionFile": session,
            "sessionName": session_name,
            "model": model,
            "messageCount": message_count,
            "streaming": match authority.turn {
                crate::authority::session_state::Turn::Running => Some(true),
                crate::authority::session_state::Turn::Idle => Some(false),
                crate::authority::session_state::Turn::Unknown => None,
            },
        }
    }))
}

/// Have an agent ready for a chat before anything is sent to it. Best-effort,
/// in a task of its own.
///
/// Respects the same guard rails as the write-adjacent endpoints: a session a
/// terminal owns must NOT get a second writer (checked via the cached
/// ownership verdict — see `session_owner`; do_open asks again), a
/// desktop-linked session needs no child of ours, and an already-warm child
/// makes this a no-op. So does a pool whose every slot holds a busy agent: a
/// warm-up is never worth a refusal, let alone someone's running turn.
pub(super) fn warm_up(state: &Arc<AppState>, session: &str) {
    let state = Arc::clone(state);
    let session = session.to_owned();
    crate::task::spawn(async move {
        let chat = Chat::look(&state.children, &session).await;
        let file = chat.file();
        if crate::omp::desktop::live_pid(file).is_none()
            && !state.children.has_child(file)
            && state.children.can_admit(file)
            && session_owner(&state, file).is_none()
            && let Err(error) = state.children.open(&chat).await
        {
            tracing::debug!(%session, %error, "prewarm skipped");
        }
    });
}

/// Intent-based pre-warm: the phone calls this when the composer gains focus,
/// so the ~1.3-2.7 s child boot (measured) hides inside human typing latency
/// instead of in front of the first message. The response is always
/// `{"ok":true}`.
pub(super) async fn prewarm(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(raw) = session_path_from_body(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "sessionPath required");
    };
    let Some(path) = resolve_session_path(&state, raw) else {
        return err("invalid session path");
    };
    let Ok(session) = session_str(&path) else {
        return err("invalid session path");
    };
    warm_up(&state, &session);
    ok(json!({ "ok": true }))
}

/// The user dismissed the "cut off" notice on a chat: forget the
/// interruption so the list and the chat stop offering Continue. Idempotent;
/// `dismissed` says whether one was showing.
pub(super) async fn dismiss_interrupted(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(raw) = session_path_from_body(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "sessionPath required");
    };
    let Some(path) = resolve_session_path(&state, raw) else {
        return err("invalid session path");
    };
    let Ok(session) = session_str(&path) else {
        return err("invalid session path");
    };
    let dismissed =
        crate::authority::interrupted::journal().is_some_and(|journal| journal.dismiss(&session));
    if dismissed {
        index::trigger_refresh(&state);
    }
    ok(json!({ "ok": true, "dismissed": dismissed }))
}

// The installed Android sender saves only the path, id and payload. An
// address ending in #unchanged is deliberately not a valid file on a daemon
// without this support. It must refuse rather than ignore the condition.
// The revision travels in the immutable, opaque command id so a retry cannot
// replace it with the revision of a page that arrived later.
pub(super) fn prompt_target<'a>(
    raw: &'a str,
    id: &str,
) -> Option<(&'a str, Option<PromptDelivery>)> {
    let Some(stamp) = id.strip_prefix("after1-") else {
        return Some((raw, None));
    };
    let (revision, nonce) = stamp.split_once('-')?;
    if nonce.is_empty() {
        return None;
    }
    let expected = match revision {
        "unknown" => None,
        hex if hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit()) => {
            Some(u64::from_str_radix(hex, 16).ok()?)
        }
        _ => return None,
    };
    Some((
        raw.strip_suffix("#unchanged")?,
        Some(PromptDelivery::IfUnchanged(expected)),
    ))
}

pub(super) async fn prompt(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    send(state, body_value(body), None).await
}

/// Never deserialised from a phone. The writer can take seconds to boot, so
/// recheck the limits and every prerequisite at handoff, not only at enqueue.
#[derive(Clone)]
pub(super) struct Grant {
    pub id: String,
    pub at: u64,
    pub dir: PathBuf,
    pub inputs: Vec<(String, u64)>,
}

impl Sending {
    async fn permitted(&self, file: &str) -> bool {
        let Some(grant) = self.grant.clone() else {
            return true;
        };
        if self.session != file {
            return false;
        }
        let path = self.session.clone();
        off_runtime(move || {
            use crate::server::director_jobs::{self as jobs, supervision::Delivery};
            let mut book = jobs::read(&grant.dir).ok()?;
            let job = book.job(&grant.id).ok()?;
            let shift = job.shift.as_mut()?;
            shift.refresh_cost(None).ok()?;
            let a = shift.actions.last()?;
            let now = crate::telemetry::now_ms();
            Some(
                a.path == path
                    && a.at == grant.at
                    && a.result == Delivery::Unknown
                    && job.local_push()
                    && job.state == jobs::State::Active
                    && job.limit(now).is_none()
                    && job.schedule.open(&jobs::local(now))
                    && grant.inputs.iter().all(|(path, revision)| {
                        jsonl::reply_leaf(FsPath::new(path), *revision).is_some()
                    }),
            )
        })
        .await
            == Some(Some(true))
    }
}

pub(super) async fn send(state: Arc<AppState>, body: Value, grant: Option<Grant>) -> Response {
    let Some(raw) = session_path_from_body(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "sessionPath required");
    };
    let command_id = body
        .get("commandId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if command_id.is_empty() {
        return err_status(StatusCode::BAD_REQUEST, "commandId required");
    }
    let Some((target, condition)) = prompt_target(raw, command_id) else {
        return err_status(StatusCode::BAD_REQUEST, "invalid send condition");
    };
    let Some(path) = resolve_session_path(&state, target) else {
        return err("invalid session path");
    };
    let text = body.get("text").and_then(Value::as_str).unwrap_or("");
    let mut images: Vec<Value> = Vec::new();
    if let Some(arr) = body.get("images").and_then(Value::as_array) {
        if arr.len() > MAX_PROMPT_IMAGES {
            return payload_too_large();
        }
        for img in arr {
            let data = img.get("data").and_then(Value::as_str).unwrap_or("");
            if data.len() > MAX_IMAGE_BASE64_CHARS {
                return payload_too_large();
            }
            images.push(img.clone());
        }
    }
    // An image-only prompt is valid. Reject only a genuinely empty request.
    if text.is_empty() && images.is_empty() {
        return err_status(StatusCode::BAD_REQUEST, "text or images required");
    }
    // Validated before the ledger records anything, so a bad mode never
    // leaves a receipt behind. JSON null reads as absent (steer).
    let delivery = match crate::omp::child::PromptDelivery::from_wire(
        body.get("delivery")
            .filter(|value| !value.is_null())
            .map(|value| value.as_str().unwrap_or("")),
    ) {
        Ok(delivery) => condition.unwrap_or(delivery),
        Err(e) => return err_status(StatusCode::BAD_REQUEST, &e),
    };
    let Ok(session) = session_str(&path) else {
        return err("invalid session path");
    };
    let Some(recovery_ids) = queue_recovery::prompt_ids(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "invalid recovery IDs");
    };
    let fingerprint = CommandLedger::fingerprint(&session, text, &images);
    let witness = CommandLedger::transcript_witness(&session, text, images.len());
    // Before the ledger knows of it: what it knows of and nobody is sending was
    // cut off.
    let mut sending = Sending::new([raw, &session, command_id, text], images, delivery);
    sending.grant = grant;
    let sending = sending.begin();
    // A blocking write can finish even after hyper drops this handler. Start
    // the independent task *before* that write: losing the link as it committed
    // used to leave a dispatching receipt with nobody to send the message.
    // Retrying the command ID could only return that same receipt.
    let route = crate::task::spawn(admit_prompt(
        state,
        sending,
        fingerprint,
        witness,
        recovery_ids,
    ));
    match route.await {
        Ok(response) => response,
        Err(e) => err_status(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

async fn admit_prompt(
    state: Arc<AppState>,
    sending: Arc<Sending>,
    fingerprint: String,
    witness: String,
    recovery_ids: Vec<String>,
) -> Response {
    // The phone may name the original file or the copy. Find their common
    // destination before writing the receipt, but keep it bound to the name
    // the phone sent. Only new commands can reach writer selection below.
    let chat = Chat::act(&state.children, &sending.session).await;
    // Single atomic persist offloaded from the two tokio workers so the
    // double fsync never stalls HTTP or socket frames.
    let submitted = crate::task::spawn_blocking({
        let commands = Arc::clone(&state.commands);
        let destination = chat.file().to_owned();
        let item = Arc::clone(&sending);
        let journals = (!recovery_ids.is_empty()).then(|| {
            (
                state.cfg.state_dir.clone(),
                state.children.working_file(&chat),
            )
        });
        move || {
            let result = commands.submit_dispatching_witnessed(
                &item.command_id,
                &item.session,
                &destination,
                &fingerprint,
                Some(&witness),
            );
            // Only a newly admitted edit can acknowledge a withdrawal. A retry
            // must not attach different journal IDs to an existing command.
            if matches!(
                result,
                Ok(crate::authority::command_ledger::Submission::New(_))
            ) && let Some((dir, working)) = journals
            {
                for id in recovery_ids {
                    if let Err(error) =
                        queue_recovery::acknowledge(&dir, &item.session, &working, &id)
                    {
                        tracing::warn!(%error, "could not acknowledge a submitted draft");
                    }
                }
            }
            result
        }
    });
    let submitted = match submitted.await {
        Ok(result) => result,
        Err(e) => return err_status(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    if let Some(response) = prompt_admission_response(submitted, &sending.named, &sending.session) {
        return response;
    }
    // Routing also outlives the request: stored-link attach, adoption,
    // closing our child and the desktop RPC can all outlast the Android
    // client's 20 s deadline or a WebView going into the background.
    // The timeout covers waiting for earlier messages as well as child boot
    // and the RPC. A slow link or a cold child (session switch, model
    // negotiation) used to hold this response past the Android client's 20 s
    // read deadline, so a prompt omp had already accepted looked unsent on the
    // phone. The ledger already records the send; whichever way the task
    // ends it writes the final receipt, and the client's receipt reconciliation
    // picks it up. A fast child still answers inline with the final receipt.
    let route = crate::task::spawn({
        let state = Arc::clone(&state);
        let sending = Arc::clone(&sending);
        async move { prompt_route(&state, &sending, false).await }
    });
    let (raw, session) = (sending.named.as_str(), sending.session.as_str());
    let command_id = sending.command_id.as_str();
    match tokio::time::timeout(PROMPT_ACK_WAIT, route).await {
        Ok(Ok(Ok(receipt))) => bound_receipt_response(raw, session, receipt, None),
        Ok(Ok(Err(e))) => err_status(StatusCode::INTERNAL_SERVER_ERROR, &e),
        Ok(Err(e)) => err_status(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
        // Still dispatching: answer with the durable receipt as it stands.
        Err(_) => match state.commands.get(command_id) {
            Ok(Some(receipt)) => bound_receipt_response(raw, session, receipt, None),
            Ok(None) => err_status(StatusCode::INTERNAL_SERVER_ERROR, "command receipt missing"),
            Err(e) => err_status(StatusCode::INTERNAL_SERVER_ERROR, &e),
        },
    }
}

/// Route and dispatch an admitted prompt. The HTTP deadline limits only the
/// caller's wait, never the lifetime of this send or its place in the queue.
async fn prompt_route(
    state: &Arc<AppState>,
    sending: &Sending,
    resuming: bool,
) -> Result<CommandReceipt, String> {
    if resuming {
        sending.record_wait(&state.commands, state.children.cap())?;
    }
    // The receipt stays bound to the chat the phone sent it for. Everything else
    // is about the file its conversation goes on in, whoever has that one.
    let command_id = sending.command_id.as_str();
    let chat = if sending.grant.is_some() {
        let chat = Chat::act(&state.children, &sending.session).await;
        if chat.file() != sending.session || sending.previous(chat.file()).is_some() {
            return changed(&state.commands, command_id);
        }
        chat
    } else {
        sending
            .wait_for_turn(|| Chat::act(&state.children, &sending.session))
            .await
    };

    // Refuse an already outdated send before starting an agent. Check
    // again at handoff: it may have waited behind another turn.
    if sending.delivery.reply_leaf(chat.file()).await.is_err() {
        return changed(&state.commands, command_id);
    }
    let writer = write_path(state, chat.file()).await;
    match writer {
        WritePath::Refused(reason) => {
            return state.commands.update(
                command_id,
                ReceiptState::Failed,
                Some("session_owned_by_terminal"),
                Some(&reason),
            );
        }
        WritePath::Desktop(pid) => {
            return send_to_desktop(&state.children, &state.commands, &chat, pid, sending).await;
        }
        WritePath::Child => {}
    }

    let ledger = &state.commands;
    let result = dispatch_child_prompt(&state.children, ledger, &chat, sending).await;
    // Its terminal linked before anything was sent, and can have it.
    let linked = match &result {
        Err(DispatchError::Unsent(e)) if owned_by_terminal(e) => {
            crate::omp::desktop::live_pid(chat.file())
        }
        _ => None,
    };
    if let Some(pid) = linked {
        return send_to_desktop(&state.children, ledger, &chat, pid, sending).await;
    }
    match result {
        Ok(Sent {
            session,
            source,
            events,
        }) => {
            crate::task::spawn(title_untitled_session(
                Arc::clone(state),
                session.clone(),
                sending.text.clone(),
            ));
            let receipt = ledger.update(command_id, ReceiptState::Received, None, None);
            if receipt.is_ok() {
                crate::task::spawn(watch_child_receipt(
                    Arc::clone(ledger),
                    events,
                    command_id.to_owned(),
                    session,
                    source,
                    Arc::clone(&state.session_states),
                ));
            }
            receipt
        }
        Err(DispatchError::Unsent(e)) if e == CHAT_CHANGED => changed(ledger, command_id),
        Err(DispatchError::Rejected(_))
            if matches!(sending.delivery, PromptDelivery::IfUnchanged(_))
                && state.children.is_streaming(chat.file()) =>
        {
            changed(ledger, command_id)
        }
        // Held past AGENT_WAIT_MAX: never reached an agent.
        Err(DispatchError::Unsent(e)) if crate::omp::child::agents_busy_message(&e).is_some() => {
            ledger.update(
                command_id,
                ReceiptState::Failed,
                Some(crate::omp::child::AGENTS_BUSY),
                crate::omp::child::agents_busy_message(&e),
            )
        }
        Err(e) => {
            let (state, code, e) = match e {
                DispatchError::Unsent(reason) if owned_by_terminal(&reason) => {
                    (ReceiptState::Failed, "session_owned_by_terminal", reason)
                }
                DispatchError::Unsent(reason) => (ReceiptState::Failed, "child_unsent", reason),
                DispatchError::Rejected(reason) => (ReceiptState::Failed, "agent_rejected", reason),
                DispatchError::Unconfirmed(reason) => (
                    ReceiptState::Uncertain,
                    "child_transport_unacknowledged",
                    reason,
                ),
            };
            ledger.update(command_id, state, Some(code), Some(&e))
        }
    }
}

fn changed(commands: &CommandLedger, id: &str) -> Result<CommandReceipt, String> {
    commands.update(
        id,
        ReceiptState::Failed,
        Some("chat_changed"),
        Some(CHAT_CHANGED),
    )
}

/// Hand a prompt to the desktop omp that has the session, and record what it
/// said.
async fn send_to_desktop(
    children: &ChildManager,
    commands: &CommandLedger,
    chat: &Chat,
    pid: i32,
    sending: &Sending,
) -> Result<CommandReceipt, String> {
    let session = chat.file();
    let command_id = sending.command_id.as_str();
    commands.written_in(command_id, session)?;
    let owners = crate::omp::desktop::owners(session);
    let supports = |feature: &str| owners.iter().any(|o| o.pid == pid && o.has(feature));
    let mut params = json!({
        "commandId": command_id,
        "text": sending.text,
        "images": sending.images,
        "deliverAs": sending.delivery.bridge_deliver_as_for(supports("interrupt_prompt")),
    });
    match sending.delivery.reply_leaf(session).await {
        Ok(None) => {}
        Ok(Some(leaf)) if supports("prompt_if_unchanged") => params["afterLeaf"] = json!(leaf),
        _ => return changed(commands, command_id),
    }
    if !sending.permitted(session).await {
        return changed(commands, command_id);
    }
    let outcome = crate::omp::desktop::send_prompt(session, pid, params).await;
    // The owner answers only after omp accepted the message into its
    // prompt flow, so a success is a real hand-off, not a socket
    // write. A transport error is ambiguous (the body may have been
    // accepted before the reply was lost): uncertain, never resent.
    let (receipt_state, code, error) = match &outcome {
        Ok(v) if v.get("ok").and_then(Value::as_bool) == Some(true) => {
            // An input handler (a `fileMention` skip, say) consumed it: omp ran
            // no turn, so "forwarded" would leave the row waiting for one.
            if v.pointer("/data/delivery").and_then(Value::as_str) == Some("local") {
                (ReceiptState::Completed, Some("handled_locally"), None)
            } else {
                (ReceiptState::Forwarded, None, None)
            }
        }
        Ok(v) if v["code"] == "chat_changed" => return changed(commands, command_id),
        Ok(v) => (
            ReceiptState::Failed,
            Some("desktop_rejected"),
            Some(
                v.get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("the desktop rejected the prompt")
                    .to_string(),
            ),
        ),
        Err(CallError::Unsent(e)) => (
            ReceiptState::Failed,
            Some("desktop_unsent"),
            Some(e.clone()),
        ),
        Err(CallError::Unconfirmed(e)) => (
            ReceiptState::Uncertain,
            Some("desktop_transport_unacknowledged"),
            Some(e.clone()),
        ),
    };
    if !matches!(receipt_state, ReceiptState::Failed) {
        children.lead_to_desktop(chat);
    }
    commands.update(command_id, receipt_state, code, error.as_deref())
}

/// How long a send waits for a free agent before it is given up as never
/// sent. Turns on the phone routinely run 10-30 minutes; an hour covers a
/// long one without holding a message forever.
const AGENT_WAIT_MAX: Duration = Duration::from_secs(60 * 60);
/// While waiting, the pool is re-checked on every turn end or child exit, and
/// at least this often (a dialog answered or an RPC finished frees a child
/// without an event).
const AGENT_WAIT_RECHECK: Duration = Duration::from_secs(15);

/// Two paths named by the phones can lead to the same copy. Serialise
/// dispatch to the actual child too, once we know which file that is.
static PROMPT_ORDER: std::sync::LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// Hand a prompt to the session's child. When every agent slot holds a
/// working agent the prompt is HELD, not refused: its receipt says
/// `accepted`/`agents_busy` ("Waiting for a free agent…") and it is sent the
/// moment a slot frees, in order with any later sends to the same chat.
///
/// Why hold instead of answering 503: the installed Android outbox treats a
/// 5xx as "delivery could not be confirmed", marks the message uncertain and
/// re-posts it (images included) every 8 s; a 4xx marks it failed and makes
/// the user resend by hand. A held receipt is a known non-terminal state the
/// outbox simply polls, the ledger entry is the single copy (no duplicate
/// can be dispatched), and a daemon restart turns it into a definite "never
/// sent" failure (see `CommandLedger::open`). An update passes it on to the
/// next daemon (`sending.rs`).
///
pub(super) async fn dispatch_child_prompt(
    children: &ChildManager,
    ledger: &CommandLedger,
    chat: &Chat,
    sending: &Sending,
) -> Result<Sent, DispatchError> {
    let session = chat.file();
    let command_id = sending.command_id.as_str();
    let gate = Arc::clone(
        PROMPT_ORDER
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .entry(session.to_string())
            .or_default(),
    );
    sending.is_held(sending.grant.is_none());
    let order = gate.lock().await;
    sending.is_held(false);
    let started = Instant::now();
    let mut wake: Option<tokio::sync::broadcast::Receiver<crate::types::ChildEvent>> = None;
    let result = loop {
        if wake.is_none() || children.can_admit(session) {
            sending.is_held(false);
            // Another writer may have come and gone while the pool was
            // full. Do not even open the chat on outdated instructions.
            if wake.is_some() && sending.delivery.reply_leaf(session).await.is_err() {
                break Err(DispatchError::Unsent(CHAT_CHANGED.to_owned()));
            }
            let into = |file: String| async move {
                if !sending.permitted(&file).await {
                    return Err(CHAT_CHANGED.to_owned());
                }
                ledger.written_in(command_id, &file)
            };
            match children
                .prompt(
                    chat,
                    command_id,
                    &sending.text,
                    &sending.images,
                    sending.delivery,
                    into,
                )
                .await
            {
                Err(DispatchError::Unsent(e))
                    if sending.grant.is_none()
                        && crate::omp::child::agents_busy_message(&e).is_some() => {}
                other => break other,
            }
            if let Err(e) = sending.record_wait(ledger, children.cap()) {
                break Err(DispatchError::Unsent(e));
            }
            sending.is_held(true);
            if wake.is_none() {
                tracing::info!(%session, %command_id, "every agent is busy; holding the send");
                metrics::inc("prompt_held_agents_busy");
                wake = Some(children.subscribe());
            }
        }
        if started.elapsed() >= AGENT_WAIT_MAX {
            sending.is_held(false);
            break Err(DispatchError::Unsent(children.busy_error()));
        }
        if let Some(wake) = wake.as_mut() {
            wait_for_free_agent(wake, AGENT_WAIT_RECHECK).await;
        }
    };
    drop(order);
    {
        let mut gates = PROMPT_ORDER.lock().unwrap_or_else(|p| p.into_inner());
        // Two references (the map's and ours) mean nobody else is queued.
        if gates.get(session).is_some_and(|g| Arc::ptr_eq(g, &gate))
            && Arc::strong_count(&gate) == 2
        {
            gates.remove(session);
        }
    }
    result
}

/// Sleep until something that can free an agent happens (a turn ends, a
/// child exits or is stopped), or `recheck` passes.
async fn wait_for_free_agent(
    wake: &mut tokio::sync::broadcast::Receiver<crate::types::ChildEvent>,
    recheck: Duration,
) {
    use crate::types::ChildEvent;
    use tokio::sync::broadcast::error::RecvError;
    let _ = tokio::time::timeout(recheck, async {
        loop {
            match wake.recv().await {
                Ok(ChildEvent::Stopped { .. } | ChildEvent::Exited { .. }) => return,
                Ok(ChildEvent::Event { event, .. })
                    if matches!(
                        event.get("type").and_then(Value::as_str),
                        Some("agent_end" | "session_settled")
                    ) =>
                {
                    return;
                }
                Ok(_) => {}
                Err(RecvError::Lagged(_)) => return,
                Err(RecvError::Closed) => std::future::pending::<()>().await,
            }
        }
    })
    .await;
}

/// Title a conversation our own child runs, after a prompt it accepted. omp
/// never auto-titles in RPC mode (see `autotitle.rs`), so without this every
/// phone-started conversation stays untitled.
///
// INVARIANT: the name is applied only through our live child, and only while
// that child is still the session's sole writer. The model call takes
// seconds, during which the desktop may take the session over; a
// `children.rpc` then would boot a second writer.
async fn title_untitled_session(state: Arc<AppState>, session: String, text: String) {
    let file = PathBuf::from(&session);
    if !crate::omp::autotitle::wants_title(&file, &text) {
        return;
    }
    // Skips this prompt when another generator runs or this session missed
    // recently; dropping the claim without `titled()` records a miss.
    let Some(mut claim) = crate::omp::autotitle::claim(&session) else {
        return;
    };
    let model = state
        .children
        .cached_state(&session)
        .map(|(_, model, _, _)| model)
        .unwrap_or_default();
    let Some(title) = crate::omp::autotitle::generate(&state.cfg.omp_bin, &model, &text).await
    else {
        return;
    };
    // Renamed by hand while the model ran: the person's name wins.
    if jsonl::parse_header(&file).chosen_title().is_some() {
        claim.titled();
        return;
    }
    let sole_writer = state.children.has_child(&session)
        && session_authority(&state, &session).owner.kind == "child"
        && crate::omp::desktop::live_pid(&session).is_none()
        && session_owner(&state, &session).is_none()
        // Deleted while the title was being generated: naming it would
        // write the file back.
        && file.exists();
    if !sole_writer {
        return;
    }
    match state
        .children
        .rpc(
            &Chat::row(&session),
            "set_session_name",
            json!({ "name": title }),
        )
        .await
    {
        Ok(_) => {
            claim.titled();
            tracing::info!(%session, %title, "autotitle: named session");
        }
        Err(e) => tracing::warn!(%session, error = %e, "autotitle: set_session_name failed"),
    }
}
