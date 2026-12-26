//! Single-request client bootstrap, conditional ETag responses, background
//! admin cache warmup, external config watching and WebSocket cache-invalidation
//! pushes over the `__sessions__` channel.
//!
//! `GET /api/bootstrap` never blocks on cold `omp` CLI subprocesses or RPC
//! children: it returns every already-warm cache slot in < 2 ms (strictly
//! filtered by the caller's role) and warms any missing slot in the background,
//! pushing a lightweight `invalidate` frame over `__sessions__` as each lands.

use super::{AppState, auth::AuthContext, omp_admin, providers};
use crate::{
    omp::admin::cache::{self, CachedPayload, ResourceKind},
    server::{assets, ws::WsHub},
};
use axum::{
    body::Body,
    extract::{Extension, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tracing::{debug, warn};

const SESSIONS_CHANNEL: &str = "__sessions__";
const WARMUP_DELAY: Duration = Duration::from_millis(450);
const WATCH_DEBOUNCE: Duration = Duration::from_millis(400);

static WARMUP_ACTIVE: AtomicBool = AtomicBool::new(false);
/// The ETag each warmed scope last announced over `__sessions__`.
static ANNOUNCED: LazyLock<Mutex<HashMap<&'static str, Arc<str>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Compare `If-None-Match` against `etag` (handles exact match, weak `W/` prefix,
/// comma-separated lists, and `*`).
pub(super) fn etag_matches(headers: &HeaderMap, etag: &str) -> bool {
    let Some(raw) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let expected = etag.strip_prefix("W/").unwrap_or(etag).trim();
    raw.split(',').any(|candidate| {
        let trimmed = candidate.trim();
        trimmed == "*" || trimmed.strip_prefix("W/").unwrap_or(trimmed).trim() == expected
    })
}

/// Serve a pre-serialized cached JSON payload with a strong `ETag` and
/// `Cache-Control: no-cache`, answering `304 Not Modified` when `If-None-Match`
/// already matches.
pub(super) fn cached_json_response(headers: &HeaderMap, payload: CachedPayload) -> Response {
    if etag_matches(headers, &payload.etag) {
        return not_modified(&payload.etag);
    }
    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-cache");
    if let Ok(etag) = HeaderValue::from_str(&payload.etag) {
        response = response.header(header::ETAG, etag);
    }
    response
        .body(Body::from(payload.bytes.to_vec()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Serve an arbitrary JSON value with a content-addressed `ETag` and
/// `304 Not Modified` support.
pub(super) fn etag_json_response(headers: &HeaderMap, value: &Value) -> Response {
    let Ok(bytes) = serde_json::to_vec(value) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let digest = Sha256::digest(&bytes);
    let mut etag = String::with_capacity(34);
    etag.push('"');
    for b in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(etag, "{b:02x}");
    }
    etag.push('"');
    if etag_matches(headers, &etag) {
        return not_modified(&etag);
    }
    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-cache");
    if let Ok(header_val) = HeaderValue::from_str(&etag) {
        response = response.header(header::ETAG, header_val);
    }
    response
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn not_modified(etag: &str) -> Response {
    let mut response = Response::builder()
        .status(StatusCode::NOT_MODIFIED)
        .header(header::CACHE_CONTROL, "no-cache");
    if let Ok(header_val) = HeaderValue::from_str(etag) {
        response = response.header(header::ETAG, header_val);
    }
    response
        .body(Body::empty())
        .unwrap_or_else(|_| StatusCode::NOT_MODIFIED.into_response())
}

/// Push a lightweight cache-invalidation notice to all clients attached to the
/// `__sessions__` socket. Zero work when nobody is listening.
pub(crate) fn broadcast_invalidate(hub: &WsHub, scopes: &[&str]) {
    if scopes.is_empty() || hub.client_count(SESSIONS_CHANNEL) == 0 {
        return;
    }
    let frame = json!({
        "type": "invalidate",
        "scopes": scopes,
    })
    .to_string();
    hub.broadcast(SESSIONS_CHANNEL, &frame);
}

/// Say something to every app that is open. False: none is.
pub(crate) fn broadcast_to_app(hub: &WsHub, frame: &Value) -> bool {
    let open = hub.client_count(SESSIONS_CHANNEL) > 0;
    if open {
        hub.broadcast(SESSIONS_CHANNEL, &frame.to_string());
    }
    open
}

fn parse_cached_field(payload: Option<CachedPayload>, field: &str) -> Option<Value> {
    let payload = payload?;
    let mut value: Value = serde_json::from_slice(&payload.bytes).ok()?;
    value.get_mut(field).map(Value::take)
}

fn parse_cached_object(payload: Option<CachedPayload>) -> Option<Value> {
    let payload = payload?;
    serde_json::from_slice(&payload.bytes).ok()
}

/// `GET /api/bootstrap` — single-RTT initial hydration for the web client.
///
/// Strictly enforces role boundaries:
/// - `Read`: `releaseId`, `protocolVersion`, `device`, and `computers` (where Director
///   lives, which a tap on its tab cannot wait for)
/// - `Control`: adds `recentModels`, plus any already-warm `models`, `ompConfig`,
///   `ompAgents`, `ompSkills`, `ompPlugins`
/// - `Admin`: adds `devices`, plus already-warm `providers`
///
/// Missing cache slots are returned as omitted/null and warmed asynchronously in
/// the background so this endpoint always returns in milliseconds.
pub(super) async fn bootstrap(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    headers: HeaderMap,
) -> Response {
    let Some(device) = super::auth::device_summary(&state, &context) else {
        return super::err_status(StatusCode::UNAUTHORIZED, "unauthorized");
    };

    let mut body = Map::new();
    body.insert("ok".into(), Value::Bool(true));
    body.insert("releaseId".into(), json!(assets::client_id()));
    body.insert("protocolVersion".into(), json!(assets::PROTOCOL_VERSION));
    body.insert(
        "minClientProtocolVersion".into(),
        json!(assets::MIN_CLIENT_PROTOCOL_VERSION),
    );
    body.insert("device".into(), device);
    body.insert("computers".into(), super::computers::seen(&state).await);

    let mut missing_admin = false;
    let mut missing_providers = false;

    if context.can_control() {
        let is_admin = context.is_admin();
        let cfg = state.cfg.clone();
        let state_for_peek = Arc::clone(&state);
        let (recent_models, peeked) = crate::task::spawn_blocking(move || {
            let recent = crate::sessions::model_usage::recent_model_keys(
                &cfg.sessions_root,
                cfg.paths.omp_sessions_root.as_deref().ok(),
            );
            let home_str = cfg.home.to_string_lossy();
            let models = state_for_peek
                .children
                .peek_cached_models(&home_str)
                .and_then(|mut data| data.get_mut("models").map(Value::take));
            let config = parse_cached_field(
                cache::peek(
                    &cfg.state_dir,
                    ResourceKind::Config,
                    &cfg.omp_bin,
                    &cfg.home,
                    None,
                ),
                "settings",
            );
            let agents = parse_cached_object(cache::peek(
                &cfg.state_dir,
                ResourceKind::Agents,
                &cfg.omp_bin,
                &cfg.home,
                None,
            ))
            .and_then(|mut obj| {
                let agents = obj.get_mut("agents").map(Value::take)?;
                let roles = obj.get_mut("roles").map(Value::take)?;
                Some(json!({ "agents": agents, "roles": roles }))
            });
            let skills = parse_cached_field(
                cache::peek(
                    &cfg.state_dir,
                    ResourceKind::Skills,
                    &cfg.omp_bin,
                    &cfg.home,
                    None,
                ),
                "skills",
            );
            let plugins = parse_cached_field(
                cache::peek(
                    &cfg.state_dir,
                    ResourceKind::Plugins,
                    &cfg.omp_bin,
                    &cfg.home,
                    None,
                ),
                "plugins",
            );
            let providers = if is_admin {
                parse_cached_field(
                    cache::peek(
                        &cfg.state_dir,
                        ResourceKind::Providers,
                        &cfg.omp_bin,
                        &cfg.home,
                        None,
                    ),
                    "providers",
                )
            } else {
                None
            };
            (recent, (models, config, agents, skills, plugins, providers))
        })
        .await
        .unwrap_or_default();

        let (models, config, agents, skills, plugins, providers_list) = peeked;
        body.insert("recentModels".into(), json!(recent_models));
        if let Some(models) = models {
            body.insert("models".into(), models);
        }
        if let Some(settings) = config {
            body.insert("ompConfig".into(), settings);
        } else {
            missing_admin = true;
        }
        if let Some(agents) = agents {
            body.insert("ompAgents".into(), agents);
        } else {
            missing_admin = true;
        }
        if let Some(skills) = skills {
            body.insert("ompSkills".into(), skills);
        } else {
            missing_admin = true;
        }
        if let Some(plugins) = plugins {
            body.insert("ompPlugins".into(), plugins);
        } else {
            missing_admin = true;
        }
        if context.is_admin() {
            body.insert("devices".into(), json!(state.devices.list()));
            if let Some(providers_list) = providers_list {
                body.insert("providers".into(), providers_list);
            } else {
                missing_providers = true;
            }
        }
    }

    if missing_admin || missing_providers {
        trigger_background_warmup(Arc::clone(&state), missing_providers);
    }

    etag_json_response(&headers, &Value::Object(body))
}

/// Trigger a coalesced background warmup of global admin/provider caches so
/// subsequent reads and connected clients get instant hits.
pub(super) fn trigger_background_warmup(state: Arc<AppState>, include_providers: bool) {
    if WARMUP_ACTIVE
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    crate::task::spawn(async move {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                WARMUP_ACTIVE.store(false, Ordering::Release);
            }
        }
        let _reset = Reset;
        warm_global_caches(&state, include_providers).await;
    });
}

/// Whether a payload a warmup just loaded for `scope` differs from the one it
/// last announced, recording it either way.
///
/// A warmup reloads a slot whenever `peek` misses, and a miss is not a change:
/// the provider slot missed on back-to-back reads with nothing edited (the
/// cache refuses to store a payload when its fingerprint moved during the
/// load), so `/api/bootstrap` came back without providers every time and
/// started another warmup. Announcing each reload made a loop with the client,
/// which answers an `invalidate` by refetching `/api/bootstrap`: with the
/// config watcher's reads (`is_read_only`) about 166 bootstrap reads and as
/// many invalidations a minute, for as long as a chat stayed open.
fn announce_if_changed(scope: &'static str, etag: Option<Arc<str>>) -> bool {
    let Some(etag) = etag else { return false };
    let mut announced = ANNOUNCED.lock().unwrap_or_else(|p| p.into_inner());
    announced.insert(scope, Arc::clone(&etag)).as_ref() != Some(&etag)
}

async fn warm_global_caches(state: &Arc<AppState>, include_providers: bool) {
    // Run sequentially so warmup uses at most 1–2 slots of the CLI semaphore
    // and never starves interactive user requests.
    let mut warmed: Vec<&'static str> = Vec::new();
    for kind in [
        ResourceKind::Config,
        ResourceKind::Providers,
        ResourceKind::Agents,
        ResourceKind::Skills,
        ResourceKind::Plugins,
    ] {
        let etag = match kind {
            ResourceKind::Providers if include_providers => providers::warm_providers(state).await,
            ResourceKind::Providers => continue,
            _ => omp_admin::warm_global(state, kind).await,
        };
        if announce_if_changed(kind.ws_scope(), etag) {
            warmed.push(kind.ws_scope());
        }
    }
    if !warmed.is_empty() {
        broadcast_invalidate(&state.hub, &warmed);
    }
}

/// Spawn startup cache warmup and a lightweight non-recursive watcher over
/// `~/.omp/agent/` so external terminal edits (config, auth DB, skills, agents,
/// plugins) push live `invalidate` frames over `__sessions__`.
pub fn spawn_admin_warmup(state: Arc<AppState>) {
    let warm_state = Arc::clone(&state);
    crate::task::spawn(async move {
        tokio::time::sleep(WARMUP_DELAY).await;
        trigger_background_warmup(warm_state, true);
    });
    start_omp_config_watcher(state);
}

/// Not a client scope: omp's credential database was written. It also records
/// every request's usage, so the watcher asks what changed before telling
/// clients to load providers and models again.
const CREDENTIAL_DB: &str = "credential-db";

fn scopes_for_path(path: &std::path::Path) -> &'static [&'static str] {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    if matches!(name, "agent.db" | "agent.db-wal") {
        return &[CREDENTIAL_DB];
    }
    if matches!(
        name,
        "settings.json" | "config.yml" | "config.yaml" | "models.json"
    ) {
        return &[
            "omp:config",
            "omp:agents",
            "omp:skills",
            "providers",
            "models",
        ];
    }
    if name == "agents" {
        return &["omp:agents"];
    }
    if name == "skills" {
        return &["omp:skills"];
    }
    if matches!(
        name,
        "plugins"
            | "package.json"
            | "omp-plugins.lock.json"
            | "bun.lock"
            | "installed_plugins.json"
    ) {
        return &["omp:plugins", "omp:agents", "omp:skills"];
    }
    &[]
}

/// notify's inotify backend also reports opens and read-only closes
/// (`Access`). Reading a config file changes nothing, and answering
/// `/api/bootstrap` reads `config.yml`, `agents/` and `skills/`: waking on those
/// sent every client an `invalidate`, every client refetched `/api/bootstrap`,
/// and that read woke the watcher again, ~410 ms a lap (the session watcher's
/// `is_open_event` is the same lesson). A write still arrives as `Modify`,
/// `Create` or `Remove`, and a write-close stays a change.
fn is_read_only(event: &notify::Event) -> bool {
    use notify::event::{AccessKind, AccessMode, EventKind};
    matches!(event.kind, EventKind::Access(kind) if kind != AccessKind::Close(AccessMode::Write))
}

fn start_omp_config_watcher(state: Arc<AppState>) {
    use notify::Watcher as _;

    let mut watch_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(agent_dir) = crate::paths::omp_agent_dir(&state.cfg.home) {
        if agent_dir.is_dir() {
            watch_dirs.push(agent_dir.clone());
        }
        for sub in ["agents", "skills"] {
            let d = agent_dir.join(sub);
            if d.is_dir() {
                watch_dirs.push(d);
            }
        }
        if let Some(parent) = agent_dir.parent() {
            let p = parent.join("plugins");
            if p.is_dir() {
                watch_dirs.push(p);
            }
        }
    }
    if let Some(data_root) = state.cfg.sessions_root.parent() {
        let p = data_root.join("plugins");
        if p.is_dir() && !watch_dirs.contains(&p) {
            watch_dirs.push(p);
        }
    }
    if watch_dirs.is_empty() {
        return;
    }

    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<&'static str>>(16);
    let watcher = notify::RecommendedWatcher::new(
        move |event: notify::Result<notify::Event>| {
            let Ok(event) = event else { return };
            if is_read_only(&event) {
                return;
            }
            let mut scopes: Vec<&'static str> = Vec::new();
            for path in &event.paths {
                for scope in scopes_for_path(path) {
                    if !scopes.contains(scope) {
                        scopes.push(*scope);
                    }
                }
                if let Some(parent) = path.parent() {
                    for scope in scopes_for_path(parent) {
                        if !scopes.contains(scope) {
                            scopes.push(*scope);
                        }
                    }
                }
            }
            if !scopes.is_empty() {
                let _ = tx.try_send(scopes);
            }
        },
        notify::Config::default().with_follow_symlinks(false),
    );
    let mut watcher = match watcher {
        Ok(w) => w,
        Err(error) => {
            debug!(%error, "omp config watcher unavailable");
            return;
        }
    };
    for dir in &watch_dirs {
        // Non-recursive: never stat-walk deep plugin trees or proot dirs.
        if let Err(error) = watcher.watch(dir, notify::RecursiveMode::NonRecursive) {
            warn!(path = %dir.display(), %error, "could not watch omp config dir");
        }
    }

    let weak_state = Arc::downgrade(&state);
    let mut credentials = crate::omp::admin::cache::auth_fingerprint(&state.cfg.home);
    crate::task::spawn(async move {
        let _keep_watcher = watcher;
        while let Some(mut pending) = rx.recv().await {
            let deadline = tokio::time::sleep(WATCH_DEBOUNCE);
            tokio::pin!(deadline);
            loop {
                tokio::select! {
                    _ = &mut deadline => break,
                    next = rx.recv() => match next {
                        Some(more) => {
                            for s in more {
                                if !pending.contains(&s) {
                                    pending.push(s);
                                }
                            }
                        }
                        None => break,
                    }
                }
            }
            let Some(state) = weak_state.upgrade() else {
                break;
            };
            if let Some(at) = pending.iter().position(|scope| *scope == CREDENTIAL_DB) {
                pending.swap_remove(at);
                let now = crate::omp::admin::cache::auth_fingerprint(&state.cfg.home);
                if std::mem::replace(&mut credentials, now) != now {
                    for scope in ["providers", "models"] {
                        if !pending.contains(&scope) {
                            pending.push(scope);
                        }
                    }
                }
                if pending.is_empty() {
                    continue;
                }
            }
            if pending.contains(&"models") {
                state.children.invalidate_models();
            }
            broadcast_invalidate(&state.hub, &pending);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_of_watched_files_are_not_changes() {
        use notify::event::{
            AccessKind, AccessMode, CreateKind, DataChange, EventKind, ModifyKind,
        };
        let event = |kind| notify::Event::new(kind);
        assert!(is_read_only(&event(EventKind::Access(AccessKind::Open(
            AccessMode::Any
        )))));
        assert!(is_read_only(&event(EventKind::Access(AccessKind::Close(
            AccessMode::Read
        )))));
        assert!(is_read_only(&event(EventKind::Access(AccessKind::Read))));
        assert!(!is_read_only(&event(EventKind::Access(AccessKind::Close(
            AccessMode::Write
        )))));
        assert!(!is_read_only(&event(EventKind::Modify(ModifyKind::Data(
            DataChange::Any
        )))));
        assert!(!is_read_only(&event(EventKind::Create(CreateKind::File))));
    }

    #[test]
    fn a_warmup_announces_only_a_changed_payload() {
        let scope = "test:announce-if-changed";
        assert!(!announce_if_changed(scope, None));
        assert!(announce_if_changed(scope, Some(Arc::from("a"))));
        assert!(!announce_if_changed(scope, Some(Arc::from("a"))));
        assert!(!announce_if_changed(scope, None));
        assert!(announce_if_changed(scope, Some(Arc::from("b"))));
    }

    #[test]
    fn etag_matching_handles_exact_weak_and_lists() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::IF_NONE_MATCH,
            HeaderValue::from_static(r#"W/"abc", "def""#),
        );
        assert!(etag_matches(&headers, r#""abc""#));
        assert!(etag_matches(&headers, r#""def""#));
        assert!(!etag_matches(&headers, r#""ghi""#));
    }

    #[test]
    fn external_path_mapping_targets_minimal_scopes() {
        assert_eq!(
            scopes_for_path(std::path::Path::new("/home/u/.omp/agent/agent.db-wal")),
            &[CREDENTIAL_DB]
        );
        assert_eq!(
            scopes_for_path(std::path::Path::new("/home/u/.omp/agent/skills")),
            &["omp:skills"]
        );
        assert_eq!(
            scopes_for_path(std::path::Path::new("/home/u/.omp/agent/agents")),
            &["omp:agents"]
        );
    }
}
