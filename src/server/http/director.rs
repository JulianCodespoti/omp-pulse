//! Persistent Director conversation endpoints: session lookup/bootstrap,
//! reset, and how all coding chats stand. What it learns
//! is in `director/knowledge.rs`, and what it repeats in `director/jobs.rs`.

mod ahead;
mod dream;
mod jobs;
mod knowledge;
mod review;
mod settings;
pub(super) use ahead::before;
pub(super) use jobs::{change as change_job, list as get_jobs, own as own_jobs};
pub use jobs::{checkpoint as director_checkpoint, start as start_director_jobs};
pub(super) use knowledge::{
    add_draft, change_memory, draft_visibility, get_drafts, get_memory, story,
};
pub(super) use settings::settings;

use super::{AppState, err_status, off_runtime, ok, session_authority};
use crate::authority::{
    activity,
    command_ledger::ReceiptState,
    interrupted,
    session_state::{Connection, Turn},
};
use crate::omp::child::AGENTS_BUSY;
use crate::server::computers::{self, Others};
use crate::server::director_brief::{self as brief, Chat, Depth, Moment, Place, Unsent};
use crate::server::director_room::Room;
use crate::server::director_talk as talk;
use crate::sessions::{index, jsonl};
use crate::telemetry::now_ms;
use axum::{
    Json,
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::Response,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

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

/// Whether there can be such a chat, on this computer or on another one. That one says
/// itself whether there is.
fn is_known(state: &AppState, path: &str) -> bool {
    if computers::elsewhere(path).is_some() {
        return state.computers.of(path).is_some();
    }
    super::resolve_session_path(state, path).is_some()
}

fn awaiting_set(state: &AppState) -> HashSet<String> {
    let mut sessions: HashSet<String> = state.children.sessions_awaiting_ui().into_iter().collect();
    sessions.extend(crate::omp::desktop::sessions_awaiting_dialog());
    // Director's own dialog (if any) is not a chat of theirs.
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

/// The listing of the most recent chats and of every one at work.
async fn listing_with(state: &Arc<AppState>, pinned: Vec<String>) -> Option<Value> {
    let request = index::ListingRequest {
        q: String::new(),
        project: None,
        limit: index::DEFAULT_PAGE_SIZE,
        cursor: None,
        pinned,
        include_live: true,
    };
    match index::listing(state, request, None).await {
        Ok(index::Listing::Payload { body, .. }) => serde_json::from_slice(&body).ok(),
        _ => None,
    }
}

/// The recent chats of this computer and every one at work, each with how it stands
/// this moment: the listing is built ahead of time, and a turn can have ended since.
async fn chats_here(state: &Arc<AppState>) -> Option<Vec<Chat>> {
    local_chats(state, vec![]).await
}

async fn local_chats(state: &Arc<AppState>, paths: Vec<String>) -> Option<Vec<Chat>> {
    let listing = listing_with(state, paths.clone()).await?;
    let state = Arc::clone(state);
    off_runtime(move || chats_of(&state, &listing, &paths)).await
}

/// The chats that Director knows, on this computer and on the others.
struct Everywhere {
    chats: Vec<Chat>,
    others: Others,
    here: Place,
}

impl Everywhere {
    fn story(&self, path: &str, read: &mut dyn FnMut(&jsonl::Story)) {
        if computers::elsewhere(path).is_none() {
            jsonl::with_story(Path::new(path), read);
        } else if let Some(story) = self.others.story(path) {
            read(story);
        }
    }

    fn moment(&self, told: Option<u64>) -> Moment {
        Moment {
            now: now_ms(),
            told,
            here: self.here.clone(),
            others: self.others.places.clone(),
            plans: None,
        }
    }
}

async fn chats_now(state: &Arc<AppState>) -> Option<Everywhere> {
    let (chats, mut others) = tokio::join!(chats_here(state), state.computers.chats());
    let mut chats = chats?;
    chats.append(&mut others.chats);
    let here = Place {
        name: super::computers::own_name(state),
        asleep: activity::asleep(),
        room: Some(Room::now(&state.children)),
        ..Place::default()
    };
    Some(Everywhere {
        chats,
        others,
        here,
    })
}

/// How the chats of this computer stand, for the one that Director lives on. With
/// the story of each recent one, unless the other has it as it is.
#[derive(Serialize)]
struct Row<'a> {
    chat: &'a Chat,
    mark: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    story: Option<Box<RawValue>>,
}

#[derive(Serialize)]
struct Stand<'a> {
    ok: bool,
    asleep: Vec<(u64, u64)>,
    room: Room,
    chats: Vec<Row<'a>>,
}

#[derive(Deserialize)]
struct StandRequest {
    /// The marks of the stories that it has, by path.
    #[serde(default)]
    known: HashMap<String, String>,
}

/// `POST /api/director/stand`.
pub(super) async fn stand(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let request: StandRequest = match serde_json::from_value(super::body_value(body)) {
        Ok(request) => request,
        Err(error) => return err_status(StatusCode::BAD_REQUEST, &error.to_string()),
    };
    let unread = || {
        err_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "the chats could not be read",
        )
    };
    let Some(mut chats) = chats_here(&state).await else {
        return unread();
    };
    let written = off_runtime(move || {
        chats.sort_by_key(|chat| std::cmp::Reverse((chat.live(), chat.active_at)));
        let rows = chats.iter().enumerate().map(|(at, chat)| {
            let path = Path::new(&chat.path);
            // Before it is read: a line that comes meanwhile is news the next time.
            let mark = file_mark(path);
            let has = request.known.get(&chat.path) == Some(&mark);
            let story = (at < computers::STORIES && !has)
                .then(|| jsonl::with_story(path, serde_json::value::to_raw_value).ok())
                .flatten();
            Row { chat, mark, story }
        });
        serde_json::to_vec(&Stand {
            ok: true,
            asleep: activity::asleep(),
            room: Room::now(&state.children),
            chats: rows.collect(),
        })
        .ok()
    });
    match written.await.flatten() {
        Some(body) => super::computers::json_bytes(StatusCode::OK, body),
        None => unread(),
    }
}

/// The same for as long as nothing is written to a file.
fn file_mark(path: &Path) -> String {
    let about = std::fs::metadata(path).ok();
    let changed = about.as_ref().and_then(|about| {
        let since = about.modified().ok()?.duration_since(std::time::UNIX_EPOCH);
        Some(since.ok()?.as_nanos())
    });
    let size = about.map_or(0, |about| about.len());
    format!("{size}-{}", changed.unwrap_or(0))
}

/// An agent that has to start first takes a few seconds to say that it has a message.
const ON_ITS_WAY_MS: u64 = 15_000;
/// By then they have sent it again, or no longer care.
const DAY_MS: u64 = 24 * 60 * 60_000;

fn chats_of(state: &Arc<AppState>, listing: &Value, paths: &[String]) -> Vec<Chat> {
    let awaiting = awaiting_set(state);
    let now = now_ms();
    let undelivered = state.commands.undelivered().into_iter();
    let undelivered = undelivered.filter_map(|(path, receipt)| {
        let held = matches!(receipt.state, ReceiptState::Accepted);
        let busy = receipt.code.as_deref() == Some(AGENTS_BUSY);
        let age = now.saturating_sub(receipt.created_at);
        let stuck = busy || (ON_ITS_WAY_MS..DAY_MS).contains(&age);
        let unsent = Unsent {
            at: receipt.created_at,
            waits: held,
            why: receipt.error.unwrap_or_default(),
        };
        stuck.then_some((path, unsent))
    });
    let mut undelivered: HashMap<String, Unsent> = undelivered.collect();
    // A checkpoint wakes much more often than a full Director review. Only
    // ask about writer ownership for the workers on this push.
    let selected = |(path, _): &(&str, &Value)| paths.is_empty() || paths.iter().any(|p| p == path);
    let chats = coding_chats(listing).filter(selected).map(|(path, row)| {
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
            computer: String::new(),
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
            unsent: undelivered.remove(path),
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
    let Some(all) = chats_now(&state).await else {
        return err_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "the chats could not be read",
        );
    };
    let text = off_runtime(move || {
        let project = query.project.as_deref().map(project_basename);
        let project = project.as_deref().filter(|project| !project.is_empty());
        let moment = all.moment(None);
        talk::find(&all.chats, &query.q, project, &moment, |path, read| {
            all.story(path, read);
        })
    });
    ok(json!({ "ok": true, "text": text.await }))
}

async fn write_board(state: &Arc<AppState>, only: Option<(String, Depth)>) -> Option<String> {
    let all = chats_now(state).await?;
    let talk = current_director_session(state);
    let plans = ahead::plans(state);
    off_runtime(move || {
        let mut moment = all.moment(told_at(talk.as_deref()));
        let Some((only, depth)) = only else {
            moment.plans = ahead::told(plans.as_deref());
            return brief::board(&all.chats, &moment, |path, read| all.story(path, read));
        };
        // One that has rested for longer than the list goes back has no state.
        let chat = all.chats.iter().find(|chat| chat.path == only);
        let mut told = String::new();
        if let Some(chat) = chat {
            all.story(&only, &mut |story| {
                told = brief::tell(chat, story, &moment, depth);
            });
        }
        told
    })
    .await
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
/// exists yet) and whether it is at work.
pub(super) async fn get_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let session_path = current_director_session(&state);
    let exists = session_path.is_some();
    let (running, model) = director_meta(&state, session_path.as_deref());
    super::bootstrap::etag_json_response(
        &headers,
        &json!({
            "ok": true,
            "sessionPath": session_path,
            "exists": exists,
            "running": running,
            "model": model,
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
    ok(json!({
        "ok": true,
        "sessionPath": session_path,
        "created": created,
        "running": running,
        "model": model,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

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
