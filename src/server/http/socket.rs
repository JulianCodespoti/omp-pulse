//! The WebSocket endpoints: the per-session `/ws` stream and the sessions-list
//! socket.

use super::*;
use crate::server::ws::{ClientId, ClientRx, Outgoing, WsHub, checkpoint::Snapshot, entries_frame};
use crate::{
    server::assets, server::ws::ClientCaps, sessions::index, sessions::jsonl, sessions::watcher,
    types::Config,
};
use axum::{
    extract::{
        Query, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    path::Path as FsPath,
    sync::{Arc, Mutex},
    time::Duration,
};

const HISTORY_BACKWARD_DEFAULT: usize = 50;
const HISTORY_BACKWARD_MAX: usize = 200;

/// Parse the WS `caps` query parameter (`&caps=delta,defl,bundle,lean`):
/// comma-separated capability tokens, unknown tokens ignored so the list
/// stays forward-compatible. A client that sends no `caps` gets every
/// legacy frame byte-identical (delta/deflate/bundle/lean all off).
pub(super) fn parse_caps(raw: Option<&str>) -> ClientCaps {
    let mut caps = ClientCaps::default();
    let Some(raw) = raw else { return caps };
    for tok in raw.split(',') {
        match tok.trim() {
            "delta" => caps.delta = true,
            "defl" => caps.deflate = true,
            "bundle" => caps.bundle = true,
            "lean" => caps.lean = true,
            _ => {} // unknown token — ignore, keep the rest
        }
    }
    caps
}

/// Raw DEFLATE (RFC 1951), no zlib/gzip wrapper — `DeflateEncoder` at the
/// default level 6 (measured: within 1% of level 9 on these payloads, see
/// docs/internals/performance.md F3). Browsers decode it natively via
/// `DecompressionStream('deflate-raw')`; the WS frame is `Message::Binary`
/// so it is never mistaken for text.
fn raw_deflate(data: &[u8]) -> Vec<u8> {
    use std::io::Write;
    let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
    // Vec<u8> writes are infallible; the Result is only an API artifact.
    let _ = enc.write_all(data);
    enc.finish().unwrap_or_default()
}

/// First-screen bundle, sent as the ONE frame before anything else to clients
/// advertising `bundle`. It replaces the open + history + state + commands +
/// sessions-validator dance (6 requests ≈ 6 RTTs — on 150 ms cellular that
/// is most of a second) with a single frame. Built only from data that
/// already exists: the first history page comes from the file (never spawns
/// a child), `state` is included only when a child is already live
/// (`children.cached_state` is a registry lookup), the listing ETag lets the
/// client's first poll revalidate, and the ~51 KB command list is
/// deliberately omitted (a live child broadcasts it itself; a client that
/// needs it can still fetch /api/commands).
fn bundle_frame(
    state: &Arc<AppState>,
    session: &str,
    history_limit: BackwardLimit,
    snapshot: Option<Snapshot>,
    lean: bool,
) -> String {
    let mut history = json!({ "entries": [], "endOffset": 0, "fileSize": 0, "nextBefore": null });
    let path = FsPath::new(session);
    if path.is_file() {
        let br = history_limit.read(path, None);
        let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        history = json!({
            "entries": br.entries,
            // The read's own cursor, not `size`: see `BackwardRead::end_offset`.
            "endOffset": br.end_offset,
            "fileSize": size,
            // Load-bearing: the bundle is the ONLY history source on first
            // paint, and the client sets its paging cursor only when the
            // payload defines this field — dropping it silently disabled all
            // scroll-up paging (the reported "when I scroll up it just
            // stops": 19 rows and a hidden Load-earlier control while
            // /api/history correctly returned a cursor).
            "nextBefore": br.next_before,
        });
        let configuration = index::session_configuration(session);
        history["sessionModelPending"] = json!(configuration.is_none());
        if let Some(configuration) = configuration {
            history["sessionModel"] = json!(configuration);
        }
    }
    if let Some(model) = state.children.fresh_model(session) {
        history["sessionModel"] = model;
        history["sessionModelPending"] = json!(false);
    }
    let state_json = match state.children.cached_state(session) {
        Some((session_name, model, message_count, streaming)) => json!({
            "sessionFile": session,
            "sessionName": session_name,
            "model": model,
            "messageCount": message_count,
            "streaming": streaming,
        }),
        None => Value::Null,
    };
    let turn = turn_state(state, session);
    json!({
        "type": "bundle",
        "live": snapshot.and_then(|cut| cut.wire(&turn.authority, lean)),
        "history": history,
        "state": state_json,
        "etag": index::current_etag(),
        // The daemon's own view of the running turn (null when idle), so the
        // chat header starts from the real turn clock and tool count.
        "now": turn.now,
        // The daemon's clock when this frame was built; the phone rebases
        // `now`'s daemon-clock times onto its own clock with it.
        "at": turn.at,
        "running": turn.running,
        "sessionState": turn.authority,
        // A turn the last shutdown (or a dead agent) cut off; null otherwise.
        "interrupted": turn.interrupted,
        // So a phone starts or stops recording as soon as it opens a chat.
        "telemetry": crate::telemetry::on(),
    })
    .to_string()
}

/// How long one frame may take to reach the socket before the client is
/// dropped. Android freezes a backgrounded WebView's renderer, which stops
/// it reading its WebSocket; the loopback send then blocks forever, the pump
/// never reaches its heartbeat (whose own 5 s bound only covers the heartbeat
/// send), and the hub keeps the client attached for the life of the daemon.
/// Observed on the phone: one such client's queue overflowed 15 times per
/// 10 s (566 resyncs) with zero frames delivered, every overflow a fresh
/// round of serialized frames buffered for nobody. A slow-but-live link
/// drains a deflated frame well inside this; a frozen one never does.
/// Dropping the client frees its queue, its watcher tail and its socket
/// buffers; the client's own stale-socket watchdog reconnects on resume and
/// is brought up to date by the bundle of the new one.
const WS_SEND_DEADLINE: Duration = Duration::from_secs(15);

/// One frame to the socket. Clients advertising `defl` get frames at or
/// above `cfg.ws_deflate_min` as raw-DEFLATE binary (measured: a 66 KB
/// bundle history page compresses ~50x); everyone else always gets text —
/// never binary to a client that did not advertise `defl`. `false` when the
/// send failed or missed [`WS_SEND_DEADLINE`]: the caller drops the client.
async fn send_frame<S>(sink: &mut S, caps: ClientCaps, cfg: &Config, text: Arc<str>) -> bool
where
    S: futures_util::Sink<Message> + Unpin,
{
    let frame = if caps.deflate && text.len() >= cfg.ws_deflate_min {
        Message::Binary(raw_deflate(text.as_bytes()).into())
    } else {
        Message::Text(text.to_string().into())
    };
    send_bounded(sink, frame, WS_SEND_DEADLINE).await
}

/// Send one message, giving up after `deadline`. `true` only when the sink
/// accepted it in time; every socket write goes through here so a client that
/// stops reading can never wedge its pump.
async fn send_bounded<S>(sink: &mut S, message: Message, deadline: Duration) -> bool
where
    S: futures_util::Sink<Message> + Unpin,
{
    matches!(
        tokio::time::timeout(deadline, sink.send(message)).await,
        Ok(Ok(()))
    )
}

/// Ask the other end to answer once it has read everything sent so far. A
/// WebSocket ping, because every browser answers it by itself: a page from
/// before this release does too. There is no deadline for the answer. A phone
/// that reads slowly takes its time, and until then its queue holds one order.
async fn ask<S>(sink: &mut S) -> bool
where
    S: futures_util::Sink<Message> + Unpin,
{
    send_bounded(sink, Message::Ping(Vec::new().into()), WS_SEND_DEADLINE).await
}

pub(super) async fn ws_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let header_token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(bearer_token);
    let token = q.token.as_deref().or(header_token).unwrap_or("");
    let Some(context) = authenticate_token(&state, token) else {
        return err_status(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    if !context.role().can_stream() {
        return err_status(StatusCode::FORBIDDEN, "forbidden");
    }
    let Some(raw) = q.session.as_deref() else {
        return err_status(StatusCode::NOT_FOUND, "session file not found");
    };
    let Some(path) = resolve_session_path(&state, raw) else {
        return err_status(StatusCode::NOT_FOUND, "session file not found");
    };
    // The session file must exist; a live child is NOT required (viewing is
    // watcher-fed — the lazy-open change).
    if !path.is_file() {
        return err_status(StatusCode::NOT_FOUND, "session file not found");
    }
    let Ok(session) = session_str(&path) else {
        return err_status(StatusCode::NOT_FOUND, "session file not found");
    };
    let caps = socket_caps(q.caps.as_deref(), &headers);
    let history_limit = backward_limit(q.limit.as_deref(), q.fill);
    ws.on_upgrade(move |socket| handle_ws(socket, state, session, caps, context, history_limit))
}

pub(super) struct BackwardLimit {
    count: usize,
    fill: bool,
}

impl BackwardLimit {
    /// Ten parallel tools can fill a 20-entry page with starts and results.
    /// None draws a row without its call. Include a turn before the connection
    /// can drop, but never widen an explicit cursor read (including edits).
    pub(super) fn read(&self, path: &FsPath, before: Option<u64>) -> jsonl::BackwardRead {
        let mut count = self.count;
        loop {
            // Take the wider page whole: a rewrite between reads can move every cursor.
            let page = jsonl::read_backward(path, before, count);
            if !self.fill
                || before.is_some()
                || page.next_before.is_none()
                || count == HISTORY_BACKWARD_MAX
                || page.entries.iter().any(|entry| {
                    matches!(
                        entry["message"]["role"].as_str(),
                        Some("user" | "assistant")
                    )
                })
            {
                return page;
            }
            count = (count * 2).clamp(HISTORY_BACKWARD_DEFAULT, HISTORY_BACKWARD_MAX);
        }
    }
}

/// A backward history page size from a raw query value: absent, empty,
/// unparseable or zero means the default; anything larger is capped.
pub(super) fn backward_limit(raw: Option<&str>, fill: bool) -> BackwardLimit {
    let count = match raw.filter(|s| !s.is_empty()) {
        Some(l) => l
            .parse::<usize>()
            .ok()
            .filter(|n| *n >= 1)
            .unwrap_or(HISTORY_BACKWARD_DEFAULT)
            .min(HISTORY_BACKWARD_MAX),
        None => HISTORY_BACKWARD_DEFAULT,
    };
    BackwardLimit { count, fill }
}

/// `GET /ws/sessions` — the listing's live nudge channel. The client holds
/// this socket from the sessions screen and refetches on every
/// `{"type":"sessions","etag"}` frame; without it the phone is pure 3 s
/// poll and mid-turn chip updates arrive late. Deliberately separate from
/// `/ws`: that socket is per-conversation (attach, watcher tail, prewarm,
/// collab auto-attach, bundle, pending dialogs) and NONE of that applies to
/// a channel key — attaching those sides to `__sessions__` would watch a
/// nonsense path and prewarm/collab against it. This pump is attach,
/// heartbeat (liveness + hub-slot pruning, same 20 s shape), forward, and
/// detach.
pub(super) async fn sessions_ws_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let header_token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(bearer_token);
    let token = q.token.as_deref().or(header_token).unwrap_or("");
    let Some(context) = authenticate_token(&state, token) else {
        return err_status(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    if !context.role().can_stream() {
        return err_status(StatusCode::FORBIDDEN, "forbidden");
    }
    let caps = socket_caps(q.caps.as_deref(), &headers);
    ws.on_upgrade(move |socket| handle_sessions_ws(socket, state, caps, context))
}

async fn handle_sessions_ws(
    socket: WebSocket,
    state: Arc<AppState>,
    caps: ClientCaps,
    context: AuthContext,
) {
    const CHANNEL: &str = "__sessions__";
    let (client_id, mut hub_rx) = state.hub.attach(CHANNEL.into(), caps);
    // Before the etag below, so a change right after it is still told.
    let mut listing = crate::sessions::index::ListingFeed::default();
    // Changes recorded while no listing socket was attached were only flagged
    // (discovery coalesces them for a second then); scan now so the etag that
    // follows is current, not whenever the client next polls.
    crate::sessions::index::refresh_on_attach(&state);
    let (mut sink, mut stream) = socket.split();
    // Current etag first: a just-connected client reconciles immediately
    // instead of sitting on an empty list until something moves.
    if let Some(etag) = crate::sessions::index::current_etag() {
        let frame: Arc<str> = json!({"type": "sessions", "etag": etag}).to_string().into();
        if context
            .device_id()
            .is_some_and(|id| state.devices.is_revoked(id))
            || !send_frame(&mut sink, caps, &state.cfg, frame).await
        {
            state.hub.detach(client_id);
            return;
        }
    }
    // Working sessions next, so a phone opening the list mid-turn sees what
    // each agent is doing now rather than after its next state change.
    for (path, now) in crate::authority::activity::snapshot() {
        let frame: Arc<str> = crate::authority::activity::sessions_frame(&path, &now).into();
        if !send_frame(&mut sink, caps, &state.cfg, frame).await {
            state.hub.detach(client_id);
            return;
        }
    }
    // Notification inbox invalidation rides this socket: the web client
    // refetches `/api/notifications` when a frame names a cursor it does not
    // hold. Subscribed before the first frame so a change during setup is not
    // missed, and that frame covers what changed while the phone had no
    // socket; a lagged receiver still owes one frame, because the refetch
    // reads the whole inbox anyway.
    let mut inbox_changes = state.push.inbox().subscribe_changes();
    if !send_frame(&mut sink, caps, &state.cfg, inbox_frame(&state)).await {
        state.hub.detach(client_id);
        return;
    }
    let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await;
    let left = state.hub.left();
    tokio::pin!(left);
    loop {
        tokio::select! {
            () = &mut left => {
                say_back_soon(&mut sink, &mut stream).await;
                break;
            }
            _ = heartbeat.tick() => {
                if context
                    .device_id()
                    .is_some_and(|id| state.devices.is_revoked(id))
                {
                    break;
                }
                let frame = heartbeat_frame();
                if !send_bounded(&mut sink, Message::Text(frame), Duration::from_secs(5)).await {
                    break;
                }
                crate::sessions::index::refresh_if_stale(&state);
            }
            () = listing.changed() => {
                if context.device_id().is_some_and(|id| state.devices.is_revoked(id)) {
                    break;
                }
                if let Some(frame) = listing.take_change()
                    && !send_frame(&mut sink, caps, &state.cfg, frame.into()).await {
                    break;
                }
            }
            changed = inbox_changes.recv() => {
                if matches!(changed, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                    break;
                }
                if context.device_id().is_some_and(|id| state.devices.is_revoked(id))
                    || !send_frame(&mut sink, caps, &state.cfg, inbox_frame(&state)).await {
                    break;
                }
            }
            next = hub_rx.recv() => {
                let is_sent = match next {
                    Some(Outgoing::Frame(text)) => {
                        !context.device_id().is_some_and(|id| state.devices.is_revoked(id))
                            && send_frame(&mut sink, caps, &state.cfg, text).await
                    }
                    Some(Outgoing::Ask) => ask(&mut sink).await,
                    // No chat, so no file and no reply.
                    Some(Outgoing::Tail(_) | Outgoing::Live) => true,
                    None => false,
                };
                if !is_sent {
                    break;
                }
            }
            msg = stream.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        let Ok(frame) = serde_json::from_str::<Value>(&text) else { continue };
                        if frame["type"] != "listing" {
                            continue;
                        }
                        let owed = listing.hold(frame);
                        // Growth waited longer while no list was on screen.
                        crate::sessions::index::refresh_on_attach(&state);
                        if context.device_id().is_some_and(|id| state.devices.is_revoked(id)) {
                            break;
                        }
                        if let Some(owed) = owed
                            && !send_frame(&mut sink, caps, &state.cfg, owed.into()).await {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) => break,
                    Some(Ok(Message::Pong(_))) => hub_rx.answered(),
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => break,
                }
            }
        }
    }
    state.hub.detach(client_id);
}

/// Which inbox this is and how far it has got.
fn inbox_frame(state: &AppState) -> Arc<str> {
    let inbox = state.push.inbox();
    json!({
        "type": "notification_inbox_changed",
        "daemonId": inbox.daemon_id(),
        "cursor": inbox.cursor(),
    })
    .to_string()
    .into()
}

/// Serializes a session viewer's hub attach against the last viewer's
/// detach-and-unwatch. Without it a reconnecting socket could attach (and
/// watch) between the old socket seeing zero clients and its `unwatch`,
/// leaving a viewer whose session file nobody tails: a live transcript that
/// silently stops updating.
static SESSION_VIEWERS: Mutex<()> = Mutex::new(());

/// Attach a `/ws` viewer to `session` and make sure its file is tailed.
fn attach_viewer(
    state: &AppState,
    session: &str,
    caps: ClientCaps,
) -> (ClientId, ClientRx, Option<Snapshot>) {
    let attached = {
        let _viewers = SESSION_VIEWERS.lock().unwrap_or_else(|p| p.into_inner());
        state.hub.attach_with_checkpoint(session.to_owned(), caps)
    };
    // INVARIANT: outside the lock is safe because the attach above is
    // visible to any detach that runs after it, so no later `unwatch` can
    // see zero clients until this viewer leaves; `watch` does file I/O.
    state.watcher.watch(session);
    attached
}

/// Detach a `/ws` viewer; the last one out stops tailing the session file.
fn detach_viewer(state: &AppState, client_id: ClientId, session: &str) {
    let _viewers = SESSION_VIEWERS.lock().unwrap_or_else(|p| p.into_inner());
    state.hub.detach(client_id);
    if state.hub.client_count(session) == 0 {
        state.watcher.unwatch(session);
    }
}

/// One `/ws` connection as the recording sees it: written once, when the
/// socket is let go, whichever of the exits below that is.
struct SocketLife {
    session: String,
    device: String,
    opened: std::time::Instant,
    frames: u64,
    chars: usize,
    why: &'static str,
}

impl SocketLife {
    fn new(session: &str, context: &AuthContext, caps: ClientCaps) -> Self {
        let life = Self {
            session: session.to_string(),
            device: context.device_id().unwrap_or("owner").to_string(),
            opened: std::time::Instant::now(),
            frames: 0,
            chars: 0,
            why: "never opened",
        };
        crate::telemetry::record("socket.open", || {
            json!({
                "chat": crate::telemetry::chat_id(&life.session),
                "dev": life.device,
                "lean": caps.lean,
            })
        });
        life
    }

    /// One frame of the hub to the socket: see [`send_frame`].
    async fn send<S>(
        &mut self,
        sink: &mut S,
        caps: ClientCaps,
        cfg: &Config,
        text: Arc<str>,
    ) -> bool
    where
        S: futures_util::Sink<Message> + Unpin,
    {
        self.frames += 1;
        self.chars += text.len();
        send_frame(sink, caps, cfg, text).await
    }
}

/// Most batches of a skipped tail that are brought entry by entry. The page reads
/// as many forward itself (`CATCH_UP_PAGES`), and past them the newest page.
const TAIL_BATCHES: usize = 5;

/// Bring a client what its chat's file gained from `from` on while nobody was
/// looking, as the watcher would have sent it. What is too much, or cannot be
/// read from there, it is ordered to fetch. `false` when the client is gone.
async fn send_tail<S>(
    life: &mut SocketLife,
    sink: &mut S,
    caps: ClientCaps,
    cfg: &Config,
    hub: &WsHub,
    client_id: ClientId,
    mut from: u64,
) -> bool
where
    S: futures_util::Sink<Message> + Unpin,
{
    for _ in 0..TAIL_BATCHES {
        let path = life.session.clone();
        let read = off_runtime(move || watcher::read_skipped(FsPath::new(&path), from)).await;
        let Some(Some((start, batch))) = read else {
            break;
        };
        let is_last = batch.entries.len() < watcher::BATCH_LIMIT;
        if !batch.entries.is_empty() {
            let frame = entries_frame(start, batch.end_offset, batch.entries);
            if !life.send(sink, caps, cfg, frame).await {
                return false;
            }
        }
        if is_last {
            return true;
        }
        from = batch.end_offset;
    }
    hub.order_instead_of_tail(client_id);
    true
}

impl Drop for SocketLife {
    fn drop(&mut self) {
        crate::telemetry::record("socket.close", || {
            json!({
                "chat": crate::telemetry::chat_id(&self.session),
                "dev": self.device,
                "ms": self.opened.elapsed().as_millis() as u64,
                "frames": self.frames,
                "chars": self.chars,
                "why": self.why,
            })
        });
    }
}

async fn handle_ws(
    socket: WebSocket,
    state: Arc<AppState>,
    session: String,
    caps: ClientCaps,
    context: AuthContext,
    history_limit: BackwardLimit,
) {
    let mut life = SocketLife::new(&session, &context, caps);
    let (client_id, mut hub_rx, snapshot) = attach_viewer(&state, &session, caps);
    // Capture before the first await: subsequent live frames queue behind this
    // authoritative replay rather than a slow history bundle's newer snapshot.
    let feedback = crate::omp::desktop::feedback_snapshot(&session)
        .unwrap_or_else(|| state.children.feedback_snapshot(&session));
    // PRE-WARM on socket attach — gated behind cfg.prewarm_on_attach
    // (default false): merely ATTACHING a socket must not cost a ~281 MiB
    // child (measured F1/F8 in docs/internals/performance.md). The phone signals intent
    // explicitly via POST /api/prewarm on composer focus instead. Set
    // OMP_REMOTE_PREWARM_ON_ATTACH=1 to restore the old eager behavior.
    if state.cfg.prewarm_on_attach {
        prompt::warm_up(&state, &session);
    }
    let (mut sink, mut stream) = socket.split();
    // First-screen bundle BEFORE the pump loop starts: the hub's receiver
    // queues everything broadcast after attach, so this is guaranteed to be
    // the first frame the client sees. A vanished client is pruned right
    // here (detach + unwatch) instead of leaking a hub slot.
    if caps.bundle {
        // Built on the blocking pool: it reads the transcript tail, the same
        // worker-holding read as a history page (see `off_runtime`).
        let built = {
            let (state, session) = (Arc::clone(&state), session.clone());
            off_runtime(move || bundle_frame(&state, &session, history_limit, snapshot, caps.lean))
                .await
        };
        let delivered = match built {
            Some(frame) => {
                !context
                    .device_id()
                    .is_some_and(|id| state.devices.is_revoked(id))
                    && send_frame(&mut sink, caps, &state.cfg, Arc::from(frame)).await
            }
            // The build panicked: prune the slot like a vanished client.
            None => false,
        };
        if !delivered {
            detach_viewer(&state, client_id, &session);
            return;
        }
    }
    // Only this attaching viewer receives the replay; no dialog/busy accounting.
    let feedback_frame: Arc<str> = Arc::from(format!(r#"{{"type":"event","event":{feedback}}}"#));
    if context
        .device_id()
        .is_some_and(|id| state.devices.is_revoked(id))
        || !send_frame(&mut sink, caps, &state.cfg, feedback_frame).await
    {
        detach_viewer(&state, client_id, &session);
        return;
    }
    // Replay every still-pending dialog (extension_ui_request payloads, from
    // a daemon child or from a desktop omp whose terminal shows the dialog)
    // straight to THIS client: a phone that reloads mid-prompt must re-render
    // the agent's question or the turn hangs forever. Sent directly to the
    // attaching client's sink (NOT broadcast) because the hub has no
    // single-client targeting primitive and the sink is right here — other
    // attached clients already hold these dialogs from their own attach time.
    // The frames use the same `{"type":"event","event":<payload>}` shape the
    // router emits (with `timeout` shortened by the time already waited), so
    // the chat's dialog sheet renders them exactly like a live request.
    for payload in state
        .children
        .pending_ui_requests(&session)
        .into_iter()
        .chain(crate::omp::desktop::pending_dialogs(&session))
    {
        let frame: Arc<str> = Arc::from(format!(r#"{{"type":"event","event":{payload}}}"#));
        if context
            .device_id()
            .is_some_and(|id| state.devices.is_revoked(id))
            || !send_frame(&mut sink, caps, &state.cfg, frame).await
        {
            detach_viewer(&state, client_id, &session);
            return;
        }
    }
    // Heartbeat. An idle session broadcasts NOTHING (measured: zero frames over
    // 50s), which costs us twice:
    //   * the client cannot distinguish a live socket from one that died
    //     silently on a cell handover, so it never knows to reconnect;
    //   * a vanished client is never noticed here either — the send that would
    //     fail never happens — so its hub slot, and this session's watcher,
    //     stay alive indefinitely.
    // A VISIBLE json frame fixes both. A protocol ping would not: browsers
    // answer those without telling page code, so the client's liveness clock
    // would never advance.
    let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await; // first tick fires immediately — discard it
    let left = state.hub.left();
    tokio::pin!(left);
    life.why = loop {
        tokio::select! {
            () = &mut left => {
                say_back_soon(&mut sink, &mut stream).await;
                break "swap";
            }
            _ = heartbeat.tick() => {
                if context
                    .device_id()
                    .is_some_and(|id| state.devices.is_revoked(id))
                {
                    break "revoked";
                }
                // The fingerprint lets a long-lived PWA notice it is running
                // stale code and offer a reload (same value as /api/version:
                // `assets::client_id`). Tiny frame — always text, never worth
                // deflating.
                let frame = heartbeat_frame();
                // The 20s heartbeat is the liveness probe. Bound the send so
                // half-closed TCP sockets do not leak the hub slot forever.
                if !send_bounded(&mut sink, Message::Text(frame), Duration::from_secs(5)).await {
                    break "heartbeat not accepted";
                }
            }
            // Router task → this client: hub receiver → socket. The hub has
            // already resolved delta-vs-full per client; we only decide
            // deflate-vs-text here.
            next = hub_rx.recv() => {
                let Some(next) = next else { break "hub closed" };
                if context.device_id().is_some_and(|id| state.devices.is_revoked(id)) {
                    break "frame not accepted";
                }
                let is_sent = match next {
                    Outgoing::Frame(text) => life.send(&mut sink, caps, &state.cfg, text).await,
                    Outgoing::Live => match state.hub.live_frame(&session, caps.lean) {
                        Some(live) => life.send(&mut sink, caps, &state.cfg, live).await,
                        None => true,
                    },
                    Outgoing::Tail(from) => {
                        send_tail(&mut life, &mut sink, caps, &state.cfg, &state.hub, client_id, from).await
                    }
                    Outgoing::Ask => ask(&mut sink).await,
                };
                if !is_sent {
                    break "frame not accepted";
                }
            }
            // Client → daemon.
            msg = stream.next() => {
                match msg {
                Some(Ok(Message::Text(text))) => {
                        if context
                            .device_id()
                            .is_some_and(|id| state.devices.is_revoked(id))
                        {
                            break "revoked";
                        }
                        let frame: Value = match serde_json::from_str(&text) {
                            Ok(v) => v,
                            Err(e) => {
                                tracing::debug!(%session, error = %e, "unparseable ws frame");
                                continue;
                            }
                        };
                        // Both are for whoever works on the chat now, which this
                        // phone may not have been taken to yet.
                        let mut chat = None;
                        if matches!(
                            frame.get("type").and_then(Value::as_str),
                            Some("extension_ui_response" | "agent-cmd")
                        ) {
                            let meant = Chat::act(&state.children, &session).await;
                            let working = state.children.working_file(&meant);
                            let refusal = if session_authority(&state, &working).owner.kind == "ambiguous" {
                                Some("Conflicting session owners; the answer was not sent")
                            } else if !context.can_control() {
                                Some("This connection is read-only; the answer was not sent")
                            } else {
                                None
                            };
                            if let Some(error) = refusal {
                                tracing::debug!(%session, error, "refused websocket control");
                                continue;
                            }
                            chat = Some((meant, working));
                        }
                        match (frame.get("type").and_then(|t| t.as_str()), chat) {
                            (Some("extension_ui_response"), Some((chat, session))) => {
                                // Only a reply to a dialog still pending on this
                                // session, in the shape its method reads — route
                                // to whichever live owner (desktop link or child)
                                // holds the dialog.
                                let desktop_pending = crate::omp::desktop::pending_dialogs(&session);
                                if !desktop_pending.is_empty() {
                                    match crate::omp::ui_dialog::socket_reply(&desktop_pending, &frame) {
                                        Ok(reply) => {
                                            let session = session.clone();
                                            crate::task::spawn(async move {
                                                if let Err(e) = crate::omp::desktop::answer_dialog(&session, &reply).await {
                                                    tracing::debug!(%session, error = ?e, "desktop ws dialog reply failed");
                                                }
                                            });
                                        }
                                        Err(e) => tracing::debug!(%session, error = %e, "dropped a desktop dialog reply"),
                                    }
                                } else {
                                    let pending = state.children.pending_ui_requests(&session);
                                    match crate::omp::ui_dialog::socket_reply(&pending, &frame) {
                                        Ok(reply) => state.children.forward_ui_response(&chat, &reply),
                                        Err(e) => tracing::debug!(%session, error = %e, "dropped a dialog reply"),
                                    }
                                }
                            }
                            (Some("agent-cmd"), Some((_, session))) => {
                                let cmd = frame.get("cmd").and_then(Value::as_str).unwrap_or("").to_owned();
                                let agent_id = frame.get("agentId").and_then(Value::as_str).unwrap_or("").to_owned();
                                let text = frame.get("text").and_then(Value::as_str).map(str::to_owned);
                                // The owner answers in its own time; the socket keeps reading.
                                crate::task::spawn(async move {
                                    if let Err(e) = crate::omp::desktop::agent_command(&session, &cmd, &agent_id, text.as_deref()).await {
                                        tracing::warn!(%session, error = %e, "agent-cmd failed");
                                    }
                                });
                            }
                            (Some("visibility"), _) => {
                                // A hidden page keeps its socket and is told
                                // what happens, but no longer keeps an idle omp
                                // child alive or has the reply streamed to it.
                                if let Some(visible) = frame.get("visible").and_then(Value::as_bool) {
                                    state.hub.set_visible(client_id, visible);
                                }
                            }
                            (other, _) => {
                                tracing::debug!(%session, ?other, "ignoring ws frame type");
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) => break "client closed",
                    // The answer to `Outgoing::Ask`. A socket hands over in order,
                    // so everything sent before the question has been read.
                    Some(Ok(Message::Pong(_))) => hub_rx.answered(),
                    // Pings are answered by axum, and binary frames are irrelevant.
                    Some(Ok(_)) => {}
                    Some(Err(e)) => {
                        tracing::debug!(%session, error = %e, "ws read error");
                        break "read error";
                    }
                    None => break "connection ended",
                }
            }
        }
    };
    detach_viewer(&state, client_id, &session);
}

/// A phone dials again on 1012. Dropping TCP just after sending it can reset
/// the connection under the browser's answer, so it sees 1006 instead. Read
/// through any frames already on their way to the answer, within the same
/// deadline as the send: a sleeping phone must not hold up an update.
async fn say_back_soon(
    sink: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    stream: &mut futures_util::stream::SplitStream<WebSocket>,
) {
    let close = Message::Close(Some(axum::extract::ws::CloseFrame {
        code: axum::extract::ws::close_code::RESTART,
        reason: "updating".into(),
    }));
    let budget = Duration::from_millis(200);
    let end = tokio::time::Instant::now() + budget;
    if send_bounded(sink, close, budget).await {
        let _ = tokio::time::timeout_at(end, async {
            while let Some(Ok(frame)) = stream.next().await {
                if matches!(frame, Message::Close(_)) {
                    break;
                }
            }
        })
        .await;
    }
}

fn heartbeat_frame() -> axum::extract::ws::Utf8Bytes {
    let client_id = assets::client_id();
    json!({
        "type": "hb",
        "v": client_id,
        "releaseId": client_id,
        "protocolVersion": assets::PROTOCOL_VERSION,
        "minClientProtocolVersion": assets::MIN_CLIENT_PROTOCOL_VERSION,
        "telemetry": crate::telemetry::on(),
    })
    .to_string()
    .into()
}

/// Retired `/r/{*room}` Collab relay tombstone.
///
/// WHY: desktop `omp` processes started before upgrading (or with stale
/// `collab.relayUrl` pointing at this daemon) reconnect forever when HTTP
/// returns 404 (reported by Bun's WebSocket as abnormal close 1006, which
/// `relay-client.ts` treats as transient and surfaces as
/// `"Collab relay connection lost (connection lost (code 1006)), reconnecting…"`).
/// Close code 4001 (`"room closed"`) is in omp's terminal table for `role=host`,
/// so upgrading and immediately closing with 4001 retires the host loop cleanly.
pub(super) async fn retired_collab_relay(ws: WebSocketUpgrade) -> Response {
    ws.max_message_size(1024)
        .max_frame_size(1024)
        .on_upgrade(|mut socket| async move {
            let _ = socket
                .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                    code: 4001,
                    reason: "collab relay retired; use the omp-pulse desktop link extension".into(),
                })))
                .await;
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    /// A socket sink that either accepts at once or, like a frozen WebView's
    /// loopback socket once its buffers fill, never becomes ready.
    struct TestSink {
        reading: bool,
    }

    impl futures_util::Sink<Message> for TestSink {
        type Error = std::convert::Infallible;
        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            if self.reading {
                std::task::Poll::Ready(Ok(()))
            } else {
                std::task::Poll::Pending
            }
        }
        fn start_send(self: std::pin::Pin<&mut Self>, _: Message) -> Result<(), Self::Error> {
            Ok(())
        }
        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            futures_util::Sink::poll_ready(self, cx)
        }
        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            futures_util::Sink::poll_ready(self, cx)
        }
    }

    #[tokio::test]
    async fn a_socket_that_stops_reading_is_given_up_on() {
        let deadline = Duration::from_millis(50);
        let started = std::time::Instant::now();
        let mut frozen = TestSink { reading: false };
        assert!(!send_bounded(&mut frozen, Message::Text("x".into()), deadline).await);
        assert!(started.elapsed() < Duration::from_secs(5));
        let mut live = TestSink { reading: true };
        assert!(send_bounded(&mut live, Message::Text("x".into()), deadline).await);
    }

    /// What `send_tail` puts on the wire for a client of `path` from `from` on,
    /// and how many orders to fetch it costs.
    async fn tail_of(path: &FsPath, from: u64) -> (Vec<Value>, u64) {
        let cfg = Arc::new(crate::server::ws::tests::test_config());
        let hub = WsHub::new(Arc::clone(&cfg));
        let session = path.to_str().unwrap().to_owned();
        let (client, _rx) = hub.attach(session.clone(), ClientCaps::default());
        let mut life = SocketLife {
            session,
            device: String::new(),
            opened: std::time::Instant::now(),
            frames: 0,
            chars: 0,
            why: "test",
        };
        let mut wire: Vec<Message> = Vec::new();
        let caps = ClientCaps::default();
        assert!(send_tail(&mut life, &mut wire, caps, &cfg, &hub, client, from).await);
        let frames = wire.iter().map(|message| match message {
            Message::Text(text) => serde_json::from_str(text).unwrap(),
            other => panic!("expected text, got {other:?}"),
        });
        let orders = hub.stats()["resyncs"].as_u64().unwrap();
        (frames.collect(), orders)
    }

    /// The bug: a phone that was put away while a reply was saved was ordered to
    /// fetch the chat again. What was saved is sent to it, as if it had looked.
    #[tokio::test]
    async fn a_page_shown_again_is_sent_what_was_saved_meanwhile() {
        let path = std::env::temp_dir().join(format!("omp-tail-{}.jsonl", std::process::id()));
        let line = |i: usize| format!("{{\"i\":{}}}\n", 1000 + i);
        let bytes = line(0).len() as u64;
        std::fs::write(&path, (0..3).map(line).collect::<String>()).unwrap();
        let (frames, orders) = tail_of(&path, bytes).await;
        assert_eq!(
            frames,
            [json!({"type": "entries", "from": bytes, "to": 3 * bytes,
                "entries": [{"i": 1001}, {"i": 1002}]})]
        );
        assert_eq!(orders, 0);
        assert_eq!(tail_of(&path, 3 * bytes).await, (vec![], 0), "nothing new");

        // Each batch follows the one before it.
        std::fs::write(&path, (0..451).map(line).collect::<String>()).unwrap();
        let (frames, orders) = tail_of(&path, bytes).await;
        let spans = frames.iter().map(|f| (f["from"].clone(), f["to"].clone()));
        assert_eq!(
            spans.collect::<Vec<_>>(),
            [(1, 201), (201, 401), (401, 451)]
                .map(|(from, to)| (json!(from * bytes), json!(to * bytes)))
        );
        assert_eq!(orders, 0);

        // More than the page would read forward itself: one order.
        std::fs::write(&path, (0..1500).map(line).collect::<String>()).unwrap();
        let (frames, orders) = tail_of(&path, bytes).await;
        assert_eq!((frames.len(), orders), (TAIL_BATCHES, 1));
        std::fs::remove_file(&path).unwrap();
        assert_eq!(tail_of(&path, bytes).await, (vec![], 1), "it is gone");
    }

    #[test]
    fn only_an_empty_tail_can_grow_and_it_still_pages_without_a_hole() {
        let path = std::env::temp_dir().join(format!("omp-fill-{}.jsonl", std::process::id()));
        let file = (0..300)
            .map(|i| {
                let role = if i == 230 { "assistant" } else { "toolResult" };
                format!("{}\n", json!({"id": i, "message": {"role": role}}))
            })
            .collect::<String>();
        std::fs::write(&path, &file).unwrap();
        let short = backward_limit(Some("20"), false).read(&path, None);
        assert_eq!(short.entries.len(), 20);
        let fill = backward_limit(Some("20"), true);
        let tail = fill.read(&path, None);
        assert!(tail.entries.iter().any(|e| e["id"] == 230));
        let older = fill.read(&path, tail.next_before);
        assert_eq!(older.entries.len(), 20);
        assert_eq!(
            older.entries.last().unwrap()["id"],
            299 - tail.entries.len()
        );
        let with_row = backward_limit(Some("70"), true).read(&path, None);
        assert_eq!(with_row.entries.len(), 70);
        std::fs::write(&path, file.replace("assistant", "toolResult")).unwrap();
        let capped = fill.read(&path, None);
        assert_eq!(capped.entries.len(), 200);
        assert!(capped.next_before.is_some());
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn caps_parse_full() {
        let caps = parse_caps(Some("delta,defl,bundle"));
        assert!(caps.delta && caps.deflate && caps.bundle);
    }

    #[test]
    fn caps_parse_unknown_tokens_ignored() {
        let caps = parse_caps(Some("defl,foo, bundle ,bar"));
        assert!(!caps.delta && caps.deflate && caps.bundle);
    }

    #[test]
    fn caps_parse_empty_and_absent() {
        let none = parse_caps(None);
        assert!(!none.delta && !none.deflate && !none.bundle);
        let empty = parse_caps(Some(""));
        assert!(!empty.delta && !empty.deflate && !empty.bundle);
    }
    #[test]
    fn raw_deflate_round_trips() {
        use flate2::read::DeflateDecoder;
        use std::io::Read;
        let payload = "the quick brown fox jumps over the lazy dog ".repeat(400);
        let compressed = raw_deflate(payload.as_bytes());
        // Meaningful compression for repetitive text, and raw-DEFLATE proof:
        // DeflateDecoder expects RFC 1951 raw; a zlib-wrapped stream (0x78
        // header) would fail to decode here.
        assert!(compressed.len() < payload.len());
        let mut out = Vec::new();
        DeflateDecoder::new(compressed.as_slice())
            .read_to_end(&mut out)
            .unwrap();
        assert_eq!(out, payload.as_bytes());
    }

    #[test]
    fn raw_deflate_handles_empty() {
        let compressed = raw_deflate(b"");
        let mut out = Vec::new();
        flate2::read::DeflateDecoder::new(compressed.as_slice())
            .read_to_end(&mut out)
            .unwrap();
        assert!(out.is_empty());
    }
}
