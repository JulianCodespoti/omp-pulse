//! Shared types for the omp-pulse daemon. Every module depends on this file;
//! it depends only on std, serde and `crate::paths`.

use std::path::PathBuf;
use std::sync::Arc;

use crate::paths::{self, Paths};

/// Command-line overrides, applied LAST in [`Config::from_layers`] (they win
/// over env vars and the config file). Fields mirror the `serve` flags.
#[derive(Debug, Clone, Default)]
pub struct CliOverrides {
    pub bind: Option<String>,
    pub port: Option<u16>,
    pub token: Option<String>,
    pub public_dir: Option<PathBuf>,
    pub omp_bin: Option<PathBuf>,
    /// Explicit config.toml path. A missing file here is an error (typo
    /// protection), unlike the default path where absence just means
    /// "built-in defaults".
    pub config: Option<PathBuf>,
    /// Folder for our own state, overriding the environment's.
    pub state_dir: Option<PathBuf>,
}

/// Which laptop terminal `POST /api/desktop/open` targets.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalPreference {
    /// An attached Tern window, then running herdr, then headless Tern, then start herdr.
    #[default]
    Auto,
    Herdr,
    Tern,
}

impl TerminalPreference {
    fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "auto" => Ok(Self::Auto),
            "herdr" => Ok(Self::Herdr),
            "tern" => Ok(Self::Tern),
            other => Err(format!(
                "invalid terminal preference {other:?}: expected \"auto\", \"herdr\", or \"tern\""
            )),
        }
    }
}

/// Hard ceiling on [`SavedImageConfig::max_bytes`]: the largest saved image the
/// daemon will also serve back, so a save the phone cannot read is impossible.
pub const SAVED_IMAGE_MAX_BYTES_CEILING: u64 = 128 * 1024 * 1024;

/// Ceiling on [`SavedImageConfig::max_concurrent`]: each import holds a blocking
/// thread, and tokio's semaphore panics on an absurd permit count.
pub const SAVED_IMAGE_MAX_CONCURRENT_CEILING: usize = 64;

/// Limits and the operator allow-list behind "Save image" (`/api/saved-image`).
///
/// Saving a remote image makes this computer fetch a URL that came out of a
/// conversation, so it is OFF until the operator names the exact HTTPS origins
/// it may contact (`https://host[:port]`, no path). A conversation cannot widen
/// the list, and no redirect, credential, cookie or proxy is ever used.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedImageConfig {
    /// Normalised exact origins (`https://host` or `https://host:port`,
    /// lower-case, default port dropped). Empty = importing disabled.
    pub origins: Vec<String>,
    /// Largest single image accepted, in bytes.
    pub max_bytes: u64,
    /// Whole-request deadline for one import, in seconds.
    pub timeout_secs: u64,
    /// Imports allowed to run at once; further requests get 429.
    pub max_concurrent: usize,
    /// Quota for all saved images together, in bytes; past it imports get 507.
    pub store_max_bytes: u64,
}

impl Default for SavedImageConfig {
    fn default() -> Self {
        Self {
            origins: Vec::new(),
            max_bytes: 16 * 1024 * 1024,
            timeout_secs: 15,
            max_concurrent: 2,
            store_max_bytes: 256 * 1024 * 1024,
        }
    }
}

/// Where live previews of dev servers are answered
/// (`src/server/preview.rs`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PreviewConfig {
    /// The port to listen on; the one after Pulse's own when nobody chose.
    pub port: Option<u16>,
    /// The HTTPS origin that leads to it, for a proxy that only its operator can
    /// give a second address.
    pub origin: Option<String>,
}

/// `https://Host[:443]/` -> `https://host`. Accepts only a bare HTTPS origin:
/// no userinfo, path, query or fragment, so an allow-list entry can never
/// widen into "anything on that host".
pub fn normalize_https_origin(raw: &str) -> Result<String, String> {
    // Never echo the input: a mistakenly pasted signed URL or `user:pass@`
    // origin would otherwise land in startup logs.
    let invalid = || {
        "invalid saved image origin: expected https://host or https://host:port (no path, credentials or query)"
            .to_string()
    };

    let trimmed = raw.trim();
    let rest = trimmed
        .get(..8)
        .filter(|scheme| scheme.eq_ignore_ascii_case("https://"))
        .map(|_| &trimmed[8..])
        .ok_or_else(invalid)?;
    let authority = rest.strip_suffix('/').unwrap_or(rest).to_ascii_lowercase();
    if authority.is_empty()
        || authority
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control() || b"/@?#\\%".contains(&b))
    {
        return Err(invalid());
    }
    let (host, port): (String, Option<&str>) = if let Some(v6) = authority.strip_prefix('[') {
        let (inner, tail) = v6.split_once(']').ok_or_else(invalid)?;
        if inner.is_empty() || !inner.bytes().all(|b| b.is_ascii_hexdigit() || b == b':') {
            return Err(invalid());
        }
        let port = match tail {
            "" => None,
            tail => Some(tail.strip_prefix(':').ok_or_else(invalid)?),
        };
        (format!("[{inner}]"), port)
    } else {
        let (host, port) = match authority.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority.as_str(), None),
        };
        if host.is_empty()
            || !host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        {
            return Err(invalid());
        }
        (host.to_string(), port)
    };
    let port = match port {
        None => 443,
        Some(p) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => p
            .parse::<u16>()
            .ok()
            .filter(|n| *n != 0)
            .ok_or_else(invalid)?,
        Some(_) => return Err(invalid()),
    };
    Ok(if port == 443 {
        format!("https://{host}")
    } else {
        format!("https://{host}:{port}")
    })
}

fn parse_saved_image_origins(
    raw: impl IntoIterator<Item = impl AsRef<str>>,
) -> Result<Vec<String>, String> {
    let mut origins = Vec::new();
    for entry in raw {
        let origin = normalize_https_origin(entry.as_ref())?;
        if !origins.contains(&origin) {
            origins.push(origin);
        }
    }
    Ok(origins)
}

/// Daemon configuration, loaded once at startup from layered sources:
/// built-in defaults, then `config.toml`, then `OMP_PULSE_*` environment
/// variables (legacy `OMP_REMOTE_*` names still honoured as a fallback), then
/// explicit command-line overrides.
#[derive(Debug, Clone)]
pub struct Config {
    /// Bind address. Default `127.0.0.1` — loopback only, the safe default.
    pub host: String,
    pub port: u16,
    pub sessions_root: PathBuf,
    pub omp_bin: PathBuf,
    /// Directory to serve the web app from instead of the embedded copy;
    /// `None` = embedded assets.
    pub public_dir: Option<PathBuf>,
    /// sha256 of the auth token; `None` means "no token configured" and every
    /// authenticated route rejects with 401 (matches old daemon semantics).
    pub token_hash: Option<[u8; 32]>,
    /// LRU cap on concurrently alive RPC children (~270MB each).
    pub max_children: usize,
    pub push_store_path: PathBuf,
    pub vapid_path: PathBuf,
    /// Directory holding daemon-owned state (push store, VAPID keys, link
    /// endpoint). `OMP_PULSE_STATE_DIR` / legacy `OMP_REMOTE_STATE_DIR`
    /// overrides it so an isolated instance cannot touch the real one.
    pub state_dir: PathBuf,
    pub home: PathBuf,
    /// Fallback poll interval; inotify is the primary trigger.
    pub watch_interval_ms: u64,
    /// Per-client WS queue depth. Queues CONFLATE (a newer supersedable frame
    /// replaces a pending one), so this is a hard memory ceiling per phone, not
    /// a throughput knob: a stalled client used to pin RSS without limit
    /// (measured 2.55x the appended bytes).
    pub ws_queue_cap: usize,
    /// Per-client queue BUDGET in bytes. The frame count alone is not a memory
    /// bound: a watcher `entries`/`partial` frame can be megabytes, so 64 of
    /// them is hundreds of MiB. Measured with a count-only cap: a non-reading
    /// client still grew RSS 182 MiB while 150 MiB was appended. Past the
    /// budget a client is sent a single resync order instead — it refetches
    /// history over HTTP, which is paged and compressed.
    pub ws_queue_bytes: usize,
    /// Reap a child that has been idle this long. Children cost ~281 MiB and
    /// used to live until LRU eviction or shutdown.
    pub child_idle_secs: u64,
    /// Reap a child sooner when nobody is looking: no running turn, no open
    /// dialog, no in-flight RPC, and no `/ws` viewer attached to its session
    /// for this long (0 disables; `child_idle_secs` still applies). A child is
    /// ~300-430 MiB on a phone whose low-memory killer takes the whole app
    /// down, so a conversation nobody has open must not pin one for the full
    /// idle TTL. The next prompt/open respawns it lazily (~1.3-2.7 s boot).
    pub child_unwatched_secs: u64,
    /// With headroom, grace for the last unwatched coding session only.
    pub child_recent_secs: u64,
    /// Recycle a non-streaming child once its resident + swapped memory
    /// (VmRSS + VmSwap) reaches this (MiB); 0 disables.
    /// `switch_session` accumulates (measured 291 -> 582 MiB over five switches),
    /// so a long-lived child needs a generational bound.
    pub child_rss_mb: u64,
    /// Start RPC children with JavaScriptCore's unlinked-code jettisoning on
    /// (`BUN_JSC_useUnlinkedCodeBlockJettisoning` plus the 10x shorter
    /// old-age clock), so bytecode of functions that ran once — omp evaluates
    /// ~60k functions at boot — is dropped at GC and regenerated from source
    /// if it ever runs again. Measured on the phone (omp 18.8.6, Bun 1.4.2,
    /// 3 runs each, 6 mock turns): child anon RSS 283 -> 260 MiB, peak
    /// 407 -> 393 MiB, ~50 ms extra CPU per turn, same boot time. The omp
    /// daemon broker inherits the child's env and gets the same setting.
    /// A value already set in the daemon's own environment wins.
    pub child_lean_js: bool,
    /// Spawn a child when a phone merely ATTACHES a socket. Off by default:
    /// browsing a conversation should not cost 281 MiB. Intent (composer focus)
    /// drives pre-warm instead, via `POST /api/prewarm`.
    pub prewarm_on_attach: bool,
    /// How long a session's terminal-ownership verdict stays valid. The verdict
    /// needs a full /proc sweep (~7.5 ms) and only changes when a process starts
    /// or exits.
    pub owner_cache_ms: u64,
    /// WS frames at or above this size are sent as raw-deflate BINARY frames to
    /// clients advertising the `defl` capability (browsers decode natively with
    /// `DecompressionStream('deflate-raw')`).
    pub ws_deflate_min: usize,
    /// Every filesystem location, resolved once at startup.
    pub paths: Arc<Paths>,
    /// Speech-to-text, all optional. The feature is available only when both a
    /// python interpreter and a model directory resolve to real paths, so a
    /// packaged install without them simply reports the feature as unavailable
    /// instead of failing at request time.
    ///
    /// Defaults live under the state dir (`<state>/asr/venv/bin/python`, or
    /// `Scripts\python.exe` on Windows, and `<state>/asr/<model>`), which is
    /// where `omp-pulse asr install` puts them.
    pub asr_python: Option<PathBuf>,
    pub asr_model_dir: Option<PathBuf>,
    /// ONNX intra-op threads. Measured on a 16-core Core Ultra 9: 6 threads
    /// decode 7.4s of speech in 0.45s. More threads stop helping well before
    /// the core count because the encoder is memory-bound.
    pub asr_threads: usize,
    /// Which laptop terminal `POST /api/desktop/open` targets (`auto`, `herdr`, or `tern`).
    pub terminal: TerminalPreference,
    /// Remote-image saving: operator allow-list and limits (see [`SavedImageConfig`]).
    pub saved_images: SavedImageConfig,
    pub previews: PreviewConfig,
}

/// Optional view of `config.toml`. Every key is optional; unknown keys are
/// ignored so an older binary can still start on a newer file.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
struct FileConfig {
    host: Option<String>,
    port: Option<u16>,
    sessions_root: Option<PathBuf>,
    omp_bin: Option<PathBuf>,
    public_dir: Option<PathBuf>,
    max_children: Option<usize>,
    watch_interval_ms: Option<u64>,
    ws_queue_cap: Option<usize>,
    ws_queue_bytes: Option<usize>,
    child_idle_secs: Option<u64>,
    child_unwatched_secs: Option<u64>,
    child_recent_secs: Option<u64>,
    child_rss_mb: Option<u64>,
    child_lean_js: Option<bool>,
    prewarm_on_attach: Option<bool>,
    owner_cache_ms: Option<u64>,
    ws_deflate_min: Option<usize>,
    asr_python: Option<PathBuf>,
    asr_model_dir: Option<PathBuf>,
    asr_threads: Option<usize>,
    terminal: Option<TerminalPreference>,
    saved_image_origins: Option<Vec<String>>,
    saved_image_max_bytes: Option<u64>,
    saved_image_timeout_secs: Option<u64>,
    saved_image_max_concurrent: Option<usize>,
    saved_image_store_max_bytes: Option<u64>,
    preview_port: Option<u16>,
    preview_origin: Option<String>,
}

/// A single env var holding a path; empty means unset.
fn env_path(key: &str) -> Option<PathBuf> {
    std::env::var(key)
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

/// The sidecar interpreter `omp-pulse asr install` creates under
/// `<state>/asr/venv`. Windows venvs put it at `Scripts\python.exe`, POSIX
/// ones at `bin/python`; `install` already branches on that. Looking only for
/// `bin/python` made a Windows phone report "no python interpreter for
/// speech-to-text" with the model and venv both installed.
fn default_asr_python(state_dir: &std::path::Path) -> Option<PathBuf> {
    let venv = state_dir.join("asr").join("venv");
    let python = if cfg!(windows) {
        venv.join("Scripts").join("python.exe")
    } else {
        venv.join("bin").join("python")
    };
    python.is_file().then_some(python)
}

/// The newest-looking sherpa-onnx model directory under `<state>/asr`. Matching
/// by directory contents rather than by an exact name means updating the model
/// is a download-and-extract, with no config edit and no code change.
fn default_asr_model_dir(state_dir: &std::path::Path) -> Option<PathBuf> {
    std::fs::read_dir(state_dir.join("asr"))
        .ok()?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.join("encoder.int8.onnx").is_file() && p.join("tokens.txt").is_file())
        .max()
}

/// New-style `OMP_PULSE_*` name, falling back to the legacy `OMP_REMOTE_*`.
fn env2(new_key: &str, old_key: &str) -> Option<String> {
    env_nonempty(new_key).or_else(|| env_nonempty(old_key))
}

fn env_nonempty(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|s| !s.is_empty())
}

fn env_u16(new_key: &str, old_key: &str) -> Option<u16> {
    env2(new_key, old_key).and_then(|v| v.trim().parse().ok())
}

fn env_usize(new_key: &str, old_key: &str) -> Option<usize> {
    env2(new_key, old_key).and_then(|v| v.trim().parse().ok())
}

/// Default child cap: as many as take a sixth of the computer's memory. It was 6 on
/// every computer, and on one of 32 GB with six agents at work a message to any
/// other chat waited for ten minutes. On the phone itself 6 × ~380 MB is more than
/// the ~3 GB the device typically has available beside the WebView, and Android's
/// low-memory killer takes the whole app (daemon included) rather than one
/// child, so the phone gets 3. Busy children are never evicted either way;
/// a full pool holds sends (`agents_busy`) instead of failing them.
fn default_max_children(android: bool, memory_bytes: u64) -> usize {
    const CHILD: u64 = 400 * 1024 * 1024;
    if android {
        return 3;
    }
    usize::try_from(memory_bytes / 6 / CHILD).map_or(6, |fit| fit.clamp(6, 16))
}

fn host_memory() -> u64 {
    let mut system = sysinfo::System::new();
    system.refresh_memory();
    system.total_memory()
}

/// True when the kernel is Android's: the APK's own daemon and a daemon in a
/// proot/Termux userland on the phone both see the host kernel, whose release
/// string carries `android` (GKI: `6.6.98-android15-8-…`); `ANDROID_ROOT` covers
/// older non-GKI kernels when the launcher passes the Android environment.
fn host_is_android() -> bool {
    std::env::var_os("ANDROID_ROOT").is_some()
        || std::fs::read_to_string("/proc/sys/kernel/osrelease")
            .is_ok_and(|release| release.to_ascii_lowercase().contains("android"))
}

fn env_u64(new_key: &str, old_key: &str) -> Option<u64> {
    env2(new_key, old_key).and_then(|v| v.trim().parse().ok())
}

fn env_bool(new_key: &str, old_key: &str) -> Option<bool> {
    env2(new_key, old_key).map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

impl Config {
    /// Resolve configuration by layering sources in this order (later wins):
    /// 1. built-in defaults, 2. `config.toml`, 3. `OMP_PULSE_*` env vars
    ///    (`OMP_REMOTE_*` fallback), 4. the given CLI overrides.
    pub fn from_layers(cli: &CliOverrides) -> Result<Config, String> {
        let paths = Paths::resolve_in(cli.state_dir.as_deref())?;
        paths.ensure_dirs()?;

        // Where to read config.toml from: --config wins, then the env var,
        // then the default location. An explicitly named file that does not
        // exist is an error; the default file may simply be absent (first run).
        let explicit_config = cli.config.is_some() || env_nonempty("OMP_PULSE_CONFIG").is_some();
        let config_path = cli
            .config
            .clone()
            .or_else(|| env_nonempty("OMP_PULSE_CONFIG").map(PathBuf::from))
            .unwrap_or_else(|| paths.config_file.clone());
        let file = read_config(&config_path, explicit_config)?;

        let host = cli
            .bind
            .clone()
            // `OMP_PULSE_BIND` is accepted as an alias because the CLI flag is
            // `--bind` and the config key is `host`: a user who has only seen
            // the flag reaches for BIND first, and silently ignoring it would
            // leave them exposed on a default they thought they had changed.
            .or_else(|| env2("OMP_PULSE_HOST", "OMP_REMOTE_HOST"))
            .or_else(|| {
                std::env::var("OMP_PULSE_BIND")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            })
            .or(file.host)
            .unwrap_or_else(|| "127.0.0.1".to_string());
        let port = cli
            .port
            .or_else(|| env_u16("OMP_PULSE_PORT", "OMP_REMOTE_PORT"))
            .or(file.port)
            .unwrap_or(7681);
        // `OMP_PULSE_SESSIONS_ROOT` / `OMP_REMOTE_SESSIONS_ROOT` isolates which
        // sessions this daemon can see. Redirecting XDG_DATA_HOME would look
        // equivalent but breaks the omp children: their native addon
        // (`pi_natives`) resolves under that path and fails to load, so a
        // child exits immediately.
        let sessions_root = match env2("OMP_PULSE_SESSIONS_ROOT", "OMP_REMOTE_SESSIONS_ROOT")
            .map(PathBuf::from)
            .or(file.sessions_root)
        {
            Some(explicit) => explicit,
            // An explicit root doesn't depend on omp's layout. Without one,
            // guessing after a bad profile could write to someone else's store.
            None => {
                paths.omp_sessions_root.as_ref().map_err(|e| {
                    format!(
                        "cannot find omp's sessions: {e} (fix OMP_PROFILE or set OMP_PULSE_SESSIONS_ROOT or sessions_root)"
                    )
                })?;
                paths.sessions_root.clone()
            }
        };
        let omp_bin = cli
            .omp_bin
            .clone()
            .or_else(|| env_nonempty("OMP_BIN").map(PathBuf::from))
            .or(file.omp_bin)
            .or_else(paths::find_omp_binary)
            .unwrap_or_else(|| PathBuf::from("omp"));
        let public_dir = cli
            .public_dir
            .clone()
            .or_else(|| env_nonempty("OMP_PULSE_PUBLIC_DIR").map(PathBuf::from))
            .or(file.public_dir);
        // The token is deliberately NOT in config.toml: it is a secret and
        // lives in the state dir (0600), overridable per launch via env or
        // --token for scripts and tests.
        let token = cli
            .token
            .clone()
            .or_else(|| env2("OMP_PULSE_TOKEN", "OMP_REMOTE_TOKEN"))
            .filter(|s| !s.is_empty())
            .or_else(|| {
                std::fs::read_to_string(&paths.token_file)
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            });
        let token_hash = token.map(|t| {
            use sha2::{Digest, Sha256};
            let mut h = Sha256::new();
            h.update(t.as_bytes());
            let out = h.finalize();
            let mut arr = [0u8; 32];
            arr.copy_from_slice(&out);
            arr
        });
        let unwatched = env_nonempty("OMP_PULSE_CHILD_UNWATCHED_SECS")
            .and_then(|v| v.trim().parse().ok())
            .or(file.child_unwatched_secs);
        Ok(Config {
            host,
            port,
            sessions_root,
            omp_bin,
            public_dir,
            token_hash,
            // Warm children are what make a phone prompt feel instant: a live
            // child answers an RPC in ~4ms, a cold spawn costs ~1.3s (measured
            // — essentially all of it the omp child's own boot; history size
            // is nearly free). Each child holds ~270-380MB, so cap by memory,
            // not by fear: see `default_max_children`.
            max_children: env_usize("OMP_PULSE_MAX_CHILDREN", "OMP_REMOTE_MAX_CHILDREN")
                .or(file.max_children)
                .filter(|n| *n >= 1)
                .unwrap_or_else(|| default_max_children(host_is_android(), host_memory())),
            push_store_path: paths.push_file.clone(),
            vapid_path: paths.vapid_file.clone(),
            state_dir: paths.state_dir.clone(),
            home: paths.home.clone(),
            watch_interval_ms: env_u64(
                "OMP_PULSE_WATCH_INTERVAL_MS",
                "OMP_REMOTE_WATCH_INTERVAL_MS",
            )
            .or(file.watch_interval_ms)
            .unwrap_or(250),
            ws_queue_cap: env_usize("OMP_PULSE_WS_QUEUE_CAP", "OMP_REMOTE_WS_QUEUE_CAP")
                .or(file.ws_queue_cap)
                .unwrap_or(64),
            ws_queue_bytes: env_usize("OMP_PULSE_WS_QUEUE_BYTES", "OMP_REMOTE_WS_QUEUE_BYTES")
                .or(file.ws_queue_bytes)
                .unwrap_or(1 << 20),
            child_idle_secs: env_u64("OMP_PULSE_CHILD_IDLE_SECS", "OMP_REMOTE_CHILD_IDLE_SECS")
                .or(file.child_idle_secs)
                .unwrap_or(900),
            child_unwatched_secs: unwatched.unwrap_or(60),
            child_recent_secs: env_nonempty("OMP_PULSE_CHILD_RECENT_SECS")
                .and_then(|v| v.trim().parse().ok())
                .or(file.child_recent_secs)
                .unwrap_or_else(|| {
                    // As long as any idle child may live. Returning to a chat
                    // after 3 to 15 minutes is ordinary, and each time meant
                    // 1.5 s of booting omp and reading the chat back. The cost
                    // is one idle omp, about 280 MiB and at most
                    // `child_rss_mb`, for those 12 minutes. It is given up
                    // as soon as another chat needs the slot or memory runs
                    // low (`recent_slot`, `pressure_victims`).
                    if unwatched.is_none() && !host_is_android() {
                        900
                    } else {
                        0
                    }
                }),
            child_rss_mb: env_u64("OMP_PULSE_CHILD_RSS_MB", "OMP_REMOTE_CHILD_RSS_MB")
                .or(file.child_rss_mb)
                .unwrap_or(700),
            child_lean_js: env_nonempty("OMP_PULSE_CHILD_LEAN_JS")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .or(file.child_lean_js)
                .unwrap_or(true),
            prewarm_on_attach: env_bool(
                "OMP_PULSE_PREWARM_ON_ATTACH",
                "OMP_REMOTE_PREWARM_ON_ATTACH",
            )
            .or(file.prewarm_on_attach)
            .unwrap_or(false),
            owner_cache_ms: env_u64("OMP_PULSE_OWNER_CACHE_MS", "OMP_REMOTE_OWNER_CACHE_MS")
                .or(file.owner_cache_ms)
                .unwrap_or(3000),
            ws_deflate_min: env_usize("OMP_PULSE_WS_DEFLATE_MIN", "OMP_REMOTE_WS_DEFLATE_MIN")
                .or(file.ws_deflate_min)
                .unwrap_or(4096),
            asr_python: env_path("OMP_PULSE_ASR_PYTHON")
                .or_else(|| file.asr_python.clone())
                .or_else(|| default_asr_python(&paths.state_dir)),
            asr_model_dir: env_path("OMP_PULSE_ASR_MODEL_DIR")
                .or_else(|| file.asr_model_dir.clone())
                .or_else(|| default_asr_model_dir(&paths.state_dir)),
            asr_threads: env_usize("OMP_PULSE_ASR_THREADS", "OMP_REMOTE_ASR_THREADS")
                .or(file.asr_threads)
                .filter(|n| *n >= 1)
                .unwrap_or(6),
            terminal: match env_nonempty("OMP_PULSE_TERMINAL") {
                Some(raw) => TerminalPreference::parse(&raw)?,
                None => file.terminal.unwrap_or_default(),
            },
            previews: PreviewConfig {
                port: env_nonempty("OMP_PULSE_PREVIEW_PORT")
                    .and_then(|v| v.trim().parse().ok())
                    .or(file.preview_port),
                origin: env_nonempty("OMP_PULSE_PREVIEW_ORIGIN")
                    .or(file.preview_origin)
                    .map(|raw| normalize_https_origin(&raw))
                    .transpose()
                    .map_err(|_| {
                        "preview_origin must be an HTTPS origin such as \
                         https://previews.example.com, without a path"
                    })?,
            },
            saved_images: {
                let defaults = SavedImageConfig::default();
                let number =
                    |key: &str| env_nonempty(key).and_then(|v| v.trim().parse::<u64>().ok());
                SavedImageConfig {
                    origins: match env_nonempty("OMP_PULSE_SAVED_IMAGE_ORIGINS") {
                        Some(raw) => parse_saved_image_origins(
                            raw.split(|c: char| c == ',' || c.is_whitespace())
                                .filter(|entry| !entry.is_empty()),
                        )?,
                        None => {
                            parse_saved_image_origins(file.saved_image_origins.unwrap_or_default())?
                        }
                    },
                    max_bytes: {
                        let max = number("OMP_PULSE_SAVED_IMAGE_MAX_BYTES")
                            .or(file.saved_image_max_bytes)
                            .filter(|n| *n >= 1)
                            .unwrap_or(defaults.max_bytes);
                        if max > SAVED_IMAGE_MAX_BYTES_CEILING {
                            return Err(format!(
                                "saved_image_max_bytes {max} is over the {SAVED_IMAGE_MAX_BYTES_CEILING}-byte ceiling"
                            ));
                        }
                        max
                    },
                    timeout_secs: number("OMP_PULSE_SAVED_IMAGE_TIMEOUT_SECS")
                        .or(file.saved_image_timeout_secs)
                        .filter(|n| *n >= 1)
                        .unwrap_or(defaults.timeout_secs),
                    max_concurrent: {
                        let n = number("OMP_PULSE_SAVED_IMAGE_MAX_CONCURRENT")
                            .map(|n| usize::try_from(n).unwrap_or(usize::MAX))
                            .or(file.saved_image_max_concurrent)
                            .filter(|n| *n >= 1)
                            .unwrap_or(defaults.max_concurrent);
                        if n > SAVED_IMAGE_MAX_CONCURRENT_CEILING {
                            return Err(format!(
                                "saved_image_max_concurrent {n} is over the {SAVED_IMAGE_MAX_CONCURRENT_CEILING} ceiling"
                            ));
                        }
                        n
                    },
                    store_max_bytes: number("OMP_PULSE_SAVED_IMAGE_STORE_MAX_BYTES")
                        .or(file.saved_image_store_max_bytes)
                        .filter(|n| *n >= 1)
                        .unwrap_or(defaults.store_max_bytes),
                }
            },
            paths: Arc::new(paths),
        })
    }

    /// Thin wrapper for commands and tests: layered resolution with no CLI
    /// overrides (env + config file + defaults).
    pub fn from_env() -> Result<Config, String> {
        Self::from_layers(&CliOverrides::default())
    }
}

/// Read and parse `config.toml`. Missing default file = defaults; a missing
/// EXPLICIT file (from `--config` or `OMP_PULSE_CONFIG`) is an error — the
/// user pointed at it on purpose. An unparseable file is always an error: a
/// broken config must fail loudly, not silently boot with defaults.
fn read_config(path: &std::path::Path, explicit: bool) -> Result<FileConfig, String> {
    match std::fs::read_to_string(path) {
        Ok(raw) => toml::from_str(&raw)
            .map_err(|e| format!("config file {} unparseable: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !explicit => {
            Ok(FileConfig::default())
        }
        Err(e) => Err(format!("cannot read config file {}: {e}", path.display())),
    }
}

/// `text`, a config file, with `host` and `port` set to what `setup` was
/// given. Every other byte stays, comments included: the file is the user's.
///
/// WHY: `setup --bind 192.168.1.5` prints a pairing link for that address.
/// While the file kept another one, the next `serve` listened there instead,
/// and the link the user had just scanned could not work. Setup must record
/// what it advertises, in a file that already exists too.
pub fn with_address(text: &str, host: Option<&str>, port: Option<u16>) -> Result<String, String> {
    let mut out = text.to_owned();
    if let Some(host) = host {
        out = with_key(&out, "host", &toml::Value::from(host).to_string());
    }
    if let Some(port) = port {
        out = with_key(&out, "port", &port.to_string());
    }
    // The edit works on lines. Never write a file the next start refuses, or
    // one that says something else than what was asked.
    let read: FileConfig = toml::from_str(&out).map_err(|e| e.to_string())?;
    let recorded = host.is_none_or(|host| read.host.as_deref() == Some(host))
        && port.is_none_or(|port| read.port == Some(port));
    recorded
        .then_some(out)
        .ok_or_else(|| "its host and port lines could not be found".to_string())
}

/// `text`, a config file, with that limit of agents, or with none of its own.
pub fn with_agents(text: &str, limit: Option<usize>) -> Result<String, String> {
    let out = match limit {
        Some(limit) => with_key(text, "max_children", &limit.to_string()),
        None => without_key(text, "max_children"),
    };
    let read: FileConfig = toml::from_str(&out).map_err(|e| e.to_string())?;
    (read.max_children == limit)
        .then_some(out)
        .ok_or_else(|| "its max_children line could not be found".to_string())
}

/// How many agents a computer has when nobody has chosen a number, and whether the
/// environment has: that one counts for more than the file.
pub fn agents_by_default() -> (usize, bool) {
    (
        default_max_children(host_is_android(), host_memory()),
        env_usize("OMP_PULSE_MAX_CHILDREN", "OMP_REMOTE_MAX_CHILDREN").is_some(),
    )
}

/// Without the line that sets a top-level key.
fn without_key(text: &str, key: &str) -> String {
    let mut table = false;
    let kept = text.split_inclusive('\n').filter(|line| {
        let line = line.trim_start();
        table |= line.starts_with('[');
        let rest = line.strip_prefix(key).map(str::trim_start);
        table || !rest.is_some_and(|rest| rest.starts_with('='))
    });
    kept.collect()
}

/// Replace the value of a top-level key. A missing key is added below the
/// commented default that documents it, else at the top, before any table.
fn with_key(text: &str, key: &str, value: &str) -> String {
    let assigns = |line: &str| {
        line.strip_prefix(key)
            .is_some_and(|rest| rest.trim_start().starts_with('='))
    };
    let ending = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut documented = None;
    let mut end = 0;
    for line in text.split_inclusive('\n') {
        end += line.len();
        let trimmed = line.trim_start();
        if trimmed.starts_with('[') {
            break;
        }
        if assigns(trimmed) {
            let old = line.split_once('=').map_or("", |(_, old)| old.trim_start());
            let (before, kept) = (&text[..end - old.len()], &old[value_len(old)..]);
            return [before, value, kept, &text[end..]].concat();
        }
        if let Some(comment) = trimmed.strip_prefix('#')
            && documented.is_none()
            && assigns(comment.trim_start())
        {
            documented = Some(end);
        }
    }
    let (before, after) = text.split_at(documented.unwrap_or(0));
    let gap = if before.is_empty() || before.ends_with('\n') {
        ""
    } else {
        ending
    };
    format!("{before}{gap}{key} = {value}{ending}{after}")
}

/// How much of `text` is the TOML string or number it starts with.
fn value_len(text: &str) -> usize {
    match text.chars().next() {
        Some(quote @ ('"' | '\'')) => text[1..].find(quote).map_or(text.len(), |at| at + 2),
        _ => text
            .find(|c: char| c.is_whitespace() || c == '#')
            .unwrap_or(text.len()),
    }
}

/// The `config.toml` written by `omp-pulse setup`: every key is shown
/// commented out with its default, so the file doubles as reference docs and
/// never fights the running defaults.
pub fn default_config_toml() -> &'static str {
    r#"# omp-pulse configuration. Every line is a comment: the value shown is
# the built-in default, so uncomment the keys you want to change.
#
# Precedence (highest first): command-line flag, then OMP_PULSE_* environment
# variable, then this file, then the built-in default. Legacy OMP_REMOTE_*
# names still work as a fallback for existing setups.
#
# The auth token is NOT stored here: it lives in the state dir (token file)
# and can be overridden per launch with OMP_PULSE_TOKEN.

# Bind address. The safe default is loopback-only: your phone cannot reach
# it. Set this to your machine's LAN or Tailscale IP to pair a phone, and
# see docs/user/networking.md before exposing the daemon.
# host = "127.0.0.1"

# HTTP port for the PWA and API.
# port = 7681

# Port for live previews of dev servers, which a phone sees as an address of its
# own. Default: the one after `port`.
# preview_port = 7682

# The HTTPS origin that leads to that port, for a reverse proxy in front of
# Pulse. Not needed with Tailscale or a plain address: Pulse finds it itself.
# preview_origin = ""

# Where omp keeps its sessions (normally ~/.omp/agent/sessions). Pulse
# follows your omp profile and agent directory. If the legacy Pulse folder
# already holds chats and you have not chosen a store, Pulse keeps reading
# it. Set this to override discovery without moving any chats.
# sessions_root = ""

# The omp executable. Auto-detected: $OMP_BIN, then PATH, then
# ~/.bun/bin/omp, then ~/.local/bin/omp.
# omp_bin = ""

# Serve the web app from this directory instead of the embedded copy
# (development only; the binary ships with the app compiled in).
# public_dir = ""

# Maximum concurrently alive RPC children (~270-380MB each), beside Director's
# own. Default: what fits in a sixth of the memory, from 6 to 16, or 3 when the
# daemon runs on Android (the phone itself).
# max_children = 6

# Fallback poll interval in ms; inotify is the primary trigger.
# watch_interval_ms = 250

# Per-client WS queue depth (queues conflate, so this caps memory per phone).
# ws_queue_cap = 64

# Per-client WS queue byte budget; past it a client gets a resync order.
# ws_queue_bytes = 1048576

# Reap a child that has been idle this many seconds.
# child_idle_secs = 900

# Reap sooner when no running turn, no open dialog and no visible viewer for
# this many seconds (0 disables). A backgrounded app is not a viewer.
# child_unwatched_secs = 60

# With spare capacity, keep one recent chat warm for this long (0 disables).
# Defaults to 0 on phones or with an explicit child_unwatched_secs.
# child_recent_secs = 900

# Recycle a non-streaming child past this resident + swapped size in MiB
# (0 disables).
# child_rss_mb = 700

# Start omp children with JavaScriptCore unlinked-code jettisoning (~23 MiB
# less per child, ~50 ms more CPU per turn). Env: OMP_PULSE_CHILD_LEAN_JS.
# child_lean_js = true

# Spawn a child when a phone merely attaches a socket (off by default).
# prewarm_on_attach = false

# How long a session terminal-ownership verdict stays valid, in ms.
# owner_cache_ms = 3000

# WS frames at or above this size are sent as raw-deflate BINARY frames.
# ws_deflate_min = 4096

# Which laptop terminal `Open on computer` targets: "auto", "herdr", or "tern".
# terminal = "auto"

# Remote images the phone may save to this computer. Saving fetches a URL from
# a conversation, so it is off until you list the exact HTTPS origins allowed
# (no path). A private tailnet host with a trusted certificate works. Env:
# OMP_PULSE_SAVED_IMAGE_ORIGINS (comma or space separated). Never follows
# redirects and never sends credentials, cookies or proxies.
# saved_image_origins = ["https://images.example.ts.net"]
# Largest image (bytes), per-import deadline (seconds), imports running at
# once, and the quota for everything saved (bytes).
# saved_image_max_bytes = 16777216   # at most 134217728 (128 MiB)
# saved_image_timeout_secs = 15
# saved_image_max_concurrent = 2
# saved_image_store_max_bytes = 268435456
"#
}

/// One row of the /api/sessions listing (wire shape is identical).
#[derive(Debug, Clone, serde::Serialize)]
pub struct SessionInfo {
    pub path: String,
    /// A branch can return to its source only if it is still in this catalogue.
    #[serde(rename = "parentSession", skip_serializing_if = "Option::is_none")]
    pub parent_session: Option<String>,
    /// omp made this file because it could not keep writing `parent_session`:
    /// the same conversation, not a branch someone asked for.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub continued: bool,
    /// The copy that holds the newer turns of this conversation.
    #[serde(rename = "continuedIn", skip_serializing_if = "Option::is_none")]
    pub continued_in: Option<String>,
    pub id: String,
    pub title: String,
    pub cwd: String,
    /// File modification time. NOT when the conversation was last active:
    /// omp appends bookkeeping on exit (`session_exit` on SIGTERM), so
    /// closing a pane that had a weeks-old conversation loaded bumps this.
    pub mtime: f64,
    /// When the conversation last had a real message (user, assistant,
    /// command). What the list sorts, groups and labels by; falls back to
    /// `mtime` only when no message is found in the tail.
    #[serde(rename = "activeAt")]
    pub active_at: f64,
    pub size: u64,
    /// True only when the daemon's own RPC child is streaming this session.
    pub running: bool,
    /// PID of a foreign omp process (e.g. a desktop TUI) holding this
    /// session file open; `None` when no foreign owner exists.
    #[serde(rename = "ownerPid")]
    pub owner_pid: Option<i32>,
    /// True when the session has a live writer (daemon child or desktop omp).
    pub live: bool,
}

/// Events emitted by a child RPC process or the desktop bridge, fanned out to the router.
#[derive(Debug, Clone)]
pub enum ChildEvent {
    Event {
        session: String,
        event: serde_json::Value,
        source: Option<crate::authority::session_state::SourceStamp>,
    },
    BashResult {
        session: String,
        id: String,
        command: String,
        result: serde_json::Value,
        source: Option<crate::authority::session_state::SourceStamp>,
    },
    /// New output from a running user bash command (the Terminal sheet's
    /// live view), keyed by the stream id `/api/bash` was given. The final
    /// `BashResult` carries the whole (capped) output regardless.
    BashOutput {
        session: String,
        id: String,
        text: String,
        source: Option<crate::authority::session_state::SourceStamp>,
    },
    /// The conversation of `session` goes on in `file`, with work a person asked
    /// for: in a copy, or, when it `moved`, in the same file in another folder.
    /// Phones that show `session` go there, and a prompt already accepted is now
    /// reported by `writer`. Without one a desktop omp has it.
    Continued {
        session: String,
        file: String,
        writer: Option<crate::authority::session_state::SourceIdentity>,
        moved: bool,
    },
    Exited {
        session: String,
        message: String,
        source: Option<crate::authority::session_state::SourceStamp>,
    },
    /// A child the daemon stopped on purpose while it was idle (idle or
    /// unwatched reap, idle eviction, rss recycle, shutdown). A clean end, not
    /// a failure: the session is left unowned and idle, with no error shown.
    Stopped {
        session: String,
        why: String,
        source: Option<crate::authority::session_state::SourceStamp>,
    },
    /// Everything sent before this has been dealt with once the router gets here.
    Reached(std::sync::Arc<tokio::sync::Notify>),
}

/// Events emitted by the file watcher (inotify), fanned out to the router.
#[derive(Debug, Clone)]
pub enum WatchEvent {
    Entries {
        session: String,
        entries: Vec<serde_json::Value>,
        /// The file bytes these entries are: a client that holds everything
        /// up to `from` holds everything up to `to` once it has them.
        from: u64,
        to: u64,
    },
    Partial {
        session: String,
        text: String,
        offset: u64,
    },
    Poll {
        session: String,
    },
}

/// Result of a completed /api/bash command (wire shape).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BashResult {
    pub exit_code: Option<i32>,
    pub output: String,
    pub working_dir: String,
    pub cancelled: bool,
    pub truncated: bool,
}

/// Convenience alias so modules don't each import Arc+Config.
pub type SharedConfig = Arc<Config>;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::testenv;
    use sha2::{Digest, Sha256};

    fn clean_env(home: &std::path::Path) -> Vec<(String, Option<String>)> {
        // Every var from_layers can read, pointed at a fresh scratch HOME so
        // a test never touches the real machine's state or omp store.
        //
        // The explicit list below is documentation; the SWEEP after it is what
        // makes this correct. A hand-maintained list silently rots: `OMP_PULSE_BIND`
        // was added to the config later and never added here, so a test asserting
        // the default bind read the developer's ambient environment and would have
        // passed or failed depending on their shell. Any `OMP_PULSE_*`/`OMP_REMOTE_*`
        // variable that exists in the process environment is now cleared whether or
        // not anyone remembered to list it.
        let h = Some(home.to_str().unwrap().to_string());
        let mut kvs: Vec<(String, Option<String>)> = vec![
            ("HOME", h),
            ("USERPROFILE", None),
            ("XDG_DATA_HOME", None),
            ("XDG_STATE_HOME", None),
            ("XDG_CONFIG_HOME", None),
            ("PI_CODING_AGENT_DIR", None),
            ("PI_CONFIG_DIR", None),
            ("OMP_PROFILE", None),
            ("PI_PROFILE", None),
            ("OMP_PULSE_STATE_DIR", None),
            ("OMP_REMOTE_STATE_DIR", None),
            ("OMP_PULSE_CONFIG", None),
            ("OMP_PULSE_HOST", None),
            ("OMP_REMOTE_HOST", None),
            ("OMP_PULSE_PORT", None),
            ("OMP_REMOTE_PORT", None),
            ("OMP_PULSE_TOKEN", None),
            ("OMP_REMOTE_TOKEN", None),
            ("OMP_BIN", None),
            ("OMP_PULSE_SESSIONS_ROOT", None),
            ("OMP_REMOTE_SESSIONS_ROOT", None),
            ("OMP_PULSE_PUBLIC_DIR", None),
            ("OMP_PULSE_MAX_CHILDREN", None),
            ("OMP_REMOTE_MAX_CHILDREN", None),
            ("OMP_PULSE_WATCH_INTERVAL_MS", None),
            ("OMP_REMOTE_WATCH_INTERVAL_MS", None),
            ("OMP_PULSE_WS_QUEUE_CAP", None),
            ("OMP_REMOTE_WS_QUEUE_CAP", None),
            ("OMP_PULSE_WS_QUEUE_BYTES", None),
            ("OMP_REMOTE_WS_QUEUE_BYTES", None),
            ("OMP_PULSE_CHILD_IDLE_SECS", None),
            ("OMP_REMOTE_CHILD_IDLE_SECS", None),
            ("OMP_PULSE_CHILD_UNWATCHED_SECS", None),
            ("OMP_PULSE_CHILD_RSS_MB", None),
            ("OMP_REMOTE_CHILD_RSS_MB", None),
            ("OMP_PULSE_CHILD_LEAN_JS", None),
            ("OMP_PULSE_PREWARM_ON_ATTACH", None),
            ("OMP_REMOTE_PREWARM_ON_ATTACH", None),
            ("OMP_PULSE_OWNER_CACHE_MS", None),
            ("OMP_REMOTE_OWNER_CACHE_MS", None),
            ("OMP_PULSE_WS_DEFLATE_MIN", None),
            ("OMP_PULSE_ASR_PYTHON", None),
            ("OMP_PULSE_ASR_MODEL_DIR", None),
            ("OMP_PULSE_ASR_THREADS", None),
            ("OMP_REMOTE_ASR_THREADS", None),
            ("OMP_PULSE_FFMPEG", None),
            ("OMP_REMOTE_WS_DEFLATE_MIN", None),
            ("PATH", None),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
        // The sweep: clear anything this project could read that the list forgot.
        for (key, _) in std::env::vars() {
            if (key.starts_with("OMP_PULSE_") || key.starts_with("OMP_REMOTE_"))
                && !kvs.iter().any(|(k, _)| *k == key)
            {
                kvs.push((key, None));
            }
        }
        kvs
    }

    /// The full env a test needs: the clean baseline plus deltas. Applied in
    /// ONE `set_env` call, because the env lock is not reentrant and env is
    /// process-global — every test must state everything it reads.
    fn full_env(
        home: &std::path::Path,
        extra: &[(&'static str, Option<&str>)],
    ) -> Vec<(String, Option<String>)> {
        // Owned values: a borrowed view over a temporary Vec was dropped while
        // still in use, which is exactly the kind of test-only breakage that
        // never shows up until someone compiles the tests.
        let mut kvs: Vec<(String, Option<String>)> = clean_env(home);
        for (k, v) in extra {
            let owned = v.map(|s| s.to_string());
            if let Some(slot) = kvs.iter_mut().find(|(key, _)| key == k) {
                *slot = ((*k).to_string(), owned);
            } else {
                kvs.push(((*k).to_string(), owned));
            }
        }
        kvs
    }

    fn write_config(dir: &std::path::Path, body: &str) -> PathBuf {
        let path = dir.join("config.toml");
        std::fs::write(&path, body).unwrap();
        path
    }

    #[test]
    fn explicit_sessions_roots_override_even_an_invalid_omp_profile() {
        let home = testenv::scratch("explicit-sessions-root");
        let file_root = home.join("from-config");
        let env_root = home.join("from-environment");
        let legacy_root = home.join("from-legacy-environment");
        let config = write_config(
            &home,
            &format!("sessions_root = {:?}\n", file_root.to_string_lossy()),
        );
        let mut guard =
            testenv::set_env_owned(&full_env(&home, &[("OMP_PROFILE", Some("../bad"))]));
        let error = Config::from_env().unwrap_err();
        assert!(error.contains("invalid omp profile"), "{error}");

        let cli = CliOverrides {
            config: Some(config),
            ..Default::default()
        };
        assert_eq!(Config::from_layers(&cli).unwrap().sessions_root, file_root);
        guard.set(
            "OMP_REMOTE_SESSIONS_ROOT",
            Some(legacy_root.to_str().unwrap()),
        );
        assert_eq!(
            Config::from_layers(&cli).unwrap().sessions_root,
            legacy_root
        );
        guard.set("OMP_PULSE_SESSIONS_ROOT", Some(env_root.to_str().unwrap()));
        assert_eq!(Config::from_layers(&cli).unwrap().sessions_root, env_root);
    }

    #[test]
    fn defaults_are_loopback_and_embedded() {
        let tmp = testenv::scratch("defaults");
        let home = tmp.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let _g = testenv::set_env_owned(&full_env(&home, &[]));
        let cfg = Config::from_layers(&CliOverrides::default()).unwrap();
        assert_eq!(cfg.host, "127.0.0.1");
        assert_eq!(cfg.port, 7681);
        assert!(cfg.public_dir.is_none());
        assert_eq!(cfg.omp_bin, PathBuf::from("omp"));
        assert!(cfg.token_hash.is_none());
        assert_eq!(
            cfg.max_children,
            default_max_children(host_is_android(), host_memory())
        );
        assert_eq!(cfg.child_idle_secs, 900);
        assert_eq!(cfg.child_unwatched_secs, 60);
        assert!(cfg.child_lean_js);
        assert_eq!(
            cfg.sessions_root,
            home.join(".omp").join("agent").join("sessions")
        );
        // Our state follows platform convention (paths::platform_state_dir).
        #[cfg(target_os = "linux")]
        let state_dir = home.join(".local/state/omp-pulse");
        #[cfg(not(target_os = "linux"))]
        let state_dir = directories::BaseDirs::new()
            .unwrap()
            .config_dir()
            .join("omp-pulse");
        assert_eq!(cfg.state_dir, state_dir);
        assert_eq!(cfg.push_store_path, cfg.state_dir.join("push.json"));
        assert_eq!(cfg.vapid_path, cfg.state_dir.join("vapid.json"));
    }

    #[test]
    fn the_phone_defaults_to_half_the_children() {
        let gb = 1024 * 1024 * 1024;
        assert_eq!(default_max_children(false, 8 * gb), 6);
        assert_eq!(default_max_children(false, 32 * gb), 13);
        assert_eq!(default_max_children(false, 128 * gb), 16);
        assert_eq!(default_max_children(true, 8 * gb), 3);
    }

    #[test]
    fn clean_env_sweeps_project_vars_the_list_forgot() {
        // The hole this closes was real and found by a fresh reader: `OMP_PULSE_BIND`
        // is read by from_layers but was never added to clean_env's hand-written
        // list, so any test asserting a default read the developer's own shell. The
        // sweep must clear a project variable nobody listed.
        let tmp = testenv::scratch("env-sweep");
        let home = tmp.join("home");
        std::fs::create_dir_all(&home).unwrap();
        // A name that is deliberately NOT in the explicit list.
        let unlisted = "OMP_PULSE_BIND";
        // EVERY mutation stays INSIDE the lock, and the variable is planted THROUGH
        // the guard. Planting it beforehand published OMP_PULSE_BIND=10.9.9.9 to the
        // whole process, so a sibling test that legitimately held the lock resolved
        // that host instead of the default - measured as a 1-in-5 flake in
        // `defaults_are_loopback_and_embedded`.
        let mut guard =
            testenv::set_env_owned(&[(unlisted.to_string(), Some("10.9.9.9".to_string()))]);
        // clean_env reads the LIVE environment, so the variable has to be set for the
        // sweep to have anything to find.
        let kvs = clean_env(&home);
        assert!(
            kvs.iter().any(|(k, v)| k == unlisted && v.is_none()),
            "clean_env must clear {unlisted} even though it is not in the list"
        );
        // Applying that swept environment is what removes it; the resolved config must
        // then read the default rather than 10.9.9.9. Applied through the held guard
        // (set_env would deadlock on the lock), so it is restored with the rest.
        for (key, value) in full_env(&home, &[]) {
            guard.set(&key, value.as_deref());
        }
        let cfg = Config::from_layers(&CliOverrides::default()).unwrap();
        assert_eq!(cfg.host, "127.0.0.1");
        drop(guard);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn precedence_is_cli_then_env_then_file_then_default() {
        let tmp = testenv::scratch("layers");
        let home = tmp.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let config = write_config(
            &tmp,
            "host = \"10.0.0.9\"\nport = 7777\nmax_children = 3\nchild_unwatched_secs = 120\nchild_lean_js = false\n",
        );
        // Env beats file (OMP_PULSE_PORT), legacy env name beats file too
        // (OMP_REMOTE_HOST with no OMP_PULSE_HOST present), CLI beats both.
        let _g = testenv::set_env_owned(&full_env(
            &home,
            &[
                ("OMP_PULSE_PORT", Some("8888")),
                ("OMP_PULSE_CHILD_UNWATCHED_SECS", Some("45")),
                ("OMP_REMOTE_HOST", Some("10.1.1.1")),
            ],
        ));
        let cli = CliOverrides {
            bind: Some("10.2.2.2".to_string()),
            config: Some(config),
            ..Default::default()
        };
        let cfg = Config::from_layers(&cli).unwrap();
        // CLI beats env.
        assert_eq!(cfg.host, "10.2.2.2");
        // Env beats file.
        assert_eq!(cfg.port, 8888);
        // File applies where no env var is set.
        assert_eq!(cfg.max_children, 3);
        assert!(!cfg.child_lean_js);
        // Env beats file for the reap knob too.
        assert_eq!(cfg.child_unwatched_secs, 45);
    }

    #[test]
    fn legacy_env_names_still_honoured() {
        let tmp = testenv::scratch("legacy");
        let home = tmp.join("home");
        std::fs::create_dir_all(&home).unwrap();
        // Only the legacy name is set -> it wins.
        let _g = testenv::set_env_owned(&full_env(&home, &[("OMP_REMOTE_PORT", Some("9999"))]));
        let cfg = Config::from_env().unwrap();
        assert_eq!(cfg.port, 9999);
        drop(_g);
        // New name beats legacy when both are set.
        let _g = testenv::set_env_owned(&full_env(
            &home,
            &[
                ("OMP_REMOTE_PORT", Some("9999")),
                ("OMP_PULSE_PORT", Some("10000")),
            ],
        ));
        let cfg = Config::from_env().unwrap();
        assert_eq!(cfg.port, 10000);
    }

    #[test]
    fn token_hash_comes_from_env_preferring_new_name() {
        let tmp = testenv::scratch("token");
        let home = tmp.join("home");
        std::fs::create_dir_all(&home).unwrap();
        // Legacy env token is honoured when the new name is absent.
        let _g = testenv::set_env_owned(&full_env(&home, &[("OMP_REMOTE_TOKEN", Some("sekrit"))]));
        let expected = {
            let mut h = Sha256::new();
            h.update(b"sekrit");
            let out = h.finalize();
            let mut arr = [0u8; 32];
            arr.copy_from_slice(&out);
            arr
        };
        let cfg = Config::from_env().unwrap();
        assert_eq!(cfg.token_hash, Some(expected));
        drop(_g);
        // The new name wins when both are set.
        let _g = testenv::set_env_owned(&full_env(
            &home,
            &[
                ("OMP_REMOTE_TOKEN", Some("sekrit")),
                ("OMP_PULSE_TOKEN", Some("fresh")),
            ],
        ));
        let expected2 = {
            let mut h = Sha256::new();
            h.update(b"fresh");
            let out = h.finalize();
            let mut arr = [0u8; 32];
            arr.copy_from_slice(&out);
            arr
        };
        let cfg = Config::from_env().unwrap();
        assert_eq!(cfg.token_hash, Some(expected2));
    }

    #[test]
    fn explicit_config_path_missing_is_an_error() {
        let tmp = testenv::scratch("explicit");
        let home = tmp.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let kvs = clean_env(&home);
        let _g = testenv::set_env_owned(&kvs);
        let cli = CliOverrides {
            config: Some(tmp.join("nope.toml")),
            ..Default::default()
        };
        assert!(Config::from_layers(&cli).is_err());
    }

    #[test]
    fn terminal_preference_layers_env_over_file_and_rejects_unknown_names() {
        let tmp = testenv::scratch("terminal-pref");
        let home = tmp.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let cfg_file = tmp.join("config.toml");
        std::fs::write(&cfg_file, "terminal = \"tern\"\n").unwrap();
        let cli = CliOverrides {
            config: Some(cfg_file),
            ..Default::default()
        };

        let _g = testenv::set_env_owned(&clean_env(&home));
        assert_eq!(
            Config::from_layers(&cli).unwrap().terminal,
            TerminalPreference::Tern
        );
        drop(_g);

        let _g = testenv::set_env_owned(&full_env(&home, &[("OMP_PULSE_TERMINAL", Some("herdr"))]));
        assert_eq!(
            Config::from_layers(&cli).unwrap().terminal,
            TerminalPreference::Herdr
        );
        drop(_g);

        let _g = testenv::set_env_owned(&full_env(&home, &[("OMP_PULSE_TERMINAL", Some("kitty"))]));
        assert!(Config::from_layers(&cli).is_err());
    }

    #[test]
    fn saved_image_origins_are_exact_https_origins() {
        for (raw, expected) in [
            (
                "https://images.example.ts.net",
                "https://images.example.ts.net",
            ),
            (
                "HTTPS://Images.Example.TS.net/",
                "https://images.example.ts.net",
            ),
            ("https://host:443", "https://host"),
            ("https://host:8443/", "https://host:8443"),
            ("https://[::1]:8443", "https://[::1]:8443"),
            ("  https://127.0.0.1:9  ", "https://127.0.0.1:9"),
        ] {
            assert_eq!(
                normalize_https_origin(raw).as_deref(),
                Ok(expected),
                "{raw}"
            );
        }
        for bad in [
            "",
            "host",
            "http://host",
            "https://",
            "https://host/images",
            "https://host/?q=1",
            "https://user@host",
            "https://host:0",
            "https://host:99999",
            "https://host:",
            "https://host:+80",
            "https://host name",
            "https://[::1]x",
            "https://*.example.com",
            "ftp://host",
        ] {
            assert!(normalize_https_origin(bad).is_err(), "{bad:?} was accepted");
        }
    }

    #[test]
    fn previews_take_their_address_from_the_operator_when_he_has_one() {
        let tmp = testenv::scratch("preview-config");
        let home = tmp.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let file = tmp.join("config.toml");
        let previews = |text: &str, env: &[(&'static str, Option<&str>)]| {
            std::fs::write(&file, text).unwrap();
            let _env = testenv::set_env_owned(&full_env(&home, env));
            let config = Some(file.clone());
            Config::from_layers(&CliOverrides {
                config,
                ..Default::default()
            })
            .map(|config| config.previews)
        };
        let says = |port, origin: Option<&str>| PreviewConfig {
            port,
            origin: origin.map(Into::into),
        };
        assert_eq!(previews("", &[]).unwrap(), says(None, None));
        let in_file = "preview_port = 9000\npreview_origin = \"https://Previews.example/\"\n";
        assert_eq!(
            previews(in_file, &[]).unwrap(),
            says(Some(9000), Some("https://previews.example"))
        );
        let env = [
            ("OMP_PULSE_PREVIEW_PORT", Some("9001")),
            ("OMP_PULSE_PREVIEW_ORIGIN", Some("https://other.example")),
        ];
        assert_eq!(
            previews(in_file, &env).unwrap(),
            says(Some(9001), Some("https://other.example"))
        );
        // The phone has Pulse open over HTTPS there, and loads nothing plain in it.
        for origin in ["http://previews.example", "https://example.com/previews"] {
            let error = previews(&format!("preview_origin = \"{origin}\"\n"), &[]).unwrap_err();
            assert!(error.contains("must be an HTTPS origin"), "{error}");
        }
    }

    #[test]
    fn saved_images_are_off_by_default_and_layer_env_over_file() {
        let tmp = testenv::scratch("saved-image-config");
        let home = tmp.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let cfg_file = tmp.join("config.toml");
        std::fs::write(
            &cfg_file,
            "saved_image_origins = [\"https://a.example\", \"https://A.example:443/\"]\nsaved_image_max_bytes = 1000\nsaved_image_timeout_secs = 0\n",
        )
        .unwrap();
        let cli = CliOverrides {
            config: Some(cfg_file),
            ..Default::default()
        };

        let defaults = {
            let _g = testenv::set_env_owned(&full_env(&home, &[]));
            Config::from_layers(&CliOverrides::default())
                .unwrap()
                .saved_images
        };
        assert_eq!(defaults, SavedImageConfig::default());
        assert!(defaults.origins.is_empty());

        let _g = testenv::set_env_owned(&full_env(&home, &[]));
        let from_file = Config::from_layers(&cli).unwrap().saved_images;
        assert_eq!(from_file.origins, ["https://a.example"]);
        assert_eq!(from_file.max_bytes, 1000);
        // A zero limit means "use the default", never "unlimited".
        assert_eq!(
            from_file.timeout_secs,
            SavedImageConfig::default().timeout_secs
        );
        drop(_g);

        let _g = testenv::set_env_owned(&full_env(
            &home,
            &[
                (
                    "OMP_PULSE_SAVED_IMAGE_ORIGINS",
                    Some("https://b.example, https://c.example:8443"),
                ),
                ("OMP_PULSE_SAVED_IMAGE_MAX_BYTES", Some("2000")),
                ("OMP_PULSE_SAVED_IMAGE_MAX_CONCURRENT", Some("5")),
                ("OMP_PULSE_SAVED_IMAGE_STORE_MAX_BYTES", Some("123456")),
            ],
        ));
        let layered = Config::from_layers(&cli).unwrap().saved_images;
        assert_eq!(
            layered.origins,
            ["https://b.example", "https://c.example:8443"]
        );
        assert_eq!(layered.max_bytes, 2000);
        assert_eq!(layered.max_concurrent, 5);
        assert_eq!(layered.store_max_bytes, 123456);
        drop(_g);

        // A signed URL pasted as an origin is refused without being echoed.
        let _g = testenv::set_env_owned(&full_env(
            &home,
            &[(
                "OMP_PULSE_SAVED_IMAGE_ORIGINS",
                Some("https://user:hunter2@host/a.png?sig=SECRET"),
            )],
        ));
        let error = Config::from_layers(&cli).unwrap_err();
        assert!(error.contains("invalid saved image origin"), "{error}");
        assert!(
            !error.contains("hunter2") && !error.contains("SECRET"),
            "{error}"
        );
        drop(_g);

        // Concurrency past the ceiling is a startup error, not a runtime panic.
        let _g = testenv::set_env_owned(&full_env(
            &home,
            &[(
                "OMP_PULSE_SAVED_IMAGE_MAX_CONCURRENT",
                Some("18446744073709551615"),
            )],
        ));
        assert!(Config::from_layers(&cli).unwrap_err().contains("ceiling"));
        drop(_g);

        // An import cap the store could not serve back is a startup error.
        let _g = testenv::set_env_owned(&full_env(
            &home,
            &[("OMP_PULSE_SAVED_IMAGE_MAX_BYTES", Some("134217729"))],
        ));
        let error = Config::from_layers(&cli).unwrap_err();
        assert!(error.contains("ceiling"), "{error}");
        drop(_g);

        // A bad origin fails loudly instead of silently widening or dropping.
        let _g = testenv::set_env_owned(&full_env(
            &home,
            &[(
                "OMP_PULSE_SAVED_IMAGE_ORIGINS",
                Some("https://b.example/images"),
            )],
        ));
        let error = Config::from_layers(&cli).unwrap_err();
        assert!(error.contains("invalid saved image origin"), "{error}");
    }

    #[test]
    fn unparseable_config_is_an_error() {
        let tmp = testenv::scratch("broken");
        let home = tmp.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let kvs = clean_env(&home);
        let _g = testenv::set_env_owned(&kvs);
        let config = write_config(&tmp, "port = not-a-number\n");
        let cli = CliOverrides {
            config: Some(config),
            ..Default::default()
        };
        assert!(Config::from_layers(&cli).is_err());
    }

    /// `setup --bind` on a computer that already had a config file left the
    /// old address in it, so the next start listened somewhere else than the
    /// link that had just been scanned.
    #[test]
    fn setup_records_its_address_and_keeps_every_other_byte() {
        let recorded = |text: &str| with_address(text, Some("192.168.1.5"), Some(9000)).unwrap();
        assert_eq!(
            recorded(
                "# mine\r\n  host=\"10.0.0.1\"   # the desk\r\nmax_children = 3\r\nport = 7681\r\n\r\n[later]\r\nport = 1\r\n"
            ),
            "# mine\r\n  host=\"192.168.1.5\"   # the desk\r\nmax_children = 3\r\nport = 9000\r\n\r\n[later]\r\nport = 1\r\n"
        );
        // The commented default explains the key, so it stays above the value.
        let fresh = recorded(default_config_toml());
        assert!(fresh.contains("# host = \"127.0.0.1\"\nhost = \"192.168.1.5\"\n"));
        assert!(fresh.contains("# port = 7681\nport = 9000\n"));
        assert_eq!(
            fresh
                .replace("\nhost = \"192.168.1.5\"\n", "\n")
                .replace("\nport = 9000\n", "\n"),
            default_config_toml()
        );
        assert_eq!(
            with_address("# port = 7681\nport = 8000", None, Some(9000)).unwrap(),
            "# port = 7681\nport = 9000"
        );
        assert_eq!(
            with_address("max_children = 3\n[later]\n", None, Some(9000)).unwrap(),
            "port = 9000\nmax_children = 3\n[later]\n"
        );
    }

    #[test]
    fn a_config_file_that_setup_cannot_edit_safely_is_refused() {
        // Valid TOML, but not spelled the way the edit looks for it: a second
        // key would make a file that no longer loads.
        assert!(with_address("\"port\" = 7681\n", None, Some(9000)).is_err());
        // The limit of agents goes the same way, and back to none.
        let text = "port = 1\nmax_children = 3 # few\n[later]\nmax_children = 1\n";
        assert_eq!(
            with_agents(text, Some(9)).unwrap(),
            "port = 1\nmax_children = 9 # few\n[later]\nmax_children = 1\n"
        );
        assert_eq!(
            with_agents(text, None).unwrap(),
            "port = 1\n[later]\nmax_children = 1\n"
        );
        assert!(with_agents("\"max_children\" = 3\n", None).is_err());
    }
}
