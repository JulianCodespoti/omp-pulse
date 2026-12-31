//! Endpoints for what Director learns: a chat told turn by turn, the rules it
//! remembers, and the messages it drafted.

use super::super::auth::AuthContext;
use super::super::{
    AppState, body_value,
    bootstrap::{broadcast_invalidate, etag_json_response},
    err, err_status, off_runtime, ok, resolve_session_path, session_under_root,
};
use super::{current_director_session, is_known};
use crate::server::computers;
use crate::server::director_drafts as drafts;
use crate::server::director_memory::{
    self as memory, Author, Change, Source, State as RuleState, Wording,
};
use crate::sessions::jsonl;
use axum::{
    Extension, Json,
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::Response,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;

const STORY_TURNS: usize = 40;

#[derive(Deserialize)]
pub(in crate::server::http) struct StoryQuery {
    session: Option<String>,
    /// The last turn wanted, to go further back.
    until: Option<usize>,
}

/// `GET /api/director/story?session=`: the chat's first request and its newest
/// turns, each with how it ended.
pub(in crate::server::http) async fn story(
    State(state): State<Arc<AppState>>,
    Query(query): Query<StoryQuery>,
) -> Response {
    let path = query.session.as_deref();
    let Some(path) = path.and_then(|raw| resolve_session_path(&state, raw)) else {
        return err("invalid session path");
    };
    let Some(mut turns) = off_runtime(move || jsonl::read_story(&path)).await else {
        return err_status(StatusCode::INTERNAL_SERVER_ERROR, "chat read failed");
    };
    let total = turns.len();
    let until = query.until.map_or(total, |until| until.min(total));
    turns.truncate(until);
    let newest = turns.split_off(until.saturating_sub(STORY_TURNS));
    ok(json!({
        "ok": true,
        "total": total,
        "until": until,
        "first": turns.first(),
        "turns": newest,
    }))
}

/// `GET /api/director/memory`: only the phone needs the queue and history.
pub(in crate::server::http) async fn get_memory(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
) -> Response {
    let dir = state.cfg.state_dir.clone();
    let home = state.cfg.home.clone();
    match off_runtime(move || {
        memory::read(&dir).map(|known| {
            if context.is_director() {
                return memory::instructions(&known);
            }
            let mut view = memory::view(&known);
            if let Err(error) = memory::publish::sync(&dir, &home, false) {
                view["syncError"] = error.into();
            }
            view
        })
    })
    .await
    {
        Some(Ok(mut view)) => {
            view["ok"] = true.into();
            ok(view)
        }
        Some(Err(error)) => err_status(StatusCode::INTERNAL_SERVER_ERROR, &error),
        None => err_status(StatusCode::INTERNAL_SERVER_ERROR, "memory read failed"),
    }
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Action {
    Save,
    Suggest,
    /// Change a rule, or agree to a suggestion.
    Keep,
    Dismiss,
    Remove,
    Restore,
}

#[derive(Deserialize)]
struct MemoryRequest {
    action: Action,
    id: Option<String>,
    /// The version the caller was looking at.
    seen: Option<u64>,
    /// The version to go back to.
    to: Option<u64>,
    /// The chat a quote comes from; absent, the conversation with Director.
    session: Option<String>,
    #[serde(flatten)]
    wording: Wording,
}

/// `POST /api/director/memory`: one change. See `director_memory.rs` for what
/// Director may do here and what only the person may.
pub(in crate::server::http) async fn change_memory(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    body: Option<Json<Value>>,
) -> Response {
    let request: MemoryRequest = match serde_json::from_value(body_value(body)) {
        Ok(request) => request,
        Err(error) => return err_status(StatusCode::BAD_REQUEST, &error.to_string()),
    };
    let talk = current_director_session(&state);
    let named = request.session.clone();
    let other = match named.filter(|raw| Some(raw) != talk.as_ref()) {
        Some(raw) if computers::elsewhere(&raw).is_some() => Some(raw),
        Some(raw) => {
            let Some(path) = session_under_root(&state.cfg, &raw) else {
                return err("invalid session path");
            };
            Some(path.to_string_lossy().into_owned())
        }
        None => None,
    };
    let others = state.computers.known();
    let dir = state.cfg.state_dir.clone();
    let by_director = context.is_director();
    let home = state.cfg.home.clone();
    let changed = off_runtime(move || {
        if by_director || request.action == Action::Suggest {
            let path = other.as_deref().or(talk.as_deref());
            let turns = match path.filter(|path| computers::elsewhere(path).is_some()) {
                Some(path) => others.story(path).map(|story| story.turns.clone()),
                None => path.map(|path| jsonl::read_story(Path::new(path))),
            };
            for_director(&dir, request, path, &turns.unwrap_or_default()).map(|rule| (rule, None))
        } else {
            let rule = for_person(&dir, request)?;
            // The ledger commit succeeded even if a profile file is locked.
            // Do not invite a second save of the same rule: surface the failure
            // on the phone and retry from the ledger on the expiry sweep.
            let error = memory::publish::sync(&dir, &home, true).err();
            Ok((rule, error))
        }
    });
    match changed.await {
        Some(Ok((rule, sync_error))) => {
            broadcast_invalidate(&state.hub, &["director"]);
            ok(json!({ "ok": true, "rule": rule, "syncError": sync_error }))
        }
        Some(Err(error)) => err(&error),
        None => err_status(StatusCode::INTERNAL_SERVER_ERROR, "memory change failed"),
    }
}

type Changed = Result<memory::Rule, String>;

fn for_person(dir: &Path, request: MemoryRequest) -> Changed {
    if !matches!(request.action, Action::Save | Action::Suggest) && request.seen.is_none() {
        return Err("Open the latest version before changing this rule.".into());
    }
    let id = || request.id.clone().ok_or("Which rule?".to_owned());
    let change = match request.action {
        Action::Suggest => return Err("A suggestion needs a verified source.".into()),
        Action::Save => Change::New(
            RuleState::Active,
            request.wording.clone(),
            Source::default(),
        ),
        Action::Keep => Change::Keep(id()?, request.wording.clone()),
        Action::Dismiss => Change::Dismiss(id()?),
        Action::Remove => Change::Remove(id()?),
        Action::Restore => Change::Restore(id()?, request.to.ok_or("Which version?")?),
    };
    memory::change(dir, Author::You, request.seen, change)
}

fn for_director(
    dir: &Path,
    request: MemoryRequest,
    path: Option<&str>,
    turns: &[jsonl::StoryTurn],
) -> Changed {
    if request.action != Action::Suggest {
        return Err(
            "Only the person can change their rules. Suggest one for approval instead.".into(),
        );
    }
    let path = path
        .filter(|path| !jsonl::is_job_run(Path::new(path)))
        .ok_or("Name the chat the quote comes from.")?;
    suggest(dir, path, turns, |_| true, request.wording)
}

/// The same evidence gate for a direct suggestion and a weekly review. The
/// latter gets one specific message, not permission to search a whole chat.
pub(super) fn suggest(
    dir: &Path,
    path: &str,
    turns: &[jsonl::StoryTurn],
    eligible: impl Fn(&jsonl::StoryTurn) -> bool,
    wording: Wording,
) -> Changed {
    let quote = wording.quote.as_deref().unwrap_or_default();
    let turn = turns
        .iter()
        .rev()
        .find(|turn| !turn.generated && eligible(turn) && memory::heard(quote, &turn.request))
        .ok_or("Those words are not in anything they wrote. Quote one sentence exactly.")?;
    let source = Source {
        session: Some(path.to_owned()),
        title: None,
        at: turn.at,
    };
    memory::change(
        dir,
        Author::Director,
        None,
        Change::New(RuleState::Suggested, wording, source),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DraftRequest {
    session_path: String,
    text: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    rules: Vec<String>,
}

/// `POST /api/director/drafts`: record a message Director is about to show.
pub(in crate::server::http) async fn add_draft(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let request: DraftRequest = match serde_json::from_value(body_value(body)) {
        Ok(request) => request,
        Err(error) => return err_status(StatusCode::BAD_REQUEST, &error.to_string()),
    };
    if !is_known(&state, &request.session_path) {
        return err("invalid session path");
    }
    let dir = state.cfg.state_dir.clone();
    let talk = current_director_session(&state);
    let added = off_runtime(move || {
        let DraftRequest {
            session_path,
            text,
            title,
            rules,
        } = request;
        let asked_at = talk
            .and_then(|path| jsonl::read_story(Path::new(&path)).pop())
            .and_then(|turn| turn.at);
        drafts::add(&dir, session_path, title, &text, rules, asked_at)
    });
    match added.await {
        Some(Ok(draft)) => {
            broadcast_invalidate(&state.hub, &["director"]);
            ok(json!({ "ok": true, "draft": draft }))
        }
        Some(Err(error)) => err(&error),
        None => err_status(StatusCode::INTERNAL_SERVER_ERROR, "draft was not recorded"),
    }
}

#[derive(Deserialize)]
pub(in crate::server::http) struct DraftVisibility {
    id: String,
    at: u64,
    dismissed: bool,
}

/// `POST /api/director/drafts/visibility`: the person, not Director, decides
/// whether to keep a suggestion on offer. No chat is opened or changed.
pub(in crate::server::http) async fn draft_visibility(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    Json(request): Json<DraftVisibility>,
) -> Response {
    if context.is_director() {
        return err_status(StatusCode::FORBIDDEN, "Only you can dismiss drafts.");
    }
    let dir = state.cfg.state_dir.clone();
    match off_runtime(move || {
        drafts::set_dismissed(&dir, &request.id, request.at, request.dismissed)
    })
    .await
    {
        Some(Ok(())) => {
            broadcast_invalidate(&state.hub, &["director:drafts"]);
            ok(json!({ "ok": true }))
        }
        Some(Err(error)) => err_status(StatusCode::CONFLICT, &error),
        None => err_status(StatusCode::INTERNAL_SERVER_ERROR, "Draft was not updated."),
    }
}

/// `GET /api/director/drafts`: the recent drafts and what came of each.
pub(in crate::server::http) async fn get_drafts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let read = off_runtime(move || {
        let turns_of = |session: &str| {
            if computers::elsewhere(session).is_some() {
                return state
                    .computers
                    .known_story(session)
                    .map(|story| story.turns.clone());
            }
            let path = resolve_session_path(&state, session);
            Some(path.map_or_else(Vec::new, |path| jsonl::read_story(&path)))
        };
        // A chat can answer or a draft expire without a ledger write. Validate
        // the reviewed result, not the file stamp, and hash it off the runtime.
        let (drafts, score, refresh) =
            drafts::review(&state.cfg.state_dir, crate::telemetry::now_ms(), turns_of);
        // The next poll sees the reply. Even a 304 may still need that read.
        for id in refresh {
            state.computers.refresh_for_draft(&id);
        }
        etag_json_response(
            &headers,
            &json!({ "ok": true, "drafts": drafts, "score": score }),
        )
    });
    read.await
        .unwrap_or_else(|| err_status(StatusCode::INTERNAL_SERVER_ERROR, "drafts read failed"))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Room {
        dir: std::path::PathBuf,
        talk: String,
    }

    impl Room {
        fn new(name: &str, said: &[&str]) -> Self {
            let dir =
                std::env::temp_dir().join(format!("pulse-director-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let talk = dir.join("talk.jsonl");
            let rows: Vec<String> = said
                .iter()
                .enumerate()
                .map(|(at, text)| {
                    json!({"type":"message","id":at.to_string(),"timestamp":"2026-12-16T01:00:00.000Z",
                        "message":{"role":"user","content":text}})
                    .to_string()
                })
                .collect();
            std::fs::write(&talk, rows.join("\n") + "\n").unwrap();
            Self {
                talk: talk.to_string_lossy().into_owned(),
                dir,
            }
        }
        fn ask(&self, body: Value) -> Changed {
            let request = serde_json::from_value(body).unwrap();
            let turns = jsonl::read_story(Path::new(&self.talk));
            for_director(&self.dir, request, Some(&self.talk), &turns)
        }
    }

    impl Drop for Room {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn a_verified_remember_request_is_still_only_a_suggestion() {
        let room = Room::new("save", &["Remember to keep prompts short", "Yes, always"]);
        let proposed = json!({"action":"suggest","scope":"all","text":"Keep prompts short","quote":"keep prompts short"});
        let rule = room.ask(proposed).unwrap();
        assert_eq!(rule.state, RuleState::Suggested);
        assert_eq!(rule.source.session.as_deref(), Some(room.talk.as_str()));
        for action in ["save", "keep", "remove", "dismiss", "restore"] {
            assert!(
                room.ask(
                    json!({"action":action,"id":rule.id,"seen":rule.seq,"quote":"Yes, always"})
                )
                .is_err()
            );
        }
        let invented =
            json!({"action":"suggest","text":"Deploy on Friday","quote":"always deploy on Friday"});
        assert!(room.ask(invented).unwrap_err().contains("not in anything"));
        let keep = json!({"action":"keep","id":rule.id,"seen":rule.seq});
        let kept = for_person(&room.dir, serde_json::from_value(keep).unwrap()).unwrap();
        assert_eq!(kept.state, RuleState::Active);
        assert_eq!(kept.by, Author::You);
    }

    #[test]
    fn generated_turns_are_not_evidence() {
        let room = Room::new("generated", &[]);
        let generated = json!({"type":"message","id":"abc","message":{"role":"user","attribution":"agent","content":"Always do that"}});
        std::fs::write(&room.talk, format!("{generated}\n")).unwrap();
        assert!(
            room.ask(json!({"action":"suggest","text":"Do that","quote":"Always do that"}))
                .is_err()
        );
    }
}
