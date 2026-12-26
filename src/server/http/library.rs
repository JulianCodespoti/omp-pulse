//! Two ways into one notebook: authenticated Control clients manage it; linked
//! omp owners can consult and revise only their own project's live knowledge.

mod evidence;

use super::{
    AppState, auth::AuthContext, bootstrap::broadcast_invalidate, err, err_status, off_runtime, ok,
    session_under_root,
};
use crate::server::library::{self, Action, Actor, Author, Edit, Mode, ModeChange, Source};
use crate::sessions::jsonl;
use crate::telemetry::now_ms;
use crate::types::Config;
use axum::{
    Extension, Json,
    extract::{Query, State},
    http::StatusCode,
    response::Response,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Deserialize)]
pub(super) struct View {
    id: Option<u64>,
}

pub(super) async fn get(
    State(state): State<Arc<AppState>>,
    Extension(auth): Extension<AuthContext>,
    Query(view): Query<View>,
) -> Response {
    if auth.is_director() {
        return err_status(
            StatusCode::FORBIDDEN,
            "Use the knowledge tools, not the management page.",
        );
    }
    let dir = state.cfg.state_dir.clone();
    reply(
        off_runtime(move || {
            let mut result = library::load(&dir)?.view(view.id, now_ms())?;
            if view.id.is_none() {
                result["setting"] = json!(library::mode(&dir)?);
                result["usage"] = json!(library::usage(&dir)?);
            }
            Ok(result)
        })
        .await,
    )
}

pub(super) async fn change(
    State(state): State<Arc<AppState>>,
    Extension(auth): Extension<AuthContext>,
    Json(mut body): Json<Value>,
) -> Response {
    if auth.is_director() {
        return err_status(
            StatusCode::FORBIDDEN,
            "Only you can change Knowledge settings and history.",
        );
    }
    let dir = state.cfg.state_dir.clone();
    let result = off_runtime(move || {
        let action = body["action"].take();
        if let Some(map) = body.as_object_mut() {
            map.remove("action");
        } else {
            return Err("Choose a knowledge action.".into());
        }
        if action == "mode" {
            let change: ModeChange = serde_json::from_value(body)
                .map_err(|_| "Choose a knowledge setting and revision.")?;
            return Ok(json!({"setting":library::set_mode(&dir, change)?}));
        }
        let action: Action =
            serde_json::from_value(action).map_err(|_| "Unknown knowledge action.")?;
        let edit: Edit = serde_json::from_value(body).map_err(|_| "Check the page fields.")?;
        library::write(&dir, |book| {
            book.apply(&Actor::person(), action, edit, now_ms())
        })
    })
    .await;
    if matches!(result, Some(Ok(_))) {
        broadcast_invalidate(&state.hub, &["director"]);
    }
    reply(result)
}

fn reply(result: Option<Result<Value, String>>) -> Response {
    match result {
        Some(Ok(mut value)) => {
            value["ok"] = json!(true);
            ok(value)
        }
        Some(Err(message)) => err(&message),
        None => err_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "The knowledge request failed.",
        ),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    session: String,
    pid: i32,
    /// A pointer to the current turn, not text supplied by a model.
    entry_id: Option<String>,
    input: Input,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    action: String,
    query: Option<String>,
    project: Option<String>,
    shared: Option<bool>,
    evidence: Option<String>,
    #[serde(flatten)]
    edit: Edit,
}

/// This handler is only reachable through the authenticated *desktop* link.
/// Session + pid bind scope to the live owner (not a model's choice of cwd).
/// Same-user code running outside the tool is not sandboxed by this protocol.
pub(crate) async fn agent_request(state: Arc<AppState>, body: Value) -> Response {
    let Ok(request) = serde_json::from_value::<Request>(body) else {
        return err("Invalid knowledge request.");
    };
    let changing = matches!(request.input.action.as_str(), "save" | "retire");
    let worker = Arc::clone(&state);
    let result = off_runtime(move || {
        let actor = owner(&worker, &request)?;
        run(&worker.cfg, actor, request.input)
    })
    .await;
    if changing && matches!(result, Some(Ok(_))) {
        broadcast_invalidate(&state.hub, &["director"]);
    }
    reply(result)
}

fn owner(state: &AppState, request: &Request) -> Result<Actor, String> {
    let invalid = "Knowledge requires a saved chat linked to this Pulse daemon.";
    let path = session_under_root(&state.cfg, &request.session)
        .filter(|p| p.is_file() && !jsonl::is_job_run(p))
        .ok_or(invalid)?;
    let session = path.to_str().ok_or(invalid)?;
    let child = state.children.pid_for(session) == Some(request.pid);
    if request.pid <= 0 || (!child && crate::omp::desktop::live_pid(session) != Some(request.pid)) {
        return Err(invalid.into());
    }
    let (author, project) = if jsonl::is_director_session(&path) {
        if !child {
            return Err(invalid.into());
        }
        (Author::Director, None)
    } else {
        let cwd = jsonl::parse_header(&path)
            .cwd
            .filter(|s| !s.trim().is_empty())
            .ok_or(invalid)?;
        (Author::Agent, Some(library::project_key(cwd)))
    };
    Ok(Actor {
        author,
        project,
        source: Some(Source {
            session: session.to_owned(),
            entry_id: request.entry_id.clone().filter(|v| v.len() <= 128),
            ..Source::default()
        }),
    })
}

fn run(cfg: &Config, mut actor: Actor, input: Input) -> Result<Value, String> {
    let dir = &cfg.state_dir;
    let setting = library::mode(dir)?;
    let mode = setting.mode;
    let operation = input.action.as_str();
    if mode == Mode::Off || (mode == Mode::Capture && operation != "save") {
        return Err("This knowledge operation is switched off in Pulse.".into());
    }
    let now = now_ms();
    let query = input.query.as_deref().unwrap_or_default().trim();
    if query.len() > 256 {
        return Err("Keep the query under 256 bytes.".into());
    }
    if actor.author == Author::Agent && (input.project.is_some() || input.shared == Some(true)) {
        return Err("This chat can write only in its own project.".into());
    }
    if actor.author == Author::Director {
        actor.project = input
            .project
            .filter(|s| !s.is_empty())
            .map(library::project_key);
    }
    let result = match operation {
        "search" => library::load(dir)?.search(&actor, query, now),
        "history" => evidence::search(cfg, &actor, query)?,
        "read" | "source" => {
            let mut page =
                library::load(dir)?.open(&actor, input.edit.id.ok_or("Which page?")?, now)?;
            let source = serde_json::from_value::<Source>(page["source"].take())
                .ok()
                .filter(|s| s.offset.is_some());
            // A reference that once pointed at a real message must still match.
            // Do not return raw file paths and digests in every ordinary read.
            let checked = source
                .as_ref()
                .map(|s| evidence::open(cfg, &actor, s))
                .transpose()?;
            if operation == "read" {
                page["source"] = json!(checked.is_some());
                page
            } else {
                checked
                    .ok_or("No readable message linked here. Search earlier chats for evidence.")?
            }
        }
        "evidence" => {
            let receipt = evidence::parse(
                input
                    .evidence
                    .as_deref()
                    .ok_or("Supply a history reference.")?,
            )?;
            evidence::open(cfg, &actor, &receipt)?
        }
        "save" | "retire" => {
            let action = if operation == "save" {
                Action::Save
            } else {
                Action::Retire
            };
            if mode == Mode::Capture && (input.edit.id.is_some() || input.evidence.is_some()) {
                return Err("Capture only accepts new pages.".into());
            }
            if actor.author == Author::Director {
                if actor.project.is_some() == (input.shared == Some(true)) {
                    return Err(
                        "Choose an existing project, or shared=true for a computer-wide lesson."
                            .into(),
                    );
                }
                if let Some(project) = &actor.project
                    && !jsonl::list_sessions(&cfg.sessions_root)
                        .iter()
                        .any(|s| library::same_project(&s.cwd, project))
                {
                    return Err("Choose the exact project folder from an existing chat.".into());
                }
            }
            if let Some(raw) = input.evidence {
                let source = evidence::parse(&raw)?;
                let checked = evidence::open(cfg, &actor, &source)?;
                if actor.project.is_some()
                    && checked["project"].as_str() != actor.project.as_deref()
                {
                    return Err("Cite evidence from the same project.".into());
                }
                actor.source = Some(Source {
                    entry_id: checked["entryId"].as_str().map(str::to_owned),
                    ..source
                });
            } else if actor.author == Author::Agent
                && action == Action::Save
                && mode == Mode::Use
                && let Some(source) = evidence::origin(cfg, &actor)
            {
                actor.source = Some(source);
            }
            return library::write(dir, |book| {
                if library::mode(dir)? != setting {
                    return Err("Knowledge settings changed. Try again.".into());
                }
                book.apply(&actor, action, input.edit, now)
            });
        }
        _ => return Err("Unknown knowledge operation.".into()),
    };
    // Exactly the bytes the tool returns, not a character-based token claim.
    let bytes = serde_json::to_vec(&result)
        .map_err(|_| "Cannot encode the result.")?
        .len();
    library::record_read(dir, &setting, operation, bytes)?;
    Ok(result)
}
