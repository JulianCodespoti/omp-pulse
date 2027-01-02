//! Axum HTTP router: REST API (wire-identical to omp-remote/server.ts),
//! static UI serving, and the /ws endpoint.
//!
//! Auth: every `/api/*` route requires `Authorization: Bearer <token>`; the
//! provided token is sha256'd and compared constant-time against
//! `cfg.token_hash`. `/ws` takes `?token=` instead. Static routes are open.
//! Session paths are canonicalized and must resolve under `cfg.sessions_root`.

use crate::{
    authority::{command_ledger::CommandLedger, guard::owned_by_terminal},
    omp::child::{Chat, ChildManager},
    server::assets,
    server::push::Push,
    server::ws::WsHub,
    sessions::jsonl,
    sessions::watcher::Watcher,
    types::{Config, SharedConfig},
};
use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, Path},
    http::{HeaderMap, StatusCode, header},
    middleware,
    response::{IntoResponse, Redirect, Response},
    routing::{delete, get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path as FsPath, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tower_http::compression::CompressionLayer;

mod attachment;
mod auth;
mod bootstrap;
mod call;
mod computers;
mod control;
mod desktop;
mod dialog;
mod director;
mod export;
mod files;
mod history;
mod library;
mod local_direct;
mod media;
mod notify;
mod omp_admin;
mod ownership;
mod plugins;
mod preview;
mod prompt;
mod providers;
mod queue_recovery;
mod receipts;
mod rpc;
mod saved_image;
mod search;
mod socket;
mod status;
mod telemetry;

use auth::*;
use control::*;
use desktop::*;
use dialog::*;
use export::*;
use files::*;
use history::*;
use local_direct::*;
use media::*;
use notify::*;
use ownership::*;
use plugins::*;
use prompt::*;
use receipts::*;
use rpc::*;
use saved_image::*;
use search::*;
use socket::*;
use status::*;
use telemetry::*;

pub use bootstrap::spawn_admin_warmup;
pub use director::{director_checkpoint, start_director_jobs};
pub use export::spawn_export_sweeper;
pub(crate) use library::agent_request;
pub(crate) use local_direct::{host_name, identity_for_local_direct};
#[cfg(unix)]
pub use prompt::Unfinished;
#[cfg(unix)]
pub(crate) use prompt::{held_sends, sends_under_way};
pub use telemetry::spawn_telemetry_sampler;

const MAX_PROMPT_IMAGES: usize = 8;
const MAX_IMAGE_BASE64_CHARS: usize = 5 * 1024 * 1024;
/// Body cap for the base64 JSON routes (/api/prompt, /api/transcribe): every
/// image at its own cap plus room for text and JSON framing. axum's 2 MiB
/// default rejected a few camera photos before the handler saw them.
const MAX_BASE64_JSON_BODY: usize = MAX_PROMPT_IMAGES * MAX_IMAGE_BASE64_CHARS + 1024 * 1024;
const PAYLOAD_TOO_LARGE_COPY: &str = "This message is too large to send. Try fewer photos.";

fn payload_too_large() -> Response {
    json_response(
        StatusCode::PAYLOAD_TOO_LARGE,
        json!({ "ok": false, "code": "payload_too_large", "error": PAYLOAD_TOO_LARGE_COPY }),
    )
}

/// Answers an over-limit body with a JSON 413 (the native outbox parses the
/// body before the status; axum's text/plain 413 read as a lost connection and
/// was re-posted forever).
async fn json_payload_limit(request: axum::extract::Request, next: middleware::Next) -> Response {
    let declared = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<usize>().ok());
    if declared.is_some_and(|len| len > MAX_BASE64_JSON_BODY) {
        return payload_too_large();
    }
    let response = next.run(request).await;
    let is_json = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("application/json"));
    if response.status() == StatusCode::PAYLOAD_TOO_LARGE && !is_json {
        return payload_too_large();
    }
    response
}

/// Shared application state handed to every handler.
pub struct AppState {
    pub cfg: SharedConfig,
    pub children: Arc<ChildManager>,
    pub desktop_handoffs: crate::terminal::handoff::DesktopHandoffs,
    pub session_states: Arc<crate::authority::session_state::SessionStateRegistry>,
    /// Durable command-ID ledger. Every prompt is inserted here before
    /// touching either the desktop link or an RPC child.
    pub commands: Arc<CommandLedger>,
    /// Device authorization registry (initialized by the security owner).
    pub devices: Arc<crate::server::device_auth::DeviceRegistry>,
    pub hub: Arc<WsHub>,
    pub watcher: Arc<Watcher>,
    pub push: Arc<Push>,
    /// Speech-to-text for the composer's dictation button. Always present; it
    /// reports its own availability so a machine without the model answers with
    /// a reason instead of a 404.
    pub asr: Arc<crate::server::asr::Asr>,
    /// The HTTPS origin a phone should use, when a tailscale serve front door
    /// proxies this daemon. Resolved ONCE, beside the startup, not per request: detection
    /// shells out to `tailscale serve status --json` (~50ms) and `/api/status` is
    /// polled on every session open. A plain-HTTP origin is not a secure context,
    /// so dictation, the service worker and Web Push are all dead there — the phone
    /// needs the real address to offer, and the app used to carry a HARDCODED
    /// tailnet URL that was wrong on every other machine.
    pub https_origin: Arc<std::sync::OnceLock<String>>,
    /// Dev servers of this computer, shown on the phone (src/server/preview.rs).
    pub preview: Arc<crate::server::preview::Preview>,
    /// Where an update of the running daemon is asked for (src/swap.rs).
    #[cfg(unix)]
    pub swap: Arc<crate::swap::Desk>,
    /// Operator-approved, explicitly saved copies of remote conversation images.
    pub saved_images: Arc<crate::server::saved_images::SavedImages>,
    /// The other computers whose chats Director looks after.
    pub computers: Arc<crate::server::computers::Computers>,
}

// Snippets and the listing payload now live in `crate::sessions::index`:
// the index holds the enriched rows AND the serialized payload per query,
// serves stale-while-revalidate, and answers If-None-Match / ?since= with
// 304 — see `index.rs` for the design and the measured numbers behind it.

// Content fingerprint of the served app: `assets::client_id()`, the single
// source of truth for the stale-client heartbeat, shared with `/api/version`.
//
// WHY: the phone runs the app as a PWA, and a PWA page never re-executes until
// it is closed and reopened — so a client can stay on hours-old JavaScript
// while the daemon serves the new file. That happened in practice: three UI
// fixes (resync-on-wake, the three-state badge, the turn timer) were live on
// disk and invisible on the phone, which produced exactly the symptoms the
// fixes were meant to remove. The fingerprint rides the WS heartbeat so a
// stale client can notice and offer a reload.

/// An update of the daemon waits for requests that change something.
async fn note_change(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    request: axum::extract::Request,
    next: middleware::Next,
) -> Response {
    #[cfg(unix)]
    let _change = {
        // Not for the request that asks for it.
        let asks = request.uri().path().ends_with("/swap");
        (!request.method().is_safe() && !asks).then(|| state.swap.change())
    };
    #[cfg(not(unix))]
    let _ = state;
    next.run(request).await
}

/// Tell what is kept per session file that a chat goes on in another one, before
/// any phone asks for it there.
pub fn chat_goes_on(state: &AppState, from: &str, to: &str) {
    let kept = state
        .commands
        .follow(from, to)
        .and_then(|()| queue_recovery::follow(&state.cfg.state_dir, from, to));
    if let Err(error) = kept {
        tracing::warn!(%from, %to, %error, "could not take a chat's records along");
    }
}

// --- Query/body extractor shapes -------------------------------------------

#[derive(Deserialize)]
struct SessionsQuery {
    q: Option<String>,
    /// ETag from a previous listing (`?since=<etag>`), for clients that
    /// cannot set `If-None-Match` headers. Same value the server returned
    /// in the ETag header — quotes included (URL-encoded).
    since: Option<String>,
    limit: Option<usize>,
    cursor: Option<String>,
    live: Option<bool>,
    project: Option<String>,
}

#[derive(Deserialize)]
struct SessionQuery {
    session: Option<String>,
}

#[derive(Deserialize)]
struct ChangesQuery {
    session: Option<String>,
    summary: Option<String>,
}

#[derive(Deserialize)]
struct HistoryQuery {
    session: Option<String>,
    after: Option<String>,
    before: Option<String>,
    /// Entry id of the line `after` or `before` was read at, so a rewrite of the file since then is noticed.
    id: Option<String>,
    limit: Option<String>,
    /// A tail with no user or assistant row may grow to the history cap.
    #[serde(default)]
    fill: bool,
    feedback: Option<bool>,
}

#[derive(Deserialize)]
struct TurnsQuery {
    session: Option<String>,
    limit: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolOutputQuery {
    session: Option<String>,
    call_id: Option<String>,
}

#[derive(Deserialize)]
struct TurnWorkQuery {
    session: Option<String>,
    reply: Option<String>,
}

#[derive(Deserialize)]
struct TreeQuery {
    session: Option<String>,
    limit: Option<String>,
    before: Option<String>,
}

#[derive(Deserialize)]
struct FilesQuery {
    session: Option<String>,
    path: Option<String>,
    search: Option<String>,
}

#[derive(Deserialize)]
struct RawQuery {
    session: Option<String>,
    path: Option<String>,
    token: Option<String>,
}

#[derive(Deserialize)]
struct WsQuery {
    session: Option<String>,
    token: Option<String>,
    /// Client capability advertisement: comma-separated `delta`,`defl`,
    /// `bundle`. Unknown tokens are ignored (forward-compatible). A client
    /// that sends no `caps` gets every legacy frame byte-identical.
    caps: Option<String>,
    /// Entries in the bundle's first history page (`/ws` only); same default
    /// and cap as `/api/history`. The phone asks for a short first page so the
    /// first rows render sooner, then pages earlier history in when idle.
    limit: Option<String>,
    /// A tail with no user or assistant row may grow to the history cap.
    #[serde(default)]
    fill: bool,
}

#[derive(Deserialize)]
struct ReceiptsQuery {
    session: Option<String>,
    /// Only on a scoped, single-command GET after an interruption.
    #[serde(default)]
    written: bool,
}

#[derive(Deserialize)]
struct BrowseQuery {
    path: Option<String>,
}

// --- Response helpers -------------------------------------------------------

fn json_response(status: StatusCode, v: Value) -> Response {
    // The recording sees the status alone, which is 200 for most refusals and
    // never says why: Plan limits failed eleven times with a bare 503.
    let refused = (v["ok"] == false)
        .then(|| v["error"].as_str().map(|error| Refused(error.to_string())))
        .flatten();
    let mut response = (status, Json(v)).into_response();
    if let Some(refused) = refused {
        response.extensions_mut().insert(refused);
    }
    response
}

fn ok(v: Value) -> Response {
    json_response(StatusCode::OK, v)
}

/// Error bodies default to HTTP 200 with `ok:false` (mirrors server.ts,
/// which only uses non-200 statuses for auth/validation failures).
fn err(message: &str) -> Response {
    ok(json!({ "ok": false, "error": message }))
}

fn err_status(status: StatusCode, message: &str) -> Response {
    json_response(status, json!({ "ok": false, "error": message }))
}

/// A child-manager error as a response. The pool-full refusal is a 503 with
/// the `agents_busy` code and a sentence a person can act on; anything else
/// keeps the `err` convention.
fn child_error(error: &str) -> Response {
    match crate::omp::child::agents_busy_message(error) {
        Some(sentence) => json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "ok": false, "code": crate::omp::child::AGENTS_BUSY, "error": sentence }),
        ),
        None => err(error),
    }
}

/// Where a write for a session must be routed.
enum WritePath {
    /// The desktop omp that owns the session is connected over the desktop
    /// link: hand the write to that process, which runs it through omp's own
    /// API (exactly one writer). Carries the owner pid.
    Desktop(i32),
    /// No desktop owner holds the session: write through our own RPC child.
    Child,
    /// A foreign omp process owns the session file without an active desktop
    /// link (or two live owners conflict): the write is refused. Carries the
    /// refusal text for the command receipt so the phone shows why.
    Refused(String),
}

/// The owned-by-terminal refusal body, built from the text `WritePath::Refused`
/// carries. One builder so the endpoints that hand the response straight back
/// (`/api/bash`, mutating `/api/rpc`) cannot drift from the receipt path.
fn refusal_body(reason: &str) -> Response {
    ok(json!({
        "ok": false,
        "error": reason,
        "code": "session_owned_by_terminal",
    }))
}

/// A desktop omp that loaded a Pulse extension older than this daemon cannot
/// serve the request until it restarts (startup refreshes the installed file,
/// `refresh_extension`). Its own code: under `session_owned_by_terminal` the
/// phone showed an error with a Retry that could never succeed.
fn extension_outdated_body() -> Response {
    ok(json!({
        "ok": false,
        "error": "omp on your computer is running an older Pulse extension. Restart omp there to use these controls.",
        "code": "desktop_extension_outdated",
    }))
}

fn not_found() -> Response {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .body(Body::from("not found"))
        .unwrap_or_else(|_| Response::new(Body::from("not found")))
}

// --- Session path resolution ------------------------------------------------

/// Resolve a client-supplied session path and require it under
/// `cfg.sessions_root` (symlink-safe, mirrors server.ts `resolveSessionPath`).
/// A file that does not exist resolves via its deepest existing ancestor so callers can distinguish "invalid path" from
/// "session file not found".
fn session_under_root(cfg: &Config, raw: &str) -> Option<PathBuf> {
    if raw.is_empty() || !raw.ends_with(".jsonl") {
        return None;
    }
    let root = crate::paths::canonicalize_plain(&cfg.sessions_root)
        .unwrap_or_else(|_| cfg.sessions_root.clone());
    let mut probe = PathBuf::from(raw);
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(mut joined) = crate::paths::canonicalize_plain(&probe) {
            joined.extend(tail.iter().rev());
            if joined != root && !joined.starts_with(&root) {
                return None;
            }
            // Explicit omp --resume accepts Chrome files. Reject them after
            // containment, and never open a non-regular file to read a header.
            if tail.is_empty() && (!joined.is_file() || jsonl::parse_header(&joined).is_chrome()) {
                return None;
            }
            return Some(joined);
        }
        let name = probe.file_name()?;
        tail.push(name.to_os_string());
        if !probe.pop() {
            return None;
        }
    }
}

/// The session that a request names. A chat that `/api/new` named and nobody has
/// used yet gets its file here: whatever reads the chat (its folder's files, its
/// commands, the list) can then treat it as any other, and a chat whose name was
/// never used leaves nothing behind.
fn resolve_session_path(state: &AppState, raw: &str) -> Option<PathBuf> {
    let path = session_under_root(&state.cfg, raw)?;
    if !path.exists()
        && let Some(session) = path.to_str()
        && let Err(error) = state.children.write_fresh(session)
    {
        tracing::warn!(%error, "a new chat has no file");
    }
    Some(path)
}

fn session_str(path: &FsPath) -> Result<String, Box<Response>> {
    path.to_str()
        .map(|s| s.to_string())
        .ok_or_else(|| Box::new(err("invalid session path")))
}

fn body_value(body: Option<Json<Value>>) -> Value {
    body.map(|b| b.0).unwrap_or_else(|| json!({}))
}

fn session_path_from_body(body: &Value) -> Option<&str> {
    body.get("sessionPath")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
}

/// Run a transcript read on the blocking pool. The runtime has two worker
/// threads, and a read of a large session file holds its worker for its whole
/// duration: measured in a phone's proot guest against a 28 MB transcript, a history
/// page took 20–60 ms, `/api/turns` ~100 ms and `/api/agents` ~115 ms, during
/// which every socket and request scheduled on that worker waited. `None`
/// only when the read panicked.
async fn off_runtime<T: Send + 'static>(read: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    crate::task::spawn_blocking(read).await.ok()
}

// --- Session authority -------------------------------------------------------

/// The daemon's word on a session's turn, shared by the bundle and every
/// `/api/history` page so the phone can settle "working" on either path.
struct TurnState {
    /// Whether a turn is running, from every source that actually knows: the
    /// desktop bridge (no daemon child exists for it) and the daemon's own
    /// child. `None` for a session neither drives (a terminal omp without the
    /// extension): the daemon cannot say. The phone CLEARS "working" from this,
    /// not only sets it: a turn that ended while its socket was down (a daemon
    /// restart drops every socket) used to show Running forever, and Stop then
    /// aborted a turn that had already finished.
    running: Option<bool>,
    /// `activity::current`: what the turn is doing, `null` when idle.
    now: Value,
    /// The daemon's clock, which `now`'s times are on.
    at: u64,
    authority: crate::authority::session_state::SessionState,
    /// The turn a kill cut off, while it shows (`crate::authority::interrupted`).
    interrupted: Option<crate::authority::interrupted::Interruption>,
}

fn turn_state(state: &Arc<AppState>, session: &str) -> TurnState {
    let authority = session_authority(state, session);
    TurnState {
        running: match authority.turn {
            crate::authority::session_state::Turn::Running => Some(true),
            crate::authority::session_state::Turn::Idle => Some(false),
            crate::authority::session_state::Turn::Unknown => None,
        },
        now: authority.legacy_now(),
        at: crate::authority::activity::now_ms(),
        interrupted: crate::authority::interrupted::visible(session, &authority),
        authority,
    }
}

/// All HTTP and listing projections enter the same source-fenced record.
pub(crate) fn session_authority(
    state: &AppState,
    session: &str,
) -> crate::authority::session_state::SessionState {
    session_authority_with_approval(state, session, || {
        crate::sessions::index::pending_tool_approval_at_path(session)
    })
}

/// The listing can reuse its existing file stamp for the approval observation.
pub(crate) fn session_authority_with_approval(
    state: &AppState,
    session: &str,
    read_approval: impl FnOnce() -> Option<jsonl::PendingToolApproval>,
) -> crate::authority::session_state::SessionState {
    use crate::authority::session_state::{
        Capabilities, Confidence, Connection, Owner, Seed, Turn,
    };
    if state.session_states.current(session).is_none() {
        crate::sessions::index::project_cached_authority(state, session);
    }
    let mut accepted = None;
    for snapshot in [
        state.children.authority_snapshot(session),
        crate::omp::desktop::authority_snapshot(session),
    ]
    .into_iter()
    .flatten()
    {
        let (stamp, running, active_agents) = snapshot;
        let owner = stamp.identity.wire_owner();
        let activity = state
            .session_states
            .current(session)
            .filter(|current| current.owner == owner)
            .and_then(|current| current.activity);
        accepted = Some(state.session_states.project(
            session,
            Seed {
                owner,
                turn: if running { Turn::Running } else { Turn::Idle },
                confidence: Confidence::Confirmed,
                connection: Connection::Connected,
                activity: if running { activity } else { None },
                active_agents,
                capabilities:
                    crate::authority::session_state::SessionStateRegistry::capabilities_for(
                        &stamp.identity,
                    ),
                source: Some(stamp.identity),
                sequence: stamp.sequence,
            },
        ));
    }
    let authority = accepted
        .or_else(|| state.session_states.current(session))
        .unwrap_or_else(|| {
            state.session_states.project(
                session,
                Seed {
                    owner: Owner {
                        kind: "none".to_owned(),
                        pid: None,
                        process_start: None,
                    },
                    turn: Turn::Unknown,
                    confidence: Confidence::Inferred,
                    connection: Connection::Unavailable,
                    activity: None,
                    active_agents: 0,
                    capabilities: Capabilities::default(),
                    source: None,
                    sequence: 0,
                },
            )
        });
    // Approval records are persisted before the terminal prompt opens, but
    // do not come over RPC. Read the file observation for a chat snapshot
    // or list row, not on every live event.
    let started_read = Instant::now();
    let pending = read_approval();
    state
        .session_states
        .project_pending_approval(session, pending, started_read)
        .unwrap_or(authority)
}

/// Add a turn's fields to a history page (`running` only when known).
fn merge_turn(page: &mut Value, turn: TurnState) {
    page["now"] = turn.now;
    page["at"] = json!(turn.at);
    page["sessionState"] = serde_json::to_value(turn.authority).unwrap_or(Value::Null);
    page["interrupted"] = json!(turn.interrupted);
    if let Some(running) = turn.running {
        page["running"] = json!(running);
    }
}

// --- Static files ------------------------------------------------------------

/// Serve a web-app resource. `assets::find` decides where it comes from, guards
/// against traversal, and types it. Content-type is deliberately NOT decided
/// here: only `assets` knows which file a request actually landed on, because
/// "/app/" has no extension yet serves the page. Deriving the type from the
/// request path labelled that `application/octet-stream`, which makes a browser
/// download the page instead of rendering it.
///
/// This function keeps the cache policy. Shell entries (`/app/`, `/app/sw.js`,
/// `/app/manifest.webmanifest`) are `no-cache` — the PWA shell must
/// revalidate every load, and a cached service worker is exactly how stale
/// UIs stay stale. Vite's `name-HASH.ext` assets (structurally detected via
/// `assets::is_hashed_asset`) are `public, max-age=31536000, immutable`;
/// everything else is conservatively `no-cache` so an unrecognised path never
/// sticks.
///
/// Encoding: a request that still carries `Accept-Encoding` (remote; the
/// local-direct middleware strips it so the on-phone WebView gets identity)
/// is answered with the build's stored `.br`/`.gz` sidecar when one exists.
/// The route's `CompressionLayer` leaves a response that already has
/// `Content-Encoding` alone, so this replaces runtime gzip-6 (~85 ms of phone
/// CPU per cold remote load) instead of stacking on it.
async fn serve_static(request_path: &str, accept_encoding: &str) -> Response {
    // A directory must be reached with its trailing slash, or the shell's
    // relative asset URLs resolve one level too high — see
    // `assets::needs_trailing_slash`. 308 keeps the method and is cacheable.
    if assets::needs_trailing_slash(request_path) {
        return Response::builder()
            .status(StatusCode::PERMANENT_REDIRECT)
            .header("location", format!("{request_path}/"))
            .body(Body::empty())
            .unwrap_or_else(|_| not_found());
    }
    let Some(asset) = assets::find(request_path, accept_encoding) else {
        return not_found();
    };
    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header("content-type", asset.content_type)
        .header("cache-control", assets::cache_control(request_path));
    // A live preview is the same site as Pulse to a browser, so a page in one
    // could have put a signed-in Pulse in a frame, under buttons of its own.
    if asset.content_type == "text/html" {
        response = response.header("content-security-policy", "frame-ancestors 'none'");
    }
    if let Some(encoding) = asset.encoding {
        response = response
            .header("content-encoding", encoding.token())
            .header("vary", "accept-encoding");
    }
    let Some(body) = asset.bytes().await else {
        return not_found();
    };
    response
        .body(Body::from(body))
        .unwrap_or_else(|_| not_found())
}

/// The legacy root client is gone: `/` permanently redirects to the React
/// client at `/app/` (bookmarks and old shells keep working; the PWA scope
/// and the APK both live under `/app/`).
async fn static_index() -> Response {
    Redirect::permanent("/app/").into_response()
}
async fn static_file(headers: HeaderMap, Path(rel): Path<String>) -> Response {
    // axum 0.8 wildcard captures carry no leading slash ("/sw.js" -> "sw.js");
    // assets expects the web-path form with it. The no-cache decision for
    // sw.js lives in `assets::cache_control`, keyed on this web-path form.
    let accept_encoding = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    serve_static(&format!("/{rel}"), accept_encoding).await
}

// --- Router ------------------------------------------------------------------

/// Build the full axum router. All state lives in `AppState`; the sessions
/// scan cache is module-level (the contract fixes AppState's field set).
/// The state is baked in at construction, so the returned router is
/// `Router` with state applied (serve it directly with `axum::serve`).
pub fn router(state: Arc<AppState>) -> Router {
    let api = Router::new();
    #[cfg(unix)]
    let api = api.route("/swap", get(swap_status).post(swap));
    let api = api
        .route("/sessions", get(sessions))
        .route("/awaiting", get(awaiting))
        .route("/ask", get(open_asks))
        .route("/ask/read", post(read_ask))
        .route("/version", get(version))
        .route("/bootstrap", get(bootstrap::bootstrap))
        .route("/status", get(status))
        .route("/busy", get(busy))
        .route("/health", get(health))
        .route("/model-usage", get(model_usage))
        .route("/diagnostics", get(diagnostics))
        .route("/search", get(search))
        .route("/commands", get(commands))
        .route("/receipts", get(receipts))
        .route("/receipts/{command_id}", get(receipt))
        .route("/device", get(device_me))
        .route("/devices", get(list_devices))
        .route("/devices/pairing-codes", post(issue_pairing_code))
        .route("/devices/{device_id}", delete(revoke_device))
        .route("/history", get(history))
        .route("/tool-output", get(tool_output))
        .route("/turns", get(turns))
        .route("/turn-work", get(turn_work))
        .route("/agents", get(agents))
        .route("/agents/transcript", get(agent_transcript))
        .route("/agents/roster", get(agent_roster))
        .route("/agents/file", get(agent_file))
        .route("/tree", get(tree))
        .route("/desktop/open", post(desktop_open).get(desktop_open_status))
        .route("/desktop/close", post(desktop_close))
        .route("/phone/show", post(phone_show))
        .route("/phone/shown", post(phone_shown))
        .route("/files", get(files))
        .route("/changes", get(changes))
        .route("/browse", get(browse))
        .route(
            "/file",
            get(file)
                .post(post_file)
                .layer(DefaultBodyLimit::max(files::MAX_FILE_SAVE_BODY)),
        )
        .route(
            "/file-info",
            // Up to 64 paths: a few KiB in practice.
            post(file_info).layer(DefaultBodyLimit::max(512 * 1024)),
        )
        .route(
            "/changed-files",
            // Up to 200 call ids of a few dozen bytes.
            post(changed_files).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/attachment",
            post(attachment::save_attachment)
                .route_layer(middleware::from_fn(attachment::size_limit))
                .layer(DefaultBodyLimit::max(attachment::MAX_BYTES)),
        )
        .route("/raw", get(raw))
        .route("/image", get(session_image))
        .route(
            "/saved-image",
            get(saved_image_get)
                .post(saved_image_import)
                // {session, url}: a few KiB at most.
                .layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route("/open", post(open))
        .route("/prewarm", post(prewarm))
        .route(
            "/transcribe",
            post(transcribe)
                .route_layer(middleware::from_fn(json_payload_limit))
                .layer(DefaultBodyLimit::max(MAX_BASE64_JSON_BODY)),
        )
        .route("/transcribe/warm", post(transcribe_warm))
        .route("/call/start", post(call::start))
        .route("/call/renew", post(call::renew))
        .route("/call/end", post(call::end))
        .route(
            "/director/session",
            get(director::get_session).post(director::ensure_session),
        )
        .route("/director/reset", post(director::reset_session))
        .route("/computers", get(computers::list).post(computers::add))
        .route("/computers/{id}", delete(computers::remove))
        .route(
            "/computers/{id}/{*path}",
            axum::routing::any(computers::relay),
        )
        .route("/director/brief", get(director::board))
        .route("/director/stand", post(director::stand))
        .route("/director/before", post(director::before))
        .route("/director/settings", post(director::settings))
        .route("/director/home", post(computers::move_in))
        .route("/director/find", get(director::find))
        .route("/director/story", get(director::story))
        .route(
            "/director/library",
            get(library::get)
                .post(library::change)
                .layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/director/memory",
            get(director::get_memory).post(director::change_memory),
        )
        .route(
            "/director/drafts",
            get(director::get_drafts).post(director::add_draft),
        )
        .route(
            "/director/drafts/visibility",
            post(director::draft_visibility),
        )
        .route(
            "/director/jobs",
            get(director::get_jobs).post(director::change_job),
        )
        .route(
            "/prompt",
            post(prompt)
                .route_layer(middleware::from_fn(json_payload_limit))
                .layer(DefaultBodyLimit::max(MAX_BASE64_JSON_BODY)),
        )
        .route("/bash", post(bash))
        .route("/command", post(command))
        .route("/export", post(export_session))
        .route("/session/delete", post(delete_session))
        .route("/abort", post(abort))
        .route("/interrupted/dismiss", post(dismiss_interrupted))
        .route("/new", post(new_session))
        .route("/rpc", post(rpc))
        .route("/context/breakdown", get(context_breakdown))
        .route(
            "/omp/config",
            get(omp_admin::config).post(omp_admin::write_config),
        )
        .route(
            "/omp/agents",
            get(omp_admin::agents).post(omp_admin::write_agent),
        )
        .route("/omp/roles", post(omp_admin::write_role))
        .route("/omp/models", get(omp_admin::models))
        .route(
            "/omp/plugins",
            get(omp_admin::plugins).post(omp_admin::write_plugin),
        )
        .route(
            "/omp/skills",
            get(omp_admin::skills)
                .post(omp_admin::write_skill)
                .delete(omp_admin::delete_skill),
        )
        .route("/omp/skills/content", get(omp_admin::skill_content))
        .route("/omp/jobs", get(omp_admin::jobs).post(omp_admin::write_job))
        .route("/omp/jobs/logs", get(omp_admin::job_logs))
        .route("/omp/usage", get(omp_admin::usage))
        .route("/omp/mcp", get(omp_admin::mcp).post(omp_admin::write_mcp))
        .route("/providers", get(providers::providers_list))
        .route(
            "/providers/login",
            get(providers::login_state).post(providers::login_start),
        )
        .route("/providers/login/input", post(providers::login_input))
        .route("/providers/login/cancel", post(providers::login_cancel))
        .route("/plugins", get(plugin_list))
        .route("/plugins/{id}/client.js", get(plugin_client_script))
        .route("/plugins/{id}/state", post(plugin_set_state))
        .route("/plugins/{id}/sources/{source}", get(plugin_source))
        .route("/plugins/{id}/options", post(plugin_set_options))
        .route("/plugins/{id}/actions/{action}", post(plugin_run_action))
        .route("/panes/answer", post(answer_pane))
        .route("/push/status", get(push_status))
        .route("/push/vapid-public-key", get(vapid_public_key))
        .route("/push/subscribe", post(push_subscribe))
        .route("/push/unsubscribe", post(push_unsubscribe))
        .route("/notifications", get(notifications_snapshot))
        .route("/notifications/ack", post(notifications_ack))
        .route("/preview/servers", get(preview::servers))
        .route("/preview/open", post(preview::open))
        .route("/preview/file", post(preview::folder::open_file))
        .route(
            "/telemetry",
            get(get_telemetry)
                .post(set_telemetry)
                .delete(delete_telemetry),
        )
        .route(
            "/telemetry/rows",
            post(upload_telemetry).layer(DefaultBodyLimit::max(MAX_BATCH_BODY)),
        )
        .route("/blob/{hash}", get(blob))
        .route_layer(middleware::from_fn_with_state(state.clone(), require_auth))
        // Outside authentication, so a refused device is recorded too.
        .route_layer(middleware::from_fn(observe_request))
        .route_layer(middleware::from_fn_with_state(state.clone(), note_change))
        // Compress every /api/* response (measured: session listing 0.128x,
        // history page 0.0151x — docs/internals/performance.md F3). The layer sits on the api
        // router only, so the WS upgrade routes below never see it — a
        // compressed 101 Switching Protocols would be a protocol violation.
        .layer(CompressionLayer::new());

    Router::new()
        // Pairing is the sole unauthenticated API route. Its code is
        // short-lived and consumed atomically; it never accepts owner tokens.
        .route("/api/pair", post(pair_device))
        .nest("/api", api)
        // would buffer the stream (a buffered SSE is a silent hang that looks
        // like "notifications don't work"). The handler also sets
        // `X-Accel-Buffering: no` for nginx. Auth is checked inside the
        // handler (Bearer header OR ?token=) mirroring `/ws`, so it lives
        // outside the `require_auth` middleware.
        .route("/api/notify/stream", get(notify_stream))
        .route("/api/debug/notify", post(debug_notify))
        .route("/raw", get(raw_public))
        // Static routes compress too (index.html 0.242x); each route carries
        // its own layer so `/ws` stays uncompressed. Existing cache-control
        // behaviour is untouched: / and /sw.js no-cache, other static
        // `public, max-age=86400` — compression adds `Vary: accept-encoding`,
        // never a cache directive.
        .route("/", get(static_index).layer(CompressionLayer::new()))
        // Live sockets, before the static catch-all like the relay routes:
        // `/ws` is the per-conversation channel (frames, watching, prewarm),
        // `/ws/sessions` the listing nudge channel. Both were once dropped
        // by a router refactor with no test noticing — the app limps on HTTP
        // polling without them, merely laggy rather than broken.
        .route("/ws", get(ws_handler))
        .route("/ws/sessions", get(sessions_ws_handler))
        .route("/p/{token}", axum::routing::any(preview::folder::root))
        .route("/p/{token}/", axum::routing::any(preview::folder::root))
        .route(
            "/p/{token}/{*rest}",
            axum::routing::any(preview::folder::below),
        )
        .route("/r/{*room}", get(retired_collab_relay))
        .route("/{*path}", get(static_file).layer(CompressionLayer::new()))
        // Outermost, so every route's CompressionLayer sees the request after
        // a local-direct client's Accept-Encoding is gone.
        .layer(middleware::from_fn(identity_for_local_direct))
        .with_state(state)
}

#[cfg(test)]
mod tests;
