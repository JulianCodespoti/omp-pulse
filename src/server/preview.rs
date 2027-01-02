//! Live previews: a dev server on this computer, open and working on the phone,
//! over the connection that Pulse already has.
//!
//! WHY A LISTENER OF ITS OWN: a page that is shown under a path of Pulse's own
//! origin could read the pairing token that Pulse keeps in the browser. The
//! sandbox that prevents it also takes away what such a page needs (its storage,
//! its cookies, its service worker), and a path in front of every address breaks
//! the addresses that dev servers write (`/src/main.tsx`, a hot-reload socket at
//! the root). A browser keeps two ports of one host apart as two origins. So a
//! second listener answers with the dev server's pages from its root, and every
//! address in them is right as it stands.
//!
//! What gets in: a browser with a signed cookie, got for a ticket that only a
//! paired device can ask for ([`pass`]). What it reaches: servers on loopback,
//! from port 1024 up and never Pulse itself ([`proxy`], [`beside`]). Everything
//! else here is about finding them ([`servers`]) and finding the address that
//! leads a phone to this listener ([`door`]).

use std::path::Path;
use std::sync::{Arc, OnceLock};

use axum::{
    Router,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware,
    response::Response,
    serve::ListenerExt as _,
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::{net::TcpListener, sync::Semaphore};
use tower_http::{CompressionLevel, compression::CompressionLayer};

use crate::omp::desktop::install::{read_file_bounded, write_private_atomic};
use crate::server::{assets, device_auth::DeviceRegistry, http::identity_for_local_direct};
use crate::types::{Config, SharedConfig};

mod beside;
mod cookies;
mod door;
mod modules;
mod page;
mod pass;
mod proxy;
mod servers;
mod wire;

pub use door::Obstacle;
pub(crate) use page::with_helper;
pub(crate) use proxy::helper;
pub use servers::{Server, list};

/// Addresses on the preview's origin that are Pulse's and not the dev server's.
const RESERVED: &str = "/__pulse__/";
/// How many scripts are held whole at a time, to take their source maps out.
const HELD_AT_ONCE: usize = 8;
/// The port and key that previews had last time.
const KEPT: &str = "preview.json";

pub struct Preview {
    cfg: SharedConfig,
    devices: Arc<DeviceRegistry>,
    serving: OnceLock<Serving>,
    door: door::Door,
    /// A place for each script that is held whole.
    held: Semaphore,
    servers: servers::Servers,
}

struct Serving {
    port: u16,
    passes: pass::Passes,
}

#[derive(Default, Serialize, Deserialize, PartialEq, Clone, Debug)]
#[serde(default)]
struct Kept {
    port: u16,
    key: String,
}

impl Preview {
    pub fn new(cfg: SharedConfig, devices: Arc<DeviceRegistry>) -> Arc<Self> {
        Arc::new(Self {
            cfg,
            devices,
            serving: OnceLock::new(),
            door: door::Door::default(),
            servers: servers::Servers::default(),
            held: Semaphore::new(HELD_AT_ONCE),
        })
    }

    /// Listen for previews, for the daemon's lifetime.
    ///
    /// # Errors
    ///
    /// A sentence when no port can be had or the key cannot be kept. Pulse works
    /// without previews of dev servers.
    pub async fn serve(self: &Arc<Self>) -> Result<(), String> {
        let file = self.cfg.state_dir.join(KEPT);
        let reading = file.clone();
        let kept = crate::task::spawn_blocking(move || kept(&reading)).await;
        let kept = kept.unwrap_or_default();
        let listener = bind(&self.cfg, kept.port).await?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("the preview listener has no address: {e}"))?
            .port();
        let known: Option<[u8; 32]> = BASE64
            .decode(&kept.key)
            .ok()
            .and_then(|key| key.try_into().ok());
        let key = known.unwrap_or_else(rand::random);
        let now = Kept {
            port,
            key: BASE64.encode(key),
        };
        if now != kept {
            let body = serde_json::to_vec(&now).map_err(|e| e.to_string())?;
            let writing = crate::task::spawn_blocking(move || {
                write_private_atomic(&file, &body)
                    .map_err(|e| format!("cannot keep {}: {e}", file.display()))
            });
            writing.await.map_err(|e| e.to_string())??;
        }
        let serving = Serving {
            port,
            passes: pass::Passes::new(&key, self.cfg.token_hash),
        };
        if self.serving.set(serving).is_err() {
            return Err("previews are served already".into());
        }
        let app = router(Arc::clone(self));
        tracing::info!(port, "live previews listening");
        crate::task::spawn(async move {
            // Hot reload and event streams are small frames that must not wait.
            let listener = listener.tap_io(|tcp| {
                let _ = tcp.set_nodelay(true);
            });
            if let Err(error) = axum::serve(listener, app).await {
                tracing::error!(%error, "live previews stopped");
            }
        });
        Ok(())
    }

    /// The address that opens `path` of the dev server on `port`, and its origin,
    /// for a phone that has Pulse open on `app`. `device` is none for the owner.
    pub async fn open(
        &self,
        device: Option<String>,
        app: &str,
        port: u16,
        path: &str,
    ) -> Result<(String, String), Obstacle> {
        let Some(serving) = self.serving.get() else {
            return Err(Obstacle::not_listening());
        };
        // Together: an HTTPS address may have to be made first.
        let (origin, running) = tokio::join!(
            self.door.open(&self.cfg, serving.port, app),
            wire::connect(port)
        );
        if running.is_err() {
            self.servers.forget(port);
            return Err(Obstacle::not_running(port));
        }
        let origin = origin?;
        let pass = pass::Pass::new(device, app.to_owned(), origin.clone(), port);
        Ok((serving.passes.ticket(&pass, path), origin))
    }

    /// Get the way to a preview ready while nobody waits for it.
    pub async fn expect(&self, app: &str) {
        if let Some(serving) = self.serving.get() {
            self.door.expect(&self.cfg, serving.port, app).await;
        }
    }

    /// Whether previews may go to this port of the computer.
    pub fn may_show(&self, port: u16) -> bool {
        let own = self.serving.get().map(|serving| serving.port);
        port >= 1024 && port != self.cfg.port && Some(port) != own
    }

    /// Whether the device that was let in is still paired.
    fn knows(&self, pass: &pass::Pass) -> bool {
        let device = pass.device.as_deref();
        device.is_none_or(|device| !self.devices.is_revoked(device))
    }
}

/// The port that previews had last, for the command that says how to take down
/// an HTTPS address which leads to it.
pub fn last_port(state_dir: &Path) -> Option<u16> {
    Some(kept(&state_dir.join(KEPT)).port).filter(|port| *port != 0)
}

fn kept(file: &Path) -> Kept {
    read_file_bounded(file, 4096)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// The configured port; or the one of last time, which an HTTPS address in front
/// of it names; or the next one to Pulse's own; or any.
async fn bind(cfg: &Config, last: u16) -> Result<TcpListener, String> {
    let host = cfg.host.as_str();
    if let Some(port) = cfg.previews.port {
        return TcpListener::bind((host, port))
            .await
            .map_err(|e| format!("cannot listen for previews on {host}:{port}: {e}"));
    }
    let next = if cfg.port == 0 {
        0
    } else {
        cfg.port.saturating_add(1)
    };
    for port in [last, next] {
        if port != 0
            && port != cfg.port
            && let Ok(listener) = TcpListener::bind((host, port)).await
        {
            return Ok(listener);
        }
    }
    TcpListener::bind((host, 0))
        .await
        .map_err(|e| format!("cannot listen for previews on {host}: {e}"))
}

fn router(preview: Arc<Preview>) -> Router {
    // Dev servers send megabytes of unminified script as they are. Only where
    // the length is known: a page or an event stream that comes in pieces would
    // be held back until a block is full.
    let worthwhile =
        |_: StatusCode, _: axum::http::Version, headers: &HeaderMap, _: &axum::http::Extensions| {
            let text = |name: header::HeaderName| headers.get(name)?.to_str().ok();
            let length = text(header::CONTENT_LENGTH).and_then(|length| length.parse().ok());
            length.is_some_and(|length: u64| length > 1024)
                && text(header::CONTENT_TYPE).is_some_and(is_text)
        };
    let compression = CompressionLayer::new()
        .quality(CompressionLevel::Fastest)
        .compress_when(worthwhile);
    Router::new()
        .fallback(answer)
        .layer(compression)
        .layer(middleware::from_fn(identity_for_local_direct))
        .with_state(preview)
}

fn is_text(kind: &str) -> bool {
    let essence = kind.split(';').next().unwrap_or_default().trim();
    essence.starts_with("text/")
        || ["javascript", "json", "xml", "wasm"]
            .iter()
            .any(|ending| essence.ends_with(ending))
}

async fn answer(State(preview): State<Arc<Preview>>, request: Request) -> Response {
    let Some(serving) = preview.serving.get() else {
        return proxy::refusal(StatusCode::SERVICE_UNAVAILABLE, "not ready");
    };
    let path = request.uri().path();
    let own = path.strip_prefix(RESERVED).unwrap_or_default();
    if own == "open" {
        return open(&preview, serving, &request);
    }
    if let Some(script) = ["agent.js", "draw.js"]
        .iter()
        .find(|script| own == **script)
    {
        let accepts = request.headers().get(header::ACCEPT_ENCODING).cloned();
        return in_page(script, accepts).await;
    }
    let pass = serving.passes.carried(request.headers());
    let Some(pass) = pass.filter(|pass| preview.knows(pass)) else {
        return ended();
    };
    if !is_from_the_preview(request.headers(), &pass.origin) {
        return proxy::refusal(StatusCode::FORBIDDEN, "not from this preview");
    }
    let whole = request
        .uri()
        .path_and_query()
        .map_or("/", |path| path.as_str());
    let (port, path) = if own.starts_with("port/") {
        match beside_page(whole) {
            Some(beside) => beside,
            None => return proxy::refusal(StatusCode::NOT_FOUND, "no such server"),
        }
    } else {
        (pass.port, whole.to_owned())
    };
    if path.starts_with(RESERVED) || !preview.may_show(port) {
        return proxy::refusal(StatusCode::NOT_FOUND, "not found");
    }
    let page = proxy::origin(pass.port, preview.servers.is_tls(pass.port).await);
    let to = proxy::To {
        port,
        tls: preview.servers.is_tls(port).await,
        beside: port != pass.port,
        path,
    };
    proxy::forward(&preview, &serving.passes, pass, &page, to, request).await
}

/// `/__pulse__/port/3001/orders?x=1`: which server, and what of it.
fn beside_page(path: &str) -> Option<(u16, String)> {
    let rest = path.strip_prefix(RESERVED)?.strip_prefix("port/")?;
    let end = rest.find(['/', '?']).unwrap_or(rest.len());
    let (port, path) = rest.split_at(end);
    let root = if path.starts_with('/') { "" } else { "/" };
    Some((port.parse().ok()?, format!("{root}{path}")))
}

/// Trade a ticket for the cookie, and go to the page.
fn open(preview: &Preview, serving: &Serving, request: &Request) -> Response {
    let query = request.uri().query().unwrap_or_default();
    let admitted = query
        .strip_prefix("ticket=")
        .and_then(|ticket| serving.passes.admit(ticket))
        .filter(|(pass, _)| preview.knows(pass));
    let Some((pass, path)) = admitted else {
        return ended();
    };
    let cookie = serving.passes.cookie(&pass);
    // `//example.com` would be another origin.
    let path = HeaderValue::try_from(format!("/{}", path.trim_start_matches(['/', '\\'])));
    let (Some(cookie), Ok(path)) = (cookie, path) else {
        return proxy::refusal(StatusCode::BAD_REQUEST, "not an address");
    };
    // A dev server may have sent a form on to another one, with what was filled in.
    let is_read = matches!(*request.method(), Method::GET | Method::HEAD);
    let status = match is_read {
        true => StatusCode::SEE_OTHER,
        false => StatusCode::TEMPORARY_REDIRECT,
    };
    // Another dev server's storage and service worker are not this one's.
    let before = serving.passes.carried(request.headers());
    let is_another = before.is_none_or(|before| before.asked != pass.asked);
    let mut response = match is_another && is_read && !pass.is_trustworthy() {
        true => swept(&path),
        false => proxy::refusal(status, ""),
    };
    let headers = response.headers_mut();
    if is_another && pass.is_trustworthy() {
        headers.insert("clear-site-data", HeaderValue::from_static("\"storage\""));
    }
    headers.insert(header::LOCATION, path);
    headers.insert(header::SET_COOKIE, cookie);
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

/// Empties the browser's storage for this origin and goes on to `path`. Browsers take
/// `Clear-Site-Data` from an HTTPS address or loopback only, and Pulse is often opened on a
/// plain one at home. Such an address has no service worker and no caches.
fn swept(path: &HeaderValue) -> Response {
    let to = json!(path.to_str().unwrap_or("/")).to_string();
    let html = format!(
        "<!doctype html><meta charset=utf-8><title>Pulse</title><script>\
         const gone=base=>new Promise(done=>{{const asks=indexedDB.deleteDatabase(base.name);\
         asks.onsuccess=asks.onerror=asks.onblocked=done}});\
         (async()=>{{try{{localStorage.clear();sessionStorage.clear();\
         await Promise.all((await indexedDB.databases()).map(gone))}}catch{{}}\
         location.replace({to})}})()</script>",
        to = to.replace('<', "\\u003c"),
    );
    let mut response = Response::new(html.into());
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Whether the preview's own page asks, or a person goes to it. To a browser
/// every port of this host is the same site, so it sends the cookie with what a
/// page of another service on this computer asks for too.
fn is_from_the_preview(headers: &HeaderMap, origin: &str) -> bool {
    let text = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    if text("origin").is_some_and(|from| from != origin) {
        return false;
    }
    match text("sec-fetch-site") {
        None | Some("same-origin" | "none") => true,
        Some(_) => text("sec-fetch-mode") == Some("navigate"),
    }
}

fn ended() -> Response {
    let words = "This preview has ended. Open it again from Pulse.";
    let tell = json!({ "pulse": "ended" });
    // There is no pass that says who Pulse is, and no secret in the message.
    proxy::notice(StatusCode::FORBIDDEN, "*", &tell, words)
}

/// What a page loads once somebody comments on it. The browser keeps both files
/// for as long as the client they came with is the published one.
async fn in_page(script: &str, accepts: Option<HeaderValue>) -> Response {
    let accepts = accepts.as_ref().and_then(|a| a.to_str().ok());
    let missing = || proxy::refusal(StatusCode::NOT_FOUND, "not in this build");
    let path = format!("/app/preview/{script}");
    let Some(asset) = assets::find(&path, accepts.unwrap_or_default()) else {
        return missing();
    };
    let (kind, encoding) = (asset.content_type, asset.encoding);
    let Some(body) = asset.bytes().await else {
        return missing();
    };
    let mut response = Response::new(body.into());
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind));
    // Its address names the client it belongs to.
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    if let Some(encoding) = encoding {
        let token = HeaderValue::from_static(encoding.token());
        headers.insert(header::CONTENT_ENCODING, token);
        headers.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
    response
}

#[cfg(test)]
mod tests;
