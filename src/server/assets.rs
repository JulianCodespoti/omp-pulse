//! The web client and the Android app, as the daemon serves them.
//!
//! A release binary carries its client: `public/app` is compiled in, because the
//! old build read it from the author's source checkout, which does not exist on
//! anyone else's machine. A client published for exactly this daemon
//! ([`published`]) is served from disk instead, so that a changed page costs its
//! owner neither a compile nor a restart. A developer can put a live directory
//! (`public_dir`) before both.

mod published;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use axum::body::Bytes;
use published::Published;

/// The client compiled into this binary.
#[cfg(feature = "embedded-client")]
mod embedded {
    use include_dir::{Dir, include_dir};

    static CLIENT: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/public/app");
    pub const ID: Option<&str> = Some(env!("OMP_PULSE_CLIENT_ID"));

    pub fn file(name: &str) -> Option<&'static [u8]> {
        CLIENT.get_file(name).map(|file| file.contents())
    }
}
#[cfg(not(feature = "embedded-client"))]
mod embedded {
    pub const ID: Option<&str> = None;

    pub fn file(_name: &str) -> Option<&'static [u8]> {
        None
    }
}

/// Where this daemon's answers come from at the moment.
struct Served {
    /// Identity of the client, for phones to compare theirs with.
    client_id: Arc<str>,
    override_dir: Option<PathBuf>,
    published: Published,
}

/// `None` until [`start`]: a command that serves nothing, or a test.
static SERVED: RwLock<Option<Arc<Served>>> = RwLock::new(None);

/// Keeps the watch on the published clients alive.
static WATCH: Mutex<Option<notify::RecommendedWatcher>> = Mutex::new(None);

fn served() -> Arc<Served> {
    let current = SERVED.read().unwrap_or_else(|p| p.into_inner()).clone();
    current.unwrap_or_else(|| Arc::new(Served::new(None, Published::default())))
}

/// Serve what is published under `state_dir`, now and whenever that changes;
/// `changed` runs after each change. `override_dir` is the developer override.
///
/// Refuses when there is no client at all: such a daemon starts, looks healthy
/// and answers 404 on the only page a phone opens.
pub fn start(
    state_dir: &Path,
    override_dir: Option<PathBuf>,
    changed: impl Fn() + Send + 'static,
) -> Result<(), String> {
    let root = published::root(state_dir);
    std::fs::create_dir_all(&root).map_err(|e| format!("cannot create {}: {e}", root.display()))?;
    let reload = {
        let (root, override_dir) = (root.clone(), override_dir.clone());
        move || {
            // Held while reading (a few directory listings, once per publish), so
            // that two changes at once cannot end with the older one.
            let mut current = SERVED.write().unwrap_or_else(|p| p.into_inner());
            let now = Served::new(override_dir.clone(), Published::load(&root, DAEMON_ID));
            let id = Arc::clone(&now.client_id);
            *current = Some(Arc::new(now));
            id
        }
    };
    // Watched before the first look, so that nothing published in between is missed.
    let watcher = published::watch(&root, DAEMON_ID, {
        let reload = reload.clone();
        move || {
            let client = reload();
            tracing::info!(%client, "the published web client or Android app changed");
            changed();
        }
    });
    match watcher {
        Ok(watcher) => *WATCH.lock().unwrap_or_else(|p| p.into_inner()) = Some(watcher),
        Err(error) => tracing::warn!(
            %error, path = %root.display(),
            "cannot watch for published web clients; one published now is served after a restart"
        ),
    }
    reload();
    let found = served();
    if embedded::ID.is_none() && found.published.client.is_none() && override_dir.is_none() {
        return Err(format!(
            "this build carries no web client, and none is published for it: {} does not name \
             one. Deploy with scripts/deploy/pulse-deploy.sh, which publishes it, or build with \
             `cargo build --release`, which embeds it.",
            published::pointer(&root, DAEMON_ID).display()
        ));
    }
    Ok(())
}

/// The bytes of an [`Asset`]: in the binary, or in a file.
#[derive(Debug, PartialEq)]
enum Source {
    Embedded(&'static [u8]),
    File(PathBuf),
}

/// What answers a request for a path.
#[derive(Debug, PartialEq)]
pub struct Asset {
    pub content_type: &'static str,
    /// The coding `source` is stored in, `None` for the file as it is.
    pub encoding: Option<Encoding>,
    source: Source,
}

impl Asset {
    /// `None` when the file has gone since it was found.
    pub async fn bytes(self) -> Option<Bytes> {
        match self.source {
            Source::Embedded(bytes) => Some(Bytes::from_static(bytes)),
            Source::File(path) => tokio::fs::read(path).await.ok().map(Bytes::from),
        }
    }
}

/// The asset for a web path (`/app/`, `/app/sw.js`, `/app/assets/index-HASH.js`,
/// `/app-release.apk`), in the best stored coding that `accept_encoding` admits.
/// `None` for a missing file and for anything that would escape the tree. There
/// is no root client: `/` has no file (the router redirects it to `/app/`).
pub fn find(request_path: &str, accept_encoding: &str) -> Option<Asset> {
    served().find(request_path, accept_encoding)
}

impl Served {
    fn new(override_dir: Option<PathBuf>, published: Published) -> Self {
        let client_id = match &published.client {
            Some(client) => client.id.as_str(),
            // What an unstamped build calls itself, and so does a page from one.
            None => embedded::ID.unwrap_or("dev"),
        };
        Self {
            client_id: client_id.into(),
            override_dir,
            published,
        }
    }

    fn find(&self, request_path: &str, accept_encoding: &str) -> Option<Asset> {
        let rel = match normalize(request_path)? {
            "app" | "app/" => "app/index.html",
            rel => rel,
        };
        // Live files, which no stored coding describes. One that the override
        // does not have comes from the client, so that a developer can iterate
        // on a single file without copying the whole app.
        if let Some(dir) = &self.override_dir
            && let Some(file) = file_in_dir(dir, rel)
        {
            return Some(Asset {
                content_type: content_type(rel),
                encoding: None,
                source: Source::File(file),
            });
        }
        let Some(name) = rel.strip_prefix("app/") else {
            return pick(rel, "", |file| self.published.apk_file(file));
        };
        let embedded = |file: &str| embedded::file(file).map(Source::Embedded);
        let current = match &self.published.client {
            Some(client) => pick(name, accept_encoding, |file| client.file(file)),
            None => pick(name, accept_encoding, embedded),
        };
        // A page keeps loading its lazy chunks for as long as it stays open, and
        // those names went with the client that replaced it. A service worker has
        // them all stored; a page without one (plain http, private browsing, a
        // cache Android cleared) lost every screen it had not opened yet.
        current.or_else(|| {
            is_hashed_asset(name).then_some(())?;
            pick(name, accept_encoding, |file| {
                self.published.retired_file(file).or_else(|| embedded(file))
            })
        })
    }
}

/// `name` from one place, preferring a coding the web build stored beside it.
fn pick(
    name: &str,
    accept_encoding: &str,
    place: impl Fn(&str) -> Option<Source>,
) -> Option<Asset> {
    let plain = place(name)?;
    let stored = accepted_codings(accept_encoding)
        .into_iter()
        .flatten()
        .find_map(|encoding| {
            let file = place(&format!("{name}.{}", encoding.suffix()))?;
            Some((file, encoding))
        });
    let (source, encoding) = match stored {
        Some((source, encoding)) => (source, Some(encoding)),
        None => (plain, None),
    };
    Some(Asset {
        content_type: content_type(name),
        encoding,
        source,
    })
}

/// Whether `request_path` is the client's page without its trailing slash, which
/// must be redirected before it can be served.
///
/// This is not cosmetic. The client is built with a RELATIVE base so one build
/// works both at `https://…/app/` and at `file:///android_asset/…`. Relative URLs
/// resolve against the document path, so at `/app` the shell asks for
/// `/assets/index-HASH.js`, which does not exist, and the page stays empty.
pub fn needs_trailing_slash(request_path: &str) -> bool {
    normalize(request_path) == Some("app")
}

/// A content coding the web build stored beside each text asset
/// (`web/build/precompress.ts`: `<file>.br`, `<file>.gz`). Brotli is ~16% smaller
/// than gzip here, and browsers only offer it over HTTPS.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Encoding {
    Br,
    Gzip,
}

impl Encoding {
    /// The `Content-Encoding` token.
    pub fn token(self) -> &'static str {
        match self {
            Encoding::Br => "br",
            Encoding::Gzip => "gzip",
        }
    }

    fn suffix(self) -> &'static str {
        match self {
            Encoding::Br => "br",
            Encoding::Gzip => "gz",
        }
    }
}

/// The stored codings an `Accept-Encoding` value admits, in preference order.
/// `q=0` refuses a coding; `*` is ignored (no browser sends it alone).
fn accepted_codings(header: &str) -> [Option<Encoding>; 2] {
    let (mut br, mut gzip) = (false, false);
    for item in header.split(',') {
        let mut parts = item.split(';');
        let name = parts.next().unwrap_or("").trim();
        let refused = parts.any(|param| {
            let param = param.trim();
            param
                .strip_prefix("q=")
                .or_else(|| param.strip_prefix("Q="))
                .and_then(|q| q.trim().parse::<f32>().ok())
                .is_some_and(|q| q <= 0.0)
        });
        if refused {
            continue;
        }
        if name.eq_ignore_ascii_case("br") {
            br = true;
        } else if name.eq_ignore_ascii_case("gzip") {
            gzip = true;
        }
    }
    [br.then_some(Encoding::Br), gzip.then_some(Encoding::Gzip)]
}

/// MIME type for an asset, by extension.
fn content_type(rel: &str) -> &'static str {
    let ext = Path::new(rel)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "html" => "text/html",
        "js" => "text/javascript",
        "json" => "application/json",
        "webmanifest" => "application/manifest+json",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "css" => "text/css",
        "map" => "application/json",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        _ => "application/octet-stream",
    }
}

/// Identity of the daemon itself: a fingerprint of what it is compiled from
/// (`build.rs`). It says nothing about the client, which has its own.
pub const DAEMON_ID: &str = env!("OMP_PULSE_DAEMON_ID");
/// Protocol metadata read from the repository-root `protocol-version.json` by
/// `build.rs`. Compile-time `u32` constants, one source, no runtime parsing.
pub const PROTOCOL_VERSION: u32 = protocol_value(env!("OMP_PULSE_PROTOCOL_VERSION"));
pub const MIN_CLIENT_PROTOCOL_VERSION: u32 =
    protocol_value(env!("OMP_PULSE_MIN_CLIENT_PROTOCOL_VERSION"));
pub const CAPABILITIES: &[&str] = &[
    "commandReceipts",
    "receipt-session-binding-v1",
    // `/api/new` names a chat at once, with what it starts with (src/omp/child/fresh.rs).
    "named-chats-v1",
    "deviceAuth",
    "activityEvidence",
    "offlineRecovery",
    "deepLinks",
    "notifications",
    "bubbles",
    "explicitUpdates",
];

/// Identity of the web client being served, which is what a phone compares its
/// own with. It changes while the daemon runs, when another client is published.
pub fn client_id() -> Arc<str> {
    Arc::clone(&served().client_id)
}

/// The client this daemon would serve with this state directory, for a command
/// that does not serve: `None` when it carries none and none is published for it.
pub fn client_for(state_dir: &Path) -> Option<String> {
    let published = Published::load(&published::root(state_dir), DAEMON_ID);
    let published = published.client.map(|client| client.id);
    published.or_else(|| embedded::ID.map(str::to_owned))
}

/// Read one validated protocol number injected by `build.rs`. The value is a
/// decimal literal there, so the checks only guard a future reader that emits
/// something else.
const fn protocol_value(value: &str) -> u32 {
    let bytes = value.as_bytes();
    let mut index = 0;
    let mut number = 0u32;
    while index < bytes.len() {
        let byte = bytes[index];
        assert!(byte.is_ascii_digit(), "protocol metadata must be decimal");
        number = number * 10 + (byte - b'0') as u32;
        index += 1;
    }
    assert!(number > 0, "protocol metadata must be positive");
    number
}

/// The request path without its leading slashes; `None` for one that climbs out
/// of the tree. Splits on both separators so a Windows-style backslash cannot
/// smuggle `..` past the guard.
fn normalize(request_path: &str) -> Option<&str> {
    let rel = request_path.trim_start_matches(['/', '\\']);
    let climbs = rel.split(['/', '\\']).any(|part| part == "..");
    (!rel.is_empty() && !climbs).then_some(rel)
}

/// Whether `request_path` is a Vite content-hashed asset (`name-HASH.ext`).
///
/// INVARIANT: Vite's output is `name-HASH.ext` where `HASH` is 8 chars of
/// `[A-Za-z0-9_-]` (base64url). The hash may itself contain `-`/`_`, so the
/// last dash is NOT the separator — we check the suffix ` -[A-Za-z0-9_-]{8}\.ext`
/// instead. A `.map` double-extension (`foo-HASH.js.map`) is handled by
/// stripping the outer `.map` first, so the hash is still before `.js`.
/// Anything that does not positively match is NOT hashed, so it gets `no-cache`
/// — erring toward `no-cache` prevents a stale shell from sticking.
pub fn is_hashed_asset(request_path: &str) -> bool {
    let name = request_path.rsplit('/').next().unwrap_or("");
    let name = name.strip_suffix(".map").unwrap_or(name);
    let Some((stem, _extension)) = name.rsplit_once('.') else {
        return false;
    };
    // As bytes: the path can be anything a client asked for, and slicing a
    // string inside a multi-byte character panics.
    let Some((name, hash)) = stem.as_bytes().split_last_chunk::<8>() else {
        return false;
    };
    let base64url = |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_');
    name.len() > 1 && name.ends_with(b"-") && hash.iter().all(base64url)
}

/// Cache-Control for a client path (web-path form: "/", "/sw.js",
/// "/assets/index-TkH_5bb3.js"). Shell entries that must revalidate every load
/// are `no-cache` so a deploy is picked up; content-hashed Vite assets are
/// `public, max-age=31536000, immutable`. Anything unrecognised is `no-cache`
/// — getting this backwards strands the owner on a stale shell, so we err
/// toward `no-cache`.
pub fn cache_control(request_path: &str) -> &'static str {
    // Shell — must revalidate. Be tolerant of missing leading slash because
    // `find` accepts both forms.
    match request_path {
        "/app/"
        | "app/"
        | "/app/index.html"
        | "app/index.html"
        | "/app/sw.js"
        | "app/sw.js"
        | "/app/manifest.webmanifest"
        | "app/manifest.webmanifest" => return "no-cache",
        _ => {}
    }
    if is_hashed_asset(request_path) {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

/// A file of the override directory, refusing anything that would escape it.
/// Symlink-safe: both sides are canonicalized and the target must stay under the
/// base.
fn file_in_dir(dir: &Path, rel: &str) -> Option<PathBuf> {
    let base = dir.canonicalize().ok()?;
    let real = base.join(rel).canonicalize().ok()?;
    (real.starts_with(&base) && real.is_file()).then_some(real)
}

#[cfg(test)]
mod tests;
