//! Web-push subscription endpoints and the SSE notify stream.

use super::*;
use axum::{
    Json,
    body::Body,
    extract::{Extension, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

pub(super) async fn vapid_public_key(State(state): State<Arc<AppState>>) -> Response {
    ok(json!({ "ok": true, "publicKey": state.push.vapid_public_key() }))
}

pub(super) async fn push_status(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
) -> Response {
    let principal = context.push_principal();
    ok(json!({
        "ok": true,
        "scope": "device",
        "subscribed": state.push.has_subscription(&principal),
    }))
}

pub(super) async fn push_subscribe(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    // Web Push is a device-level capability. The old route required the
    // currently open session path, which meant a phone could never hear about
    // a conversation it had not already opened. Ignore the legacy field while
    // retaining it in the accepted request shape for older clients.
    let Some(sub) = body.get("subscription") else {
        return err_status(StatusCode::BAD_REQUEST, "invalid subscription");
    };
    if !sub.is_object() {
        return err_status(StatusCode::BAD_REQUEST, "invalid subscription");
    }
    let endpoint = sub.get("endpoint").and_then(|v| v.as_str()).unwrap_or("");
    if endpoint.is_empty() {
        return err_status(StatusCode::BAD_REQUEST, "invalid subscription");
    }
    let keys = match sub.get("keys") {
        Some(v) if v.is_object() => v,
        _ => return err_status(StatusCode::BAD_REQUEST, "invalid subscription keys"),
    };
    if keys.get("p256dh").and_then(|v| v.as_str()).is_none()
        || keys.get("auth").and_then(|v| v.as_str()).is_none()
    {
        return err_status(StatusCode::BAD_REQUEST, "invalid subscription keys");
    }
    let principal = context.push_principal();
    // Capability metadata only (see `Push::subscribe`): older clients omit it.
    let inbox_version = body
        .get("inboxVersion")
        .and_then(Value::as_u64)
        .filter(|version| *version >= 1);
    match state.push.subscribe(sub, &principal, inbox_version) {
        Ok(()) => ok(json!({ "ok": true, "scope": "device" })),
        Err(e) if e == crate::server::push::SUBSCRIPTION_OWNERSHIP_CONFLICT => {
            err_status(StatusCode::CONFLICT, &e)
        }
        Err(e) => err(&e),
    }
}

pub(super) async fn push_unsubscribe(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let endpoint = body.get("endpoint").and_then(|v| v.as_str()).unwrap_or("");
    if endpoint.is_empty() {
        return err_status(StatusCode::BAD_REQUEST, "endpoint required");
    }
    let principal = context.push_principal();
    match state.push.unsubscribe(endpoint, &principal) {
        Ok(()) => ok(json!({ "ok": true, "scope": "device" })),
        Err(e) => err(&e),
    }
}

#[derive(Deserialize)]
pub(super) struct NotifyQuery {
    token: Option<String>,
    inbox: Option<String>,
}

fn progress_sse(payload: &Value) -> String {
    format!("event: progress\ndata: {payload}\n\n")
}

/// `GET /api/notify/stream` — Server-Sent Events for native Android: `event:
/// notify` per new notification and `event: ping` every 25s, plus `progress`
/// ticks and `show` (another screen points at a chat). With `?inbox=1` it also sends `snapshot` (a new or unhonourable
/// cursor; silent) and `state` (a read/dismissed change; silent), and every
/// `id:` is a cursor naming the inbox at that event. Without it the stream is
/// the pre-inbox contract: numeric ids and only `notify`. Either way the stream
/// is a [`push::Subscription`]: backlog first, then live, nothing alerted for
/// an item already read or dismissed. Compression is disabled for this
/// response — a buffered SSE stream would silently hang.
pub(super) async fn notify_stream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<NotifyQuery>,
) -> Response {
    // INVARIANT: accept both header and query token for SSE, mirroring
    // how `/ws` accepts `?token=` (native EventSource often cannot set
    // headers). Either is sufficient.
    let header_token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(bearer_token);
    let token = header_token.or(q.token.as_deref()).unwrap_or("");
    let Some(context) = authenticate_token(&state, token) else {
        return err_status(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let device_id = context.device_id().map(str::to_string);
    let devices = Arc::clone(&state.devices);
    // Last-Event-ID is case-insensitive per HTTP; HeaderMap handles that. Its
    // meaning depends on the mode: a cursor for `?inbox=1`, the old numeric id
    // otherwise. The inbox decides what a cursor it cannot honour is owed.
    let last_id = headers.get("last-event-id").and_then(|v| v.to_str().ok());
    let mode = if q.inbox.as_deref() == Some("1") {
        crate::server::push::Mode::Inbox
    } else {
        crate::server::push::Mode::Legacy
    };

    let mut notifications = state.push.inbox().subscribe(mode, last_id);
    // Live status ticks ride the same stream as their own event name, with no
    // SSE id (see `push::progress`): a client that predates them ignores the
    // unknown event instead of buzzing, and `Last-Event-ID` stays a pure
    // replay cursor. Subscribed BEFORE the snapshot so no change falls between.
    let mut progress = crate::server::push::progress::subscribe();
    let running = crate::server::push::progress::snapshot();
    let mut shows = crate::server::push::show::subscribe();

    // Use an mpsc channel as the bridge between the broadcast + timer task
    // and the HTTP body stream. The task drops cleanly when the client
    // disconnects (body_rx closed → send fails → task exits), so no
    // subscriber task is leaked.
    let (body_tx, body_rx) =
        tokio::sync::mpsc::channel::<Result<String, std::convert::Infallible>>(32);

    let hub = Arc::clone(&state.hub);
    let stream_devices = Arc::clone(&devices);
    let stream_device_id = device_id.clone();
    crate::task::spawn(async move {
        // Retained history first (the phone was in Doze), then live. The
        // subscription owns that boundary — which of the two a notification
        // arrived on is its business, not this loop's.
        let mut interval = tokio::time::interval(Duration::from_secs(25));
        // The first tick completes immediately; skip it so the first ping
        // is 25s after connect, not at connect.
        interval.tick().await;
        // Another build takes over: the phone asks that one for the rest.
        let left = hub.left();
        tokio::pin!(left);
        for payload in running {
            if body_tx.send(Ok(progress_sse(&payload))).await.is_err() {
                return;
            }
        }
        loop {
            tokio::select! {
                () = &mut left => break,
                _ = interval.tick() => {
                    if device_id
                        .as_deref()
                        .is_some_and(|id| devices.is_revoked(id))
                    {
                        break;
                    }
                    let sse = "event: ping\ndata: {}\n\n".to_string();
                    if body_tx.send(Ok(sse)).await.is_err() {
                        break;
                    }
                }
                result = notifications.next() => {
                    let Some(delivery) = result else {
                        break;
                    };
                    let sse = format!(
                        "id: {}\nevent: {}\ndata: {}\n\n",
                        delivery.id, delivery.event, delivery.data
                    );
                    if body_tx.send(Ok(sse)).await.is_err() {
                        break;
                    }
                }
                // A lagged receiver just misses ticks; re-entering the loop
                // immediately picks up the next tick instead of disabling this
                // select arm until the next 25 s heartbeat.
                result = progress.recv() => match result {
                    Ok(payload) => {
                        if body_tx.send(Ok(progress_sse(&payload))).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                },
                // Only the newest wish counts, so a lagged one is not missed.
                result = shows.recv() => match result {
                    Ok(payload) => {
                        let sse = format!("event: show\ndata: {payload}\n\n");
                        if body_tx.send(Ok(sse)).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                },
            }
        }
    });

    // Convert the mpsc Receiver into a Stream without requiring the
    // `tokio-stream` crate: `unfold` polls the receiver.
    let stream = futures_util::stream::unfold(
        (body_rx, stream_devices, stream_device_id),
        |(mut rx, devices, device_id)| async move {
            let item = rx.recv().await?;
            // Check at the body boundary, not when enqueuing: buffered
            // notifications must not escape after the device is revoked.
            if device_id
                .as_deref()
                .is_some_and(|id| devices.is_revoked(id))
            {
                return None;
            }
            Some((item, (rx, devices, device_id)))
        },
    );
    // `Body::from_stream` requires `O: Into<Bytes>`; `String` converts via
    // `Bytes::from` (bytes crate, pulled by axum). Map explicitly to Bytes
    // to make the impl visible without adding a direct `bytes` dep in
    // Cargo.toml — axum already depends on it, so `bytes::Bytes` resolves.
    let byte_stream = stream.map(|res| {
        res.map(|s| {
            // Use `axum::body::Bytes` if available, falling back to Vec<u8>.
            // `String` into `Bytes` is the same allocation.
            let bytes: Vec<u8> = s.into_bytes();
            bytes
        })
    });
    let body = Body::from_stream(byte_stream);

    // Build the SSE response with anti-buffering headers.
    // Compression is disabled by NOT nesting this route under the
    // `CompressionLayer` used for `/api/*` — see `router()` below.
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("X-Accel-Buffering", "no")
        .body(body)
        .unwrap()
        .into_response()
}

/// `POST /api/phone/show` `{sessionPath, title?, computer?}`: show this chat on
/// the phone now. `computer` is the address of another computer the phone is
/// paired with, when the chat is there; only that one can judge the path.
/// `how` is what the phone did: `opened`, `locked` (open, behind its lock) or
/// `offered` (in a notification). `ok` is false when none answered.
pub(super) async fn phone_show(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(raw) = session_path_from_body(&body) else {
        return err_status(StatusCode::BAD_REQUEST, "sessionPath required");
    };
    if raw.len() > crate::server::push::MAX_SESSION_PATH_BYTES {
        return err_status(StatusCode::BAD_REQUEST, "session path too long");
    }
    let title = body.get("title").and_then(Value::as_str).unwrap_or("");
    let computer = body.get("computer").and_then(Value::as_str);
    let how = if let Some(computer) = computer {
        if computer.len() > 256 || !computer.starts_with("https://") {
            return err_status(StatusCode::BAD_REQUEST, "invalid computer");
        }
        crate::server::push::show::show(raw, Some(computer), title).await
    } else {
        let Some(path) = resolve_session_path(&state, raw) else {
            return err_status(StatusCode::BAD_REQUEST, "invalid session path");
        };
        let Ok(session) = session_str(&path) else {
            return err("invalid session path");
        };
        crate::server::push::show::show(&session, None, title).await
    };
    ok(json!({ "ok": how.is_some(), "how": how }))
}

/// `POST /api/phone/shown` `{id, how}`: a phone's answer to a `show` event.
pub(super) async fn phone_shown(body: Option<Json<Value>>) -> Response {
    let body = body_value(body);
    let id = body.get("id").and_then(Value::as_u64);
    let how = body.get("how").and_then(Value::as_str);
    let (Some(id), Some(how @ ("opened" | "locked" | "offered"))) = (id, how) else {
        return err_status(StatusCode::BAD_REQUEST, "id and how required");
    };
    ok(json!({ "ok": crate::server::push::show::shown(id, how) }))
}

pub(super) async fn debug_notify(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(bearer_token)
        .unwrap_or("");
    let Some(context) = authenticate_token(&state, token) else {
        return err_status(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    if !context.can_control() {
        return err_status(StatusCode::FORBIDDEN, "forbidden");
    }
    let session = body
        .get("session")
        .and_then(|v| v.as_str())
        .unwrap_or("/tmp/debug.jsonl")
        .to_string();
    if session.len() > crate::server::push::MAX_SESSION_PATH_BYTES {
        return err_status(StatusCode::BAD_REQUEST, "session path too long");
    }
    let title = body
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Test notification")
        .to_string();
    let text = body
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("This is a test from the daemon")
        .to_string();
    let push = Arc::clone(&state.push);
    crate::task::spawn(async move {
        push.notify(&session, &title, &text, crate::server::push::KIND_AGENT_END)
            .await;
    });
    ok(json!({ "ok": true }))
}

/// `GET /api/notifications`: the daemon's inbox as it stands, with the cursor
/// that names that moment. The stream's `snapshot` event carries the same body.
pub(super) async fn notifications_snapshot(State(state): State<Arc<AppState>>) -> Response {
    ok(state.push.inbox().snapshot())
}

/// `POST /api/notifications/ack` `{daemonId, ids, state: "read"|"dismissed"|"checked"}`.
/// Moves the shared flags of exactly those ids; unknown ids and repeats are
/// no-ops. It never resolves a question: a dismissed `needs_input` notification
/// leaves the dialog waiting. Control role (see `required_role`).
pub(super) async fn notifications_ack(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    use crate::server::push::{AckError, AckState, INBOX_CAPACITY, MAX_ID_LEN};
    let body = body_value(body);
    let Some(daemon_id) = body
        .get("daemonId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    else {
        return err_status(StatusCode::BAD_REQUEST, "daemonId required");
    };
    let Some(to) = body
        .get("state")
        .and_then(Value::as_str)
        .and_then(AckState::parse)
    else {
        return err_status(
            StatusCode::BAD_REQUEST,
            "state must be read, dismissed or checked",
        );
    };
    let Some(raw_ids) = body.get("ids").and_then(Value::as_array) else {
        return err_status(StatusCode::BAD_REQUEST, "ids required");
    };
    if raw_ids.len() > INBOX_CAPACITY {
        return err_status(StatusCode::BAD_REQUEST, "too many ids");
    }
    let mut ids = Vec::with_capacity(raw_ids.len());
    for id in raw_ids {
        match id
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= MAX_ID_LEN)
        {
            Some(id) => ids.push(id.to_string()),
            None => return err_status(StatusCode::BAD_REQUEST, "invalid notification id"),
        }
    }
    if to == AckState::Read {
        state.push.read_through(&ids).await;
    }
    match state.push.inbox().acknowledge(daemon_id, &ids, to).await {
        Ok(ack) => {
            if !ack.updated.is_empty() {
                // Silent, after the change is durable: capable service workers
                // close the notification instead of leaving a read one up.
                let push = Arc::clone(&state.push);
                let views = ack.updated.clone();
                crate::task::spawn(async move { push.push_state(&views).await });
            }
            ok(json!({
                "ok": true,
                "daemonId": daemon_id,
                "cursor": ack.cursor,
                "updated": ack.updated,
            }))
        }
        Err(AckError::DaemonMismatch) => err_status(
            StatusCode::CONFLICT,
            "notification inbox belongs to a different daemon",
        ),
        Err(AckError::Persist(e)) => {
            tracing::warn!(error = %e, "notification state not saved");
            err_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                "cannot save notification state",
            )
        }
    }
}
