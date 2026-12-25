//! Endpoints for what Director learns: a chat told turn by turn, the rules it
//! remembers, and the messages it drafted.

use super::super::auth::AuthContext;
use super::super::{
    AppState, body_value, bootstrap::broadcast_invalidate, err, err_status, off_runtime, ok,
    resolve_session_path,
};
use super::current_director_session;
use crate::server::director_drafts as drafts;
use crate::server::director_memory::{
    self as memory, Author, Change, Heard, Source, State as RuleState, Wording,
};
use crate::sessions::jsonl::{self, StoryTurn};
use axum::{
    Extension, Json,
    extract::{Query, State},
    http::StatusCode,
    response::Response,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;

/// How far back "just said" reaches in the conversation with Director: the
/// message being answered, and the one a short "yes, do that" refers to.
const JUST_SAID: usize = 2;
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

/// `GET /api/director/memory`: every rule and suggestion, and every change.
pub(in crate::server::http) async fn get_memory(State(state): State<Arc<AppState>>) -> Response {
    let dir = state.cfg.state_dir.clone();
    match off_runtime(move || memory::read(&dir)).await {
        Some(Ok(known)) => {
            let mut view = memory::view(&known);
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
    let other = match request.session.as_deref() {
        Some(raw) if Some(raw) != talk.as_deref() => {
            let Some(path) = resolve_session_path(&state, raw) else {
                return err("invalid session path");
            };
            Some(path)
        }
        _ => None,
    };
    let dir = state.cfg.state_dir.clone();
    let by_director = context.is_director();
    let changed = off_runtime(move || {
        if by_director {
            for_director(&dir, request, talk.as_deref(), other.as_deref())
        } else {
            for_person(&dir, request)
        }
    });
    match changed.await {
        Some(Ok((rule, note))) => {
            broadcast_invalidate(&state.hub, &["director"]);
            ok(json!({ "ok": true, "rule": rule, "note": note }))
        }
        Some(Err(error)) => err(&error),
        None => err_status(StatusCode::INTERNAL_SERVER_ERROR, "memory change failed"),
    }
}

type Changed = Result<(memory::Rule, Option<&'static str>), String>;

fn for_person(dir: &Path, request: MemoryRequest) -> Changed {
    let id = || request.id.clone().ok_or("Which rule?".to_owned());
    let change = match request.action {
        Action::Save | Action::Suggest => Change::New(
            RuleState::Active,
            request.wording.clone(),
            Source::default(),
        ),
        Action::Keep => Change::Keep(id()?, request.wording.clone()),
        Action::Dismiss => Change::Dismiss(id()?),
        Action::Remove => Change::Remove(id()?),
        Action::Restore => Change::Restore(id()?, request.to.ok_or("Which version?")?),
    };
    memory::change(dir, Author::You, request.seen, change).map(|rule| (rule, None))
}

fn for_director(
    dir: &Path,
    request: MemoryRequest,
    talk: Option<&str>,
    other: Option<&Path>,
) -> Changed {
    let quote = request.wording.quote.clone().unwrap_or_default();
    let talked = talk.map(|path| jsonl::read_story(Path::new(path)));
    let talked = talked.unwrap_or_default();
    let recent = &talked[talked.len().saturating_sub(JUST_SAID)..];
    let id = || {
        request
            .id
            .clone()
            .ok_or("Which rule? Pass its id.".to_owned())
    };

    if matches!(request.action, Action::Save | Action::Suggest) {
        // The words may be older, or in the chat the lesson is about.
        let elsewhere = other.map(jsonl::read_story).unwrap_or_default();
        let from_talk = find(&quote, &talked);
        let (heard, at) = from_talk.or_else(|| find(&quote, &elsewhere)).ok_or(
            "Those words are not in anything they wrote. Quote their own message exactly, a sentence or less.",
        )?;
        let source = Source {
            session: if from_talk.is_some() {
                talk.map(str::to_owned)
            } else {
                other.map(|path| path.to_string_lossy().into_owned())
            },
            title: None,
            at,
        };
        let just_asked = find(&quote, recent).is_some_and(|(heard, _)| heard == Heard::Asked);
        let wanted = request.action == Action::Save;
        let state = if wanted && just_asked {
            RuleState::Active
        } else {
            RuleState::Suggested
        };
        debug_assert!(heard != Heard::No);
        let change = Change::New(state, request.wording, source);
        let rule = memory::change(dir, Author::Director, None, change)?;
        let note = (wanted && state == RuleState::Suggested).then_some(
            "They did not ask for this to be remembered, so it waits as a suggestion for them to accept.",
        );
        return Ok((rule, note));
    }

    // The rest changes what is in force. A quote from last week would let one
    // "yes" agree to everything after it.
    let Some(turn) = recent
        .iter()
        .rev()
        .find(|turn| memory::heard(&quote, &turn.request) != Heard::No)
    else {
        return Err(
            "Only they can change their rules. Pass `quote`: the words in their latest message that ask for this."
                .into(),
        );
    };
    if request.action == Action::Keep && !memory::answers(&turn.request) {
        return Err(
            "They have not agreed to this. Tell them what you would keep or change, and ask."
                .into(),
        );
    }
    // The words asking for the change are not the words behind the rule.
    let wording = Wording {
        quote: None,
        ..request.wording
    };
    let change = match request.action {
        Action::Keep => Change::Keep(id()?, wording),
        Action::Dismiss => Change::Dismiss(id()?),
        Action::Remove => Change::Remove(id()?),
        _ => Change::Restore(id()?, request.to.ok_or("Which version? Pass `to`.")?),
    };
    memory::change(dir, Author::Director, None, change).map(|rule| (rule, None))
}

/// The newest message of theirs with these words in it.
fn find(quote: &str, turns: &[StoryTurn]) -> Option<(Heard, Option<i64>)> {
    turns.iter().rev().find_map(|turn| {
        let heard = memory::heard(quote, &turn.request);
        (heard != Heard::No).then_some((heard, turn.at))
    })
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
    if resolve_session_path(&state, &request.session_path).is_none() {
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

/// `GET /api/director/drafts`: the recent drafts and what came of each.
pub(in crate::server::http) async fn get_drafts(State(state): State<Arc<AppState>>) -> Response {
    let read = off_runtime(move || {
        drafts::review(
            &state.cfg.state_dir,
            crate::telemetry::now_ms(),
            |session| {
                resolve_session_path(&state, session)
                    .map(|path| jsonl::read_story(&path))
                    .unwrap_or_default()
            },
        )
    });
    match read.await {
        Some((drafts, score)) => ok(json!({ "ok": true, "drafts": drafts, "score": score })),
        None => err_status(StatusCode::INTERNAL_SERVER_ERROR, "drafts read failed"),
    }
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
            for_director(&self.dir, request, Some(&self.talk), None)
        }
    }

    impl Drop for Room {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn director_saves_only_what_they_asked_it_to_remember() {
        let room = Room::new(
            "save",
            &["Remember to keep prompts short", "No, that is too long"],
        );
        let (rule, note) = room
            .ask(json!({"action":"save","text":"Keep prompts short","quote":"keep prompts short"}))
            .unwrap();
        assert_eq!((rule.state, note), (RuleState::Active, None));
        assert_eq!(rule.source.session.as_deref(), Some(room.talk.as_str()));

        // A correction is not a request to remember.
        let (rule, note) = room
            .ask(json!({"action":"save","text":"Cut drafts by half","quote":"that is too long"}))
            .unwrap();
        assert_eq!(rule.state, RuleState::Suggested);
        assert!(note.is_some());

        // Words nobody wrote make nothing, not even a suggestion.
        let invented =
            json!({"action":"suggest","text":"Deploy on Friday","quote":"always deploy on Friday"});
        assert!(room.ask(invented).unwrap_err().contains("not in anything"));
    }

    #[test]
    fn an_old_yes_does_not_agree_to_a_new_suggestion() {
        let room = Room::new("yes", &["yes", "Fine", "What is running?"]);
        let suggested = json!({"action":"suggest","text":"Say what is running first","quote":"What is running?"});
        let id = room.ask(suggested).unwrap().0.id;
        let late = room.ask(json!({"action":"keep","id":id,"quote":"yes"}));
        assert!(late.unwrap_err().contains("Only they can change"));
        // What they said last is no yes either.
        let correction = room.ask(json!({"action":"keep","id":id,"quote":"What is running?"}));
        assert!(correction.unwrap_err().contains("not agreed"));
        let agreed = Room::new("agreed", &["What is running?", "Yes, but only when I ask"]);
        let id = agreed
            .ask(json!({"action":"suggest","text":"Say what is running first","quote":"What is running?"}))
            .unwrap()
            .0
            .id;
        let kept = agreed
            .ask(json!({"action":"keep","id":id,"when":"When they ask","quote":"only when I ask"}));
        assert_eq!(kept.unwrap().0.when, "When they ask");
        // A person at the phone needs no quote.
        let request = json!({"action":"keep","id":id});
        let kept = for_person(&room.dir, serde_json::from_value(request).unwrap()).unwrap();
        assert_eq!(kept.0.state, RuleState::Active);
        let removed = room.ask(json!({"action":"remove","id":id,"quote":"what is running"}));
        assert_eq!(removed.unwrap().0.state, RuleState::Removed);
    }
}
