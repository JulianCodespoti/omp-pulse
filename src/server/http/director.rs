//! Persistent Director conversation endpoints: session lookup/bootstrap,
//! reset, and compact fleet overview across all coding chats. What it learns
//! is in `director/knowledge.rs`, and what it repeats in `director/jobs.rs`.

mod dream;
mod jobs;
mod knowledge;
mod review;
pub use jobs::start as start_director_jobs;
pub(super) use jobs::{change as change_job, list as get_jobs};
pub(super) use knowledge::{add_draft, change_memory, get_drafts, get_memory, story};

use super::{AppState, err_status, off_runtime, ok, session_authority};
use crate::authority::{
    activity, interrupted,
    session_state::{Connection, Turn},
};
use crate::server::director_brief::{self as brief, Chat, Depth, Moment};
use crate::server::director_talk as talk;
use crate::sessions::{index, jsonl};
use crate::telemetry::now_ms;
use axum::{
    Json,
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::Response,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

// Recent metadata page size, not a subscription or a count of all chats.
// The index can also include live chats outside this page.
const FLEET_LIMIT: usize = 25;

/// The conversation made last. Until its first message the one before it can be
/// the newest file, because that omp writes to it as it exits.
static NEWEST: Mutex<Option<(String, Instant)>> = Mutex::new(None);
const NEWEST_FOR: Duration = Duration::from_secs(900);

/// Return the newest Director session path, preferring a freshly created or
/// reset session over older files on disk.
fn current_director_session(state: &AppState) -> Option<String> {
    let newest = NEWEST.lock().unwrap_or_else(|p| p.into_inner());
    match &*newest {
        Some((path, made))
            if made.elapsed() < NEWEST_FOR
                && (Path::new(path).exists() || state.children.is_fresh(path)) =>
        {
            Some(path.clone())
        }
        _ => jsonl::latest_director_session(&state.cfg.sessions_root)
            .map(|p| p.to_string_lossy().into_owned()),
    }
}

fn record_recent_director(session_path: &str) {
    *NEWEST.lock().unwrap_or_else(|p| p.into_inner()) =
        Some((session_path.to_string(), Instant::now()));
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

/// Whether a chat works in a git repository. One whose folder is gone had a worktree.
fn in_a_repository(row: &Value) -> bool {
    let cwd = row.get("cwd").and_then(Value::as_str).unwrap_or_default();
    let cwd = Path::new(cwd);
    let mut folders = cwd.ancestors();
    !cwd.is_dir() || folders.any(|folder| folder.join(".git").exists())
}

struct FleetOverview {
    total: usize,
    running: usize,
    awaiting: usize,
    chats: Vec<Value>,
}

/// The listing of the most recent chats and of every one at work.
async fn recent_chats(state: &Arc<AppState>, limit: usize) -> Option<Value> {
    let request = index::ListingRequest {
        q: String::new(),
        project: None,
        limit,
        cursor: None,
        pinned: Vec::new(),
        include_live: true,
    };
    match index::listing(state, request, None).await {
        Ok(index::Listing::Payload { body, .. }) => serde_json::from_slice(&body).ok(),
        _ => None,
    }
}

/// The recent chats and every one at work, each with how it stands this moment:
/// the listing is built ahead of time, and a turn can have ended since.
async fn chats_now(state: &Arc<AppState>) -> Option<Vec<Chat>> {
    let listing = recent_chats(state, index::DEFAULT_PAGE_SIZE).await?;
    let state = Arc::clone(state);
    off_runtime(move || chats_of(&state, &listing)).await
}

fn chats_of(state: &Arc<AppState>, listing: &Value) -> Vec<Chat> {
    let awaiting = awaiting_set(state);
    let chats = coding_chats(listing).map(|(path, row)| {
        let (title, project) = title_and_project(row);
        let authority = session_authority(state, path);
        let awaiting = awaiting.contains(path);
        let question = if awaiting {
            super::dialog::asked_in_words(state, path)
        } else {
            String::new()
        };
        let running = match authority.turn {
            Turn::Running => true,
            Turn::Idle => false,
            Turn::Unknown => is_running(row),
        };
        let approval = authority.pending_approval.as_ref();
        Chat {
            path: path.to_owned(),
            title,
            project,
            repository: in_a_repository(row),
            running,
            unseen: authority.connection != Connection::Connected
                && row.get("ownerPid").is_some_and(Value::is_i64),
            waits_for_itself: authority.background_work && !running,
            agents: authority.active_agents.into(),
            awaiting,
            question,
            approval: approval.map_or_else(String::new, |approval| approval.tool_name.clone()),
            cut_off: interrupted::visible(path, &authority).is_some(),
            active_at: active_at(row),
        }
    });
    chats.collect()
}

/// When the person was last told how things are: Director's newest answer.
fn told_at(talk: Option<&str>) -> Option<u64> {
    jsonl::with_story(Path::new(talk?), |story| {
        let answers = story.turns.iter().rev();
        let mut answered = answers.filter_map(|turn| u64::try_from(turn.reply_at?).ok());
        answered.next()
    })
}

#[derive(Deserialize)]
pub(super) struct BoardQuery {
    /// Only how this chat stands, for a reader who has asked for more of it too.
    session: Option<String>,
    /// And how the work in it went.
    #[serde(default)]
    way: bool,
}

/// `GET /api/director/brief`: how every chat stands, written for Director to
/// answer from without looking any further (`director_brief.rs`).
pub(super) async fn board(
    State(state): State<Arc<AppState>>,
    Query(query): Query<BoardQuery>,
) -> Response {
    let depth = if query.way { Depth::Way } else { Depth::State };
    let only = query.session.map(|session| (session, depth));
    match write_board(&state, only).await {
        Some(text) => ok(json!({ "ok": true, "text": text })),
        None => err_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "the chats could not be read",
        ),
    }
}

#[derive(Deserialize)]
pub(super) struct FindQuery {
    q: String,
    /// The name of a project, or a directory.
    project: Option<String>,
}

/// `GET /api/director/find`: where the recent chats speak of something, and what
/// was answered there (`director_talk.rs`). `/api/search` reaches further back, and
/// sees only the end of a long chat.
pub(super) async fn find(
    State(state): State<Arc<AppState>>,
    Query(query): Query<FindQuery>,
) -> Response {
    let Some(chats) = chats_now(&state).await else {
        return err_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "the chats could not be read",
        );
    };
    let text = off_runtime(move || {
        let project = query.project.as_deref().map(project_basename);
        let project = project.as_deref().filter(|project| !project.is_empty());
        let moment = Moment {
            now: now_ms(),
            ..Moment::default()
        };
        talk::find(&chats, &query.q, project, &moment, |path, read| {
            jsonl::with_story(Path::new(path), read);
        })
    });
    ok(json!({ "ok": true, "text": text.await }))
}

async fn write_board(state: &Arc<AppState>, only: Option<(String, Depth)>) -> Option<String> {
    let chats = chats_now(state).await?;
    let talk = current_director_session(state);
    off_runtime(move || {
        let moment = Moment {
            now: now_ms(),
            told: told_at(talk.as_deref()),
            asleep: activity::asleep(),
        };
        let Some((only, depth)) = only else {
            return brief::board(&chats, &moment, |path, read| {
                jsonl::with_story(Path::new(path), read);
            });
        };
        // One that has rested for longer than the list goes back has no state.
        let chat = chats.iter().find(|chat| chat.path == only);
        chat.map_or_else(String::new, |chat| {
            jsonl::with_story(Path::new(&only), |story| {
                brief::tell(chat, story, &moment, depth)
            })
        })
    })
    .await
}

async fn load_fleet(state: &Arc<AppState>, include_chats: bool) -> FleetOverview {
    let awaiting = awaiting_set(state);
    let listing = recent_chats(state, FLEET_LIMIT).await.unwrap_or_default();
    summarize_fleet(&listing, &awaiting, include_chats)
}

/// The rows of a listing that are not Director's own, each with its path.
fn coding_chats(listing: &Value) -> impl Iterator<Item = (&str, &Value)> {
    let rows = listing.get("sessions").and_then(Value::as_array);
    rows.into_iter().flatten().filter_map(|row| {
        let path = row.get("path").and_then(Value::as_str)?;
        (!jsonl::is_director_session(Path::new(path))).then_some((path, row))
    })
}

fn is_running(row: &Value) -> bool {
    row.get("running").and_then(Value::as_bool) == Some(true)
        || row.pointer("/sessionState/turn").and_then(Value::as_str) == Some("running")
}

/// What a chat is called, and the folder it is in.
fn title_and_project(row: &Value) -> (String, String) {
    let cwd = row.get("cwd").and_then(Value::as_str).unwrap_or_default();
    let project = project_basename(cwd);
    let title = row.get("title").or_else(|| row.get("name"));
    let title = title.and_then(Value::as_str).map(str::trim);
    let title = match title.filter(|title| !title.is_empty()) {
        Some(title) => title.to_owned(),
        None if project.is_empty() => "Untitled chat".to_owned(),
        None => project.clone(),
    };
    (title, project)
}

/// When the chat last had a message. The listing sends milliseconds as a JSON
/// float, which `as_u64` refuses: every chat reached the Director as last active
/// in 1970.
fn active_at(row: &Value) -> u64 {
    row.get("activeAt")
        .or_else(|| row.get("mtime"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0) as u64
}

fn summarize_fleet(
    parsed: &Value,
    awaiting: &HashSet<String>,
    include_chats: bool,
) -> FleetOverview {
    let mut total = 0;
    let mut running_count = 0usize;
    let mut chats = Vec::new();

    for (path, row) in coding_chats(parsed) {
        let is_running = is_running(row);
        let is_awaiting = awaiting.contains(path);
        if is_running {
            running_count += 1;
        }
        total += 1;
        if !include_chats {
            continue;
        }
        let (title, project) = title_and_project(row);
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
        let snippet = row
            .get("snippet")
            .and_then(|v| v.as_str().or_else(|| v.get("text").and_then(Value::as_str)))
            .unwrap_or_default()
            .to_string();

        chats.push(json!({
            "path": path,
            "title": title,
            "project": project,
            "cwd": row.get("cwd").and_then(Value::as_str).unwrap_or_default(),
            "running": is_running,
            "awaiting": is_awaiting,
            "owner": owner,
            "model": model,
            "activeAt": active_at(row),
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

    let known = current_director_session(&state);
    let created = known.is_none();
    let session_path = known.unwrap_or_else(|| begin_director(&state));
    if prewarm {
        super::prompt::warm_up(&state, &session_path);
        // A daemon that has just started reads every chat from its first line.
        let state = Arc::clone(&state);
        crate::task::spawn(async move { write_board(&state, None).await });
    }
    session_reply(&state, &session_path, created).await
}

/// `POST /api/director/reset`: start a fresh persistent Director conversation
/// (leaving the old `.jsonl` safely archived under `.pulse-director/`).
pub(super) async fn reset_session(State(state): State<Arc<AppState>>) -> Response {
    if let Some(prev) = current_director_session(&state)
        && state.children.has_child(&prev)
    {
        state.children.close(&prev).await;
    }
    let session_path = begin_director(&state);
    // Somebody who asks for a new one is about to write in it.
    super::prompt::warm_up(&state, &session_path);
    session_reply(&state, &session_path, true).await
}

fn begin_director(state: &AppState) -> String {
    let session_path = state.children.name_director();
    record_recent_director(&session_path);
    session_path
}

async fn session_reply(state: &Arc<AppState>, session_path: &str, created: bool) -> Response {
    let (running, model) = director_meta(state, Some(session_path));
    let fleet = load_fleet(state, false).await;
    ok(json!({
        "ok": true,
        "sessionPath": session_path,
        "created": created,
        "running": running,
        "model": model,
        "fleet": {
            "total": fleet.total,
            "running": fleet.running,
            "awaiting": fleet.awaiting,
        },
    }))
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
        let runs = jsonl::job_runs_dir(&root);
        std::fs::create_dir_all(&runs).unwrap();
        std::fs::write(runs.join("run.jsonl"), header).unwrap();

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
