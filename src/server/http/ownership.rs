//! Per-write ownership routing: the cached terminal-owner verdict and `write_path`.

use super::*;
use crate::metrics;
use axum::{http::StatusCode, response::Response};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// Session path → (when the sweep ran, what it found), the cache payload.
type OwnerVerdicts = HashMap<String, (Instant, Option<crate::authority::guard::ForeignOwner>)>;

/// Per-session terminal-ownership verdict, cached for `cfg.owner_cache_ms`.
///
/// WHY (measured, docs/internals/performance.md F11): `guard::foreign_session_owner` walks all
/// of /proc (~7.5 ms, 815 pids) and runs on every prompt/bash/mutating-rpc
/// write-path decision. A booting child declares ownership before it becomes
/// routable, so a cached refusal for our now-registered PID needs a fresh
/// sweep (another terminal may still own the file). A TUI that
/// appears mid-window is invisible here for at most owner_cache_ms — a
/// refusal is deferred by one prompt, and `ChildManager::do_open` re-checks
/// at spawn time anyway (the authoritative gate), so no file can be damaged.
static OWNER_VERDICT: std::sync::LazyLock<Mutex<OwnerVerdicts>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// `guard::foreign_session_owner` behind the verdict cache: same semantics,
/// same return value. A miss runs the real sweep and stores the verdict; the
/// lock is held across the sweep so concurrent write paths share one /proc
/// walk instead of each paying 7.5 ms.
pub(super) fn session_owner(
    state: &Arc<AppState>,
    session: &str,
) -> Option<crate::authority::guard::ForeignOwner> {
    let ttl = Duration::from_millis(state.cfg.owner_cache_ms);
    let mut g = OWNER_VERDICT.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((ts, v)) = g.get(session)
        && ts.elapsed() < ttl
        && v.as_ref()
            .is_none_or(|owner| state.children.pid_for(session) != Some(owner.pid))
    {
        return v.clone();
    }
    let verdict =
        crate::authority::guard::foreign_session_owner(session, &state.children.live_pids());
    let now = Instant::now();
    if g.len() > 256 {
        g.retain(|_, (ts, _)| now.saturating_duration_since(*ts) < ttl);
    }
    g.insert(session.to_string(), (now, verdict.clone()));
    verdict
}

/// THE per-write path decision — the ONE function used by every endpoint that
/// appends to a session file (`/api/prompt`, `/api/bash`, mutating `/api/rpc`).
///
/// Resolution order:
/// 1. Ambiguous live owners refuse immediately.
/// 2. The owning desktop omp connected over the desktop link wins outright
///    (`Desktop(pid)`): the owner executes the write itself through omp's API.
/// 3. A foreign omp process owns the file without a desktop link -> shut our
///    child writer down if any, then refuse (`Refused(...)`) rather than
///    writing behind its back.
/// 4. Otherwise -> `Child`.
pub(super) async fn write_path(state: &Arc<AppState>, session: &str) -> WritePath {
    // Like laptop handoff, wait for any existing prewarm to publish its PID
    // before distinguishing our writer from a terminal. Never starts a child.
    state.children.settle_open(session).await;
    let authority = session_authority(state, session);
    if authority.owner.kind == "ambiguous" {
        return WritePath::Refused(
            "conflicting live session owners; no command was dispatched".to_owned(),
        );
    }
    if let Some(pid) = crate::omp::desktop::live_pid(session) {
        metrics::inc("prompt_via_bridge");
        return WritePath::Desktop(pid);
    }
    let owner = {
        let state = Arc::clone(state);
        let session = session.to_owned();
        crate::task::spawn_blocking(move || session_owner(&state, &session))
            .await
            .unwrap_or(None)
    };
    if let Some(owner) = owner {
        if state.children.has_child(session) {
            tracing::warn!(%session, owner_pid = owner.pid,
                "session owned by a terminal — shutting our writer down");
            state.children.close(session).await;
        }
        metrics::inc("prompt_refused_owned");
        return WritePath::Refused(crate::authority::guard::refusal_message(&owner));
    }
    metrics::inc("prompt_via_child");
    WritePath::Child
}

/// Refuse an action that must run in the daemon's own omp child unless no
/// other writer can hold the session. Unlike `write_path`, whose owner verdict
/// is cached, the guard runs fresh here and `ChildManager::do_open` re-checks
/// it before spawning anyway.
///
/// INVARIANT: when any layer sees another writer, or cannot tell, refuse.
pub(super) fn daemon_child_refusal(
    state: &Arc<AppState>,
    session: &str,
    there: &str,
) -> Option<Response> {
    let authority = session_authority(state, session);
    if authority.owner.kind == "ambiguous" {
        return Some(err_status(
            StatusCode::CONFLICT,
            "conflicting live session owners; nothing was changed",
        ));
    }
    let desktop = crate::omp::desktop::live_pid(session).is_some()
        || !matches!(authority.owner.kind.as_str(), "none" | "child")
        || crate::authority::guard::foreign_session_owner(session, &state.children.live_pids())
            .is_some();
    desktop.then(|| {
        refusal_body(&format!(
            "this conversation is open in omp on the desktop — {there}"
        ))
    })
}

/// The typed refusal for a write when the desktop (or an ambiguity) owns the
/// session; `None` when the daemon's own child may write.
pub(super) fn ownership_refusal(path: WritePath) -> Option<Response> {
    match path {
        WritePath::Refused(reason) => Some(refusal_body(&reason)),
        WritePath::Desktop(_) => Some(refusal_body(
            "this conversation is open in omp on the desktop — change this setting there",
        )),
        WritePath::Child => None,
    }
}
