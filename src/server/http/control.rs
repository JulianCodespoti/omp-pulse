//! Session control endpoints: shell, slash commands, compaction, deletion, abort and creation.

use super::*;
use crate::{
    authority::session_state::SourceIdentity,
    omp::child::{ChildManager, StartWith},
    sessions::index,
    types::ChildEvent,
};
use axum::{Json, extract::State, http::StatusCode, response::Response};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::Path as FsPath,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tokio::sync::broadcast;

pub(super) async fn bash(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(raw) = session_path_from_body(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "sessionPath required");
    };
    let Some(path) = resolve_session_path(&state, raw) else {
        return err("invalid session path");
    };
    let command = body.get("command").and_then(|v| v.as_str()).unwrap_or("");
    if command.is_empty() {
        return err_status(StatusCode::BAD_REQUEST, "command required");
    }
    let Ok(session) = session_str(&path) else {
        return err("invalid session path");
    };
    let chat = Chat::act(&state.children, &session).await;
    let session = chat.file().to_string();
    let exclude_from_context =
        body.get("excludeFromContext").and_then(Value::as_bool) == Some(true);
    let run_id = body
        .get("runId")
        .and_then(Value::as_str)
        .filter(|id| valid_run_id(id))
        .map(str::to_owned);
    match write_path(&state, &session).await {
        WritePath::Refused(reason) => return refusal_body(&reason),
        WritePath::Desktop(pid) => {
            let owners = crate::omp::desktop::owners(&session);
            if owners.iter().any(|o| o.pid == pid && o.has("bash")) {
                state.children.lead_to_desktop(&chat);
                let params = json!({
                    "command": command,
                    "excludeFromContext": exclude_from_context,
                    "runId": run_id,
                });
                let tx = state.children.event_sender();
                let bash_session = session.clone();
                let bash_cmd = command.to_string();
                let bash_id = run_id.unwrap_or_default();
                let run = crate::task::spawn(async move {
                    let reply =
                        crate::omp::desktop::call(&bash_session, pid, "execute_bash", params).await;
                    if let Ok(ref resp) = reply
                        && resp.get("ok").and_then(Value::as_bool) == Some(true)
                    {
                        let result = resp.get("result").cloned().unwrap_or_else(|| json!({}));
                        let source = crate::omp::desktop::authority_snapshot(&bash_session)
                            .map(|(s, _, _)| s);
                        let _ = tx.send(ChildEvent::BashResult {
                            session: bash_session,
                            id: bash_id,
                            command: bash_cmd,
                            result,
                            source,
                        });
                    }
                    reply
                });
                return match run
                    .await
                    .unwrap_or_else(|e| Err(format!("bash task failed: {e}")))
                {
                    Ok(response) => ok(response),
                    Err(e) => err(&e),
                };
            }
            return ok(json!({
                "ok": false,
                "error": "this conversation is open in omp on the desktop, which runs shell commands only for its agent — ask the agent to run it",
                "code": "session_owned_by_terminal",
            }));
        }
        WritePath::Child => {}
    }
    // A user command has no deadline, so the phone's request may drop long
    // before it ends (WebView backgrounded, network change). Dropping the
    // wait would abandon the RPC, and an abandoned RPC fences the child
    // against the `abort_bash` that Stop sends. Detached, only the command's
    // end or Stop settles it; every client still gets the `bash_result`.
    let children = Arc::clone(&state.children);
    let command = command.to_string();
    let run = crate::task::spawn(async move {
        children
            .bash(&chat, &command, exclude_from_context, run_id.as_deref())
            .await
    });
    match run
        .await
        .unwrap_or_else(|e| Err(format!("bash task failed: {e}")))
    {
        Ok(result) => {
            ok(json!({ "ok": true, "result": serde_json::to_value(result).unwrap_or(json!({})) }))
        }
        Err(e) => {
            if owned_by_terminal(&e) {
                ok(json!({ "ok": false, "error": e, "code": "session_owned_by_terminal" }))
            } else {
                child_error(&e)
            }
        }
    }
}

/// A client run id is echoed into every client's frames and the child's
/// status keys: short, and only characters that need no escaping anywhere.
fn valid_run_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `/name args` -> `name`, lowercased. omp's parser also treats `:` as the
/// name/args separator (`/model:foo` runs `/model`), so the name stops there.
fn slash_command_name(text: &str) -> Option<String> {
    let rest = text.trim_start().strip_prefix('/')?;
    let name: String = rest
        .chars()
        .take_while(|c| !c.is_whitespace() && *c != ':')
        .collect();
    (!name.is_empty()).then(|| name.to_lowercase())
}

const COMPACTION_WAIT: Duration = Duration::from_secs(300);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExplicitCompaction {
    Compact(&'static str),
    Shake,
}

// Standalone /handoff stays on the admission-and-late-output command path.
fn explicit_compaction<'a>(
    name: &str,
    text: &'a str,
) -> Result<Option<(ExplicitCompaction, &'a str)>, &'static str> {
    let args = text
        .find(|c: char| c == ':' || c.is_whitespace())
        .and_then(|index| text.get(index..))
        .unwrap_or_default()
        .trim_start_matches(':')
        .trim();
    let mut parts = args.splitn(2, char::is_whitespace);
    let first = parts.next().unwrap_or_default();
    let focus = parts.next().unwrap_or_default().trim();
    let mode = match name {
        "shake" => {
            let kind = if first.is_empty() { "elide" } else { first };
            return if focus.is_empty()
                && ["elide", "images", "thinking"]
                    .iter()
                    .any(|mode| kind.eq_ignore_ascii_case(mode))
            {
                Ok(Some((ExplicitCompaction::Shake, kind)))
            } else {
                Err("Choose what to remove: elide, images or thinking.")
            };
        }
        "compact" => [
            "remote",
            "snapcompact",
            "handoff",
            "soft",
            "smolscan",
            "spotlight",
        ]
        .into_iter()
        .find(|mode| first.eq_ignore_ascii_case(mode)),
        _ => None,
    };
    if mode == Some("snapcompact") && !focus.is_empty() {
        return Err("Snapcompact doesn’t accept focus instructions.");
    }
    Ok(mode.map(|mode| (ExplicitCompaction::Compact(mode), focus)))
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "status", content = "detail", rename_all = "snake_case")]
enum CompactionCompletion {
    Done,
    Refused(String),
    Failed(String),
    Unconfirmed,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SlashCommandRun {
    pub(super) output: String,
    pub(super) agent_invoked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    compaction: Option<CompactionCompletion>,
}

#[derive(serde::Serialize)]
struct SlashCommandResponse {
    ok: bool,
    #[serde(flatten)]
    run: SlashCommandRun,
}

// Native command_output and manual_compaction events do not include a request
// id. Admit only one explicit maintenance command per child binding at a time.
static SLASH_COMPACTIONS: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

struct CompactionLease(String);

impl CompactionLease {
    fn acquire(session: &str) -> Option<Self> {
        SLASH_COMPACTIONS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(session.to_owned())
            .then(|| Self(session.to_owned()))
    }
}

impl Drop for CompactionLease {
    fn drop(&mut self) {
        SLASH_COMPACTIONS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(&self.0);
    }
}

fn compaction_signal(
    operation: ExplicitCompaction,
    saw_start: &mut bool,
    event: &Value,
) -> Option<CompactionCompletion> {
    use CompactionCompletion::{Done, Failed, Refused};
    match (operation, event.get("type").and_then(Value::as_str)?) {
        (ExplicitCompaction::Compact(mode), "manual_compaction_start") => {
            *saw_start = event.get("mode").and_then(Value::as_str) == Some(mode);
            None
        }
        (ExplicitCompaction::Compact(_), "manual_compaction_end") if *saw_start => {
            let detail = event.get("errorMessage").and_then(Value::as_str);
            if event.get("aborted").and_then(Value::as_bool) == Some(true) {
                Some(Refused("Compaction was cancelled.".to_owned()))
            } else if event.get("skipped").and_then(Value::as_bool) == Some(true) {
                Some(Refused(detail.unwrap_or("Nothing to compact.").to_owned()))
            } else if event.get("result").is_some_and(Value::is_object) {
                Some(Done)
            } else {
                Some(Failed(
                    detail
                        .unwrap_or("Couldn’t compact this conversation.")
                        .to_owned(),
                ))
            }
        }
        (ExplicitCompaction::Compact(_), "command_output") => {
            let text = event.get("text").and_then(Value::as_str)?.trim();
            // The handler can fail before session-maintenance emits a start.
            // A success line has no request id; only the matching lifecycle can acknowledge it.
            text.strip_prefix("Compaction failed: ")
                .map(|detail| Failed(detail.to_owned()))
        }
        (ExplicitCompaction::Shake, "command_output") => {
            let text = event.get("text").and_then(Value::as_str)?.trim();
            if text == "Nothing to shake."
                || text.starts_with("No images found")
                || text.starts_with("No thinking blocks found")
                || text.contains("kept because removing") && !text.starts_with("Dropped ")
            {
                Some(Refused(text.to_owned()))
            } else if text.starts_with("Shook ") || text.starts_with("Dropped ") {
                Some(Done)
            } else {
                None
            }
        }
        _ => None,
    }
}

async fn await_compaction(
    events: &mut broadcast::Receiver<ChildEvent>,
    session: &str,
    binding: &SourceIdentity,
    kind: ExplicitCompaction,
) -> CompactionCompletion {
    let mut saw_start = false;
    while let Ok(event) = events.recv().await {
        match event {
            ChildEvent::Event {
                session: path,
                event,
                source: Some(source),
            } if path == session && source.identity == *binding => {
                if let Some(outcome) = compaction_signal(kind, &mut saw_start, &event) {
                    return outcome;
                }
            }
            ChildEvent::Stopped {
                session: path,
                source: Some(source),
                ..
            } if path == session && source.identity == *binding => {
                break;
            }
            _ => {}
        }
    }
    CompactionCompletion::Unconfirmed
}

async fn child_slash_compaction(
    children: &ChildManager,
    chat: &Chat,
    text: &str,
    kind: ExplicitCompaction,
) -> Result<SlashCommandRun, String> {
    let session = &*children.open(chat).await?;
    let mut events = children.subscribe();
    let binding = children
        .source_snapshot(session)
        .ok_or("agent process not running")?;
    let run = children.run_command(chat, text).await?;
    let status = if run.agent_invoked {
        CompactionCompletion::Failed(
            "The agent did not recognise the compaction command.".to_owned(),
        )
    } else {
        // `/compact` acknowledges prompt admission, not completion. The
        // matching terminal event is emitted after committing the summary.
        tokio::time::timeout(
            COMPACTION_WAIT,
            await_compaction(&mut events, session, &binding.identity, kind),
        )
        .await
        .unwrap_or(CompactionCompletion::Unconfirmed)
    };
    Ok(SlashCommandRun {
        output: run.output,
        agent_invoked: run.agent_invoked,
        compaction: Some(status),
    })
}

async fn desktop_slash_compaction(
    session: &str,
    pid: i32,
    kind: ExplicitCompaction,
    args: &str,
) -> Result<SlashCommandRun, Box<Response>> {
    // An older bridge would silently ignore `mode` and run Auto. Never send it
    // an explicit style unless its hello attests to the mode-aware API.
    if !crate::omp::desktop::owners(session)
        .iter()
        .any(|owner| owner.pid == pid && owner.has("compaction_styles"))
    {
        return Err(Box::new(refusal_body(
            "This desktop link only supports Auto. Update the desktop extension to choose a compaction style.",
        )));
    }
    let params = match kind {
        ExplicitCompaction::Compact(mode) => json!({ "mode": mode, "customInstructions": args }),
        ExplicitCompaction::Shake => json!({ "shake": args.to_ascii_lowercase() }),
    };
    let reply = crate::omp::desktop::call(session, pid, "compact", params)
        .await
        .map_err(|e| Box::new(err(&e)))?;
    if reply.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(Box::new(ok(reply)));
    }
    let output = reply
        .pointer("/data/output")
        .and_then(Value::as_str)
        .unwrap_or("");
    let compaction = match reply.pointer("/data/status").and_then(Value::as_str) {
        Some("done") => CompactionCompletion::Done,
        Some("refused") => CompactionCompletion::Refused(output.to_owned()),
        _ => CompactionCompletion::Unconfirmed,
    };
    Ok(SlashCommandRun {
        output: output.to_owned(),
        agent_invoked: false,
        compaction: Some(compaction),
    })
}

fn user_slash_name(text: &str) -> Result<String, Box<Response>> {
    let Some(name) = slash_command_name(text) else {
        return Err(Box::new(err_status(
            StatusCode::BAD_REQUEST,
            "text must be a slash command",
        )));
    };
    // Private extension commands carry their own replies and grants; they may
    // only enter through typed endpoints, never via the raw command transport.
    if name.starts_with("pulse-") {
        return Err(Box::new(err_status(
            StatusCode::FORBIDDEN,
            "That command is internal to Pulse.",
        )));
    }
    Ok(name)
}

fn conversation_slash(name: &str, text: &str) -> Option<String> {
    let args = text
        .find(|c: char| c == ':' || c.is_whitespace())
        .and_then(|index| text.get(index..))
        .unwrap_or_default()
        .trim_start_matches(':')
        .trim();
    match name {
        "advisor" if ["on", "off", "status"].contains(&args) => Some(format!("/advisor {args}")),
        "prewalk" if args.is_empty() => Some("/prewalk".to_owned()),
        "prewalk"
            if args == "off"
                || !args.contains(char::is_whitespace)
                    && args.split_once('/').is_some_and(|(provider, model)| {
                        !provider.is_empty() && !model.is_empty()
                    }) =>
        {
            Some(format!("/prewalk {args}"))
        }
        _ => None,
    }
}

/// What follows `/session`, `/session:` included.
fn session_subcommand(text: &str) -> String {
    text.find(|c: char| c == ':' || c.is_whitespace())
        .and_then(|idx| text.get(idx..))
        .unwrap_or_default()
        .trim_start_matches(':')
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn desktop_slash_capability(name: &str, text: &str) -> Option<(&'static str, String)> {
    if let Some(canonical) = conversation_slash(name, text) {
        return Some(("session_controls", canonical));
    }
    const BLOCKED: &[&str] = &[
        "switch", "fresh", "cd", "move", "exit", "quit", "new", "resume",
    ];
    if BLOCKED.contains(&name) {
        return None;
    }
    if name == "session"
        && matches!(
            session_subcommand(text).as_str(),
            "delete" | "new" | "switch"
        )
    {
        return None;
    }
    Some(("slash_commands", text.to_owned()))
}

async fn desktop_conversation_slash(
    session: &str,
    pid: i32,
    capability: &str,
    text: String,
) -> Result<SlashCommandRun, Box<Response>> {
    if !crate::omp::desktop::owners(session)
        .iter()
        .any(|owner| owner.pid == pid && owner.has(capability))
    {
        return Err(Box::new(extension_outdated_body()));
    }
    let reply = crate::omp::desktop::call(session, pid, "session_command", json!({ "text": text }))
        .await
        .map_err(|error| Box::new(err(&error)))?;
    if reply.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(Box::new(ok(reply)));
    }
    let output = reply
        .pointer("/data/output")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let agent_invoked = reply
        .pointer("/data/agentInvoked")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(SlashCommandRun {
        output: output.to_owned(),
        agent_invoked,
        compaction: None,
    })
}

/// Run a user slash command through its sole owner, without queuing a chat prompt.
/// Structured callers such as MCP use this same path and the same refusal.
pub(super) async fn run_slash_command(
    state: &Arc<AppState>,
    raw: &str,
    text: &str,
) -> Result<SlashCommandRun, Box<Response>> {
    let text = text.trim();
    if text.len() > 4096 {
        return Err(Box::new(err_status(
            StatusCode::BAD_REQUEST,
            "command too long",
        )));
    }
    let name = user_slash_name(text)?;
    let path =
        resolve_session_path(state, raw).ok_or_else(|| Box::new(err("invalid session path")))?;
    let session = session_str(&path)?;
    let result = if name == "session" && session_subcommand(text) == "delete" {
        delete_row(state, &session).await?;
        return Ok(SlashCommandRun {
            output: "Session deleted.".to_owned(),
            agent_invoked: false,
            compaction: None,
        });
    } else {
        let chat = match name.as_str() {
            // About the row it was typed in, not where the conversation went.
            "session" | "rename" | "export" | "share" | "dump" => Chat::row(&session),
            _ => Chat::act(&state.children, &session).await,
        };
        let session = chat.file().to_string();
        let owner = write_path(state, &session).await;
        if matches!(owner, WritePath::Desktop(_)) {
            state.children.lead_to_desktop(&chat);
        }
        if let Some((kind, args)) = explicit_compaction(&name, text)
            .map_err(|e| Box::new(err_status(StatusCode::BAD_REQUEST, e)))?
        {
            return match owner {
                WritePath::Desktop(pid) => {
                    desktop_slash_compaction(&session, pid, kind, args).await
                }
                WritePath::Refused(reason) => Err(Box::new(refusal_body(&reason))),
                WritePath::Child => {
                    let lease = CompactionLease::acquire(&session).ok_or_else(|| {
                        Box::new(err_status(
                            StatusCode::CONFLICT,
                            "Compaction is already in progress.",
                        ))
                    })?;
                    // A lost phone connection does not release admission while
                    // the native operation is still running.
                    let children = Arc::clone(&state.children);
                    let text = text.to_owned();
                    crate::task::spawn(async move {
                        let _lease = lease;
                        child_slash_compaction(&children, &chat, &text, kind).await
                    })
                    .await
                    .map_err(|_| Box::new(err("Couldn’t observe compaction.")))?
                    .map_err(slash_error)
                }
            };
        }
        if let WritePath::Desktop(pid) = &owner
            && let Some((capability, text)) = desktop_slash_capability(&name, text)
        {
            return desktop_conversation_slash(&session, *pid, capability, text).await;
        }
        if let Some(response) = ownership_refusal(owner) {
            return Err(Box::new(response));
        }
        state.children.run_command(&chat, text).await
    };
    result
        .map(|run| SlashCommandRun {
            output: run.output,
            agent_invoked: run.agent_invoked,
            compaction: None,
        })
        .map_err(slash_error)
}

fn slash_error(error: String) -> Box<Response> {
    Box::new(if owned_by_terminal(&error) {
        refusal_body(&error)
    } else {
        child_error(&error)
    })
}

pub(super) async fn command(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(raw) = session_path_from_body(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "sessionPath required");
    };
    let text = body.get("text").and_then(Value::as_str).unwrap_or_default();
    match run_slash_command(&state, raw, text).await {
        Ok(run) => Json(SlashCommandResponse { ok: true, run }).into_response(),
        Err(response) => *response,
    }
}

/// Delete a conversation from the phone through omp's own `/session delete`,
/// which closes omp's writer before removing the file and its artifacts.
/// Only when the daemon's child is (or may become) the ONLY writer: a
/// session open on the desktop, held by any process the guard can see, or
/// with work still running is refused untouched.
pub(super) async fn delete_session(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(raw) = session_path_from_body(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "sessionPath required");
    };
    let Some(path) = resolve_session_path(&state, raw) else {
        return err("invalid session path");
    };
    let Ok(session) = session_str(&path) else {
        return err("invalid session path");
    };
    match delete_row(&state, &session).await {
        Ok(()) => ok(json!({ "ok": true })),
        Err(response) => *response,
    }
}

/// INVARIANT: only the file named here goes. Its conversation may go on in a
/// copy, and deleting the original has deleted that instead.
async fn delete_row(state: &Arc<AppState>, session: &str) -> Result<(), Box<Response>> {
    if let Some(refusal) = daemon_child_refusal(state, session, "delete it there") {
        return Err(Box::new(refusal));
    }
    let authority = session_authority(state, session);
    if authority.turn == crate::authority::session_state::Turn::Running
        || state
            .session_states
            .current(session)
            .is_some_and(|s| s.background_work)
    {
        return Err(Box::new(err_status(
            StatusCode::CONFLICT,
            "the agent is still working in this conversation; stop it or wait, then delete",
        )));
    }
    // Off the request: a phone that leaves halfway must not keep the agent of a
    // deleted chat alive.
    let children = Arc::clone(&state.children);
    let file = session.to_owned();
    let deleted = crate::task::spawn(async move { children.delete_session(&file).await })
        .await
        .unwrap_or_else(|e| Err(format!("delete task failed: {e}")));
    crate::sessions::index::trigger_refresh(state);
    deleted
        .map_err(slash_error)?
        .map_err(|refusal| Box::new(err_status(StatusCode::CONFLICT, &refusal)))
}

pub(super) async fn abort(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(raw) = session_path_from_body(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "sessionPath required");
    };
    let Some(path) = resolve_session_path(&state, raw) else {
        return err("invalid session path");
    };
    let Ok(asked) = session_str(&path) else {
        return err("invalid session path");
    };
    // The turn may run in a copy this phone has not been taken to yet.
    let chat = Chat::act(&state.children, &asked).await;
    let session = state.children.working_file(&chat);
    let authority = session_authority(&state, &session);
    if authority.owner.kind == "ambiguous" {
        return err_status(
            StatusCode::CONFLICT,
            "conflicting live session owners; no command was dispatched",
        );
    }
    let restore_queue = body.get("restoreQueue").and_then(Value::as_bool) == Some(true);
    // Stop uses the accepted owner, never a second route after transport failure.
    if let Some(pid) = authority
        .owner
        .pid
        .filter(|_| authority.owner.kind == "bridge")
    {
        return match crate::omp::desktop::call(
            &session,
            pid,
            if restore_queue {
                "abort_and_restore_queue"
            } else {
                "abort"
            },
            json!({}),
        )
        .await
        {
            Ok(mut v) if v.get("ok").and_then(Value::as_bool) == Some(true) => {
                if restore_queue {
                    ok(json!({
                        "ok": true,
                        "stopped": true,
                        "withdrawn": withdrawn_queue(v["data"].take()),
                    }))
                } else {
                    ok(json!({ "ok": true, "stopped": true }))
                }
            }
            Ok(v) => err(v
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("the desktop refused to stop")),
            Err(e) => err(&e),
        };
    }
    if restore_queue && authority.owner.kind == "foreign" {
        return err(
            "the desktop control bridge is unavailable; queued messages cannot be restored safely",
        );
    }
    // No agent of ours took the Stop (none running, or it died answering).
    // A turn the record still shows running belonged to a child that exited
    // without ending it; nothing else will ever settle it, so Stop does.
    // `restoreQueue`: the app's Stop withdraws omp's queued messages and puts
    // their text and photos back in the composer. Callers that ignore the reply (the
    // notification Stop action) keep plain `abort`, which lets omp run them
    // later instead of losing them.
    let outcome = if restore_queue {
        // The withdrawal and its journal write outlive a dropped HTTP waiter.
        let children = Arc::clone(&state.children);
        queue_recovery::capture(
            state.cfg.state_dir.clone(),
            session.clone(),
            queue_recovery::Withdrawal::Stop,
            async move { children.abort(&chat, true).await },
        )
        .await
    } else {
        state.children.abort(&chat, false).await
    };
    match outcome {
        Ok(Some(restored)) if restore_queue => ok(json!({
            "ok": true,
            "stopped": true,
            "withdrawn": withdrawn_queue(restored),
        })),
        Ok(Some(_)) => ok(json!({ "ok": true, "stopped": true })),
        Ok(None) => {
            for session in HashSet::from([asked, session]) {
                if state.session_states.release_retired_child(&session) {
                    crate::authority::activity::publish_idle(&session);
                    index::trigger_refresh(&state);
                }
            }
            ok(json!({ "ok": true, "stopped": false, "reason": "no agent running" }))
        }
        Err(e) => err(&e),
    }
}

/// Keep each owner's text paired with its photos in delivery order without
/// copying payloads: attachment reference numbers restart for every message.
/// Loss flags describe only an actual upstream frame-fit fallback.
fn withdrawn_queue(mut restored: Value) -> Value {
    let capacity = ["steering", "followUp"]
        .iter()
        .filter_map(|queue| restored.get(queue).and_then(Value::as_array))
        .map(Vec::len)
        .sum();
    let mut messages = Vec::with_capacity(capacity);
    let images_dropped = restored.get("imagesDropped").and_then(Value::as_bool) == Some(true);
    let truncated = restored.get("truncated").and_then(Value::as_bool) == Some(true);
    for queue in ["steering", "followUp"] {
        if let Some(entries) = restored.get_mut(queue).and_then(Value::as_array_mut) {
            for mut entry in std::mem::take(entries) {
                let text = match entry.get_mut("text") {
                    Some(text @ Value::String(_)) => text.take(),
                    _ => Value::String(String::new()),
                };
                let mut images = entry
                    .get_mut("images")
                    .and_then(Value::as_array_mut)
                    .map(std::mem::take)
                    .unwrap_or_default();
                for image in &mut images {
                    if let Some(object) = image.as_object_mut() {
                        object.remove("type");
                    }
                }
                messages.push(Value::Object(serde_json::Map::from_iter([
                    ("text".into(), text),
                    ("images".into(), Value::Array(images)),
                ])));
            }
        }
    }
    let mut output = serde_json::Map::from_iter([
        ("messages".into(), Value::Array(messages)),
        ("imagesDropped".into(), Value::Bool(images_dropped)),
        ("truncated".into(), Value::Bool(truncated)),
    ]);
    // The journal id the phone acknowledges once its own draft save lands, or
    // `recoveryPending` when the record is too large for the reply frame.
    for key in ["recoveryId", "recoveryPending"] {
        if let Some(value) = restored.get_mut(key) {
            output.insert(key.into(), value.take());
        }
    }
    Value::Object(output)
}

/// Create a fresh sibling git worktree on a new `pulse/<slug>` branch so the
/// user can spin up an isolated parallel agent from their phone without
/// colliding with another agent's working tree.
fn create_isolated_worktree(
    cwd: &str,
    requested_branch: Option<&str>,
) -> Result<(String, String), String> {
    let top_out = std::process::Command::new("git")
        .args(["-C", cwd, "rev-parse", "--show-toplevel"])
        .output()
        .map_err(|e| format!("could not run git: {e}"))?;
    if !top_out.status.success() {
        return Err("Isolated worktrees require a Git repository.".to_owned());
    }
    let repo_root = PathBuf::from(String::from_utf8_lossy(&top_out.stdout).trim());
    let repo_name = repo_root
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("repo");
    let parent = repo_root
        .parent()
        .ok_or_else(|| "cannot create sibling worktree for root directory".to_owned())?;
    let worktrees_dir = parent.join(".omp-worktrees");
    std::fs::create_dir_all(&worktrees_dir)
        .map_err(|e| format!("could not create worktree directory: {e}"))?;

    let raw_slug = requested_branch
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            s.chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                        c.to_ascii_lowercase()
                    } else {
                        '-'
                    }
                })
                .take(40)
                .collect::<String>()
        })
        .filter(|s| !s.trim_matches('-').is_empty())
        .unwrap_or_else(|| format!("{:08x}", rand::random::<u32>()));
    let slug = raw_slug.trim_matches('-').to_owned();
    let branch = format!("pulse/{slug}");
    let target = worktrees_dir.join(format!("{repo_name}-{slug}"));

    let add_out = std::process::Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args(["worktree", "add", "-b", &branch])
        .arg(&target)
        .output()
        .map_err(|e| format!("could not run git worktree add: {e}"))?;
    if !add_out.status.success() {
        let stderr = String::from_utf8_lossy(&add_out.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            "git worktree add failed".to_owned()
        } else {
            stderr
        });
    }
    Ok((target.to_string_lossy().into_owned(), branch))
}

/// `POST /api/new`: a name for a chat in `cwd`, at once. Its agent starts with
/// the first message, unless `ready` says that somebody is about to write one.
///
/// `sessionPath` is a name the phone was given before and has not used. It keeps
/// it, with what the chat starts with (`start`) as it is now.
pub(super) async fn new_session(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let cwd = body
        .get("cwd")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| state.cfg.home.to_str().unwrap_or("/"))
        .to_owned();
    if !FsPath::new(&cwd).is_dir() {
        return err_status(StatusCode::BAD_REQUEST, "invalid cwd");
    }
    let start = match body.get("start") {
        None => StartWith::default(),
        Some(start) => match serde_json::from_value(start.clone()) {
            Ok(start) => start,
            Err(_) => return err_status(StatusCode::BAD_REQUEST, "invalid start"),
        },
    };
    let ready = body.get("ready").and_then(Value::as_bool) == Some(true);
    if let Some(held) = body.get("sessionPath").and_then(Value::as_str)
        && state.children.keep_name(held, &cwd, &start)
    {
        if ready {
            state.children.keep_ready(&cwd);
        }
        return ok(json!({ "ok": true, "sessionPath": held }));
    }
    let want_worktree = body
        .get("worktree")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let requested_branch = body
        .get("worktreeBranch")
        .and_then(Value::as_str)
        .map(str::to_owned);

    let (effective_cwd, worktree_branch) = if want_worktree {
        let cwd_clone = cwd.clone();
        match crate::task::spawn_blocking(move || {
            create_isolated_worktree(&cwd_clone, requested_branch.as_deref())
        })
        .await
        {
            Ok(Ok((wt_path, branch))) => (wt_path, Some(branch)),
            Ok(Err(msg)) => return err_status(StatusCode::BAD_REQUEST, &msg),
            Err(_) => return err_status(StatusCode::INTERNAL_SERVER_ERROR, "worktree task failed"),
        }
    } else {
        (cwd.clone(), None)
    };

    // It gets no TITLE here: omp records any `set_session_name` as a user title,
    // so titling it after its folder blocked every real title for good. The first
    // prompt titles it instead (`title_untitled_session`); until that lands the
    // list shows the prompt itself (`jsonl::first_prompt_title`).
    let session_path =
        state
            .children
            .name_chat(&effective_cwd, want_worktree.then_some(cwd.as_str()), start);
    if ready {
        state.children.keep_ready(&effective_cwd);
    }
    let mut resp = json!({ "ok": true, "sessionPath": session_path, "cwd": effective_cwd });
    if let Some(branch) = worktree_branch {
        resp["worktreeBranch"] = json!(branch);
    }
    ok(resp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn withdrawn_queue_preserves_text_and_images_in_delivery_order() {
        let restored = json!({
            "steering": [{ "text": " steer me\n", "images": [
                { "type": "image", "data": "original-steering", "mimeType": "image/png" }
            ] }],
            "followUp": [
                { "text": "", "images": [{ "type": "image", "data": "original-photo", "mimeType": "image/jpeg" }] },
                { "text": "and that" },
            ],
        });
        assert_eq!(
            withdrawn_queue(restored),
            json!({
                "messages": [
                    { "text": " steer me\n", "images": [{ "data": "original-steering", "mimeType": "image/png" }] },
                    { "text": "", "images": [{ "data": "original-photo", "mimeType": "image/jpeg" }] },
                    { "text": "and that", "images": [] },
                ],
                "imagesDropped": false,
                "truncated": false,
            })
        );
    }

    #[test]
    fn withdrawn_queue_keeps_actual_upstream_loss_flags() {
        let fitted = json!({ "steering": [], "followUp": [{ "text": "a" }], "imagesDropped": true, "truncated": true });
        assert_eq!(
            withdrawn_queue(fitted),
            json!({ "messages": [{ "text": "a", "images": [] }], "imagesDropped": true, "truncated": true })
        );
        assert_eq!(
            withdrawn_queue(Value::Null),
            json!({ "messages": [], "imagesDropped": false, "truncated": false })
        );
        assert_eq!(
            withdrawn_queue(
                json!({ "steering": [{ "images": [{ "type": "image", "data": "image-only", "mimeType": "image/png" }] }] })
            ),
            json!({ "messages": [{ "text": "", "images": [{ "data": "image-only", "mimeType": "image/png" }] }], "imagesDropped": false, "truncated": false })
        );
    }

    #[test]
    fn slash_command_name_matches_how_omp_parses_it() {
        // `/usage:x` runs /usage in omp, so it must not slip past as a
        // different name; and a plain message is not a command at all.
        assert_eq!(slash_command_name("/usage"), Some("usage".to_string()));
        assert_eq!(
            slash_command_name("  /Usage  extra args"),
            Some("usage".to_string())
        );
        assert_eq!(slash_command_name("/usage:all"), Some("usage".to_string()));
        assert_eq!(slash_command_name("usage"), None);
        assert_eq!(slash_command_name("/"), None);
        assert_eq!(slash_command_name("/ usage"), None);
    }

    #[test]
    fn private_slash_commands_never_reach_omp() {
        for text in [
            "/pulse-cost-caps",
            " /PuLsE-project-model-roles:{} ",
            "/pulse-label args",
        ] {
            assert_eq!(
                user_slash_name(text).unwrap_err().status(),
                StatusCode::FORBIDDEN
            );
        }
        assert_eq!(user_slash_name("/mcp list").unwrap(), "mcp");
    }

    #[test]
    fn only_closed_conversation_slash_forms_route_to_desktop() {
        for text in [
            "/advisor on",
            "/advisor off",
            "/advisor status",
            "/prewalk",
            "/prewalk off",
            "/prewalk p/m",
        ] {
            assert_eq!(
                conversation_slash(&slash_command_name(text).unwrap(), text).as_deref(),
                Some(text)
            );
        }
        for text in [
            "/advisor",
            "/advisor dump",
            "/prewalk restart p/m",
            "/prewalk q",
            "/prewalk p/m extra",
            "/mcp list",
        ] {
            assert!(
                conversation_slash(&slash_command_name(text).unwrap(), text).is_none(),
                "{text}"
            );
        }
    }

    #[test]
    fn compaction_waits_for_a_matching_native_completion_not_prompt_ack() {
        assert_eq!(
            explicit_compaction("handoff", "/handoff preserve decisions"),
            Ok(None)
        );
        assert_eq!(
            explicit_compaction("compact", "/compact handoff preserve decisions"),
            Ok(Some((
                ExplicitCompaction::Compact("handoff"),
                "preserve decisions"
            )))
        );

        assert_eq!(
            explicit_compaction("compact", "/compact smolscan the API"),
            Ok(Some((ExplicitCompaction::Compact("smolscan"), "the API")))
        );

        let kind = ExplicitCompaction::Compact("handoff");
        let mut started = false;
        let mut observe = |frame: Value| compaction_signal(kind, &mut started, &frame);
        assert_eq!(observe(json!({"type":"response", "success":true})), None);
        assert_eq!(
            observe(json!({"type":"command_output", "text":"Compaction complete."})),
            None
        );
        assert_eq!(
            observe(json!({"type":"manual_compaction_start", "mode":"soft"})),
            None
        );
        assert_eq!(
            observe(json!({"type":"manual_compaction_end", "result": {}})),
            None
        );
        assert_eq!(
            observe(json!({"type":"manual_compaction_start", "mode":"handoff"})),
            None
        );
        assert_eq!(
            observe(json!({"type":"manual_compaction_end", "result":{}, "aborted":false})),
            Some(CompactionCompletion::Done)
        );

        assert_eq!(
            compaction_signal(
                ExplicitCompaction::Shake,
                &mut false,
                &json!({"type":"command_output","text":"Nothing to shake."})
            ),
            Some(CompactionCompletion::Refused(
                "Nothing to shake.".to_owned()
            ))
        );
    }

    #[test]
    fn bash_run_ids_are_short_and_need_no_escaping() {
        assert!(valid_run_id("bash-lx3k9-a1B2_c"));
        assert!(valid_run_id(&"a".repeat(64)));
        assert!(!valid_run_id(""));
        assert!(!valid_run_id(&"a".repeat(65)));
        assert!(!valid_run_id("run 1"));
        assert!(!valid_run_id("run:1"));
        assert!(!valid_run_id("run\"1"));
        assert!(!valid_run_id("rün"));
    }
}
