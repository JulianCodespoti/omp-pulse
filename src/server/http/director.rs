//! Persistent Director conversation endpoints: session lookup/bootstrap,
//! reset, and compact fleet overview across all coding chats.

use super::{AppState, RECENT_NEW, child_error, ok};
use crate::sessions::{index, jsonl};
use axum::{Json, extract::State, http::HeaderMap, response::Response};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

// Recent metadata page size, not a subscription or a count of all chats.
// The index can also include live chats outside this page.
const FLEET_LIMIT: usize = 25;

/// Return the newest Director session path, preferring a freshly created or
/// reset session in `RECENT_NEW` (whose `.jsonl` is materialized lazily on
/// first message) over older files on disk.
fn current_director_session(state: &AppState) -> Option<String> {
    if let Ok(mut recent) = RECENT_NEW.lock() {
        let now = Instant::now();
        recent.retain(|_, created| now.duration_since(*created) < Duration::from_secs(900));
        if let Some((path, _)) = recent
            .iter()
            .filter(|(p, _)| jsonl::is_director_session(Path::new(p)))
            .max_by_key(|(_, created)| *created)
        {
            return Some(path.clone());
        }
    }
    jsonl::latest_director_session(&state.cfg.sessions_root)
        .map(|p| p.to_string_lossy().into_owned())
}

fn record_recent_director(session_path: &str) {
    if let Ok(mut recent) = RECENT_NEW.lock() {
        recent.retain(|p, _| !jsonl::is_director_session(Path::new(p)));
        recent.insert(session_path.to_string(), Instant::now());
    }
}

fn awaiting_set(state: &AppState) -> HashSet<String> {
    let mut sessions: HashSet<String> = state.children.sessions_awaiting_ui().into_iter().collect();
    sessions.extend(crate::omp::desktop::sessions_awaiting_dialog());
    // Director's own dialog (if any) is not a regular fleet item.
    sessions.retain(|p| !jsonl::is_director_session(Path::new(p)));
    sessions
}

fn project_basename(cwd: &str) -> String {
    let trimmed = cwd.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return String::new();
    }
    Path::new(trimmed)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| trimmed.to_string())
}

struct FleetOverview {
    total: usize,
    running: usize,
    awaiting: usize,
    chats: Vec<Value>,
}

async fn load_fleet(state: &Arc<AppState>, include_chats: bool) -> FleetOverview {
    let awaiting = awaiting_set(state);
    let request = index::ListingRequest {
        q: String::new(),
        project: None,
        limit: FLEET_LIMIT,
        cursor: None,
        pinned: Vec::new(),
        include_live: true,
    };
    let body = match index::listing(state, request, None).await {
        Ok(index::Listing::Payload { body, .. }) => body,
        _ => {
            return FleetOverview {
                total: 0,
                running: 0,
                awaiting: awaiting.len(),
                chats: Vec::new(),
            };
        }
    };
    let Ok(parsed) = serde_json::from_slice::<Value>(&body) else {
        return FleetOverview {
            total: 0,
            running: 0,
            awaiting: awaiting.len(),
            chats: Vec::new(),
        };
    };
    summarize_fleet(&parsed, &awaiting, include_chats)
}

fn summarize_fleet(
    parsed: &Value,
    awaiting: &HashSet<String>,
    include_chats: bool,
) -> FleetOverview {
    let rows = parsed
        .get("sessions")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut total = 0;
    let mut running_count = 0usize;
    let mut chats = Vec::new();

    for row in rows {
        let Some(path) = row.get("path").and_then(Value::as_str) else {
            continue;
        };
        if jsonl::is_director_session(Path::new(path)) {
            continue;
        }
        let is_running = row.get("running").and_then(Value::as_bool) == Some(true)
            || row.pointer("/sessionState/turn").and_then(Value::as_str) == Some("running");
        let is_awaiting = awaiting.contains(path);
        if is_running {
            running_count += 1;
        }
        total += 1;
        if !include_chats {
            continue;
        }
        let cwd = row
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let project = project_basename(&cwd);
        let raw_title = row
            .get("title")
            .or_else(|| row.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let title = raw_title.map(str::to_owned).unwrap_or_else(|| {
            if project.is_empty() {
                "Untitled chat".to_string()
            } else {
                project.clone()
            }
        });
        let owner = row
            .pointer("/sessionState/owner/kind")
            .and_then(Value::as_str)
            .unwrap_or_else(|| {
                if row.get("ownerPid").and_then(Value::as_i64).is_some() {
                    "desktop"
                } else {
                    "none"
                }
            });
        let model = row
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        // The listing sends milliseconds as a JSON float, which `as_u64`
        // refuses: every chat reached the Director as last active in 1970.
        let active_at = row
            .get("activeAt")
            .or_else(|| row.get("mtime"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0) as u64;
        let snippet = row
            .get("snippet")
            .and_then(|v| v.as_str().or_else(|| v.get("text").and_then(Value::as_str)))
            .unwrap_or_default()
            .to_string();

        chats.push(json!({
            "path": path,
            "title": title,
            "project": project,
            "cwd": cwd,
            "running": is_running,
            "awaiting": is_awaiting,
            "owner": owner,
            "model": model,
            "activeAt": active_at,
            "snippet": snippet,
        }));
    }

    FleetOverview {
        total,
        running: running_count,
        awaiting: awaiting.len(),
        chats,
    }
}

fn director_meta(state: &AppState, session_path: Option<&str>) -> (bool, String) {
    let Some(path) = session_path else {
        return (false, String::new());
    };
    if let Some((_, model, _, streaming)) = state.children.cached_state(path) {
        return (streaming, model);
    }
    let running = state.children.is_streaming(path);
    (running, String::new())
}

/// `GET /api/director/session`: locate the persistent Director session (if one
/// exists yet) and return live Director + fleet status.
pub(super) async fn get_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let session_path = current_director_session(&state);
    let exists = session_path.is_some();
    let (running, model) = director_meta(&state, session_path.as_deref());
    let fleet = load_fleet(&state, false).await;
    super::bootstrap::etag_json_response(
        &headers,
        &json!({
            "ok": true,
            "sessionPath": session_path,
            "exists": exists,
            "running": running,
            "model": model,
            "fleet": {
                "total": fleet.total,
                "running": fleet.running,
                "awaiting": fleet.awaiting,
            },
        }),
    )
}

/// `POST /api/director/session`: return the existing Director session or
/// create one if none exists yet.
pub(super) async fn ensure_session(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let prewarm = body
        .and_then(|Json(v)| v.get("prewarm").and_then(Value::as_bool))
        .unwrap_or(false);

    if let Some(session_path) = current_director_session(&state) {
        if prewarm && !state.children.has_child(&session_path) {
            let children = Arc::clone(&state.children);
            let path = session_path.clone();
            tokio::spawn(async move {
                let _ = children.open(&path).await;
            });
        }
        let (running, model) = director_meta(&state, Some(&session_path));
        let fleet = load_fleet(&state, false).await;
        return ok(json!({
            "ok": true,
            "sessionPath": session_path,
            "created": false,
            "running": running,
            "model": model,
            "fleet": {
                "total": fleet.total,
                "running": fleet.running,
                "awaiting": fleet.awaiting,
            },
        }));
    }

    match state.children.new_director_session().await {
        Ok(session_path) => {
            record_recent_director(&session_path);
            let (running, model) = director_meta(&state, Some(&session_path));
            let fleet = load_fleet(&state, false).await;
            ok(json!({
                "ok": true,
                "sessionPath": session_path,
                "created": true,
                "running": running,
                "model": model,
                "fleet": {
                    "total": fleet.total,
                    "running": fleet.running,
                    "awaiting": fleet.awaiting,
                },
            }))
        }
        Err(e) => child_error(&e),
    }
}

/// `POST /api/director/reset`: start a fresh persistent Director conversation
/// (leaving the old `.jsonl` safely archived under `.pulse-director/`).
pub(super) async fn reset_session(State(state): State<Arc<AppState>>) -> Response {
    if let Some(prev) = current_director_session(&state)
        && state.children.has_child(&prev)
    {
        state.children.close(&prev).await;
    }
    match state.children.new_director_session().await {
        Ok(session_path) => {
            record_recent_director(&session_path);
            let (running, model) = director_meta(&state, Some(&session_path));
            let fleet = load_fleet(&state, false).await;
            ok(json!({
                "ok": true,
                "sessionPath": session_path,
                "created": true,
                "running": running,
                "model": model,
                "fleet": {
                    "total": fleet.total,
                    "running": fleet.running,
                    "awaiting": fleet.awaiting,
                },
            }))
        }
        Err(e) => child_error(&e),
    }
}

/// `GET /api/director/fleet`: compact overview of active, awaiting and recent
/// coding chats for Director's live header status and Fleet drawer.
pub(super) async fn fleet(State(state): State<Arc<AppState>>) -> Response {
    let overview = load_fleet(&state, true).await;
    ok(json!({
        "ok": true,
        "total": overview.total,
        "running": overview.running,
        "awaiting": overview.awaiting,
        "chats": overview.chats,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_skips_chat_details_and_excludes_director() {
        let listing = json!({"sessions": [
            {"path":"/tmp/a.jsonl", "running":true}, {"path":"/tmp/b.jsonl"},
            {"path":"/tmp/.pulse-director/self.jsonl", "running":true}
        ]});
        let awaiting = HashSet::from(["/tmp/b.jsonl".to_owned()]);
        let header = summarize_fleet(&listing, &awaiting, false);
        assert_eq!((header.total, header.running, header.awaiting), (2, 1, 1));
        assert!(header.chats.is_empty());
        assert_eq!(summarize_fleet(&listing, &awaiting, true).chats.len(), 2);
    }

    #[test]
    fn director_sessions_are_isolated_from_regular_scan() {
        let root = std::env::temp_dir().join(format!("pulse-director-scan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let regular_dir = root.join("--proj-a--");
        let director_dir = jsonl::director_session_dir(&root);
        std::fs::create_dir_all(&regular_dir).unwrap();
        std::fs::create_dir_all(&director_dir).unwrap();

        let regular_file = regular_dir.join("chat.jsonl");
        let director_file = director_dir.join("director.jsonl");
        let header = "{\"type\":\"session\",\"id\":\"s1\",\"cwd\":\"/tmp\"}\n";
        std::fs::write(&regular_file, header).unwrap();
        std::fs::write(&director_file, header).unwrap();

        assert!(jsonl::is_director_session(&director_file));
        assert!(!jsonl::is_director_session(&regular_file));

        let listed = jsonl::list_sessions(&root);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].path, regular_file.to_string_lossy());

        let latest = jsonl::latest_director_session(&root).unwrap();
        assert_eq!(latest, director_file);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn project_basename_handles_unix_and_windows_paths() {
        assert_eq!(project_basename("/home/user/repo/"), "repo");
        assert_eq!(project_basename("/home/user/app"), "app");
        assert_eq!(project_basename(""), "");
    }
}
