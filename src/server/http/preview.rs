//! Authenticated page previews: a localhost dev server or an HTML file on this
//! computer, shown on the phone under a short-lived capability path.
//!
//! Lets a phone open what an agent links to (for example Vite on
//! `127.0.0.1:5173`, or a report it wrote to `/tmp/report.html`) over the
//! existing Tailscale/Pulse connection without exposing extra ports or leaking
//! the Pulse pairing token into the previewed page.
//!
//! Security model:
//! - `POST /api/preview/session` (Control role) mints a short-lived, 128-bit
//!   random capability token bound to one loopback port (`>= 1024`, never the
//!   daemon's own port). `POST /api/preview/file` mints one bound to a folder
//!   holding an HTML file the conversation can see (see [`folder`]).
//! - `/p/{token}/` and `/p/{token}/{*rest}` proxy strictly to `127.0.0.1:{port}`
//!   (falling back to `[::1]:{port}`), strip cookies/auth headers in both
//!   directions, cap response bodies at 16 MiB, and never follow upstream
//!   redirects outside the preview prefix. A folder grant serves read-only
//!   web files from its folder instead.
//! - Every `/p/` response carries `Content-Security-Policy: sandbox …`, and the
//!   web UI mounts the preview inside `<iframe sandbox="allow-scripts
//!   allow-forms allow-popups">` (opaque origin, no `allow-same-origin`), so
//!   untrusted preview JS can never read Pulse's `localStorage` credentials,
//!   not even when the page is opened in its own tab.

use super::{AppState, body_value, err_status, ok};
use axum::{
    Json,
    body::Body,
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header},
    response::Response,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

mod folder;

pub(super) use folder::preview_create_file_session;

const PREVIEW_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_PREVIEW_SESSIONS: usize = 32;
const MAX_PREVIEW_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PREVIEW_REQUEST_BYTES: usize = 2 * 1024 * 1024;

/// What a capability token opens.
#[derive(Clone)]
enum GrantTarget {
    /// A dev server listening on this loopback port.
    Port(u16),
    /// Read-only web files under one folder.
    Folder(folder::FolderGrant),
}

struct PreviewGrant {
    target: GrantTarget,
    expires_at: Instant,
}

/// Applied to every `/p/` response, proxied or served. The iframe's sandbox
/// attribute protects the page only while it sits in the iframe: "Open in new
/// tab" once loaded a previewed page as a top-level document on Pulse's own
/// origin, where its scripts could read the pairing token. The header makes
/// the document opaque-origin wherever it is opened. Flags match the iframe.
const PREVIEW_SANDBOX_CSP: &str = "sandbox allow-scripts allow-forms allow-popups allow-modals";

static GRANTS: LazyLock<Mutex<HashMap<String, PreviewGrant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

static PREVIEW_AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(3)))
        .timeout_global(Some(Duration::from_secs(15)))
        .http_status_as_error(false)
        .max_redirects(0)
        .build()
        .new_agent()
});

fn validate_port(port: u16, daemon_port: u16) -> Result<(), &'static str> {
    if port < 1024 {
        return Err("preview port must be 1024 or higher");
    }
    if port == daemon_port {
        return Err("cannot preview the omp-pulse daemon port");
    }
    Ok(())
}

fn issue_grant(target: GrantTarget) -> String {
    let token = format!("{:032x}", rand::random::<u128>());
    let now = Instant::now();
    let mut map = GRANTS.lock().unwrap_or_else(|p| p.into_inner());
    map.retain(|_, g| g.expires_at > now);
    while map.len() >= MAX_PREVIEW_SESSIONS {
        if let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, g)| g.expires_at)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        } else {
            break;
        }
    }
    map.insert(
        token.clone(),
        PreviewGrant {
            target,
            expires_at: now + PREVIEW_TTL,
        },
    );
    token
}

fn resolve_grant(token: &str) -> Option<GrantTarget> {
    let now = Instant::now();
    let mut map = GRANTS.lock().unwrap_or_else(|p| p.into_inner());
    let grant = map.get(token)?;
    if grant.expires_at <= now {
        map.remove(token);
        return None;
    }
    Some(grant.target.clone())
}

/// `GET /api/preview/ports`: list local loopback TCP ports currently listening
/// (`>= 1024`, excluding the daemon's own port).
pub(super) async fn preview_ports(State(state): State<Arc<AppState>>) -> Response {
    let daemon_port = state.cfg.port;
    let ports = crate::task::spawn_blocking(move || detect_listening_ports(daemon_port))
        .await
        .unwrap_or_default();
    ok(json!({ "ok": true, "ports": ports }))
}

/// `POST /api/preview/session`: mint a short-lived capability path `/p/{token}/`
/// scoped strictly to one loopback port.
pub(super) async fn preview_create_session(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(port) = body
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
    else {
        return err_status(
            StatusCode::BAD_REQUEST,
            "valid port (1024..=65535) required",
        );
    };
    if let Err(msg) = validate_port(port, state.cfg.port) {
        return err_status(StatusCode::BAD_REQUEST, msg);
    }
    let token = issue_grant(GrantTarget::Port(port));
    ok(json!({
        "ok": true,
        "port": port,
        "url": format!("/p/{token}/"),
        "expiresInSecs": PREVIEW_TTL.as_secs(),
    }))
}

pub(super) async fn preview_root(Path(token): Path<String>, req: Request) -> Response {
    proxy_preview(token, String::new(), req).await
}

pub(super) async fn preview_subpath(
    Path((token, rest)): Path<(String, String)>,
    req: Request,
) -> Response {
    proxy_preview(token, rest, req).await
}

async fn proxy_preview(token: String, rest: String, req: Request) -> Response {
    let mut response = match resolve_grant(&token) {
        Some(GrantTarget::Port(port)) => proxy_port(port, &token, rest, req).await,
        Some(GrantTarget::Folder(grant)) => folder::serve(grant, &token, rest, req).await,
        None => err_status(StatusCode::NOT_FOUND, "preview session expired or unknown"),
    };
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(PREVIEW_SANDBOX_CSP),
    );
    response
}

async fn proxy_port(port: u16, token: &str, rest: String, req: Request) -> Response {
    let method = req.method().clone();
    if !matches!(
        method,
        Method::GET | Method::HEAD | Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    ) {
        return err_status(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
    }
    let query = req.uri().query().map(str::to_owned);
    let req_headers = req.headers().clone();
    let req_body = match axum::body::to_bytes(req.into_body(), MAX_PREVIEW_REQUEST_BYTES).await {
        Ok(b) => b.to_vec(),
        Err(_) => {
            return err_status(
                StatusCode::PAYLOAD_TOO_LARGE,
                "preview request body too large",
            );
        }
    };

    let prefix = format!("/p/{token}");
    let result = crate::task::spawn_blocking(move || {
        forward_loopback(
            port,
            &method,
            &rest,
            query.as_deref(),
            &req_headers,
            req_body,
        )
    })
    .await;

    match result {
        Ok(Ok(upstream)) => build_preview_response(upstream, &prefix),
        Ok(Err(msg)) => err_status(StatusCode::BAD_GATEWAY, &msg),
        Err(_) => err_status(StatusCode::INTERNAL_SERVER_ERROR, "preview worker failed"),
    }
}

struct UpstreamResponse {
    status: StatusCode,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn forward_loopback(
    port: u16,
    method: &Method,
    rest: &str,
    query: Option<&str>,
    req_headers: &HeaderMap,
    req_body: Vec<u8>,
) -> Result<UpstreamResponse, String> {
    let path_and_query = match query {
        Some(q) if !q.is_empty() => format!("/{rest}?{q}"),
        _ => format!("/{rest}"),
    };
    let ipv4_url = format!("http://127.0.0.1:{port}{path_and_query}");
    match send_once(&ipv4_url, method, req_headers, &req_body) {
        Ok(resp) => Ok(resp),
        Err(ureq::Error::ConnectionFailed | ureq::Error::Io(_)) => {
            let ipv6_url = format!("http://[::1]:{port}{path_and_query}");
            send_once(&ipv6_url, method, req_headers, &req_body)
                .map_err(|e| format!("could not reach localhost:{port}: {e}"))
        }
        Err(e) => Err(format!("preview upstream error on localhost:{port}: {e}")),
    }
}

fn send_once(
    url: &str,
    method: &Method,
    req_headers: &HeaderMap,
    req_body: &[u8],
) -> Result<UpstreamResponse, ureq::Error> {
    let agent = &*PREVIEW_AGENT;
    let resp = match *method {
        Method::GET => {
            let mut req = agent.get(url);
            req = copy_safe_request_headers(req, req_headers);
            req.call()?
        }
        Method::HEAD => {
            let mut req = agent.head(url);
            req = copy_safe_request_headers(req, req_headers);
            req.call()?
        }
        Method::DELETE => {
            let mut req = agent.delete(url);
            req = copy_safe_request_headers(req, req_headers);
            req.call()?
        }
        Method::POST => {
            let mut req = agent.post(url);
            req = copy_safe_request_headers_body(req, req_headers);
            req.send(req_body)?
        }
        Method::PUT => {
            let mut req = agent.put(url);
            req = copy_safe_request_headers_body(req, req_headers);
            req.send(req_body)?
        }
        Method::PATCH => {
            let mut req = agent.patch(url);
            req = copy_safe_request_headers_body(req, req_headers);
            req.send(req_body)?
        }
        _ => unreachable!(),
    };

    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut headers = Vec::new();
    for (name, value) in resp.headers() {
        let lower = name.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "connection"
                | "keep-alive"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailers"
                | "transfer-encoding"
                | "upgrade"
                | "content-length"
                | "content-encoding"
                | "set-cookie"
                | "x-frame-options"
                | "content-security-policy"
        ) {
            continue;
        }
        if let Ok(v) = value.to_str() {
            headers.push((lower, v.to_owned()));
        }
    }
    let body = if *method == Method::HEAD {
        Vec::new()
    } else {
        let mut resp = resp;
        resp.body_mut()
            .with_config()
            .limit(MAX_PREVIEW_RESPONSE_BYTES)
            .read_to_vec()?
    };
    Ok(UpstreamResponse {
        status,
        headers,
        body,
    })
}

fn is_safe_request_header(lower: &str) -> bool {
    matches!(
        lower,
        "accept"
            | "accept-language"
            | "content-type"
            | "cache-control"
            | "if-none-match"
            | "if-modified-since"
    )
}

fn copy_safe_request_headers<B>(
    mut req: ureq::RequestBuilder<B>,
    headers: &HeaderMap,
) -> ureq::RequestBuilder<B> {
    for (name, value) in headers {
        let lower = name.as_str().to_ascii_lowercase();
        if is_safe_request_header(&lower)
            && let Ok(v) = value.to_str()
        {
            req = req.header(name.as_str(), v);
        }
    }
    req
}

fn copy_safe_request_headers_body(
    req: ureq::RequestBuilder<ureq::typestate::WithBody>,
    headers: &HeaderMap,
) -> ureq::RequestBuilder<ureq::typestate::WithBody> {
    copy_safe_request_headers(req, headers)
}

fn build_preview_response(upstream: UpstreamResponse, prefix: &str) -> Response {
    let mut is_html = false;
    let mut builder = Response::builder().status(upstream.status);
    for (name, value) in upstream.headers {
        if name == "content-type" && value.to_ascii_lowercase().contains("text/html") {
            is_html = true;
        }
        let value = if name == "location" && value.starts_with('/') && !value.starts_with("//") {
            format!("{prefix}{value}")
        } else {
            value
        };
        if let (Ok(hname), Ok(hval)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            builder = builder.header(hname, hval);
        }
    }
    builder = builder.header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    builder = builder.header(header::REFERRER_POLICY, "no-referrer");

    let body = if is_html {
        rewrite_html_root_paths(upstream.body, prefix, true)
    } else {
        upstream.body
    };
    builder.body(Body::from(body)).unwrap_or_else(|_| {
        err_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "preview response build failed",
        )
    })
}

/// Prefix root-absolute asset attributes (`src="/..."`, `href="/..."`) with the
/// capability path so single-page dev servers (Vite, Next, Astro) load their
/// CSS/JS bundles through it, and, when `base` is set, inject
/// `<base href="/p/{token}/">`. Protocol-relative URLs (`//cdn…`) are left
/// alone: prefixing them once turned every CDN script into a 404.
/// A folder preview passes `base = false`: its page URL already names the
/// file's own folder, and a base at the grant root broke relative links from
/// a page in a subfolder.
fn rewrite_html_root_paths(body: Vec<u8>, prefix: &str, base: bool) -> Vec<u8> {
    let Ok(html) = String::from_utf8(body) else {
        return Vec::new();
    };
    let mut out = String::with_capacity(html.len() + 64);
    let mut rest = html.as_str();
    loop {
        let next = ["src=\"/", "href=\"/", "src='/", "href='/"]
            .iter()
            .filter_map(|needle| rest.find(needle).map(|at| (at, needle.len())))
            .min();
        let Some((at, len)) = next else {
            out.push_str(rest);
            break;
        };
        // Everything up to and including the quote; the `/` stays in `rest`.
        out.push_str(&rest[..at + len - 1]);
        rest = &rest[at + len - 1..];
        if !rest.starts_with("//") {
            out.push_str(prefix);
        }
    }
    if base
        && !out.to_ascii_lowercase().contains("<base ")
        && let Some(idx) = out.to_ascii_lowercase().find("<head>")
    {
        let insert_at = idx + "<head>".len();
        out.insert_str(insert_at, &format!("<base href=\"{prefix}/\">"));
    }
    out.into_bytes()
}

#[cfg(target_os = "linux")]
fn detect_listening_ports(daemon_port: u16) -> Vec<u16> {
    use std::collections::BTreeSet;
    let mut ports = BTreeSet::new();
    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(text) = std::fs::read_to_string(path) else {
            continue;
        };
        for line in text.lines().skip(1) {
            let mut cols = line.split_whitespace();
            let _slot = cols.next();
            let Some(local_addr) = cols.next() else {
                continue;
            };
            let _rem_addr = cols.next();
            let Some(state) = cols.next() else {
                continue;
            };
            // 0A == TCP_LISTEN
            if state != "0A" {
                continue;
            }
            let Some((ip_hex, port_hex)) = local_addr.split_once(':') else {
                continue;
            };
            // Include loopback (127.0.0.1 / ::1) and wildcard (0.0.0.0 / ::) listeners.
            let loopback_or_any = matches!(
                ip_hex,
                "0100007F"
                    | "00000000"
                    | "00000000000000000000000001000000"
                    | "00000000000000000000000000000000"
            );
            if !loopback_or_any {
                continue;
            }
            if let Ok(port) = u16::from_str_radix(port_hex, 16)
                && port >= 1024
                && port != daemon_port
            {
                ports.insert(port);
            }
        }
    }
    ports.into_iter().take(24).collect()
}

#[cfg(not(target_os = "linux"))]
fn detect_listening_ports(_daemon_port: u16) -> Vec<u16> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn port_validation_blocks_privileged_and_daemon_port() {
        assert!(validate_port(80, 7682).is_err());
        assert!(validate_port(1023, 7682).is_err());
        assert!(validate_port(7682, 7682).is_err());
        assert!(validate_port(5173, 7682).is_ok());
    }

    #[test]
    fn html_rewrite_prefixes_root_assets_and_inserts_base() {
        let html = "<html><head><link href=\"/app.css\"></head><body><script src=\"/main.js\"></script></body></html>";
        let rewritten = String::from_utf8(rewrite_html_root_paths(
            html.as_bytes().to_vec(),
            "/p/abc",
            true,
        ))
        .unwrap();
        assert!(rewritten.contains("<base href=\"/p/abc/\">"));
        assert!(rewritten.contains("href=\"/p/abc/app.css\""));
        assert!(rewritten.contains("src=\"/p/abc/main.js\""));
    }

    #[test]
    fn html_rewrite_leaves_protocol_relative_and_relative_urls() {
        let html = "<head><script src=\"//cdn.example/x.js\"></script><img src='a.png'><a href='/b'>b</a></head>";
        let rewritten = String::from_utf8(rewrite_html_root_paths(
            html.as_bytes().to_vec(),
            "/p/t",
            false,
        ))
        .unwrap();
        assert!(rewritten.contains("src=\"//cdn.example/x.js\""));
        assert!(rewritten.contains("src='a.png'"));
        assert!(rewritten.contains("href='/p/t/b'"));
        assert!(!rewritten.contains("<base"));
    }
}
