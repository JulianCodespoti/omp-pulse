//! Desktop handoff endpoints: opening a conversation in a laptop terminal tab
//! or closing an idle desktop owner through its link.

use super::*;
use crate::terminal::handoff::{
    Refusal, open_on_laptop,
    queue::{self, Progress},
};
use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{Value, json};
use std::sync::Arc;

/// Reveal an existing Tern tab or move a saved chat to the computer. A client
/// requesting `waitForIdle` can leave while the daemon waits to move it.
pub(super) async fn desktop_open(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(raw) = session_path_from_body(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "sessionPath required");
    };
    let Some(path) = resolve_session_path(&state.cfg, raw) else {
        return err_status(StatusCode::BAD_REQUEST, "invalid session path");
    };
    let Ok(session) = session_str(&path) else {
        return err("invalid session path");
    };
    let chat = Chat::act(&state.children, &session).await;
    // A fresh `/api/new` session has no file until its first write, and omp
    // cannot resume what does not exist.
    if !FsPath::new(chat.file()).is_file() {
        return err_status(
            StatusCode::NOT_FOUND,
            "Send a message to save this chat before opening it on the computer.",
        );
    }
    if body.get("waitForIdle").and_then(Value::as_bool) == Some(true) {
        return progress_response(queue::request(&state, session).await);
    }
    match open_on_laptop(&state, &chat).await {
        Ok(opened) => ok(opened.to_json()),
        Err(error) => refused(error),
    }
}

#[derive(serde::Deserialize)]
pub(super) struct HandoffQuery {
    session: String,
}

/// Read a queued handoff without restarting it.
pub(super) async fn desktop_open_status(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HandoffQuery>,
) -> Response {
    let Some(path) = resolve_session_path(&state.cfg, &query.session) else {
        return err_status(StatusCode::BAD_REQUEST, "invalid session path");
    };
    let Ok(session) = session_str(&path) else {
        return err("invalid session path");
    };
    let mut result = match state.desktop_handoffs.status(&session) {
        Some(progress) => progress_response(progress),
        None => ok(json!({
            "ok": false,
            "error": "The computer is no longer waiting to open this chat. Try again.",
            "code": "handoff_not_pending",
        })),
    };
    result.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    result
}

fn refused(error: Refusal) -> Response {
    ok(json!({ "ok": false, "error": error.message, "code": error.code }))
}

fn progress_response(progress: Progress) -> Response {
    match progress {
        Progress::Opening | Progress::Waiting => ok(json!({ "ok": true, "queued": true })),
        Progress::Finished(_, Ok(opened)) => ok(opened.to_json()),
        Progress::Finished(_, Err(error)) => refused(error),
    }
}

pub(super) async fn desktop_close(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(raw) = session_path_from_body(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "sessionPath required");
    };
    let Some(path) = resolve_session_path(&state.cfg, raw) else {
        return err_status(StatusCode::BAD_REQUEST, "invalid session path");
    };
    let Ok(session) = session_str(&path) else {
        return err("invalid session path");
    };
    let chat = Chat::act(&state.children, &session).await;
    if !FsPath::new(chat.file()).is_file() {
        return err_status(StatusCode::NOT_FOUND, "session file not found");
    }
    match crate::terminal::handoff::close_on_laptop(&state, chat.file()).await {
        Ok(()) => ok(json!({
            "ok": true,
            "closed": true,
            "processExited": true,
            "historyPreserved": true,
        })),
        Err(refusal) => ok(json!({
            "ok": false,
            "error": refusal.message,
            "code": refusal.code,
        })),
    }
}
