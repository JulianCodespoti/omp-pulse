//! Which other computers Director looks after, and the way to their chats
//! (`src/server/computers.rs`).

use super::auth::AuthContext;
use super::{AppState, body_value, err, err_status, off_runtime, ok};
use crate::server::computers::{self, Home};
use axum::{
    Extension, Json,
    body::{Body, Bytes},
    extract::{Path, RawQuery, State},
    http::{Method, StatusCode, header},
    response::Response,
};
use serde_json::{Value, json};
use std::sync::Arc;

/// What this computer's address is for a phone and for the other computers.
fn own_address(state: &Arc<AppState>) -> String {
    // Where it listens, which a port of 0 leaves to the system.
    let at = crate::paths::read_runtime(&state.cfg.paths);
    address(state, at.map_or(state.cfg.port, |at| at.port))
}

fn address(state: &Arc<AppState>, port: u16) -> String {
    super::status::resolved_https_origin(state).unwrap_or_else(|| {
        let host = crate::cli::lan_host(&state.cfg.host);
        let host = host.unwrap_or_else(|| state.cfg.host.clone());
        format!("http://{}", crate::cli::authority(&host, port))
    })
}

pub(super) fn own_name(state: &Arc<AppState>) -> String {
    computers::name_of(&address(state, state.cfg.port))
}

/// `GET /api/computers`: the ones whose chats Director sees here, without their
/// credentials, or where Director lives if that is another one.
pub(super) async fn list(State(state): State<Arc<AppState>>) -> Response {
    ok(seen(&state).await)
}

pub(super) async fn seen(state: &Arc<AppState>) -> Value {
    json!({
        "ok": true,
        "here": own_name(state),
        "home": home(state).await.map(|home| json!({ "name": home.name, "url": home.url })),
        "computers": state.computers.view(),
    })
}

/// `POST /api/computers {link}`: pair with the computer that the link is of.
pub(super) async fn add(State(state): State<Arc<AppState>>, body: Option<Json<Value>>) -> Response {
    let body = body_value(body);
    let link = body["link"].as_str().unwrap_or_default().to_owned();
    let address = own_address(&state);
    let linking = Arc::clone(&state);
    match off_runtime(move || linking.computers.add(&link, &address)).await {
        Some(Ok(computer)) => {
            changed(&state);
            // The first question has their chats already.
            let computers = Arc::clone(&state.computers);
            crate::task::spawn(async move { computers.chats().await });
            ok(json!({ "ok": true, "computer": computer }))
        }
        Some(Err(error)) => err(&error),
        None => err_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "the computer was not added",
        ),
    }
}

/// `DELETE /api/computers/{id}`.
pub(super) async fn remove(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let leaving = Arc::clone(&state);
    match off_runtime(move || leaving.computers.remove(&id)).await {
        Some(Ok(told)) => {
            changed(&state);
            ok(json!({ "ok": true, "told": told }))
        }
        Some(Err(error)) => err(&error),
        None => err_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "the computer was not removed",
        ),
    }
}

fn changed(state: &AppState) {
    super::bootstrap::broadcast_invalidate(&state.hub, &["director", "devices"]);
}

/// What a chat runs on and what it is called.
const ABOUT_A_CHAT: &[&str] = &[
    "get_state",
    "get_prompt_config",
    "set_model",
    "set_model_speed",
    "set_thinking_level",
    "set_session_name",
];

/// What of another computer's API is passed on: what Director reads of a chat and
/// what a person can have it do there. Its settings, files outside of a chat and
/// credentials are not.
fn passes(method: &Method, path: &str, body: &[u8]) -> bool {
    match path {
        "sessions" | "awaiting" | "search" | "history" | "changes" | "agents" | "file"
        | "omp/models" | "model-usage" | "director/story" => method == Method::GET,
        "rpc" => {
            let body: Value = serde_json::from_slice(body).unwrap_or_default();
            let command = body["command"].as_str();
            method == Method::POST && command.is_some_and(|command| ABOUT_A_CHAT.contains(&command))
        }
        _ if path.starts_with("receipts/") => method == Method::GET,
        "prompt" | "prewarm" | "command" | "new" | "abort" | "panes/answer" | "desktop/open" => {
            method == Method::POST
        }
        _ => false,
    }
}

/// `/api/computers/{id}/…`: the same on that computer, with the credential that this
/// one has for it. The one who asks needs Control here.
pub(super) async fn relay(
    State(state): State<Arc<AppState>>,
    Path((id, path)): Path<(String, String)>,
    RawQuery(query): RawQuery,
    method: Method,
    body: Bytes,
) -> Response {
    let Some(computer) = state.computers.get(&id) else {
        return err_status(
            StatusCode::NOT_FOUND,
            "Director does not know that computer.",
        );
    };
    if !passes(&method, &path, &body) {
        return err_status(
            StatusCode::NOT_FOUND,
            "not something to ask another computer",
        );
    }
    let asked = match query {
        Some(query) => format!("{path}?{query}"),
        None => path,
    };
    let answer = off_runtime(move || {
        let body = (method != Method::GET).then_some(&body[..]);
        computer.call(method.as_str(), &asked, body)
    });
    match answer.await {
        Some(Ok(reply)) => {
            let status = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::BAD_GATEWAY);
            json_bytes(status, reply.body)
        }
        Some(Err(error)) => err_status(StatusCode::BAD_GATEWAY, &error),
        None => err_status(StatusCode::INTERNAL_SERVER_ERROR, "nobody was asked"),
    }
}

/// JSON that is written already.
pub(super) fn json_bytes(status: StatusCode, body: Vec<u8>) -> Response {
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    response
}

/// `POST /api/director/home {name, url}`: from the computer that Director lives on,
/// with the credential that it was just given.
pub(super) async fn move_in(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let text = |key: &str| body[key].as_str().unwrap_or_default().trim().to_owned();
    let Some(device) = context.device_id().map(str::to_owned) else {
        return err("Only a paired computer can say that.");
    };
    let home = Home {
        name: text("name"),
        url: text("url"),
        device,
    };
    if home.url == own_address(&state) {
        return err("that is this computer itself");
    }
    let jobs = super::director::own_jobs(&state).await;
    let moving = Arc::clone(&state);
    match off_runtime(move || moving.computers.move_in_with(&home)).await {
        Some(Ok(())) => {
            changed(&state);
            ok(json!({ "ok": true, "jobs": jobs }))
        }
        Some(Err(error)) => err(&error),
        None => err_status(StatusCode::INTERNAL_SERVER_ERROR, "that was not kept"),
    }
}

/// Where Director lives, if that is another computer.
pub(super) async fn home(state: &Arc<AppState>) -> Option<Home> {
    let state = Arc::clone(state);
    off_runtime(move || computers::director_home(&state.cfg.state_dir, &state.devices))
        .await
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_is_about_a_chat_is_passed_on() {
        assert!(passes(&Method::GET, "history", b""));
        assert!(passes(&Method::GET, "receipts/abc", b""));
        assert!(passes(&Method::POST, "prompt", b""));
        assert!(passes(&Method::POST, "rpc", br#"{"command":"set_model"}"#));
        assert!(!passes(
            &Method::POST,
            "rpc",
            br#"{"command":"clear_context"}"#
        ));
        for (method, path) in [
            (Method::POST, "bash"),
            (Method::GET, "prompt"),
            (Method::POST, "session/delete"),
            (Method::GET, "devices"),
            (Method::POST, "devices/pairing-codes"),
            (Method::POST, "director/home"),
            (Method::GET, "computers/other/history"),
            (Method::GET, "providers"),
            (Method::POST, "omp/config"),
            (Method::POST, "director/settings"),
            (Method::POST, "rpc"),
        ] {
            assert!(!passes(&method, path, b"{}"), "{method} {path}");
        }
    }
}
