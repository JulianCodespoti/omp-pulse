//! Bearer-token authentication and per-route roles, plus the device pairing,
//! listing and revocation endpoints.

use super::*;
use crate::{
    server::device_auth::{AuthenticatedDevice, DeviceRole},
    server::push::PushPrincipal,
    types::Config,
};
use axum::{
    Json,
    extract::{Extension, Path, State},
    http::{StatusCode, header},
    middleware,
    response::Response,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use subtle::ConstantTimeEq;

/// The authenticated principal for a request. The desktop owner is an
/// out-of-band administrator, while phone requests carry an independent
/// device identity that can be revoked without changing other devices.
/// The internal Director child authenticates over loopback with a per-run
/// ephemeral token that grants Control (never Admin).
#[derive(Clone)]
pub(super) struct AuthContext {
    owner: bool,
    director: bool,
    device: Option<AuthenticatedDevice>,
}

impl AuthContext {
    fn owner() -> Self {
        Self {
            owner: true,
            director: false,
            device: None,
        }
    }

    fn director() -> Self {
        Self {
            owner: false,
            director: true,
            device: None,
        }
    }

    fn device(device: AuthenticatedDevice) -> Self {
        Self {
            owner: false,
            director: false,
            device: Some(device),
        }
    }

    pub(super) fn role(&self) -> DeviceRole {
        if self.director {
            return DeviceRole::Control;
        }
        self.device
            .as_ref()
            .map(|device| device.role)
            .unwrap_or(DeviceRole::Admin)
    }

    pub(super) fn is_director(&self) -> bool {
        self.director
    }

    pub(super) fn can_control(&self) -> bool {
        self.owner || self.director || self.role().can_control()
    }

    pub(super) fn is_admin(&self) -> bool {
        !self.director && (self.owner || self.role().is_admin())
    }

    pub(super) fn device_id(&self) -> Option<&str> {
        self.device.as_ref().map(|device| device.id.as_str())
    }
    pub(super) fn push_principal(&self) -> PushPrincipal {
        match self.device_id() {
            Some(id) => PushPrincipal::Device(id.to_string()),
            None => PushPrincipal::Owner,
        }
    }
}

fn hash_token(token: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(token.as_bytes());
    let out = h.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

fn token_matches(cfg: &Config, token: &str) -> bool {
    match &cfg.token_hash {
        Some(expected) => {
            let actual = hash_token(token);
            bool::from(expected[..].ct_eq(&actual[..]))
        }
        // No owner token configured: device authentication may still work,
        // but an unconfigured installation cannot use desktop administration.
        None => false,
    }
}

/// Extract the token from an `Authorization` header: `/^Bearer\\s+(.+)$/i`.
pub(super) fn bearer_token(header: &str) -> Option<&str> {
    let h = header.trim();
    let (scheme, rest) = h.split_once(char::is_whitespace)?;
    if !scheme.eq_ignore_ascii_case("Bearer") {
        return None;
    }
    let token = rest.trim();
    if token.is_empty() { None } else { Some(token) }
}

pub(super) fn authenticate_token(state: &AppState, token: &str) -> Option<AuthContext> {
    if token_matches(&state.cfg, token) {
        return Some(AuthContext::owner());
    }
    if state.children.matches_director_token(token) {
        return Some(AuthContext::director());
    }
    let device = state.devices.authenticate(token)?;
    // `observe` rewrites and double-fsyncs devices.json at most once per minute.
    // Offload from the 2-thread tokio worker pool whenever a runtime is active.
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let devices = Arc::clone(&state.devices);
        let id = device.id.clone();
        handle.spawn_blocking(move || devices.observe(&id));
    } else {
        state.devices.observe(&device.id);
    }
    Some(AuthContext::device(device))
}

#[derive(Clone, Copy)]
enum RequiredRole {
    Read,
    Control,
    Admin,
}

fn required_role(path: &str, method: &axum::http::Method) -> RequiredRole {
    let read_method = *method == axum::http::Method::GET || *method == axum::http::Method::HEAD;
    // Diagnostics executes the live doctor chain (including scratch writes and
    // a bounded external probe), while these endpoints expose arbitrary files
    // under a session's cwd. Keep both classes away from read-only devices even
    // for GET requests.
    if path == "/api/diagnostics"
        || path == "/api/commands"
        || path == "/api/director/library"
        || path == "/api/file"
        || path == "/api/file-info"
        || path == "/api/changed-files"
        || path == "/api/files"
        || path == "/api/changes"
        || path == "/api/browse"
        || path == "/api/raw"
    {
        return RequiredRole::Control;
    }
    // Saving an image makes this computer fetch a URL from a conversation, so
    // the import (every non-read method) needs Control. Reading saved bytes is
    // a local read like `/api/image`. Explicit so no other arm changes either.
    if path == "/api/saved-image" {
        return if read_method {
            RequiredRole::Read
        } else {
            RequiredRole::Control
        };
    }
    // It changes which program answers from here on.
    if path == "/api/swap" {
        return RequiredRole::Admin;
    }
    if path == "/api/devices/pairing-codes" || (path == "/api/devices" && read_method) {
        return RequiredRole::Admin;
    }
    // Sign-in carries pasted API keys and switches the computer's omp account,
    // so even the read-only GETs (the provider list, the live transcript) are
    // Admin: a transcript holds authorization URLs and codes.
    if path == "/api/providers" || path.starts_with("/api/providers/") {
        return RequiredRole::Admin;
    }
    // Plugins: reading the catalogue or a script is Read, and every mutation
    // (switching a plugin on or off) is Control. Reading a source is Control
    // too, even for GET: it runs the source's command on this computer when the
    // cache is stale, which is what keeps `/api/diagnostics` away from read-only
    // devices above (a read-only device once made the daemon run commands by
    // polling a source). This arm is explicit so no earlier arm or the default
    // can change that, and it is Control rather than Admin because a control
    // device can already run commands on this computer through `/api/bash`:
    // approving a plugin's fixed, displayed commands grants it nothing new.
    if path == "/api/plugins" || path.starts_with("/api/plugins/") {
        return if read_method && !is_plugin_source(path) {
            RequiredRole::Read
        } else {
            RequiredRole::Control
        };
    }
    if let Some(resource) = path.strip_prefix("/api/omp/") {
        // Even lists can expose command lines, project configuration and logs.
        // Only persistent account/project settings need Admin; a controller
        // can already manage jobs and MCP through the session command route.
        return if !read_method
            && matches!(
                resource,
                "config" | "agents" | "roles" | "plugins" | "skills"
            ) {
            RequiredRole::Admin
        } else {
            RequiredRole::Control
        };
    }
    // Which computers Director looks after decides who can act in whose chats. To go
    // to one of them is to act there, reading included.
    if path == "/api/computers" || path.starts_with("/api/computers/") {
        let rest = path.trim_start_matches("/api/computers").trim_matches('/');
        return match (rest.contains('/'), read_method) {
            (true, _) => RequiredRole::Control,
            (false, true) => RequiredRole::Read,
            (false, false) => RequiredRole::Admin,
        };
    }
    // Revocation is checked against the principal in the handler so a device
    // can revoke itself while an administrator can revoke another device.
    if path == "/api/devices" || path.starts_with("/api/devices/") {
        return RequiredRole::Read;
    }
    if path == "/api/open" {
        // Opening a timeline is read-only. In particular, a read device must
        // not trigger the optional child pre-warm in the handler.
        return RequiredRole::Read;
    }
    if path == "/api/director/session" {
        return if read_method {
            RequiredRole::Read
        } else {
            RequiredRole::Control
        };
    }
    // Reporting how a chat behaved on a device that may read it. The switch
    // and the deletion, on `/api/telemetry` itself, stay with Control.
    if path == "/api/telemetry/rows" {
        return RequiredRole::Read;
    }
    if path == "/api/prompt"
        || path == "/api/bash"
        || path == "/api/command"
        || path == "/api/export"
        || path == "/api/session/delete"
        || path == "/api/rpc"
        || path == "/api/abort"
        || path == "/api/new"
        || path == "/api/prewarm"
        || path == "/api/director/reset"
        || path == "/api/transcribe"
        || path == "/api/transcribe/warm"
        || path == "/api/panes/answer"
        || path == "/api/desktop/open"
        || path == "/api/desktop/close"
        || path == "/api/phone/show"
        || path == "/api/phone/shown"
        || path == "/api/push/subscribe"
        || path == "/api/push/unsubscribe"
        || path == "/api/notifications/ack"
        || path == "/api/preview/ports"
        || path == "/api/preview/session"
        || path == "/api/preview/file"
    {
        return RequiredRole::Control;
    }
    if read_method {
        RequiredRole::Read
    } else {
        // Unknown future mutation routes fail closed for read-only devices.
        RequiredRole::Control
    }
}

/// `/api/plugins/{id}/sources/{source}`. A plugin id never holds a `/`.
fn is_plugin_source(path: &str) -> bool {
    path.strip_prefix("/api/plugins/")
        .and_then(|rest| rest.split_once('/'))
        .is_some_and(|(_, tail)| tail.starts_with("sources/"))
}

fn allows(ctx: &AuthContext, required: RequiredRole) -> bool {
    match required {
        RequiredRole::Read => true,
        RequiredRole::Control => ctx.can_control(),
        RequiredRole::Admin => ctx.is_admin(),
    }
}

pub(super) async fn require_auth(
    State(state): State<Arc<AppState>>,
    original_uri: axum::extract::OriginalUri,
    mut req: axum::extract::Request,
    next: middleware::Next,
) -> Response {
    let Some(token) = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(bearer_token)
    else {
        return err_status(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let Some(context) = authenticate_token(&state, token) else {
        return err_status(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    // The nested router strips /api from Request::uri(); authorization uses
    // the original public route, or every privileged GET falls through as read.
    if !allows(&context, required_role(original_uri.path(), req.method())) {
        return err_status(StatusCode::FORBIDDEN, "forbidden");
    }
    req.extensions_mut().insert(context);
    next.run(req).await
}

#[derive(Deserialize)]
struct PairingCodeRequest {
    role: Option<DeviceRole>,
    name: Option<String>,
}

/// Unauthenticated enrollment endpoint. The code is the only credential
/// accepted here; owner/device bearer tokens are never returned by this path.
pub(super) async fn pair_device(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let code = body
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let name = body.get("name").and_then(Value::as_str);
    if code.is_empty() {
        return err_status(StatusCode::UNAUTHORIZED, "invalid pairing code");
    }
    match state.devices.redeem_pairing_code(code, name) {
        Ok(result) => {
            super::bootstrap::broadcast_invalidate(&state.hub, &["devices"]);
            ok(json!({ "ok": true, "token": result.token, "device": result.device }))
        }
        Err(_) => err_status(StatusCode::UNAUTHORIZED, "invalid pairing code"),
    }
}

/// Mint an enrollment code. `require_auth` has already enforced administrator
/// access, including the desktop owner credential.
pub(super) async fn issue_pairing_code(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let request: PairingCodeRequest = match serde_json::from_value(body) {
        Ok(request) => request,
        Err(_) => return err_status(StatusCode::BAD_REQUEST, "invalid pairing-code request"),
    };
    let role = request.role.unwrap_or(DeviceRole::Control);
    match state
        .devices
        .issue_pairing_code(role, request.name.as_deref())
    {
        Ok(code) => ok(json!({
            "ok": true,
            "code": code.code,
            "expiresAt": code.expires_at,
        })),
        Err(e) => err_status(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

pub(super) fn device_summary(state: &AppState, context: &AuthContext) -> Option<Value> {
    if let Some(id) = context.device_id() {
        return state
            .devices
            .device(id)
            .and_then(|device| serde_json::to_value(device).ok());
    }
    // Owner credentials are trusted desktop administration, not a paired
    // phone. Return a redacted synthetic view for settings/health consumers.
    Some(json!({
        "id": "owner",
        "name": "Owner",
        "role": "admin",
        "capabilities": DeviceRole::Admin.capabilities(),
    }))
}

pub(super) async fn device_me(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
) -> Response {
    match device_summary(&state, &context) {
        Some(device) => ok(json!({ "ok": true, "device": device })),
        None => err_status(StatusCode::UNAUTHORIZED, "unauthorized"),
    }
}

pub(super) async fn list_devices(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
) -> Response {
    let current = context.device_id().unwrap_or("owner");
    ok(json!({
        "ok": true,
        "devices": state.devices.list(),
        "currentDeviceId": current,
    }))
}

pub(super) async fn revoke_device(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    Path(device_id): Path<String>,
) -> Response {
    // Any device may invalidate itself. Only an administrator may invalidate
    // another device. The owner synthetic id is never a revocable device.
    if context.device_id() != Some(device_id.as_str()) && !context.is_admin() {
        return err_status(StatusCode::FORBIDDEN, "forbidden");
    }
    match state.devices.revoke(&device_id) {
        Ok(true) => {
            super::bootstrap::broadcast_invalidate(&state.hub, &["devices"]);
            ok(json!({ "ok": true }))
        }
        Ok(false) => err_status(StatusCode::NOT_FOUND, "device not found"),
        Err(e) => err_status(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_delete_and_director_need_a_control_device() {
        let get = axum::http::Method::GET;
        let post = axum::http::Method::POST;
        for path in [
            "/api/export",
            "/api/session/delete",
            "/api/director/session",
            "/api/director/reset",
        ] {
            assert!(matches!(required_role(path, &post), RequiredRole::Control));
        }
        assert!(matches!(
            required_role("/api/director/session", &get),
            RequiredRole::Read
        ));
        assert!(matches!(
            required_role("/api/computers", &get),
            RequiredRole::Read
        ));
        for method in [&get, &post] {
            assert!(matches!(
                required_role("/api/computers/desk/history", method),
                RequiredRole::Control
            ));
        }
        assert!(matches!(
            required_role("/api/computers", &post),
            RequiredRole::Admin
        ));
        assert!(matches!(
            required_role("/api/computers/desk", &axum::http::Method::DELETE),
            RequiredRole::Admin
        ));
        let director = AuthContext::director();
        assert!(director.can_control());
        assert!(!director.is_admin());
        assert!(allows(&director, RequiredRole::Control));
        assert!(!allows(&director, RequiredRole::Admin));
    }

    /// The person holding a read-only phone can report how it behaved, but not
    /// decide what the computer records or throw the recording away.
    #[test]
    fn a_read_only_device_reports_to_the_recording_but_does_not_control_it() {
        let get = axum::http::Method::GET;
        let post = axum::http::Method::POST;
        let delete = axum::http::Method::DELETE;
        for (path, method) in [("/api/telemetry", &get), ("/api/telemetry/rows", &post)] {
            assert!(matches!(required_role(path, method), RequiredRole::Read));
        }
        for method in [&post, &delete] {
            assert!(matches!(
                required_role("/api/telemetry", method),
                RequiredRole::Control
            ));
        }
    }

    /// The inbox is shared by every paired device, so a read-only pairing may
    /// look at it but not change what the others see.
    #[test]
    fn the_notification_inbox_is_readable_but_only_a_controller_can_acknowledge() {
        let get = axum::http::Method::GET;
        let post = axum::http::Method::POST;
        assert!(matches!(
            required_role("/api/notifications", &get),
            RequiredRole::Read
        ));
        assert!(matches!(
            required_role("/api/notifications/ack", &post),
            RequiredRole::Control
        ));
        let read_only = AuthContext::device(AuthenticatedDevice {
            id: "d1".to_owned(),
            role: DeviceRole::Read,
        });
        assert!(!allows(
            &read_only,
            required_role("/api/notifications/ack", &post)
        ));
    }

    /// Saving an image makes this computer fetch a URL from a conversation: a
    /// read-only device may open an image already saved, never start a save.
    #[test]
    fn saved_images_read_with_get_and_import_with_control() {
        let path = "/api/saved-image";
        assert!(matches!(
            required_role(path, &axum::http::Method::GET),
            RequiredRole::Read
        ));
        let read_only = AuthContext::device(AuthenticatedDevice {
            id: "d1".to_owned(),
            role: DeviceRole::Read,
        });
        let controller = AuthContext::device(AuthenticatedDevice {
            id: "d2".to_owned(),
            role: DeviceRole::Control,
        });
        for method in [
            axum::http::Method::POST,
            axum::http::Method::PUT,
            axum::http::Method::DELETE,
        ] {
            assert!(matches!(
                required_role(path, &method),
                RequiredRole::Control
            ));
            assert!(!allows(&read_only, required_role(path, &method)));
            assert!(allows(&controller, required_role(path, &method)));
        }
        assert!(allows(
            &read_only,
            required_role(path, &axum::http::Method::GET)
        ));
        assert!(allows(
            &AuthContext::owner(),
            required_role(path, &axum::http::Method::POST)
        ));
    }

    #[test]
    fn provider_sign_in_is_admin_even_for_reads() {
        for method in [axum::http::Method::GET, axum::http::Method::POST] {
            for path in [
                "/api/providers",
                "/api/providers/login",
                "/api/providers/login/input",
                "/api/providers/login/cancel",
            ] {
                assert!(matches!(required_role(path, &method), RequiredRole::Admin));
            }
        }
    }
    #[test]
    fn plugins_read_with_get_and_switch_or_run_with_control() {
        let get = axum::http::Method::GET;
        let post = axum::http::Method::POST;
        for path in ["/api/plugins", "/api/plugins/host-usage/client.js"] {
            assert!(matches!(required_role(path, &get), RequiredRole::Read));
        }
        let state = "/api/plugins/host-usage/state";
        assert!(matches!(required_role(state, &post), RequiredRole::Control));
        // A source read runs a command on a stale cache: never for a read-only device.
        let source = "/api/plugins/host-usage/sources/load";
        assert!(matches!(required_role(source, &get), RequiredRole::Control));

        let read_only = AuthContext::device(AuthenticatedDevice {
            id: "d1".to_owned(),
            role: DeviceRole::Read,
        });
        let control = AuthContext::device(AuthenticatedDevice {
            id: "d2".to_owned(),
            role: DeviceRole::Control,
        });
        assert!(allows(&read_only, required_role("/api/plugins", &get)));
        assert!(!allows(&read_only, required_role(source, &get)));
        assert!(allows(&control, required_role(source, &get)));
        assert!(!allows(&read_only, required_role(state, &post)));
        assert!(allows(&control, required_role(state, &post)));
        for mutation in [
            "/api/plugins/host-usage/options",
            "/api/plugins/host-usage/actions/start",
        ] {
            assert!(matches!(
                required_role(mutation, &post),
                RequiredRole::Control
            ));
            assert!(!allows(&read_only, required_role(mutation, &post)));
            assert!(allows(&control, required_role(mutation, &post)));
        }
    }

    #[test]
    fn omp_admin_distinguishes_settings_writes_from_control() {
        use axum::http::Method;
        for path in [
            "/api/omp/config",
            "/api/omp/agents",
            "/api/omp/roles",
            "/api/omp/plugins",
            "/api/omp/skills",
        ] {
            for method in [Method::GET, Method::HEAD] {
                assert!(matches!(
                    required_role(path, &method),
                    RequiredRole::Control
                ));
            }
            for method in [Method::POST, Method::DELETE] {
                assert!(matches!(required_role(path, &method), RequiredRole::Admin));
            }
        }
        assert!(matches!(
            required_role("/api/omp/skills/content", &Method::GET),
            RequiredRole::Control
        ));
        for path in [
            "/api/omp/jobs",
            "/api/omp/jobs/logs",
            "/api/omp/usage",
            "/api/omp/mcp",
            "/api/omp/models",
        ] {
            for method in [Method::GET, Method::POST] {
                assert!(matches!(
                    required_role(path, &method),
                    RequiredRole::Control
                ));
            }
        }
    }
}
