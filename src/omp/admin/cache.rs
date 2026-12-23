//! Fingerprinted, single-flight, bounded read cache for omp admin and provider
//! endpoints, backed by atomic disk persistence under `state_dir/admin-cache`.
//!
//! Every entry is validated against a cheap `stat()` fingerprint of the exact
//! files omp reads plus a monotonic per-kind write generation (so rapid writes
//! within a coarse 1-second filesystem mtime tick never serve stale data).
//! Cached payloads are stored as pre-serialized JSON bytes with a strong ETag,
//! turning repeat reads into sub-millisecond `Arc` clones or `304 Not Modified`.

use crate::omp::admin::{AdminError, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, hash_map::DefaultHasher},
    future::Future,
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

/// Bounded L1 RAM capacity: enough for global scope plus dozens of active
/// projects without allowing unbounded growth on long-lived daemons.
const MAX_ENTRIES: usize = 64;
const MAX_INFLIGHT: usize = 128;
// 2: entries carry the files a payload was built from (`watched`). Version 1
// skills entries never noticed `~/.codex/skills` or an edited SKILL.md, so
// they are discarded rather than trusted.
// 3: config entries carry the full categorized omp settings catalog with `tab`
// and `group` schema metadata rather than the initial 36-key subset.
const CACHE_SCHEMA_VERSION: u32 = 3;
/// Upper bound on per-entry watched paths: every stat runs on each lookup.
const MAX_WATCHED: usize = 512;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum ResourceKind {
    Config,
    Agents,
    Skills,
    Plugins,
    Providers,
    Models,
}

impl ResourceKind {
    const fn tag(self) -> &'static str {
        match self {
            Self::Config => "config",
            Self::Agents => "agents",
            Self::Skills => "skills",
            Self::Plugins => "plugins",
            Self::Providers => "providers",
            Self::Models => "models",
        }
    }

    pub(crate) const fn ws_scope(self) -> &'static str {
        match self {
            Self::Config => "omp:config",
            Self::Agents => "omp:agents",
            Self::Skills => "omp:skills",
            Self::Plugins => "omp:plugins",
            Self::Providers => "providers",
            Self::Models => "models",
        }
    }

    const fn index(self) -> usize {
        match self {
            Self::Config => 0,
            Self::Agents => 1,
            Self::Skills => 2,
            Self::Plugins => 3,
            Self::Providers => 4,
            Self::Models => 5,
        }
    }
}

static WRITE_GENERATIONS: [AtomicU64; 6] = [
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
];

/// Monotonic per-kind write counter. Bumped on every mutation made through
/// Pulse so filesystems with 1-second mtime resolution never mask a fresh write.
pub(crate) fn write_generation(kind: ResourceKind) -> u64 {
    WRITE_GENERATIONS[kind.index()].load(Ordering::Acquire)
}

static PROCESS_NONCE: LazyLock<u64> = LazyLock::new(rand::random);

/// Invalidate cached entries for `kind` in memory and advance its write
/// generation so any concurrent in-flight read or coarse-mtime disk cache
/// predating this write cannot serve or repopulate stale data.
pub(crate) fn invalidate(kind: ResourceKind) {
    WRITE_GENERATIONS[kind.index()].fetch_add(1, Ordering::AcqRel);
    let prefix = format!("{}\u{0}", kind.tag());
    let mut cache = lock_entries();
    cache.entries.retain(|k, _| !k.starts_with(&prefix));
}

#[derive(Clone, Debug)]
pub(crate) struct CachedPayload {
    pub(crate) bytes: Arc<[u8]>,
    pub(crate) etag: Arc<str>,
}

struct Entry {
    fingerprint: u64,
    generation: u64,
    payload: CachedPayload,
    /// Files the payload was built from that the static `fingerprint` cannot
    /// know in advance (each skill's own file and its root), reported by the
    /// loader. Re-stat'd on every lookup.
    watched: Arc<[PathBuf]>,
    watched_fp: u64,
    last_used: u64,
}

#[derive(Default)]
struct CacheState {
    clock: u64,
    entries: HashMap<String, Entry>,
}

static CACHE: LazyLock<Mutex<CacheState>> = LazyLock::new(|| Mutex::new(CacheState::default()));
static INFLIGHT: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn lock_entries() -> std::sync::MutexGuard<'static, CacheState> {
    CACHE.lock().unwrap_or_else(|p| p.into_inner())
}

fn inflight_lock(key: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut map = INFLIGHT.lock().unwrap_or_else(|p| p.into_inner());
    if map.len() >= MAX_INFLIGHT {
        // Reclaim locks no request is currently holding.
        map.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    Arc::clone(
        map.entry(key.to_owned())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

pub(crate) fn cache_key(
    kind: ResourceKind,
    omp_bin: &Path,
    home: &Path,
    cwd: Option<&Path>,
) -> String {
    let cwd_part = cwd.map(|p| p.to_string_lossy()).unwrap_or_default();
    format!(
        "{}\u{0}{}\u{0}{}\u{0}{}",
        kind.tag(),
        omp_bin.to_string_lossy(),
        home.to_string_lossy(),
        cwd_part,
    )
}

fn compute_etag(bytes: &[u8]) -> Arc<str> {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(34);
    hex.push('"');
    for b in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(hex, "{b:02x}");
    }
    hex.push('"');
    Arc::from(hex)
}

fn hash_stat(path: &Path, hasher: &mut DefaultHasher) {
    path.hash(hasher);
    if let Ok(meta) = std::fs::metadata(path) {
        meta.len().hash(hasher);
        meta.modified().ok().hash(hasher);
    }
}

fn watched_fingerprint(paths: &[PathBuf]) -> u64 {
    let mut hasher = DefaultHasher::new();
    for path in paths {
        hash_stat(path, &mut hasher);
    }
    hasher.finish()
}

/// True when a watched file changed at or after `since` (less a coarse mtime
/// tick): the load may have read it mid-edit, so its result is not cached.
fn watched_changed_since(paths: &[PathBuf], since: std::time::SystemTime) -> bool {
    let since = since
        .checked_sub(std::time::Duration::from_secs(2))
        .unwrap_or(since);
    paths.iter().any(|path| {
        std::fs::metadata(path)
            .and_then(|meta| meta.modified())
            .is_ok_and(|modified| modified >= since)
    })
}

fn hash_dir_entries(dir: &Path, hasher: &mut DefaultHasher, max_entries: usize) {
    hash_stat(dir, hasher);
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut names: Vec<(PathBuf, u64, Option<std::time::SystemTime>)> = Vec::new();
    for entry in entries.flatten().take(max_entries) {
        let path = entry.path();
        if let Ok(meta) = entry.metadata() {
            names.push((path, meta.len(), meta.modified().ok()));
        }
    }
    names.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    names.hash(hasher);
}

fn hash_config_files(root: &Path, hasher: &mut DefaultHasher) {
    for name in ["settings.json", "config.yml", "config.yaml", "models.json"] {
        hash_stat(&root.join(name), hasher);
    }
}

fn hash_plugin_manifests(root: &Path, hasher: &mut DefaultHasher) {
    for name in [
        "package.json",
        "omp-plugins.lock.json",
        "bun.lock",
        "installed_plugins.json",
    ] {
        hash_stat(&root.join(name), hasher);
    }
}

/// Which credentials omp holds. The same database records the usage of every
/// request any omp on this machine makes, so its size and time changed within
/// seconds of each other and every cache they validated missed: opening a
/// model picker booted a ~280 MiB omp to list the same models again.
pub(crate) fn hash_auth_db(db: Option<&Path>, hasher: &mut DefaultHasher) {
    let Some(db) = db else { return };
    db.hash(hasher);
    if let Some(credentials) = crate::sessions::model_usage::credential_fingerprint(db) {
        credentials.hash(hasher);
        return;
    }
    // Not a layout this build can read: notice every write instead.
    hash_stat(db, hasher);
    let wal = db.with_extension("db-wal");
    // Opening a reader can create an empty WAL without a write.
    if std::fs::metadata(&wal).is_ok_and(|meta| meta.len() != 0) {
        hash_stat(&wal, hasher);
    }
}

/// [`hash_auth_db`] alone, for a watcher deciding whether a write was a login.
pub(crate) fn auth_fingerprint(home: &Path) -> u64 {
    let mut hasher = DefaultHasher::new();
    hash_auth_db(crate::paths::omp_agent_db(home).as_deref(), &mut hasher);
    hasher.finish()
}

/// Compute a cheap fingerprint of every file omp reads for `kind`: metadata,
/// plus the credential rows for the kinds a login changes. Runs synchronously
/// in well under a millisecond with zero subprocesses.
pub(crate) fn fingerprint(
    kind: ResourceKind,
    omp_bin: &Path,
    home: &Path,
    cwd: Option<&Path>,
) -> u64 {
    let mut hasher = DefaultHasher::new();
    CACHE_SCHEMA_VERSION.hash(&mut hasher);
    kind.hash(&mut hasher);
    hash_stat(omp_bin, &mut hasher);

    let agent_dir = crate::paths::omp_agent_dir(home).ok();
    let agent_plugins = agent_dir
        .as_deref()
        .and_then(Path::parent)
        .map(|root| root.join("plugins"));
    let data_plugins = {
        let fallback = home
            .join(".local")
            .join("share")
            .join("omp")
            .join("plugins");
        fallback.is_dir().then_some(fallback)
    };

    if let Some(agent) = agent_dir.as_deref() {
        match kind {
            ResourceKind::Config => {
                hash_config_files(agent, &mut hasher);
            }
            ResourceKind::Agents => {
                hash_config_files(agent, &mut hasher);
                hash_dir_entries(&agent.join("agents"), &mut hasher, 256);
                if let Some(p) = agent_plugins.as_deref() {
                    hash_plugin_manifests(p, &mut hasher);
                }
                if let Some(p) = data_plugins.as_deref()
                    && Some(p) != agent_plugins.as_deref()
                {
                    hash_plugin_manifests(p, &mut hasher);
                }
            }
            ResourceKind::Skills => {
                hash_config_files(agent, &mut hasher);
                hash_dir_entries(&agent.join("skills"), &mut hasher, 256);
                if let Some(p) = agent_plugins.as_deref() {
                    hash_plugin_manifests(p, &mut hasher);
                }
                if let Some(p) = data_plugins.as_deref()
                    && Some(p) != agent_plugins.as_deref()
                {
                    hash_plugin_manifests(p, &mut hasher);
                }
            }
            ResourceKind::Plugins => {
                hash_config_files(agent, &mut hasher);
                if let Some(p) = agent_plugins.as_deref() {
                    hash_plugin_manifests(p, &mut hasher);
                }
                if let Some(p) = data_plugins.as_deref()
                    && Some(p) != agent_plugins.as_deref()
                {
                    hash_plugin_manifests(p, &mut hasher);
                }
            }
            ResourceKind::Providers => {
                hash_config_files(agent, &mut hasher);
                hash_auth_db(crate::paths::omp_agent_db(home).as_deref(), &mut hasher);
            }
            ResourceKind::Models => {
                hash_config_files(agent, &mut hasher);
                hash_auth_db(crate::paths::omp_agent_db(home).as_deref(), &mut hasher);
            }
        }
    } else if matches!(kind, ResourceKind::Providers | ResourceKind::Models) {
        hash_auth_db(crate::paths::omp_agent_db(home).as_deref(), &mut hasher);
    }

    if let Some(cwd) = cwd {
        for ancestor in cwd.ancestors().take(16) {
            let local = ancestor.join(".omp");
            if local.is_dir() {
                match kind {
                    ResourceKind::Config | ResourceKind::Models => {
                        hash_config_files(&local, &mut hasher);
                    }
                    ResourceKind::Agents => {
                        hash_config_files(&local, &mut hasher);
                        hash_dir_entries(&local.join("agents"), &mut hasher, 128);
                        hash_stat(&local.join("plugin-overrides.json"), &mut hasher);
                        hash_plugin_manifests(&local.join("plugins"), &mut hasher);
                    }
                    ResourceKind::Skills => {
                        hash_config_files(&local, &mut hasher);
                        hash_dir_entries(&local.join("skills"), &mut hasher, 128);
                    }
                    ResourceKind::Plugins => {
                        hash_config_files(&local, &mut hasher);
                        hash_stat(&local.join("plugin-overrides.json"), &mut hasher);
                        hash_plugin_manifests(&local.join("plugins"), &mut hasher);
                    }
                    ResourceKind::Providers => {}
                }
            }
            if ancestor.join(".git").exists() {
                break;
            }
        }
    }

    hasher.finish()
}

fn disk_path(state_dir: &Path, key: &str) -> PathBuf {
    let digest = Sha256::digest(key.as_bytes());
    let mut name = String::with_capacity(37);
    for b in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(name, "{b:02x}");
    }
    name.push_str(".json");
    state_dir.join("admin-cache").join(name)
}

#[derive(Serialize, Deserialize)]
struct DiskEntry {
    version: u32,
    key: String,
    fingerprint: u64,
    #[serde(default)]
    process_nonce: u64,
    #[serde(default)]
    write_gen: u64,
    #[serde(default)]
    watched: Vec<PathBuf>,
    #[serde(default)]
    watched_fp: u64,
    body: String,
}

struct Hit {
    payload: CachedPayload,
    watched: Arc<[PathBuf]>,
    watched_fp: u64,
}

fn read_disk(state_dir: &Path, key: &str, expected_fp: u64, expected_gen: u64) -> Option<Hit> {
    let raw = std::fs::read(disk_path(state_dir, key)).ok()?;
    let stored: DiskEntry = serde_json::from_slice(&raw).ok()?;
    if stored.version != CACHE_SCHEMA_VERSION
        || stored.key != key
        || stored.fingerprint != expected_fp
    {
        return None;
    }
    // Once a write occurs in this process (expected_gen > 0), refuse any disk
    // entry that was not written at this exact (process_nonce, write_gen) so
    // filesystems with 1-second mtime resolution cannot resurrect pre-write data.
    if expected_gen > 0
        && (stored.process_nonce != *PROCESS_NONCE || stored.write_gen != expected_gen)
    {
        return None;
    }
    if !stored.watched.is_empty() && watched_fingerprint(&stored.watched) != stored.watched_fp {
        return None;
    }
    let bytes: Arc<[u8]> = Arc::from(stored.body.into_bytes());
    let etag = compute_etag(&bytes);
    Some(Hit {
        payload: CachedPayload { bytes, etag },
        watched: Arc::from(stored.watched),
        watched_fp: stored.watched_fp,
    })
}

fn write_disk(
    state_dir: &Path,
    key: &str,
    fp: u64,
    write_gen: u64,
    watched: &[PathBuf],
    watched_fp: u64,
    bytes: &[u8],
) {
    let Ok(body) = std::str::from_utf8(bytes) else {
        return;
    };
    let path = disk_path(state_dir, key);
    let Some(parent) = path.parent() else {
        return;
    };
    let tmp = path.with_extension(format!("json.tmp.{}", rand::random::<u32>()));
    let entry = DiskEntry {
        version: CACHE_SCHEMA_VERSION,
        key: key.to_owned(),
        fingerprint: fp,
        process_nonce: *PROCESS_NONCE,
        write_gen,
        watched: watched.to_vec(),
        watched_fp,
        body: body.to_owned(),
    };
    let ok = std::fs::create_dir_all(parent)
        .and_then(|()| serde_json::to_vec(&entry).map_err(std::io::Error::other))
        .and_then(|buf| std::fs::write(&tmp, buf))
        .and_then(|()| std::fs::rename(&tmp, &path));
    if ok.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

fn lookup_ram(key: &str, fp: u64, generation: u64) -> Option<CachedPayload> {
    let (payload, watched, watched_fp) = {
        let mut cache = lock_entries();
        cache.clock = cache.clock.wrapping_add(1);
        let tick = cache.clock;
        let entry = cache.entries.get_mut(key)?;
        if entry.fingerprint != fp || entry.generation != generation {
            return None;
        }
        entry.last_used = tick;
        (
            entry.payload.clone(),
            Arc::clone(&entry.watched),
            entry.watched_fp,
        )
    };
    // Stat outside the lock: other keys need not wait on this entry's files.
    if !watched.is_empty() && watched_fingerprint(&watched) != watched_fp {
        return None;
    }
    Some(payload)
}

fn store_ram(key: String, fp: u64, generation: u64, hit: Hit) {
    let Hit {
        payload,
        watched,
        watched_fp,
    } = hit;
    let mut cache = lock_entries();
    cache.clock = cache.clock.wrapping_add(1);
    let tick = cache.clock;
    cache.entries.insert(
        key,
        Entry {
            fingerprint: fp,
            generation,
            payload,
            watched,
            watched_fp,
            last_used: tick,
        },
    );
    while cache.entries.len() > MAX_ENTRIES {
        let Some(oldest) = cache
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.last_used)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        cache.entries.remove(&oldest);
    }
}

/// Fast non-spawning lookup: checks L1 RAM and L2 disk against the current
/// filesystem fingerprint. Never spawns `omp`.
pub(crate) fn peek(
    state_dir: &Path,
    kind: ResourceKind,
    omp_bin: &Path,
    home: &Path,
    cwd: Option<&Path>,
) -> Option<CachedPayload> {
    let key = cache_key(kind, omp_bin, home, cwd);
    let generation = write_generation(kind);
    let fp = fingerprint(kind, omp_bin, home, cwd);
    if let Some(hit) = lookup_ram(&key, fp, generation) {
        return Some(hit);
    }
    if let Some(hit) = read_disk(state_dir, &key, fp, generation) {
        let payload = hit.payload.clone();
        store_ram(key, fp, generation, hit);
        return Some(payload);
    }
    None
}

/// Return a fresh cached payload or execute `compute` once under a per-key
/// single-flight lock and cache its serialized JSON bytes + ETag.
pub(crate) async fn get_or_load<F, Fut>(
    state_dir: &Path,
    kind: ResourceKind,
    omp_bin: &Path,
    home: &Path,
    cwd: Option<&Path>,
    compute: F,
) -> Result<CachedPayload>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<Vec<u8>>>,
{
    get_or_load_watched(state_dir, kind, omp_bin, home, cwd, || async {
        Ok((compute().await?, Vec::new()))
    })
    .await
}

/// As [`get_or_load`], for loaders that learn which files they read: the
/// returned paths are stat'd on every later lookup, so a payload built from a
/// location the static fingerprint does not know (a skill root omp found, a
/// skill's own file) still goes stale when that file changes.
pub(crate) async fn get_or_load_watched<F, Fut>(
    state_dir: &Path,
    kind: ResourceKind,
    omp_bin: &Path,
    home: &Path,
    cwd: Option<&Path>,
    compute: F,
) -> Result<CachedPayload>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<(Vec<u8>, Vec<PathBuf>)>>,
{
    let key = cache_key(kind, omp_bin, home, cwd);
    let gen_before = write_generation(kind);
    let fp = fingerprint(kind, omp_bin, home, cwd);
    if let Some(hit) = lookup_ram(&key, fp, gen_before) {
        return Ok(hit);
    }
    if let Some(hit) = read_disk(state_dir, &key, fp, gen_before) {
        let payload = hit.payload.clone();
        store_ram(key, fp, gen_before, hit);
        return Ok(payload);
    }

    let gate = inflight_lock(&key);
    let _guard = gate.lock().await;

    // Re-check after acquiring the single-flight lock: another caller may have
    // populated the cache while we waited.
    let generation = write_generation(kind);
    let fp = fingerprint(kind, omp_bin, home, cwd);
    if let Some(hit) = lookup_ram(&key, fp, generation) {
        return Ok(hit);
    }
    if let Some(hit) = read_disk(state_dir, &key, fp, generation) {
        let payload = hit.payload.clone();
        store_ram(key, fp, generation, hit);
        return Ok(payload);
    }

    let started = std::time::SystemTime::now();
    let (raw, mut watched) = compute().await?;
    watched.sort_unstable();
    watched.dedup();
    watched.truncate(MAX_WATCHED);
    let bytes: Arc<[u8]> = Arc::from(raw);
    let etag = compute_etag(&bytes);
    let payload = CachedPayload { bytes, etag };

    // Only populate the cache if no write invalidated this kind while the CLI
    // process was running.
    if write_generation(kind) == generation
        && fingerprint(kind, omp_bin, home, cwd) == fp
        && !watched_changed_since(&watched, started)
    {
        let watched_fp = watched_fingerprint(&watched);
        let watched: Arc<[PathBuf]> = Arc::from(watched);
        store_ram(
            key.clone(),
            fp,
            generation,
            Hit {
                payload: payload.clone(),
                watched: Arc::clone(&watched),
                watched_fp,
            },
        );
        let state_dir = state_dir.to_path_buf();
        let disk_bytes = Arc::clone(&payload.bytes);
        let _ = crate::task::spawn_blocking(move || {
            write_disk(
                &state_dir,
                &key,
                fp,
                generation,
                &watched,
                watched_fp,
                &disk_bytes,
            );
        })
        .await;
    }
    Ok(payload)
}

/// Convert a serde serialization error into an AdminError.
pub(crate) fn encode_json<T: Serialize>(value: &T, label: &str) -> Result<Vec<u8>> {
    serde_json::to_vec(value).map_err(|_| AdminError::response(label))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::omp::admin::runner::Scratch;
    use std::sync::atomic::AtomicUsize;

    async fn temp_env() -> (Scratch, PathBuf, PathBuf, PathBuf) {
        let dir = Scratch::new().await.expect("scratch");
        let root = std::fs::canonicalize(dir.path()).expect("canonical");
        let state = root.join("state");
        let home = root.join("home");
        let bin = root.join("omp");
        std::fs::create_dir_all(home.join(".omp").join("agent")).expect("agent dir");
        std::fs::write(&bin, b"fake-omp-v1").expect("bin");
        (dir, state, home, bin)
    }

    #[tokio::test]
    async fn cache_hits_invalidate_on_file_change_and_write_generation() {
        let (_dir, state, home, bin) = temp_env().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let load = || {
            let calls = Arc::clone(&calls);
            async move {
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok(format!(r#"{{"ok":true,"n":{n}}}"#).into_bytes())
            }
        };

        let first = get_or_load(&state, ResourceKind::Config, &bin, &home, None, load)
            .await
            .expect("first");
        let second = get_or_load(&state, ResourceKind::Config, &bin, &home, None, load)
            .await
            .expect("second");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(first.etag, second.etag);
        assert_eq!(first.bytes.as_ref(), second.bytes.as_ref());

        // Mutating a config file immediately invalidates via fingerprint.
        std::fs::write(
            home.join(".omp").join("agent").join("settings.json"),
            b"{\"defaultThinkingLevel\":\"high\"}",
        )
        .expect("settings");
        let third = get_or_load(&state, ResourceKind::Config, &bin, &home, None, load)
            .await
            .expect("third");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_ne!(first.etag, third.etag);

        // Explicit write invalidation busts cache even without file mtime change.
        invalidate(ResourceKind::Config);
        let fourth = get_or_load(&state, ResourceKind::Config, &bin, &home, None, load)
            .await
            .expect("fourth");
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_ne!(third.etag, fourth.etag);
    }

    #[tokio::test]
    async fn single_flight_coalesces_concurrent_misses() {
        let (_dir, state, home, bin) = temp_env().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Notify::new());

        let run = |i: usize| {
            let state = state.clone();
            let home = home.clone();
            let bin = bin.clone();
            let calls = Arc::clone(&calls);
            let barrier = Arc::clone(&barrier);
            async move {
                get_or_load(&state, ResourceKind::Plugins, &bin, &home, None, || async {
                    calls.fetch_add(1, Ordering::SeqCst);
                    if i == 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                        barrier.notify_waiters();
                    }
                    Ok(br#"{"ok":true,"plugins":[]}"#.to_vec())
                })
                .await
                .expect("loaded")
            }
        };

        let (a, b, c) = tokio::join!(run(0), run(1), run(2));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(a.etag, b.etag);
        assert_eq!(b.etag, c.etag);
    }

    #[tokio::test]
    async fn disk_persistence_warms_peek_after_ram_eviction() {
        let (_dir, state, home, bin) = temp_env().await;
        let payload = get_or_load(&state, ResourceKind::Skills, &bin, &home, None, || async {
            Ok(br#"{"ok":true,"skills":[{"name":"demo"}]}"#.to_vec())
        })
        .await
        .expect("load");

        // Wipe RAM entries to simulate a daemon restart.
        lock_entries().entries.clear();

        let peeked = peek(&state, ResourceKind::Skills, &bin, &home, None).expect("disk hit");
        assert_eq!(peeked.etag, payload.etag);
        assert_eq!(peeked.bytes.as_ref(), payload.bytes.as_ref());
    }
    fn age(path: &Path) {
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        std::fs::File::options()
            .write(true)
            .open(path)
            .and_then(|file| file.set_modified(old))
            .expect("age fixture");
    }

    // A skill in a root the static fingerprint cannot know (the bug: 17 of 26
    // skills lived in ~/.codex/skills and edits never showed) goes stale when
    // the file omp reported changes, in RAM and on disk.
    #[tokio::test]
    async fn watched_files_invalidate_ram_and_disk_entries() {
        let (_dir, state, home, bin) = temp_env().await;
        let file = home
            .join(".codex")
            .join("skills")
            .join("demo")
            .join("SKILL.md");
        std::fs::create_dir_all(file.parent().expect("skill dir")).expect("skill dir");
        std::fs::write(&file, b"---\nname: demo\n---\n").expect("skill");
        age(&file);
        let calls = Arc::new(AtomicUsize::new(0));
        let load = || {
            let calls = Arc::clone(&calls);
            // Only the file: ageing a directory's mtime is not portable.
            let watched = vec![file.clone()];
            async move {
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok((format!(r#"{{"ok":true,"n":{n}}}"#).into_bytes(), watched))
            }
        };
        let kind = ResourceKind::Skills;
        get_or_load_watched(&state, kind, &bin, &home, None, load)
            .await
            .expect("first");
        get_or_load_watched(&state, kind, &bin, &home, None, load)
            .await
            .expect("cached");
        assert_eq!(calls.load(Ordering::SeqCst), 1, "unchanged files hit");

        std::fs::write(&file, b"---\nname: demo\ndescription: edited\n---\n").expect("edit");
        assert!(
            peek(&state, kind, &bin, &home, None).is_none(),
            "edit is a miss"
        );
        lock_entries().entries.clear();
        assert!(
            peek(&state, kind, &bin, &home, None).is_none(),
            "the disk entry checks watched files too"
        );
        // Edited just now: the reload is served but not cached, since omp may
        // have read the file mid-write.
        get_or_load_watched(&state, kind, &bin, &home, None, load)
            .await
            .expect("reload");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(peek(&state, kind, &bin, &home, None).is_none());
        age(&file);
        get_or_load_watched(&state, kind, &bin, &home, None, load)
            .await
            .expect("settled");
        assert!(peek(&state, kind, &bin, &home, None).is_some());
    }
}
