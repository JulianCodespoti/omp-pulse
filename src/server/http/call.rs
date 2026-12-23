//! Voice calls: the phone's WebRTC offer goes to omp here, and the phone keeps
//! the call open by renewing it (`omp/child/call.rs`). Audio never passes
//! through the daemon.

use super::*;
use axum::{Json, extract::State, response::Response};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StartCall {
    session_path: String,
    sdp_offer: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CallRef {
    session_path: String,
    call_id: String,
}

fn session(state: &AppState, raw: &str) -> Option<String> {
    resolve_session_path(&state.cfg, raw).map(|path| path.to_string_lossy().into_owned())
}

/// `POST /api/call/start` answers `{ok, callId, sdpAnswer}`.
pub(super) async fn start(
    State(state): State<Arc<AppState>>,
    Json(body): Json<StartCall>,
) -> Response {
    let Some(session) = session(&state, &body.session_path) else {
        return err("invalid session path");
    };
    let chat = Chat::act(&state.children, &session).await;
    match write_path(&state, chat.file()).await {
        WritePath::Child => {}
        // The desktop link carries no call signalling.
        WritePath::Desktop(_) => {
            return refusal_body(
                "this conversation is open in omp on the desktop — close it there to call from here",
            );
        }
        WritePath::Refused(reason) => return refusal_body(&reason),
    }
    // Detached: a phone that drops off halfway must not leave omp with an
    // unanswered connect. The call then ends when nobody renews it.
    let children = Arc::clone(&state.children);
    let started =
        crate::task::spawn(async move { children.start_call(&chat, &body.sdp_offer).await }).await;
    match started.unwrap_or_else(|_| Err("The call couldn’t start.".to_string())) {
        Ok(mut call) => {
            call["ok"] = json!(true);
            ok(call)
        }
        Err(error) => child_error(&error),
    }
}

/// `POST /api/call/renew` answers `{ok, active, phase}` or `{ok, active:false, reason}`.
pub(super) async fn renew(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CallRef>,
) -> Response {
    let Some(session) = session(&state, &body.session_path) else {
        return err("invalid session path");
    };
    let mut status = state.children.renew_call(&session, &body.call_id);
    status["ok"] = json!(true);
    ok(status)
}

pub(super) async fn end(State(state): State<Arc<AppState>>, Json(body): Json<CallRef>) -> Response {
    let Some(session) = session(&state, &body.session_path) else {
        return err("invalid session path");
    };
    state.children.end_call(&session, &body.call_id).await;
    ok(json!({ "ok": true }))
}
