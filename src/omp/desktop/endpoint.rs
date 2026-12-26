//! The loopback listener desktop omps dial, and the file that tells them
//! where it is.
//!
//! The listener is separate from the phone-facing one and bound to
//! 127.0.0.1 only, so the link can never be reached from the network whatever
//! `--host` says. `<state_dir>/link.json` names its port and a bearer token
//! minted at this start; the file is private to the user, the same trust the
//! extension's own state already has.

use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::{
    Router,
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade, close_code},
    },
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::{Arrival, Hello, bind, install, receive, rpc, unbind};
use crate::server::http::AppState;

const ENDPOINT_FILE: &str = "link.json";
const ENDPOINT_VERSION: u32 = 1;
/// One frame either way: a `message_update` carries the whole assistant
/// message, which can hold large tool arguments, and a queue recovery reply
/// carries the withdrawn photos. Matches native child RPC's reassembled bound.
const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
/// An accepted socket that never says hello is not an omp.
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);

/// What `link.json` holds.
#[derive(Debug, Serialize, Deserialize)]
struct Endpoint {
    version: u32,
    port: u16,
    token: String,
    /// The daemon that published it; only that daemon removes it.
    pid: u32,
}

struct Server {
    state: Arc<AppState>,
    token_digest: [u8; 32],
}

fn digest(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

fn endpoint_path(state_dir: &Path) -> PathBuf {
    state_dir.join(ENDPOINT_FILE)
}

/// Bind the link listener, publish where it is and serve it for the daemon's
/// lifetime.
///
/// # Errors
///
/// A sentence when loopback cannot be bound or the endpoint file cannot be
/// written. The daemon still serves phones without a link; desktop
/// conversations are then read from their files only.
pub async fn serve(state: Arc<AppState>) -> Result<(), String> {
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|e| format!("cannot bind the desktop link listener on loopback: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("desktop link listener has no address: {e}"))?
        .port();
    let token = crate::cli::generate_token();
    let endpoint = Endpoint {
        version: ENDPOINT_VERSION,
        port,
        token: token.clone(),
        pid: std::process::id(),
    };
    let body = serde_json::to_vec(&endpoint)
        .map_err(|e| format!("cannot encode the desktop link endpoint: {e}"))?;
    let path = endpoint_path(&state.cfg.state_dir);
    install::write_private_atomic(&path, &body).map_err(|e| {
        format!(
            "cannot publish the desktop link endpoint {}: {e}",
            path.display()
        )
    })?;

    let app = Router::new()
        .route("/link", get(upgrade))
        .route(
            "/library",
            axum::routing::post(library).layer(axum::extract::DefaultBodyLimit::max(64 * 1024)),
        )
        .with_state(Arc::new(Server {
            state,
            token_digest: digest(&token),
        }));
    tracing::info!(port, "desktop link listening on loopback");
    crate::task::spawn(async move {
        if let Err(error) = axum::serve(listener, app).await {
            tracing::error!(%error, "desktop link listener stopped");
        }
    });
    Ok(())
}

/// Remove the endpoint file this daemon published. Another daemon's file, or
/// an unreadable one, is left alone.
pub fn clear_endpoint(state_dir: &Path) {
    let path = endpoint_path(state_dir);
    let ours = install::read_file_bounded(&path, 4096)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Endpoint>(&bytes).ok())
        .is_some_and(|endpoint| endpoint.pid == std::process::id());
    if ours && let Err(error) = std::fs::remove_file(&path) {
        tracing::debug!(%error, "desktop link endpoint was not removed");
    }
}

async fn upgrade(
    State(server): State<Arc<Server>>,
    headers: HeaderMap,
    socket: WebSocketUpgrade,
) -> Response {
    if let Err(response) = check_link(&headers, &server) {
        return *response;
    }
    let state = Arc::clone(&server.state);
    socket
        .max_message_size(MAX_FRAME_BYTES)
        .max_frame_size(MAX_FRAME_BYTES)
        .on_upgrade(move |socket| connection(state, socket))
}

// An ordinary worker gets neither the phone credential nor Director's. A
// fresh lookup of link.json also survives a daemon swap during a task.
async fn library(
    State(server): State<Arc<Server>>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<Value>,
) -> Response {
    if let Err(response) = check_link(&headers, &server) {
        return *response;
    }
    crate::server::http::agent_request(Arc::clone(&server.state), body).await
}

fn check_link(headers: &HeaderMap, server: &Server) -> Result<(), Box<Response>> {
    // A page in a browser on this machine can open loopback sockets; it
    // always sends Origin, and an omp never does.
    if headers.contains_key(header::ORIGIN) {
        return Err(Box::new(
            (
                StatusCode::FORBIDDEN,
                "browser-origin requests are not accepted",
            )
                .into_response(),
        ));
    }
    let authorised = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|token| bool::from(digest(token)[..].ct_eq(&server.token_digest[..])));
    if !authorised {
        return Err(Box::new(
            (StatusCode::UNAUTHORIZED, "invalid desktop link credentials").into_response(),
        ));
    }
    Ok(())
}

/// One owner's connection, from hello to close.
async fn connection(state: Arc<AppState>, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let hello = match tokio::time::timeout(HELLO_TIMEOUT, stream.next()).await {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<Hello>(text.as_str()),
        _ => {
            tracing::debug!("desktop link closed before its hello");
            return;
        }
    };
    let (outbound, mut queue) = rpc::outbound();
    let bound = hello
        .map_err(|e| format!("desktop link hello is not valid: {e}"))
        .and_then(|hello| bind(&state, hello, Arrival::Connected(outbound)));
    let mut binding = match bound {
        Ok(binding) => binding,
        Err(reason) => {
            tracing::warn!(%reason, "desktop link refused");
            // The owner shows this once; a bare close would only say "gone".
            let refusal = json!({"type": "refused", "reason": reason}).to_string();
            if sink.send(Message::Text(refusal.into())).await.is_ok() {
                let _ = sink.close().await;
            }
            return;
        }
    };
    const LINK_PING_EVERY: Duration = Duration::from_secs(20);
    const LINK_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

    let writer = crate::task::spawn(async move {
        let mut ping = tokio::time::interval(LINK_PING_EVERY);
        ping.tick().await;
        loop {
            tokio::select! {
                frame = queue.next() => match frame {
                    Some(frame) => {
                        if sink.send(Message::Text(frame.into())).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                },
                _ = ping.tick() => {
                    if sink.send(Message::Ping(Vec::new().into())).await.is_err() {
                        break;
                    }
                }
            }
        }
        // The link was replaced or removed, or the socket failed: either way
        // the owner should see its connection end and dial again.
        let _ = sink.close().await;
    });

    let (reason, exited) = loop {
        let reason = match tokio::time::timeout(LINK_IDLE_TIMEOUT, stream.next()).await {
            Err(_) => "keepalive timeout (owner stopped responding)".to_string(),
            Ok(None) => "end of stream".to_string(),
            Ok(Some(Err(error))) => format!("read: {error}"),
            Ok(Some(Ok(Message::Close(frame)))) => {
                let exited = frame.is_some_and(|frame| {
                    frame.code == close_code::NORMAL
                        && matches!(frame.reason.as_str(), "shutdown" | "no session file")
                });
                break ("closed by the owner".to_string(), exited);
            }
            Ok(Some(Ok(Message::Text(text)))) => {
                let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else {
                    continue;
                };
                if let Err(why) = receive(&state, &mut binding, frame, text.len()) {
                    break (why, false);
                }
                continue;
            }
            // Pings/pongs reset the idle deadline; owners send no binary.
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Binary(_)))) => continue,
        };
        break (reason, false);
    };
    writer.abort();
    unbind(&state, &binding, &reason, exited);
}
