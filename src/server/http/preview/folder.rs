//! An HTML file on this computer, opened as a page on the phone: a report that
//! an agent wrote, which no server serves.
//!
//! `POST /api/preview/file {session, path}` resolves the page the way a tap on
//! a link would mean it and mints a `/p/{token}/…` capability bound to one
//! folder:
//! - a path inside the conversation's project folder (relative, absolute or a
//!   `file://` URL) is granted with the project folder as its root, so
//!   `../assets/app.css` from a nested page still loads;
//! - an absolute path outside it opens only when the conversation names it
//!   verbatim (agents write reports to `/tmp`), rooted at the file's own
//!   folder.
//!
//! Serving is read-only and narrow: `GET`/`HEAD`, web file types only, no
//! hidden segment (`.env`, `.git/…`), no symlink out of the root, 16 MiB per
//! file. When the root is a shared folder (the filesystem root or the home
//! folder) data files (JSON, CSV, text) are refused too, so a page that
//! happens to live in `~` cannot read `~/credentials.json` beside it.
//!
//! These pages come from Pulse's own address, where a dev server's never do:
//! so they open behind any proxy. [`SANDBOX`] is what makes that safe.

use crate::server::{
    assets,
    http::{
        AppState, body_value, err_status,
        files::{image_embeds, project_cwd, resolve_under_cwd},
        ok, resolve_session_path,
    },
    preview::{helper, with_helper},
};
use axum::{
    Json,
    body::Body,
    extract::{Path as UrlPath, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::Response,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

/// How long a page that is no longer used can be opened again.
const GRANT_LASTS: Duration = Duration::from_secs(30 * 60);
const MAX_GRANTS: usize = 32;
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;

/// On every `/p/` response. The iframe's sandbox attribute protects the page
/// only while it sits in the iframe: "Open in new tab" once loaded a previewed
/// page as a top-level document on Pulse's own origin, where its scripts could
/// read the pairing token. The header makes the document opaque-origin wherever
/// it is opened. Flags match the iframe.
const SANDBOX: &str = "sandbox allow-scripts allow-forms allow-popups allow-modals";

#[derive(Clone)]
struct FolderGrant {
    /// Canonical folder every served file must stay under.
    root: PathBuf,
    /// False for a shared root: only page assets are served there.
    data_files: bool,
}

struct Issued {
    folder: FolderGrant,
    /// Pulse's own origin, which the page's helper may talk to.
    app: String,
    expires_at: Instant,
}

static GRANTS: LazyLock<Mutex<HashMap<String, Issued>>> = LazyLock::new(Mutex::default);

fn issue(folder: FolderGrant, app: String) -> String {
    let token = format!("{:032x}", rand::random::<u128>());
    let now = Instant::now();
    let mut grants = GRANTS.lock().unwrap_or_else(|p| p.into_inner());
    grants.retain(|_, grant| grant.expires_at > now);
    if grants.len() >= MAX_GRANTS
        && let Some(oldest) = grants
            .iter()
            .min_by_key(|(_, grant)| grant.expires_at)
            .map(|(token, _)| token.clone())
    {
        grants.remove(&oldest);
    }
    let grant = Issued {
        folder,
        app,
        expires_at: now + GRANT_LASTS,
    };
    grants.insert(token.clone(), grant);
    token
}

/// The folder behind a token. A page that is being used does not run out.
fn granted(token: &str) -> Option<(FolderGrant, String)> {
    let now = Instant::now();
    let mut grants = GRANTS.lock().unwrap_or_else(|p| p.into_inner());
    let grant = grants.get_mut(token).filter(|g| g.expires_at > now)?;
    grant.expires_at = now + GRANT_LASTS;
    Some((grant.folder.clone(), grant.app.clone()))
}

/// `POST /api/preview/file`: mint a capability path for an HTML file the
/// conversation can see. Responds `{ ok, url, name }`.
pub(in crate::server::http) async fn open_file(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let text = |key: &str| body[key].as_str().map(str::to_owned);
    let (Some(session), Some(path)) = (text("session"), text("path")) else {
        return err_status(StatusCode::BAD_REQUEST, "session and path required");
    };
    let result = crate::task::spawn_blocking(move || {
        let session = resolve_session_path(&state, &session)
            .ok_or((StatusCode::BAD_REQUEST, "invalid session path".to_string()))?;
        resolve_page(&session, &path)
    })
    .await;
    match result {
        Ok(Ok(page)) => {
            let name = page
                .file
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let app = super::app_origin(&headers).unwrap_or_default();
            let token = issue(page.grant, app);
            ok(json!({
                "ok": true,
                "url": format!("/p/{token}/{}", encode_path(&page.entry)),
                "name": name,
            }))
        }
        Ok(Err((status, message))) => err_status(status, &message),
        Err(_) => err_status(StatusCode::INTERNAL_SERVER_ERROR, "preview worker failed"),
    }
}

pub(in crate::server::http) async fn root(
    UrlPath(token): UrlPath<String>,
    request: Request,
) -> Response {
    answer(&token, String::new(), request).await
}

pub(in crate::server::http) async fn below(
    UrlPath((token, rest)): UrlPath<(String, String)>,
    request: Request,
) -> Response {
    answer(&token, rest, request).await
}

async fn answer(token: &str, rest: String, request: Request) -> Response {
    let mut response = match granted(token) {
        Some((folder, app)) => serve(folder, &app, token, rest, request).await,
        None => err_status(StatusCode::NOT_FOUND, "preview session expired or unknown"),
    };
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(SANDBOX),
    );
    response
}

struct Page {
    grant: FolderGrant,
    /// Canonical path of the page itself.
    file: PathBuf,
    /// The page's path relative to the grant root, `/`-separated.
    entry: String,
}

type Refusal = (StatusCode, String);

fn refuse(status: StatusCode, message: &str) -> Refusal {
    (status, message.to_string())
}

/// Resolve `raw` (as the conversation wrote it) to a page and its grant.
fn resolve_page(session: &Path, raw: &str) -> Result<Page, Refusal> {
    let reference = image_embeds::file_url_path(raw).unwrap_or(raw);
    if reference.is_empty() || reference.contains('\0') || image_embeds::network_path(reference) {
        return Err(refuse(StatusCode::BAD_REQUEST, "invalid page path"));
    }
    // `my%20report.html` as written may name `my report.html`; a decoded
    // spelling must not turn a relative path absolute (`%2Fetc%2Fx.html`).
    let decoded = image_embeds::percent_decode(reference)
        .filter(|d| Path::new(d).is_absolute() == Path::new(reference).is_absolute());
    let mut last = refuse(StatusCode::NOT_FOUND, "page not found");
    for spelling in std::iter::once(reference).chain(decoded.as_deref()) {
        match resolve_spelling(session, reference, spelling) {
            Ok(page) => return Ok(page),
            Err(refusal) if refusal.0 == StatusCode::NOT_FOUND => last = refusal,
            Err(refusal) => return Err(refusal),
        }
    }
    Err(last)
}

fn resolve_spelling(session: &Path, written: &str, spelling: &str) -> Result<Page, Refusal> {
    if !is_html(Path::new(spelling)) {
        return Err(refuse(
            StatusCode::BAD_REQUEST,
            "only HTML pages can be opened",
        ));
    }
    let cwd = project_cwd(session)
        .ok()
        .and_then(|cwd| cwd.canonicalize().ok());
    let absolute = Path::new(spelling).is_absolute();
    let file = if absolute {
        Path::new(spelling)
            .canonicalize()
            .map_err(|_| refuse(StatusCode::NOT_FOUND, "page not found"))?
    } else {
        let Some(cwd) = cwd.as_deref() else {
            return Err(refuse(
                StatusCode::NOT_FOUND,
                "this conversation's project folder is unavailable",
            ));
        };
        let target = resolve_under_cwd(cwd, spelling)
            .ok_or_else(|| refuse(StatusCode::FORBIDDEN, "path escapes the project folder"))?;
        target
            .canonicalize()
            .map_err(|_| refuse(StatusCode::NOT_FOUND, "page not found"))?
    };
    if !file.is_file() {
        return Err(refuse(StatusCode::NOT_FOUND, "page not found"));
    }
    let (root, data_files) = match cwd.filter(|cwd| file.starts_with(cwd)) {
        Some(cwd) => (cwd, true),
        None => {
            match image_embeds::file_names_paths(session, &[written]) {
                Ok(named) if named == [true] => {}
                Ok(_) => {
                    return Err(refuse(
                        StatusCode::FORBIDDEN,
                        "this page is outside the project folder and the conversation does not name it",
                    ));
                }
                Err(_) => return Err(refuse(StatusCode::NOT_FOUND, "conversation is unavailable")),
            }
            let parent = file
                .parent()
                .map(Path::to_path_buf)
                .ok_or_else(|| refuse(StatusCode::BAD_REQUEST, "invalid page path"))?;
            let shared = is_shared_root(&parent);
            (parent, !shared)
        }
    };
    let entry = file
        .strip_prefix(&root)
        .map_err(|_| refuse(StatusCode::FORBIDDEN, "path escapes the preview folder"))?
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");
    if entry.split('/').any(|segment| !segment_allowed(segment)) {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            "hidden files cannot be opened as pages",
        ));
    }
    Ok(Page {
        grant: FolderGrant { root, data_files },
        file,
        entry,
    })
}

/// The filesystem root or the user's home folder: folders that hold far more
/// than one page's assets.
fn is_shared_root(dir: &Path) -> bool {
    dir.parent().is_none()
        || crate::paths::home_dir()
            .and_then(|home| home.canonicalize().ok())
            .is_some_and(|home| home == dir)
}

fn is_html(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("html") || e.eq_ignore_ascii_case("htm"))
}

/// A URL path segment a folder grant may follow. Hidden names (`.env`,
/// `.git`), `..`, and anything Windows reads as a drive or stream (`C:`,
/// `a:b`) or a separator are refused.
fn segment_allowed(segment: &str) -> bool {
    !segment.is_empty() && !segment.starts_with('.') && !segment.contains(['\\', ':', '\0'])
}

/// Content type for a servable file; `None` refuses it. Data types need a
/// non-shared root.
fn servable_mime(path: &Path, data_files: bool) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let page = match ext.as_str() {
        "html" | "htm" => Some("text/html; charset=utf-8"),
        "css" => Some("text/css; charset=utf-8"),
        "js" | "mjs" => Some("text/javascript; charset=utf-8"),
        "map" => Some("application/json"),
        "wasm" => Some("application/wasm"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        "svg" => Some("image/svg+xml"),
        "ico" => Some("image/x-icon"),
        "woff" => Some("font/woff"),
        "woff2" => Some("font/woff2"),
        "ttf" => Some("font/ttf"),
        "otf" => Some("font/otf"),
        "mp4" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mp3" => Some("audio/mpeg"),
        _ => None,
    };
    if page.is_some() {
        return page;
    }
    if !data_files {
        return None;
    }
    match ext.as_str() {
        "json" => Some("application/json"),
        "csv" => Some("text/csv; charset=utf-8"),
        "txt" | "md" => Some("text/plain; charset=utf-8"),
        _ => None,
    }
}

/// Serve `rest` from a folder grant.
async fn serve(grant: FolderGrant, app: &str, token: &str, rest: String, req: Request) -> Response {
    let head = match *req.method() {
        Method::GET => false,
        Method::HEAD => true,
        _ => {
            return err_status(
                StatusCode::METHOD_NOT_ALLOWED,
                "a page preview is read-only",
            );
        }
    };
    let result = crate::task::spawn_blocking(move || read_file(&grant, &rest)).await;
    let (mime, body) = match result {
        Ok(Ok(found)) => found,
        Ok(Err((status, message))) => return err_status(status, &message),
        Err(_) => return err_status(StatusCode::INTERNAL_SERVER_ERROR, "preview worker failed"),
    };
    let body = if head {
        Body::empty()
    } else if mime.starts_with("text/html") {
        // A file with other bytes than UTF-8 is shown as it is.
        let page = match String::from_utf8(body) {
            Ok(html) => Body::from(rewrite_root_paths(&html, &format!("/p/{token}"))),
            Err(other) => Body::from(other.into_bytes()),
        };
        let agent = format!("/app/preview/agent.js?v={}", assets::client_id());
        match helper(&json!({ "app": app, "agent": agent })).await {
            Some(helper) => with_helper(page, helper),
            None => page,
        }
    } else {
        Body::from(body)
    };
    let mut response = Response::new(body);
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    if is_part_of_a_page(mime) {
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_static("*"),
        );
    }
    response
}

/// What a page is made of. A sandboxed page has no origin, so it is a stranger to
/// its own folder: without this its module scripts and its fonts are refused, and
/// its images are missing from a picture of it. Other pages and data stay unreadable.
fn is_part_of_a_page(mime: &str) -> bool {
    match mime.split(';').next() {
        Some("text/css" | "text/javascript" | "application/wasm") => true,
        _ => ["image/", "font/", "audio/", "video/"]
            .iter()
            .any(|kind| mime.starts_with(kind)),
    }
}

/// Lead root-absolute references (`src="/…"`) and `file:///…` URLs through the
/// grant: [`read_file`] serves them when they name a file under its root.
/// Protocol-relative URLs (`//cdn…`) are left alone: prefixing them once turned
/// every CDN script into a 404.
fn rewrite_root_paths(html: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(html.len() + 64);
    let mut rest = html;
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
    out.replace("=\"file:///", &format!("=\"{prefix}/"))
        .replace("='file:///", &format!("='{prefix}/"))
}

/// Read the file `rest` names under the grant root. A missing relative
/// file falls back to `rest` read as an absolute path, still under the root.
fn read_file(grant: &FolderGrant, rest: &str) -> Result<(&'static str, Vec<u8>), Refusal> {
    let not_found = || refuse(StatusCode::NOT_FOUND, "not found in this preview");
    let segments: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
    // Hidden names are judged below, from the root down: a worktree's own folder often
    // lies in one, and an absolute reference names it.
    if segments
        .iter()
        .any(|segment| !segment_allowed(segment.trim_start_matches('.')))
    {
        return Err(not_found());
    }
    let relative = segments
        .iter()
        .fold(grant.root.clone(), |path, segment| path.join(segment));
    let absolute = segments
        .iter()
        .fold(PathBuf::from("/"), |path, segment| path.join(segment));
    let target = [relative, absolute]
        .into_iter()
        .filter_map(|candidate| candidate.canonicalize().ok())
        .find(|real| real.starts_with(&grant.root))
        .ok_or_else(not_found)?;
    let target = if target.is_dir() {
        target
            .join("index.html")
            .canonicalize()
            .ok()
            .filter(|real| real.starts_with(&grant.root))
            .ok_or_else(not_found)?
    } else {
        target
    };
    // The canonical target, not just the request, must avoid hidden names:
    // a visible symlink must not lead into `.git/`.
    let inside = target.strip_prefix(&grant.root).map_err(|_| not_found())?;
    if inside
        .components()
        .any(|c| !segment_allowed(&c.as_os_str().to_string_lossy()))
    {
        return Err(not_found());
    }
    let mime = servable_mime(&target, grant.data_files).ok_or_else(not_found)?;
    let meta = std::fs::metadata(&target).map_err(|_| not_found())?;
    if !meta.is_file() {
        return Err(not_found());
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err(refuse(
            StatusCode::PAYLOAD_TOO_LARGE,
            "file exceeds the 16 MiB preview cap",
        ));
    }
    let body = std::fs::read(&target).map_err(|_| not_found())?;
    Ok((mime, body))
}

/// Percent-encode each `/`-separated segment for a URL path.
fn encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests;
