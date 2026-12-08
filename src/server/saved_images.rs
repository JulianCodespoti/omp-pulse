//! Durable copies of remote images a conversation embeds ("Save image").
//!
//! A reply can embed `https://…/shot.png`. The phone normally loads it itself,
//! straight from the upstream host. That copy vanishes with the upstream, and a
//! tailnet-private host is not reachable from every network the phone is on. When
//! the user explicitly saves such an image, THIS computer fetches it once and
//! keeps the bytes, so the image re-opens from here even after the upstream is
//! gone.
//!
//! Fetching a URL that arrived inside conversation text is an SSRF primitive, so
//! every guard lives here rather than in the HTTP handler:
//! - Only exact HTTPS origins the operator listed (`saved_image_origins`) are
//!   ever contacted; the list is empty by default, so nothing is fetched until
//!   the operator opts in. The conversation cannot widen it.
//! - No redirects (a redirect could leave the approved origin), no proxy, no
//!   cookies, no credentials, and URLs with userinfo are refused.
//! - One bounded request: a size cap, a whole-request deadline, and a cap on
//!   imports running at once.
//! - The bytes must BE a raster image (PNG, JPEG, GIF, WebP, AVIF), judged by
//!   content, never by the upstream's `Content-Type` or the URL's extension.
//!   SVG and HTML are refused, so a saved file can never be an active document.
//!
//! Storage is private (0700 directories, 0600 files, same-directory temp file
//! then rename), keyed by a hash of the session plus the exact URL so a signed
//! URL is never written in clear and never logged. Bytes are content-addressed,
//! so the same picture saved from two conversations is stored once. The
//! conversation's JSONL is never touched.

use crate::types::{SavedImageConfig, normalize_https_origin};
use rand::{RngExt, rng};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs, io,
    io::Write as _,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::sync::Semaphore;

/// URLs longer than this are refused before anything else looks at them.
const MAX_URL_BYTES: usize = 2048;
/// Ceiling on key files, so the many-URLs-one-picture case (which dedups to a
/// single blob) cannot grow the index without bound.
const MAX_KEYS: usize = 20_000;
/// Largest blob `read` will load. It is also the ceiling on the import cap
/// (`SavedImageConfig::max_bytes`), so anything that can be saved can be read.
const MAX_SERVED_BYTES: u64 = crate::types::SAVED_IMAGE_MAX_BYTES_CEILING;

/// Why an import was refused. None of these carry the URL, which may hold a
/// signed token.
#[derive(Debug)]
pub enum ImportError {
    /// Not an `https://` URL, too long, holds credentials or odd characters.
    InvalidUrl,
    /// The URL's origin is not on the operator's list (the list may be empty).
    OriginNotAllowed,
    /// Too many imports are running, or this very image is already importing.
    Busy,
    /// Larger than `max_bytes`.
    TooLarge,
    /// The bytes are not a PNG, JPEG, GIF, WebP or AVIF image.
    UnsupportedType,
    /// Saving it would pass the storage quota.
    QuotaExceeded,
    /// The upstream did not answer in time.
    Timeout,
    /// The upstream refused, redirected, or could not be reached.
    Fetch(String),
    /// The store could not be written.
    Storage(io::Error),
}

/// What a successful import did.
#[derive(Debug, PartialEq, Eq)]
pub struct Imported {
    /// True when the image was already saved and nothing was fetched.
    pub already_saved: bool,
    pub bytes: u64,
}

/// A saved image, ready to serve.
#[derive(Debug)]
pub struct SavedImage {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
}

pub struct SavedImages {
    root: PathBuf,
    config: SavedImageConfig,
    agent: ureq::Agent,
    permits: Arc<Semaphore>,
    inflight: Arc<Mutex<HashSet<String>>>,
    /// Serialises the quota check and the commit, so two imports cannot both
    /// pass the quota and jointly exceed it.
    commit: Mutex<()>,
    /// Key-file ceiling ([`MAX_KEYS`]; a field so tests can lower it).
    max_keys: usize,
}

/// Removes an image's key from the in-flight set when its import ends.
struct InflightGuard {
    set: Arc<Mutex<HashSet<String>>>,
    key: String,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        lock(&self.set).remove(&self.key);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl SavedImages {
    /// The production store: `<state_dir>/saved-images`, public trust roots.
    pub fn new(state_dir: &Path, config: SavedImageConfig) -> Arc<Self> {
        Self::with_tls(
            state_dir.join("saved-images"),
            config,
            ureq::tls::TlsConfig::default(),
        )
    }

    /// Test seam: the same store with a caller-supplied TLS configuration, so a
    /// hermetic test can trust its own private CA. Production passes the
    /// default (Mozilla roots); there is no switch that skips verification.
    pub fn with_tls(
        root: PathBuf,
        mut config: SavedImageConfig,
        tls: ureq::tls::TlsConfig,
    ) -> Arc<Self> {
        // Config loading rejects a larger value; this keeps the invariant for
        // any other caller: nothing is saved that `read` would refuse to serve.
        config.max_bytes = config.max_bytes.min(MAX_SERVED_BYTES);
        let timeout = Duration::from_secs(config.timeout_secs.max(1));
        let agent = ureq::Agent::config_builder()
            // A redirect could leave the approved origin: never follow one.
            .max_redirects(0)
            .http_status_as_error(false)
            .https_only(true)
            // No proxy from the environment: it would see the URL and could
            // carry its own credentials.
            .proxy(None)
            .timeout_global(Some(timeout))
            .timeout_connect(Some(timeout.min(Duration::from_secs(10))))
            .user_agent("omp-pulse")
            .tls_config(tls)
            .build()
            .new_agent();
        let store = Self {
            permits: Arc::new(Semaphore::new(
                config
                    .max_concurrent
                    .clamp(1, crate::types::SAVED_IMAGE_MAX_CONCURRENT_CEILING),
            )),
            inflight: Arc::default(),
            commit: Mutex::new(()),
            max_keys: MAX_KEYS,
            root,
            config,
            agent,
        };
        store.sweep_temp_files();
        Arc::new(store)
    }

    fn blobs(&self) -> PathBuf {
        self.root.join("blobs")
    }

    fn keys(&self) -> PathBuf {
        self.root.join("keys")
    }

    /// A crash between creating a temp file and renaming it leaves it behind.
    /// Nothing is in flight when a store is built, so every such file is dead.
    fn sweep_temp_files(&self) {
        for dir in [self.blobs(), self.keys()] {
            let Ok(entries) = fs::read_dir(dir) else {
                continue;
            };
            for entry in entries.flatten() {
                if entry.file_name().to_string_lossy().starts_with(".tmp-") {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }

    /// Everything about a URL that can be judged without the network: shape,
    /// credentials, and the operator's origin list.
    pub fn check_url(&self, url: &str) -> Result<(), ImportError> {
        let origin = url_origin(url)?;
        if self.config.origins.contains(&origin) {
            Ok(())
        } else {
            Err(ImportError::OriginNotAllowed)
        }
    }

    /// The saved bytes for this session and exact URL. Never touches the
    /// network. `Ok(None)` when it was never saved (or the copy is damaged).
    pub fn read(&self, session: &Path, url: &str) -> io::Result<Option<SavedImage>> {
        let Some(blob) = self.lookup(&key_for(session, url))? else {
            return Ok(None);
        };
        let path = self.blobs().join(&blob);
        let meta = match fs::metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        if !meta.is_file() || meta.len() > MAX_SERVED_BYTES {
            return Ok(None);
        }
        let bytes = fs::read(&path)?;
        // Judged again on the way out: a file in the store is only ever served
        // as the raster type its own bytes prove.
        Ok(sniff_raster(&bytes).map(|mime| SavedImage { bytes, mime }))
    }

    /// The blob hash a key points at, if the key exists and is well formed.
    fn lookup(&self, key: &str) -> io::Result<Option<String>> {
        match fs::read_to_string(self.keys().join(key)) {
            Ok(text) => {
                let blob = text.trim();
                Ok(
                    (blob.len() == 64 && blob.bytes().all(|b| b.is_ascii_hexdigit()))
                        .then(|| blob.to_string()),
                )
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Fetch `url` once and keep it for `session`. The caller must already have
    /// confirmed the conversation embeds this exact URL. Idempotent: saving an
    /// image that is already saved fetches nothing.
    pub async fn import(
        self: &Arc<Self>,
        session: &Path,
        url: &str,
    ) -> Result<Imported, ImportError> {
        self.check_url(url)?;
        let key = key_for(session, url);
        let store = Arc::clone(self);
        let url = url.to_string();
        // Blocking from here on: file I/O and a synchronous HTTP client.
        // Admission happens first and the permit moves into the blocking job,
        // so a client that gives up mid-import neither frees a slot early nor
        // leaves a worker unbounded.
        let permit = Arc::clone(&self.permits)
            .try_acquire_owned()
            .map_err(|_| ImportError::Busy)?;
        if !lock(&self.inflight).insert(key.clone()) {
            return Err(ImportError::Busy);
        }
        let guard = InflightGuard {
            set: Arc::clone(&self.inflight),
            key: key.clone(),
        };
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let _guard = guard;
            store.import_blocking(&key, &url)
        })
        .await
        .map_err(|_| ImportError::Fetch("import task failed".to_string()))?
    }

    fn import_blocking(&self, key: &str, url: &str) -> Result<Imported, ImportError> {
        if let Some(blob) = self.lookup(key).map_err(ImportError::Storage)?
            && let Ok(meta) = fs::metadata(self.blobs().join(&blob))
        {
            return Ok(Imported {
                already_saved: true,
                bytes: meta.len(),
            });
        }
        let bytes = self.fetch(url)?;
        if sniff_raster(&bytes).is_none() {
            return Err(ImportError::UnsupportedType);
        }
        let blob = hex(&Sha256::digest(&bytes));
        self.commit(key, &blob, &bytes)?;
        Ok(Imported {
            already_saved: false,
            bytes: bytes.len() as u64,
        })
    }

    fn fetch(&self, url: &str) -> Result<Vec<u8>, ImportError> {
        let max = self.config.max_bytes;
        // A fragment is never sent to a server; `http::Uri` refuses it.
        let target = url.split('#').next().unwrap_or(url);
        let mut response = self
            .agent
            .get(target)
            .header(
                "Accept",
                "image/png,image/jpeg,image/gif,image/webp,image/avif",
            )
            .call()
            .map_err(fetch_error)?;
        let status = response.status().as_u16();
        if (300..400).contains(&status) {
            return Err(ImportError::Fetch(
                "the host redirected; redirects are not followed".to_string(),
            ));
        }
        if status != 200 {
            return Err(ImportError::Fetch(format!("the host answered {status}")));
        }
        if response
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .is_some_and(|len| len > max)
        {
            return Err(ImportError::TooLarge);
        }
        response
            .body_mut()
            .with_config()
            .limit(max)
            .read_to_vec()
            .map_err(fetch_error)
    }

    fn commit(&self, key: &str, blob: &str, bytes: &[u8]) -> Result<(), ImportError> {
        let _serial = lock(&self.commit);
        let blobs = self.blobs();
        let keys = self.keys();
        create_private_dir(&blobs).map_err(ImportError::Storage)?;
        create_private_dir(&keys).map_err(ImportError::Storage)?;
        // Every refusal comes BEFORE the first write, so a refused save leaves
        // nothing behind.
        let key_path = keys.join(key);
        if !key_path.is_file() {
            let count = fs::read_dir(&keys).map_err(ImportError::Storage)?.count();
            if count >= self.max_keys {
                return Err(ImportError::QuotaExceeded);
            }
        }
        let blob_path = blobs.join(blob);
        let new_blob = !blob_path.is_file();
        if new_blob {
            let used = dir_bytes(&blobs).map_err(ImportError::Storage)?;
            if used.saturating_add(bytes.len() as u64) > self.config.store_max_bytes {
                return Err(ImportError::QuotaExceeded);
            }
            write_private_atomic(&blobs, blob, bytes).map_err(ImportError::Storage)?;
        }
        if let Err(error) = write_private_atomic(&keys, key, blob.as_bytes()) {
            // A blob this call created has no key pointing at it: drop it. A
            // blob that already existed may belong to other keys; keep it.
            if new_blob {
                let _ = fs::remove_file(&blob_path);
            }
            return Err(ImportError::Storage(error));
        }
        Ok(())
    }
}

fn fetch_error(error: ureq::Error) -> ImportError {
    match error {
        ureq::Error::BodyExceedsLimit(_) => ImportError::TooLarge,
        ureq::Error::Timeout(_) => ImportError::Timeout,
        // ureq's messages can quote the URL; keep only the category.
        ureq::Error::Tls(_) | ureq::Error::Rustls(_) => {
            ImportError::Fetch("the host's certificate was not trusted".to_string())
        }
        _ => ImportError::Fetch("the host could not be reached".to_string()),
    }
}

/// `https://host[:port]` of an image URL, or `InvalidUrl`. Refuses anything that
/// is not plain ASCII, anything over [`MAX_URL_BYTES`], and any userinfo.
fn url_origin(url: &str) -> Result<String, ImportError> {
    if url.is_empty() || url.len() > MAX_URL_BYTES {
        return Err(ImportError::InvalidUrl);
    }
    if !url.bytes().all(|b| b.is_ascii_graphic()) || url.contains('\\') {
        return Err(ImportError::InvalidUrl);
    }
    let rest = url
        .get(..8)
        .filter(|scheme| scheme.eq_ignore_ascii_case("https://"))
        .map(|_| &url[8..])
        .ok_or(ImportError::InvalidUrl)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.contains('@') {
        return Err(ImportError::InvalidUrl);
    }
    normalize_https_origin(&format!("https://{authority}")).map_err(|_| ImportError::InvalidUrl)
}

/// The key file name: a hash of the session path and the exact URL, so neither
/// appears on disk and the same URL in another conversation is a separate entry.
fn key_for(session: &Path, url: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"omp-pulse saved-image v1\0");
    hash.update(session.as_os_str().as_encoded_bytes());
    hash.update(b"\0");
    hash.update(url.as_bytes());
    hex(&hash.finalize())
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut out, b| {
            let _ = write!(out, "{b:02x}");
            out
        })
}

/// The MIME type of a raster image, judged from its own bytes. SVG, HTML and
/// everything else are `None`.
pub fn sniff_raster(bytes: &[u8]) -> Option<&'static str> {
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
    if bytes.len() >= 33 && bytes.starts_with(PNG) && &bytes[12..16] == b"IHDR" {
        return Some("image/png");
    }
    if bytes.len() >= 4 && bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.len() >= 10 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Some("image/gif");
    }
    if bytes.len() >= 16
        && bytes.starts_with(b"RIFF")
        && &bytes[8..12] == b"WEBP"
        && matches!(&bytes[12..16], b"VP8 " | b"VP8L" | b"VP8X")
    {
        return Some("image/webp");
    }
    if bytes.len() >= 16 && &bytes[4..8] == b"ftyp" && matches!(&bytes[8..12], b"avif" | b"avis") {
        return Some("image/avif");
    }
    None
}

fn dir_bytes(dir: &Path) -> io::Result<u64> {
    let mut total = 0u64;
    for entry in fs::read_dir(dir)? {
        let meta = entry?.metadata()?;
        if meta.is_file() {
            total = total.saturating_add(meta.len());
        }
    }
    Ok(total)
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

/// Write `bytes` as `dir/name` through a private same-directory temp file and a
/// rename, so a reader sees the whole file or none and a crash leaves no
/// half-written entry under the real name.
fn write_private_atomic(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    let mut nonce = [0u8; 8];
    rng().fill(&mut nonce[..]);
    let tmp = dir.join(format!(".tmp-{}", hex(&nonce)));
    let result = (|| {
        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, dir.join(name))?;
        #[cfg(unix)]
        fs::File::open(dir)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
pub(crate) mod testkit;
#[cfg(test)]
mod tests;
