//! What the phone asks about previews: which dev servers a chat can show, and
//! the address that opens one (`src/server/preview.rs` answers there). An HTML
//! file on this computer opens without a server of its own ([`folder`]).

use super::{
    AppState, body_value, err_status, files::project_cwd, host_name, json_response, off_runtime,
    ok, resolve_session_path, session_str,
};
use crate::server::{http::SessionQuery, http::auth::AuthContext, preview};
use axum::{
    Json,
    extract::{Extension, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use serde_json::{Value, json};
use std::sync::Arc;

pub(super) mod folder;

/// `GET /api/preview/servers?session=`: what listens on this computer, the
/// chat's own dev servers first.
pub(super) async fn servers(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SessionQuery>,
    headers: HeaderMap,
) -> Response {
    let asked = Arc::clone(&state);
    let found = off_runtime(move || {
        let session = resolve_session_path(&asked, &q.session?)?;
        Some((session_str(&session).ok()?, project_cwd(&session).ok()))
    });
    let Some((session, project)) = found.await.flatten() else {
        return err_status(StatusCode::BAD_REQUEST, "invalid session path");
    };
    let agent = state
        .children
        .pid_for(&session)
        .or_else(|| crate::omp::desktop::live_pid(&session))
        .and_then(|pid| u32::try_from(pid).ok());
    let servers = preview::list(&state.preview, &session, agent, project).await;
    if servers.iter().any(|server| server.mine && server.page) {
        expect(&state, &headers);
    }
    ok(json!({ "ok": true, "servers": servers }))
}

/// `POST /api/preview/open {port, path}`: an address that shows `path` of the dev
/// server on `port`, good for the next minute.
pub(super) async fn open(
    State(state): State<Arc<AppState>>,
    Extension(asker): Extension<AuthContext>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let port = body["port"]
        .as_u64()
        .and_then(|port| u16::try_from(port).ok());
    let Some(port) = port.filter(|port| state.preview.may_show(*port)) else {
        return err_status(
            StatusCode::BAD_REQUEST,
            "a port from 1024 up is needed, and not one of Pulse's own",
        );
    };
    // An agent has the computer itself. A pass is for somebody's eyes.
    if asker.is_director() {
        return err_status(StatusCode::FORBIDDEN, "forbidden");
    }
    let Some(app) = app_origin(&headers) else {
        return err_status(StatusCode::BAD_REQUEST, "no address to open it beside");
    };
    let device = asker.device_id().map(str::to_owned);
    let path = body["path"].as_str().unwrap_or("/");
    let opened = state.preview.open(device, &app, port, path);
    match opened.await {
        Ok((url, origin)) => {
            expect(&state, &headers);
            ok(json!({ "ok": true, "port": port, "url": url, "origin": origin }))
        }
        Err(obstacle) => json_response(StatusCode::CONFLICT, obstacle.to_json()),
    }
}

/// See that the address of previews is known, and still true, by the next tap.
fn expect(state: &Arc<AppState>, headers: &HeaderMap) {
    if let Some(app) = app_origin(headers) {
        let preview = Arc::clone(&state.preview);
        crate::task::spawn(async move { preview.expect(&app).await });
    }
}

/// Pulse's own origin as the phone's browser sees it. It names it on a POST; a
/// plain read of the page's own origin goes without, and is known by its host.
fn app_origin(headers: &HeaderMap) -> Option<String> {
    let text = |name| headers.get(name).and_then(|value| value.to_str().ok());
    if let Some(origin) = text(header::ORIGIN).filter(|origin| *origin != "null") {
        return Some(origin.to_owned());
    }
    let host = text(header::HOST).filter(|host| !host_name(host).is_empty())?;
    let forwarded = headers.get("x-forwarded-proto");
    let secure = forwarded.is_some_and(|scheme| scheme == "https");
    Some(format!("http{}://{host}", if secure { "s" } else { "" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pulses_own_origin_is_what_the_browser_says_it_is() {
        let of = |pairs: &[(&'static str, &str)]| {
            let pairs = pairs.iter().map(|(name, value)| {
                let name: header::HeaderName = name.parse().unwrap();
                (name, value.parse().unwrap())
            });
            app_origin(&pairs.collect())
        };
        let host = ("host", "desk.ts.net");
        let proxied = ("x-forwarded-proto", "https");
        assert_eq!(of(&[host, proxied]).as_deref(), Some("https://desk.ts.net"));
        assert_eq!(
            of(&[("host", "192.168.1.5:7682")]).as_deref(),
            Some("http://192.168.1.5:7682")
        );
        // In front of a proxy that says nothing about itself.
        assert_eq!(
            of(&[
                ("host", "127.0.0.1:7682"),
                ("origin", "https://pulse.example.com")
            ])
            .as_deref(),
            Some("https://pulse.example.com")
        );
        assert_eq!(of(&[]), None);
    }
}
