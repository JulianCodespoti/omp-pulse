//! Pending dialogs: which sessions wait for an answer, and answering one from
//! the phone.

use super::*;
use crate::omp::desktop::AnswerError;
use crate::omp::ui_dialog::ChildAnswerError;
use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{Value, json};
use std::sync::Arc;

/// Sessions with a question waiting for an answer.
///
/// Small and deliberately uncached, unlike `/api/sessions` whose payload is
/// ETag-validated against file state. A pending dialog is not a property of the
/// file, so folding it into that payload would either defeat the validator or make
/// it churn on every poll. The inbox needs this because a question is only
/// deliverable once the phone opens that specific conversation — without a marker
/// in the list, a blocked session is indistinguishable from an idle one.
pub(super) async fn awaiting(State(state): State<Arc<AppState>>) -> Response {
    let mut sessions = state.children.sessions_awaiting_ui();
    // A desktop omp showing a dialog in its terminal is waiting exactly like a
    // daemon child: same asking chip, same answer sheet.
    sessions.extend(crate::omp::desktop::sessions_awaiting_dialog());
    sessions.sort();
    sessions.dedup();
    ok(json!({ "ok": true, "sessions": sessions }))
}

/// Who is asking: a session has one live owner, and its dialogs are answered
/// through it.
#[derive(Clone, Copy)]
enum Asker {
    /// One of the daemon's own omp children, over its stdio.
    Child,
    /// A desktop omp, over its link; its terminal shows the same dialog.
    Desktop,
}

/// The dialogs `session` is waiting on, as stored by whoever is asking.
fn open_dialogs(state: &AppState, session: &str) -> (Asker, Vec<Value>) {
    if crate::omp::desktop::live_pid(session).is_some() {
        (Asker::Desktop, crate::omp::desktop::stored_dialogs(session))
    } else {
        (Asker::Child, state.children.pending_ui_requests(session))
    }
}

#[derive(serde::Deserialize)]
pub(super) struct AskQuery {
    session: Option<String>,
}

/// What a chat is asking.
struct Asking {
    /// The open dialogs, each answered by its id at `/api/panes/answer`.
    requests: Vec<Value>,
    /// The question in the session file when no dialog of it is within reach (an
    /// omp in a terminal without the control extension): it can be read here and
    /// answered only there.
    asked: Option<Value>,
}

impl Asking {
    /// Reads the session file, so not on the runtime.
    fn of(state: &AppState, session: &str) -> Self {
        let requests = match open_dialogs(state, session) {
            (Asker::Desktop, _) => crate::omp::desktop::pending_dialogs(session),
            (Asker::Child, requests) => requests,
        };
        let asked = || {
            let call = jsonl::pending_ask_call(FsPath::new(session))?;
            let mut asked = readable(call.get("arguments")?)?;
            asked["id"] = call.get("id").cloned().unwrap_or(Value::Null);
            Some(asked)
        };
        let asked = if requests.is_empty() { asked() } else { None };
        Self { requests, asked }
    }

    fn words(&self) -> String {
        let all = self.requests.iter().chain(&self.asked);
        all.map(crate::omp::ask_words::whole)
            .collect::<Vec<_>>()
            .join("\n\n")
    }
}

/// All that `session` is asking, in plain words. Reads a file.
pub(super) fn asked_in_words(state: &AppState, session: &str) -> String {
    Asking::of(state, session).words()
}

/// Everything `session` is asking, for a phone that has another chat open, as
/// data and in plain words.
pub(super) async fn open_asks(
    State(state): State<Arc<AppState>>,
    Query(q): Query<AskQuery>,
) -> Response {
    let Some(path) = q
        .session
        .as_deref()
        .and_then(|raw| resolve_session_path(&state, raw))
    else {
        return err_status(StatusCode::BAD_REQUEST, "invalid session path");
    };
    let Ok(session) = session_str(&path) else {
        return err_status(StatusCode::BAD_REQUEST, "invalid session path");
    };
    let chat = Chat::act(&state.children, &session).await;
    let session = state.children.working_file(&chat);
    let read = off_runtime(move || (Asking::of(&state, &session), session)).await;
    let Some((asking, session)) = read else {
        return err_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "the question could not be read",
        );
    };
    ok(json!({
        "ok": true,
        "session": session,
        "text": asking.words(),
        "requests": asking.requests,
        "asked": asking.asked,
    }))
}

/// The arguments of an `ask` call as the phone draws a question.
fn readable(arguments: &Value) -> Option<Value> {
    if let Some(html) = jsonl::ask_html(arguments) {
        return crate::omp::form_dialog::project(&jsonl::ask_form::parse(html));
    }
    let questions = arguments.get("questions").filter(|q| q.is_array())?;
    Some(json!({ "questions": questions }))
}

/// More than any form an agent writes out.
const MAX_READ_BYTES: usize = 512 * 1024;

/// A question of the transcript as the phone draws one. WHY the daemon reads
/// it: the transcript holds the form's HTML, and a second reader on the phone
/// would come to disagree with the one that answers it.
pub(super) async fn read_ask(body: Option<Json<Value>>) -> Response {
    let arguments = body_value(body);
    let size = jsonl::ask_html(&arguments).map_or(0, str::len);
    if size > MAX_READ_BYTES {
        return err_status(StatusCode::PAYLOAD_TOO_LARGE, "question is too large");
    }
    let ask = off_runtime(move || readable(&arguments)).await.flatten();
    ok(json!({ "ok": true, "ask": ask }))
}

/// Whether a question `session` is asking now shows the picture `requested`.
pub(super) fn shows_image(state: &AppState, session: &FsPath, requested: &str) -> bool {
    let Ok(session) = session_str(session) else {
        return false;
    };
    let (_, requests) = open_dialogs(state, &session);
    requests
        .iter()
        .flat_map(crate::omp::ask_words::pictures)
        .any(|written| files::is_image_reference(&written, requested))
}

/// Hand a checked reply to the asker. `Some` is the failure response to send.
async fn deliver(
    state: &AppState,
    chat: &Chat,
    session: &str,
    asker: Asker,
    reply: &Value,
) -> Option<Response> {
    let uncertain = |error: String| {
        json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "ok": false, "code": "answer_delivery_uncertain", "error": error }),
        )
    };
    match asker {
        Asker::Child => match state.children.answer_ui_response(chat, reply).await {
            Ok(()) => None,
            Err(ChildAnswerError::Invalid(error)) => {
                Some(err_status(StatusCode::BAD_REQUEST, &error))
            }
            Err(ChildAnswerError::Undelivered(error)) => Some(uncertain(error)),
        },
        Asker::Desktop => match crate::omp::desktop::answer_dialog(session, reply).await {
            Ok(()) => None,
            Err(AnswerError::Refused(error)) => Some(err_status(StatusCode::CONFLICT, &error)),
            Err(AnswerError::Invalid(error)) => Some(err_status(StatusCode::BAD_REQUEST, &error)),
            Err(AnswerError::Retryable(error)) => Some(json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "ok": false, "code": "answer_retryable", "error": error }),
            )),
            Err(AnswerError::Undelivered(error)) => Some(uncertain(error)),
        },
    }
}

/// Answer a blocked dialog from the phone: an `extension_ui_request` raised by
/// a daemon child, or by a desktop omp whose terminal shows the same dialog.
/// Both carry the dialog's exact id, and the guard is still-open-at-send-time:
/// answering something that already moved on would resolve the wrong thing.
///
/// A dialog is answered in the shape its method reads (`ui_dialog`): the
/// chat's dialog sheet sends `requestId` plus a structured `response`; the
/// answer sheet and quick-reply chips send `text` (and `optionIndex`), mapped
/// onto the oldest pending dialog.
pub(super) async fn answer_pane(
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
    // The question may be asked in a copy this phone has not been taken to yet.
    let chat = Chat::act(&state.children, &session).await;
    let session = state.children.working_file(&chat);
    let path = PathBuf::from(&session);
    if !path.is_file() {
        return err_status(StatusCode::NOT_FOUND, "session file not found");
    }
    let request_id = body.get("requestId").and_then(Value::as_str);
    let text = body.get("text").and_then(|v| v.as_str()).unwrap_or("");
    // A plain-text answer is one line from a chip or the answer sheet; a
    // structured reply is checked against its dialog instead, and an editor
    // answer is a whole multi-line document.
    if request_id.is_none()
        && let Err(e) = crate::omp::ui_dialog::validate_answer_text(text)
    {
        return err_status(StatusCode::BAD_REQUEST, e);
    }
    // Keep the question-position guard and its delivery indivisible per session
    // (a process-wide mutex let one hung desktop link block answers on every
    // other conversation for up to 9 s).
    let session_lock = session_answer_lock(&session);
    let _answer = session_lock.lock().await;
    if session_authority(&state, &session).owner.kind == "ambiguous" {
        return err_status(
            StatusCode::CONFLICT,
            "conflicting live session owners; no answer was dispatched",
        );
    }
    let (asker, pending) = open_dialogs(&state, &session);
    // Branch 1 — a structured reply to one exact dialog. The id must still be
    // pending for THIS session: a dialog omp cancelled, the terminal answered
    // or another phone answered is gone.
    if let Some(request_id) = request_id {
        let Some(request) = pending
            .iter()
            .find(|r| r.get("id").and_then(Value::as_str) == Some(request_id))
        else {
            return err_status(StatusCode::CONFLICT, "that question is no longer waiting");
        };
        let response = body.get("response").cloned().unwrap_or(Value::Null);
        let reply = match crate::omp::ui_dialog::reply_frame(request, &response) {
            Ok(reply) => reply,
            Err(e) => return err_status(StatusCode::BAD_REQUEST, &e),
        };
        if let Some(response) = deliver(&state, &chat, &session, asker, &reply).await {
            return response;
        }
        crate::omp::ui_dialog::forget_partial(request_id);
        tracing::info!(%session, id = request_id, "dialog answered");
        // The listing's waiting chip clears now, not at the next file change.
        crate::sessions::index::trigger_refresh(&state);
        return ok(json!({ "ok": true, "delivery": "handoff" }));
    }
    // Question guard: omp's `ask` asks its questions one after another, so a
    // phone sheet built for question N must not land on question N+1. The
    // client names the call and index it answered; a mismatch means someone
    // (another tap, the laptop keyboard) already moved it on.
    let ask = crate::sessions::jsonl::pending_ask(&path);
    let asked_index = body.get("questionIndex").and_then(Value::as_u64);
    if asked_index.is_some() && ask.is_none() {
        return err_status(StatusCode::CONFLICT, "that question is no longer waiting");
    }
    if let (Some(ask), Some(idx)) = (&ask, asked_index) {
        let call = body.get("askId").and_then(|v| v.as_str()).unwrap_or("");
        let delivered = crate::omp::ui_dialog::ask_answers_delivered(&session, &ask.call_id);
        if call != ask.call_id || idx as usize != delivered {
            return err_status(
                StatusCode::CONFLICT,
                "that question was already answered; reopen the sheet for the current one",
            );
        }
    }
    let option = body
        .get("optionIndex")
        .and_then(Value::as_u64)
        .map(|i| i as usize);
    // Branch 2 — a plain-text answer to an unreserved dialog. A previous pipe
    // handoff remains pending until closure, but is not an answer target. A
    // structured `ask` is held until its last question is answered.
    let Some(request) = crate::omp::ui_dialog::text_answer_target(&pending) else {
        return err_status(
            StatusCode::CONFLICT,
            if pending.is_empty() {
                "session is not waiting for an answer"
            } else {
                "an answer is already waiting for this question"
            },
        );
    };
    let reply = match crate::omp::ui_dialog::text_reply(request, text, option) {
        Ok(reply) => reply,
        Err(e) => return err_status(StatusCode::BAD_REQUEST, &e),
    };
    if let crate::omp::ui_dialog::TextReply::Send(frame) = &reply {
        if let Some(response) = deliver(&state, &chat, &session, asker, frame).await {
            return response;
        }
        if let Some(id) = frame.get("id").and_then(Value::as_str) {
            crate::omp::ui_dialog::forget_partial(id);
        }
    }
    // A confirm is never one of the ask's questions (tool approval can
    // interrupt an ask); every other answer is, including the one-select-
    // per-question fallback of an omp that refused `set_ask_dialog`.
    let delivered = ask
        .as_ref()
        .filter(|_| request.get("method").and_then(Value::as_str) != Some("confirm"))
        .map(|ask| {
            crate::omp::ui_dialog::record_ask_answer(&session, &ask.call_id);
            crate::omp::ui_dialog::ask_answers_delivered(&session, &ask.call_id)
        });
    let sent = matches!(reply, crate::omp::ui_dialog::TextReply::Send(_));
    tracing::info!(%session, sent, ?delivered, chars = text.chars().count(), "dialog answered from text");
    crate::sessions::index::trigger_refresh(&state);
    ok(
        json!({ "ok": true, "answered": delivered, "delivery": if sent { "handoff" } else { "held" } }),
    )
}

fn session_answer_lock(session: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: std::sync::LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));
    let mut map = LOCKS.lock().unwrap_or_else(|p| p.into_inner());
    if map.len() > 256 {
        map.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    Arc::clone(
        map.entry(session.to_owned())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}
