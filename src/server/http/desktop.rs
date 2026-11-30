//! Desktop handoff endpoints: opening a conversation in a laptop terminal tab
//! or closing an idle desktop owner through its link.

use super::*;
use axum::{Json, extract::State, http::StatusCode, response::Response};
use serde_json::{Value, json};
use std::sync::Arc;

/// Move a conversation the laptop is not running into a new herdr tab there
/// (`handoff.rs`): the owner's omp TUI resumes it, and its extension bridges
/// it back to the phone. Refusals keep HTTP 200 with a stable `code`
/// (`already_on_laptop`, `turn_running`, `herdr_start_failed`, …) and a
/// sentence the phone shows as it is.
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
    // A fresh `/api/new` session has no file until its first write, and omp
    // cannot resume what does not exist.
    if !path.is_file() {
        return err_status(StatusCode::NOT_FOUND, "session file not found");
    }
    let Ok(session) = session_str(&path) else {
        return err("invalid session path");
    };
    let cwd = session_cwd(&state.cfg, &path);
    match crate::terminal::handoff::open_on_laptop(&state, &session, &cwd).await {
        Ok(opened) => ok(opened.to_json()),
        Err(refusal) => ok(json!({
            "ok": false,
            "error": refusal.message,
            "code": refusal.code,
        })),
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
    if !path.is_file() {
        return err_status(StatusCode::NOT_FOUND, "session file not found");
    }
    let Ok(session) = session_str(&path) else {
        return err("invalid session path");
    };
    match crate::terminal::handoff::close_on_laptop(&state, &session).await {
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
