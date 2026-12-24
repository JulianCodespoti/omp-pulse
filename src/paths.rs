//! Platform-aware paths. Resolves every filesystem location
//! the daemon touches ONCE at startup: our own state follows the platform
//! convention (`directories`), while sessions follow omp's profile, agent
//! directory and XDG data layout — see [`omp_sessions_root`].

use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

use directories::BaseDirs;

/// Every filesystem location the daemon uses, resolved once at startup.
#[derive(Debug, Clone)]
pub struct Paths {
    /// `<config_dir>/omp-pulse/config.toml`. `config_dir` is Linux
    /// `$XDG_CONFIG_HOME` else `~/.config`, macOS `~/Library/Application
    /// Support`, Windows `%APPDATA%`.
    pub config_file: PathBuf,
    /// Our own state: token, VAPID keys, push store, desktop link endpoint,
    /// logs. Linux `$XDG_STATE_HOME/omp-pulse` else
    /// `~/.local/state/omp-pulse`; macOS `~/Library/Application
    /// Support/omp-pulse`; Windows `%APPDATA%\omp-pulse`.
    /// `OMP_PULSE_STATE_DIR` (legacy `OMP_REMOTE_STATE_DIR`) overrides it so
    /// an isolated instance (tests) can never touch the real one.
    pub state_dir: PathBuf,
    /// `<state_dir>/token` — the desktop-only owner credential.
    /// It is never sent to or embedded in phone pairing URLs.
    pub token_file: PathBuf,
    /// `<state_dir>/vapid.json` — web-push signing keys.
    pub vapid_file: PathBuf,
    /// `<state_dir>/push.json` — device-wide Web Push subscription store.
    pub push_file: PathBuf,
    /// `<state_dir>/logs` — daemon service logs.
    pub log_dir: PathBuf,
    /// Written by a running daemon so `doctor` and `pair` can find it whatever
    /// flags it was launched with.
    pub runtime_file: PathBuf,
    /// Plugins folder: `OMP_PULSE_PLUGINS_DIR` when set and non-empty, else
    /// `<config_dir>/omp-pulse/plugins` (a sibling of `config.toml`). It is
    /// NOT created by [`Paths::ensure_dirs`]: `plugin link` makes it on demand,
    /// so a machine that never uses plugins never gains an empty folder.
    pub plugins_dir: PathBuf,
    /// `<state_dir>/plugins.json` — per-plugin on/off decisions and approved hashes.
    pub plugins_state_file: PathBuf,
    /// The daemon's default sessions root. An implicit omp layout doesn't
    /// displace a different folder where earlier Pulse releases kept chats.
    pub sessions_root: PathBuf,
    /// omp's own sessions root, or the error resolving its layout. An
    /// explicit Pulse sessions root can still be used when this is invalid.
    pub omp_sessions_root: Result<PathBuf, String>,
    /// The user's home directory.
    pub home: PathBuf,
}

impl Paths {
    /// Resolve every path from the environment and platform conventions.
    /// Reads the environment AT CALL TIME (HOME/USERPROFILE, XDG_*,
    /// OMP_PULSE_STATE_DIR / legacy OMP_REMOTE_STATE_DIR), so a test or
    /// sandbox can point a temp HOME + XDG_* at a scratch tree and exercise
    /// exactly the same code path a fresh machine takes.
    ///
    /// Also performs the one-time legacy-state migration: the old daemon kept
    /// its state in `~/.omp`; if those files exist and the new location does
    /// not, they are COPIED across (one log line each, copy never clobbers),
    /// so an existing token keeps working — the author's live daemon and
    /// phone depend on that token continuing to work.
    pub fn resolve() -> Result<Paths, String> {
        Self::resolve_in(None)
    }

    /// [`resolve`](Self::resolve) with our own state in `state_dir`, as
    /// `serve --state-dir` asks for.
    pub fn resolve_in(state_dir: Option<&Path>) -> Result<Paths, String> {
        let home = home_dir().ok_or_else(|| {
            "cannot determine home directory (set HOME or USERPROFILE)".to_string()
        })?;
        let own = OwnDirs::of(&|name| std::env::var_os(name))
            .ok_or_else(|| "cannot determine base directories".to_string())?;
        let state_dir = match state_dir {
            Some(dir) => std::path::absolute(dir)
                .map_err(|e| format!("cannot use --state-dir {}: {e}", dir.display()))?,
            None => own.state,
        };
        let layout = omp_layout(&home);
        let explicit_store = layout.as_ref().is_ok_and(|layout| layout.explicit_store);
        let omp_sessions_root = layout.map(|layout| layout.data_dir().join("sessions"));
        let paths = Paths {
            config_file: own.config.join("config.toml"),
            token_file: state_dir.join("token"),
            vapid_file: state_dir.join("vapid.json"),
            push_file: state_dir.join("push.json"),
            log_dir: state_dir.join("logs"),
            runtime_file: state_dir.join("daemon.json"),
            plugins_dir: env_nonempty("OMP_PULSE_PLUGINS_DIR")
                .unwrap_or_else(|| own.config.join("plugins")),
            plugins_state_file: state_dir.join("plugins.json"),
            sessions_root: default_sessions_root(&home, &omp_sessions_root, explicit_store),
            omp_sessions_root,
            state_dir,
            home,
        };
        migrate_legacy_state(&paths);
        Ok(paths)
    }

    /// Create every directory the daemon owns. Deliberately NOT omp's
    /// sessions root: omp creates that itself, and an empty dir we made here
    /// could shadow the real one.
    pub fn ensure_dirs(&self) -> Result<(), String> {
        let mut dirs = vec![self.state_dir.clone(), self.log_dir.clone()];
        if let Some(parent) = self.config_file.parent() {
            dirs.push(parent.to_path_buf());
        }
        for dir in dirs {
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
        }
        Ok(())
    }

    /// The native store if it differs from the one this daemon reads.
    pub fn omp_sessions_other_than(&self, root: &Path) -> Option<&Path> {
        let native = self.omp_sessions_root.as_deref().ok()?;
        (!same_dir(native, root)).then_some(native)
    }
}

/// omp's data directory contains `sessions`. On Linux and macOS omp adopts
/// `$XDG_DATA_HOME/omp` (or its profile subdirectory) only if it already
/// exists and the agent directory was not overridden. A default install
/// therefore uses `~/.omp/agent/sessions`.
pub fn omp_sessions_root(home: &Path) -> Result<PathBuf, String> {
    omp_layout(home).map(|layout| layout.data_dir().join("sessions"))
}

fn default_sessions_root(
    home: &Path,
    omp_root: &Result<PathBuf, String>,
    explicit_store: bool,
) -> PathBuf {
    let legacy = xdg_data_home(home).join("omp").join("sessions");
    match omp_root {
        Ok(omp) if explicit_store || same_dir(omp, &legacy) || !holds_sessions(&legacy) => {
            omp.clone()
        }
        _ => legacy,
    }
}

/// Even a stranded root-level JSONL file counts. If the old folder cannot
/// be proven empty, leave it alone rather than hiding those conversations.
fn holds_sessions(root: &Path) -> bool {
    let is_jsonl = |entry: &std::fs::DirEntry| {
        Path::new(&entry.file_name())
            .extension()
            .is_some_and(|ext| ext == "jsonl")
    };
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) => {
            return !matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            );
        }
    };
    for entry in entries {
        let Ok(entry) = entry else { return true };
        let path = entry.path();
        if path.is_dir() {
            let Ok(mut project) = std::fs::read_dir(path) else {
                return true;
            };
            if project.any(|file| file.as_ref().map_or(true, is_jsonl)) {
                return true;
            }
        } else if is_jsonl(&entry) {
            return true;
        }
    }
    false
}

pub(crate) fn same_dir(a: &Path, b: &Path) -> bool {
    a == b || std::fs::canonicalize(a).is_ok_and(|a| std::fs::canonicalize(b).is_ok_and(|b| a == b))
}

/// `Path::canonicalize` without Windows' extended-length `\\?\` prefix.
///
/// Session paths are identity keys: the desktop link registry, the child
/// manager, command receipts, the watcher and the session listing all compare
/// them as strings. The listing builds its paths by reading directories and
/// omp names the file it has open, so neither carries the prefix, but Windows
/// `canonicalize` always adds it (`\\?\C:\Users\...`). Keying a phone's request
/// by the prefixed form hid the desktop owner from `write_path`: the daemon
/// started its own omp for a chat the desktop had open, omp forked the
/// conversation into a new file, and the phone's message landed in that fork.
/// Only plain drive paths are rewritten; a `\\?\UNC\...` path is returned as is.
pub fn canonicalize_plain(path: &Path) -> std::io::Result<PathBuf> {
    path.canonicalize().map(strip_verbatim_prefix)
}

fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let Some(text) = path.to_str() else {
        return path;
    };
    match text.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => path,
    }
}

/// omp's agent directory, resolved exactly as omp's `getAgentDir()` does: a
/// named profile (`OMP_PROFILE`/`PI_PROFILE`) puts it under
/// `<config root>/profiles/<name>/agent` and ignores `PI_CODING_AGENT_DIR`;
/// otherwise `PI_CODING_AGENT_DIR` wins, else `<config root>/agent`. The
/// config root joins `PI_CONFIG_DIR` (default `.omp`) to home.
pub fn omp_agent_dir(home: &Path) -> Result<PathBuf, String> {
    omp_layout(home).map(|layout| layout.agent_dir)
}

/// omp login and RPC sessions use the same credential database in omp's
/// data directory, not necessarily beside Pulse's configured sessions root.
pub(crate) fn omp_agent_db(home: &Path) -> Option<PathBuf> {
    Some(omp_layout(home).ok()?.data_dir().join("agent.db"))
}

/// omp 19.1's `archive.search` index lives in its data directory, which can
/// differ from both the configured sessions root and the config directory.
pub(crate) fn omp_transcript_db(home: &Path) -> Option<PathBuf> {
    Some(omp_layout(home).ok()?.data_dir().join("transcripts.db"))
}

/// Directories that may hold omp's content-addressed image blobs
/// (`blob:sha256:<hex>` in a session), newest layout first.
///
/// omp writes blobs to its DATA dir: `$XDG_DATA_HOME/omp` (per profile) when
/// that directory already exists and the agent dir is not overridden,
/// otherwise the agent dir itself — on a default install `~/.omp/agent/blobs`.
/// `/api/blob` used to read only `~/.local/share/omp/blobs`, where older omp
/// releases wrote; after omp moved them every image read in a chat 404'd and
/// the phone showed "Image could not be loaded" for files that existed. That
/// old directory stays as the second candidate so earlier sessions still load.
pub fn omp_blob_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::with_capacity(2);
    if let Ok(layout) = omp_layout(home) {
        dirs.push(layout.data_dir().join("blobs"));
    }
    let legacy = xdg_data_home(home).join("omp").join("blobs");
    if !dirs.contains(&legacy) {
        dirs.push(legacy);
    }
    dirs
}

// omp's DirResolver only checks XDG data storage on Linux and macOS.
const XDG_PLATFORM: bool = cfg!(any(target_os = "linux", target_os = "macos"));

struct OmpLayout {
    agent_dir: PathBuf,
    profile: Option<String>,
    /// `PI_CODING_AGENT_DIR` moved the agent dir away from its default; omp
    /// then keeps data beside it instead of under `XDG_DATA_HOME`.
    overridden: bool,
    explicit_store: bool,
}

impl OmpLayout {
    fn data_dir(&self) -> PathBuf {
        if XDG_PLATFORM
            && !self.overridden
            && let Some(xdg) = env_string("XDG_DATA_HOME")
        {
            let mut dir = PathBuf::from(xdg).join("omp");
            if let Some(profile) = &self.profile {
                dir = dir.join("profiles").join(profile);
            }
            if dir.exists() {
                return dir;
            }
        }
        self.agent_dir.clone()
    }
}

fn omp_layout(home: &Path) -> Result<OmpLayout, String> {
    let default_config = lexical_clean(&home.join(".omp"));
    let config_root = env_string("PI_CONFIG_DIR")
        .map(|raw| {
            // Node's path.join keeps the home prefix for a leading slash.
            let tail: PathBuf = Path::new(&raw)
                .components()
                .filter(|c| !matches!(c, Component::Prefix(_) | Component::RootDir))
                .collect();
            lexical_clean(&home.join(tail))
        })
        .unwrap_or_else(|| default_config.clone());
    // An explicitly empty OMP_PROFILE selects the default, not PI_PROFILE.
    let profile_env = std::env::var("OMP_PROFILE")
        .or_else(|_| std::env::var("PI_PROFILE"))
        .unwrap_or_default();
    let profile_dir = |profile: &str| config_root.join("profiles").join(profile).join("agent");
    if let Some(profile) = normalize_profile(&profile_env)? {
        return Ok(OmpLayout {
            agent_dir: profile_dir(&profile),
            profile: Some(profile),
            overridden: false,
            explicit_store: true,
        });
    }
    let default_dir = config_root.join("agent");
    let agent_dir = match env_string("PI_CODING_AGENT_DIR") {
        Some(raw) => {
            // A parent omp exports its profile's agent dir; it isn't a user
            // override when this invocation selects the default profile. Compare
            // path components so either Windows separator spells the same path.
            let inherited = std::env::var("PI_PROFILE")
                .ok()
                .and_then(|raw| normalize_profile(&raw).ok().flatten())
                .map(|profile| profile_dir(&profile));
            if inherited.as_deref() == Some(Path::new(&raw)) {
                default_dir.clone()
            } else {
                make_absolute(Path::new(&raw))?
            }
        }
        None => default_dir.clone(),
    };
    let overridden = agent_dir != default_dir;
    Ok(OmpLayout {
        agent_dir,
        profile: None,
        overridden,
        explicit_store: overridden || config_root != default_config,
    })
}

/// The variables that decide where omp keeps its files, as this terminal has
/// them. A service manager starts the daemon without the shell's exports. Under
/// another `XDG_STATE_HOME`, omp could not see the locks terminal omps hold on
/// their chats, so two of them could write one; under another profile, the
/// phone listed another set of chats.
pub fn omp_environment(home: &Path) -> Vec<(String, String)> {
    let mut found = Vec::new();
    let mut take = |name: &str, value: Option<String>| {
        found.extend(value.map(|value| (name.to_string(), value)));
    };
    if XDG_PLATFORM {
        for name in [
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
            "XDG_STATE_HOME",
            "XDG_CACHE_HOME",
        ] {
            take(
                name,
                env_string(name).filter(|dir| Path::new(dir).is_absolute()),
            );
        }
    }
    // Even when empty: that selects the default profile over PI_PROFILE.
    take("OMP_PROFILE", std::env::var("OMP_PROFILE").ok());
    take("PI_PROFILE", env_string("PI_PROFILE"));
    take("PI_CONFIG_DIR", env_string("PI_CONFIG_DIR"));
    // Absolute, because the service starts in another folder. A parent omp
    // exports its own agent dir, which is not the user moving it.
    let moved = omp_layout(home).ok().filter(|layout| layout.overridden);
    take(
        "PI_CODING_AGENT_DIR",
        moved.and_then(|layout| layout.agent_dir.to_str().map(str::to_owned)),
    );
    found
}

fn xdg_data_home(home: &Path) -> PathBuf {
    env_string("XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/share"))
}

fn make_absolute(path: &Path) -> Result<PathBuf, String> {
    if path.is_absolute() {
        return Ok(lexical_clean(path));
    }
    std::env::current_dir()
        .map(|cwd| lexical_clean(&cwd.join(path)))
        .map_err(|e| format!("cannot resolve omp agent directory: {e}"))
}

/// Collapse `.` and `..` without following symlinks, like Node's path API.
fn lexical_clean(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(_)) => {
                    out.pop();
                }
                Some(Component::RootDir | Component::Prefix(_)) => {}
                _ => out.push(".."),
            },
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn env_string(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn normalize_profile(raw: &str) -> Result<Option<String>, String> {
    let name = raw.trim();
    if name.is_empty() || name == "default" {
        return Ok(None);
    }
    let stem = name.split('.').next().unwrap_or_default();
    let reserved = matches!(stem, "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4
            && (stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.as_bytes()[3].is_ascii_digit());
    let valid_start = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    if name.len() <= 64
        && !name.ends_with('.')
        && !reserved
        && name.bytes().next().is_some_and(valid_start)
        && name
            .bytes()
            .all(|c| valid_start(c) || matches!(c, b'.' | b'_' | b'-'))
    {
        return Ok(Some(name.to_owned()));
    }
    Err(format!(
        "invalid omp profile {name:?}; expected lowercase letters, digits, '.', '_' or '-', not ending in '.' and not a Windows device name"
    ))
}

/// The `omp` executable: `OMP_BIN` wins outright; otherwise every candidate on
/// PATH and in the two install directories is collected and the NEWEST VERSION
/// wins.
///
/// Directory order used to decide this, `~/.bun/bin` before `~/.local/bin`, and
/// that silently broke the service on a machine with both. A service started by
/// systemd has a minimal PATH that contains neither directory, so the fallback
/// ran and picked `~/.bun/bin/omp` (17.2.15) while the user's shell, and
/// therefore every manual test and the doctor's own check, picked
/// `~/.local/bin/omp` (17.3.3). The stale child exited the moment the daemon
/// negotiated, so the phone's command palette was empty and live turns died,
/// and every check I ran by hand passed. Version comparison is self-correcting:
/// whichever install the user updates most recently is the one that gets used.
pub fn find_omp_binary() -> Option<PathBuf> {
    if let Some(bin) = env_nonempty("OMP_BIN") {
        return Some(bin);
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    let mut push = |candidate: PathBuf| {
        if candidate.is_file() && !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    };
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            // Checking all three names on every platform is deliberate: the
            // extensionless `omp` is the unix name, `omp.cmd`/`omp.exe` the
            // Windows ones, and `is_file()` on a nonexistent path is free.
            for name in ["omp", "omp.cmd", "omp.exe"] {
                push(dir.join(name));
            }
        }
    }
    if let Some(home) = home_dir() {
        // The home-dir fallback needs the Windows names too, and needs them MORE
        // than the PATH search does: bun installs `omp.exe`/`omp.cmd` under
        // %USERPROFILE%\.bun\bin, and a service started by Task Scheduler often
        // has a narrower PATH than the shell the user tested in.
        for name in ["omp", "omp.cmd", "omp.exe"] {
            push(home.join(".bun").join("bin").join(name));
            push(home.join(".local").join("bin").join(name));
        }
    }
    if candidates.len() < 2 {
        return candidates.into_iter().next();
    }
    let mut best: Option<(Vec<u64>, PathBuf)> = None;
    for candidate in candidates {
        let version = omp_version(&candidate).unwrap_or_default();
        let newer = match &best {
            None => true,
            Some((best_version, _)) => version > *best_version,
        };
        if newer {
            best = Some((version, candidate));
        }
    }
    best.map(|(_, path)| path)
}

/// `omp --version` as comparable numbers, e.g. `omp/17.3.3` -> `[17, 3, 3]`.
/// An empty vec sorts lowest, so a candidate that cannot report a version loses
/// to one that can but still beats nothing at all.
fn omp_version(bin: &std::path::Path) -> Option<Vec<u64>> {
    let out = std::process::Command::new(bin)
        .arg("--version")
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let digits: String = text
        .chars()
        .skip_while(|c| !c.is_ascii_digit())
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let parts: Vec<u64> = digits
        .split('.')
        .filter_map(|p| p.parse::<u64>().ok())
        .collect();
    (!parts.is_empty()).then_some(parts)
}

pub(crate) fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
        .or_else(|| BaseDirs::new().map(|b| b.home_dir().to_path_buf()))
}

fn env_nonempty(key: &str) -> Option<PathBuf> {
    std::env::var(key)
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

/// True when this terminal names Pulse's state folder itself, as test daemons
/// and second instances do.
pub fn state_dir_is_named() -> bool {
    env_nonempty("OMP_PULSE_STATE_DIR").is_some() || env_nonempty("OMP_REMOTE_STATE_DIR").is_some()
}

/// Pulse's own folders for a process with these variables: this one, or the
/// daemon a service manager starts. They follow the platform's convention, NOT
/// omp's XDG rule: on Linux the XDG folders, on macOS (`~/Library/Application
/// Support`) and Windows (`%APPDATA%`) the one config base.
pub(crate) struct OwnDirs {
    pub state: PathBuf,
    /// Holds `config.toml` and the plugins folder.
    pub config: PathBuf,
}

impl OwnDirs {
    pub(crate) fn of(var: &dyn Fn(&str) -> Option<OsString>) -> Option<Self> {
        let base = BaseDirs::new()?;
        let dir = |name: &str| {
            var(name)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        };
        // A folder that isn't absolute is ignored, as the XDG specification
        // asks. An empty XDG_STATE_HOME used to put the owner credential into
        // whatever folder the command was run in.
        let xdg = |name: &str, default: &str| {
            dir(name)
                .filter(|dir| dir.is_absolute())
                .unwrap_or_else(|| base.home_dir().join(default))
        };
        let (state, config) = if cfg!(target_os = "linux") {
            (
                xdg("XDG_STATE_HOME", ".local/state"),
                xdg("XDG_CONFIG_HOME", ".config"),
            )
        } else {
            let base = base.config_dir().to_path_buf();
            (base.clone(), base)
        };
        Some(Self {
            state: dir("OMP_PULSE_STATE_DIR")
                .or_else(|| dir("OMP_REMOTE_STATE_DIR"))
                .unwrap_or_else(|| state.join("omp-pulse")),
            config: config.join("omp-pulse"),
        })
    }
}

/// Copy legacy `~/.omp` state into the new location. Copy, never move: the
/// old files stay put, so the author's existing scripts, systemd unit and
/// `doctor` paths that still read `~/.omp/omp-remote.token` keep working.
/// Copy is also idempotent — a second resolve is a no-op.
fn migrate_legacy_state(paths: &Paths) {
    let legacy_dir = paths.home.join(".omp");
    let pairs: [(&str, &Path); 3] = [
        ("omp-remote.token", paths.token_file.as_path()),
        ("omp-remote.push.json", paths.push_file.as_path()),
        ("omp-remote.vapid.json", paths.vapid_file.as_path()),
    ];
    for (name, target) in pairs {
        let src = legacy_dir.join(name);
        if !src.is_file() || target.exists() {
            continue;
        }
        if let Some(parent) = target.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        match std::fs::copy(&src, target) {
            Ok(_) => tracing::info!(
                from = %src.display(),
                to = %target.display(),
                "migrated legacy state file"
            ),
            Err(e) => tracing::warn!(
                from = %src.display(),
                to = %target.display(),
                error = %e,
                "legacy state migration failed"
            ),
        }
    }
}

/// A fixture-friendly instance with every path under the system temp dir.
/// Test modules that construct `Config` literals (ws.rs, watcher.rs) can
/// fill the new `paths` field in one line: `Arc::new(Paths::default())`.
#[cfg(test)]
impl Default for Paths {
    fn default() -> Self {
        let base = std::env::temp_dir().join("omp-pulse-test-fixture");
        let _ = std::fs::create_dir_all(&base);
        Paths {
            config_file: base.join("config.toml"),
            state_dir: base.clone(),
            token_file: base.join("token"),
            vapid_file: base.join("vapid.json"),
            push_file: base.join("push.json"),
            log_dir: base.join("logs"),
            runtime_file: base.join("daemon.json"),
            plugins_dir: base.join("plugins"),
            plugins_state_file: base.join("plugins.json"),
            sessions_root: base.join("sessions"),
            omp_sessions_root: Ok(base.join("sessions")),
            home: base,
        }
    }
}

#[cfg(test)]
pub(crate) mod testenv {
    //! Test helpers shared with types.rs tests: env vars are process-global
    //! and tests run in parallel, so every mutation takes this lock.
    use std::ffi::OsString;
    use std::path::PathBuf;
    use std::sync::{Mutex, MutexGuard};

    pub(crate) static ENV_LOCK: Mutex<()> = Mutex::new(());

    /// Holds [`ENV_LOCK`] and puts every variable it changed back when it
    /// drops. Restoring matters: tests that empty `PATH` or move `HOME` used
    /// to leave them that way, so every later test in the process that spawned
    /// `git` or `mkfifo` by name failed with "program not found".
    #[must_use = "the environment is restored when the guard drops"]
    pub(crate) struct EnvGuard {
        saved: Vec<(String, Option<OsString>)>,
        _lock: MutexGuard<'static, ()>,
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            // Reverse order: a key listed twice ends at its original value.
            for (key, value) in self.saved.drain(..).rev() {
                match value {
                    Some(v) => unsafe { std::env::set_var(&key, v) },
                    None => unsafe { std::env::remove_var(&key) },
                }
            }
        }
    }

    impl EnvGuard {
        /// Change one more variable under the lock this guard already holds
        /// (`set_env` would deadlock on it); it is restored with the rest.
        pub(crate) fn set(&mut self, key: &str, value: Option<&str>) {
            self.saved.push((key.to_string(), std::env::var_os(key)));
            match value {
                Some(v) => unsafe { std::env::set_var(key, v) },
                None => unsafe { std::env::remove_var(key) },
            }
        }
    }

    /// Set/remove env vars under the process-wide test lock until the guard
    /// drops. Each test still sets everything it depends on.
    /// Owned-value variant. Building a borrowed view over a freshly returned
    /// Vec drops the temporary while it is still in use, so helpers that
    /// construct their environment return owned strings and call this.
    /// Generic over the key so callers may pass `&'static str` names or owned
    /// `String`s. types.rs builds its baseline by sweeping the live environment,
    /// which yields `String` keys; requiring `&'static str` there would mean
    /// leaking every discovered name.
    pub(crate) fn set_env_owned<K: AsRef<str>>(kvs: &[(K, Option<String>)]) -> EnvGuard {
        let borrowed: Vec<(&str, Option<&str>)> = kvs
            .iter()
            .map(|(k, v)| (k.as_ref(), v.as_deref()))
            .collect();
        set_env(&borrowed)
    }

    /// External-tool fixtures hold the mutation lock so concurrent configuration
    /// tests cannot hide git or mkfifo with a temporary PATH override. One that
    /// cannot hold it gives its program `env!("PATH")`. Running the test binary
    /// with `PATH=/nonexistent` shows every test that does neither.
    pub(crate) fn with_tool_path() -> EnvGuard {
        set_env_owned(&[("PATH", Some(env!("PATH").to_owned()))])
    }

    pub(crate) fn set_env(kvs: &[(&str, Option<&str>)]) -> EnvGuard {
        let mut guard = EnvGuard {
            saved: Vec::with_capacity(kvs.len()),
            _lock: ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner()),
        };
        for (key, value) in kvs {
            guard.set(key, *value);
        }
        guard
    }

    /// A fresh scratch dir under the system temp dir (tests must not write
    /// anywhere else).
    pub(crate) fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("omp-pulse-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}

#[cfg(test)]
mod tests {
    use super::testenv::scratch;
    use super::*;

    /// Phone messages forked desktop chats on Windows: a request keyed by the
    /// `\\?\C:\...` spelling missed the desktop link keyed by `C:\...`. Only
    /// drive paths may lose the prefix.
    #[test]
    fn verbatim_prefix_is_stripped_only_from_drive_paths() {
        let strip = |s: &str| strip_verbatim_prefix(PathBuf::from(s));
        assert_eq!(
            strip(r"\\?\C:\Users\me\.omp\agent\s.jsonl"),
            PathBuf::from(r"C:\Users\me\.omp\agent\s.jsonl")
        );
        for kept in [
            r"\\?\UNC\host\share\s.jsonl",
            r"C:\Users\me\s.jsonl",
            "/home/u/s.jsonl",
        ] {
            assert_eq!(strip(kept), PathBuf::from(kept));
        }
    }

    fn layout_env(home: &Path, extra: &[(&str, Option<&str>)]) -> testenv::EnvGuard {
        let state = home.with_file_name("state");
        let mut vars = vec![
            ("HOME", home.to_str()),
            ("USERPROFILE", None),
            ("XDG_DATA_HOME", None),
            ("XDG_STATE_HOME", None),
            ("XDG_CONFIG_HOME", None),
            ("XDG_CACHE_HOME", None),
            ("PI_CODING_AGENT_DIR", None),
            ("PI_CONFIG_DIR", None),
            ("OMP_PROFILE", None),
            ("PI_PROFILE", None),
            ("OMP_PULSE_STATE_DIR", state.to_str()),
            ("OMP_REMOTE_STATE_DIR", None),
        ];
        vars.extend_from_slice(extra);
        testenv::set_env(&vars)
    }

    /// Without these the service listed the chats of omp's default profile
    /// while every terminal used another one.
    #[test]
    fn a_service_is_told_where_omp_keeps_its_files() {
        let tmp = scratch("omp-environment");
        let home = tmp.join("home");
        let get = |vars: &[(&str, Option<&str>)]| {
            let _guard = layout_env(&home, vars);
            omp_environment(&home)
        };
        let pairs = |vars: &[(&str, &str)]| -> Vec<(String, String)> {
            vars.iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .collect()
        };
        assert_eq!(get(&[]), []);
        // A profile is a name and not a folder, and an empty one is a choice.
        assert_eq!(
            get(&[
                ("OMP_PROFILE", Some("")),
                ("PI_PROFILE", Some("work")),
                ("PI_CONFIG_DIR", Some("work/omp")),
            ]),
            pairs(&[
                ("OMP_PROFILE", ""),
                ("PI_PROFILE", "work"),
                ("PI_CONFIG_DIR", "work/omp"),
            ])
        );
        let moved = std::env::current_dir().unwrap().join("agent");
        assert_eq!(
            get(&[("PI_CODING_AGENT_DIR", Some("agent"))]),
            pairs(&[("PI_CODING_AGENT_DIR", moved.to_str().unwrap())])
        );
        // What a parent omp exports for itself says nothing about the user.
        let own = home.join(".omp").join("agent");
        assert_eq!(get(&[("PI_CODING_AGENT_DIR", own.to_str())]), []);

        let folder = tmp.join("cache");
        let carried = if XDG_PLATFORM {
            pairs(&[("XDG_CACHE_HOME", folder.to_str().unwrap())])
        } else {
            Vec::new()
        };
        assert_eq!(
            get(&[
                ("XDG_CACHE_HOME", folder.to_str()),
                ("XDG_DATA_HOME", Some("relative")),
            ]),
            carried
        );
    }

    /// `XDG_STATE_HOME=` put the owner credential into the current folder.
    /// Linux only: elsewhere our state sits beside the config file.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_state_folder_that_is_not_absolute_is_ignored() {
        let tmp = scratch("state-home");
        let home = tmp.join("home");
        let state_dir = |value: &str| {
            let _guard = layout_env(
                &home,
                &[
                    ("OMP_PULSE_STATE_DIR", None),
                    ("XDG_STATE_HOME", Some(value)),
                ],
            );
            Paths::resolve().unwrap().state_dir
        };
        assert_eq!(state_dir(""), home.join(".local/state/omp-pulse"));
        assert_eq!(state_dir("state"), home.join(".local/state/omp-pulse"));
        assert_eq!(state_dir(tmp.to_str().unwrap()), tmp.join("omp-pulse"));
    }

    /// The descriptor says where to send the owner credential. After a crash
    /// its pid can belong to somebody else, who can also hold the port.
    /// Unix only: every Unix has a process 1, and it is root's.
    #[cfg(unix)]
    #[test]
    fn a_descriptor_that_names_another_users_process_is_stale() {
        // SAFETY: getuid takes no arguments and cannot fail.
        if unsafe { libc::getuid() } == 0 {
            return;
        }
        let tmp = scratch("runtime-owner");
        let file = tmp.join("daemon.json");
        let named = |pid: u32| {
            let body = serde_json::json!({
                "bind": "127.0.0.1", "port": 7681, "pid": pid, "version": "", "build": "",
            });
            std::fs::write(&file, body.to_string()).unwrap();
            runtime_at(&file).is_some()
        };
        assert!(named(std::process::id()));
        assert!(!named(1));
    }

    #[test]
    fn omp_sessions_root_follows_native_layout() {
        let tmp = scratch("layout");
        let home = tmp.join("home");
        let xdg = tmp.join("data");
        let agent = tmp.join("agent");
        std::fs::create_dir_all(&home).unwrap();
        let normal = home.join(".omp/agent/sessions");
        let get = || omp_sessions_root(&home).unwrap();
        let guard = layout_env(&home, &[("XDG_DATA_HOME", xdg.to_str())]);
        assert_eq!(get(), normal);
        std::fs::create_dir_all(xdg.join("omp")).unwrap();
        let migrated = if XDG_PLATFORM {
            xdg.join("omp/sessions")
        } else {
            normal
        };
        assert_eq!(get(), migrated);
        drop(guard);
        let spelled_default = home.join(".omp/tmp/../agent");
        let guard = layout_env(
            &home,
            &[
                ("XDG_DATA_HOME", xdg.to_str()),
                ("PI_CODING_AGENT_DIR", spelled_default.to_str()),
            ],
        );
        assert_eq!(get(), migrated);
        drop(guard);
        let guard = layout_env(
            &home,
            &[
                ("XDG_DATA_HOME", xdg.to_str()),
                ("PI_CODING_AGENT_DIR", agent.to_str()),
            ],
        );
        assert_eq!(get(), agent.join("sessions"));
        drop(guard);
        let _guard = layout_env(&home, &[("PI_CONFIG_DIR", Some("/alternate/./omp"))]);
        assert_eq!(get(), home.join("alternate/omp/agent/sessions"));
    }

    #[test]
    fn named_profiles_isolate_their_store_and_default_ignores_an_inherited_agent_dir() {
        let tmp = scratch("profile-layout");
        let home = tmp.join("home");
        let xdg = tmp.join("data");
        let work = home
            .join(".omp")
            .join("profiles")
            .join("work")
            .join("agent");
        std::fs::create_dir_all(xdg.join("omp")).unwrap();
        let guard = layout_env(
            &home,
            &[
                ("OMP_PROFILE", Some(" work ")),
                ("PI_CODING_AGENT_DIR", Some("not-this")),
                ("XDG_DATA_HOME", xdg.to_str()),
            ],
        );
        assert_eq!(omp_agent_dir(&home).unwrap(), work);
        assert_eq!(omp_sessions_root(&home).unwrap(), work.join("sessions"));
        std::fs::create_dir_all(xdg.join("omp/profiles/work")).unwrap();
        let expected = if XDG_PLATFORM {
            xdg.join("omp/profiles/work/sessions")
        } else {
            work.join("sessions")
        };
        assert_eq!(omp_sessions_root(&home).unwrap(), expected);
        drop(guard);
        let guard = layout_env(&home, &[("PI_PROFILE", Some("work"))]);
        assert_eq!(omp_sessions_root(&home).unwrap(), work.join("sessions"));
        drop(guard);
        // On Windows an inherited path can use forward slashes even though
        // Pulse builds the corresponding profile path with backslashes.
        let inherited = home.join(".omp/profiles/work/agent");
        let guard = layout_env(
            &home,
            &[
                ("OMP_PROFILE", Some("")),
                ("PI_PROFILE", Some("work")),
                ("PI_CODING_AGENT_DIR", inherited.to_str()),
            ],
        );
        assert_eq!(
            omp_sessions_root(&home).unwrap(),
            home.join(".omp").join("agent").join("sessions")
        );
        drop(guard);
        for invalid in [
            "Work", "../work", "work.", "nul", "con.txt", "com1", "-work",
        ] {
            let _guard = layout_env(&home, &[("OMP_PROFILE", Some(invalid))]);
            assert!(omp_sessions_root(&home).is_err(), "{invalid}");
        }
    }

    #[test]
    fn resolve_keeps_legacy_chats_only_for_an_implicit_layout() {
        let tmp = scratch("legacy-store");
        let home = tmp.join("home");
        let normal = home.join(".omp/agent/sessions");
        let legacy = home.join(".local/share/omp/sessions");
        std::fs::create_dir_all(legacy.join("-project")).unwrap();
        let guard = layout_env(&home, &[]);
        assert_eq!(Paths::resolve().unwrap().sessions_root, normal);
        let stray = legacy.join("stray.jsonl");
        std::fs::write(&stray, "{}\n").unwrap();
        assert_eq!(Paths::resolve().unwrap().sessions_root, legacy);
        std::fs::rename(&stray, legacy.join("-project/old.jsonl")).unwrap();
        let kept = Paths::resolve().unwrap();
        assert_eq!(kept.sessions_root, legacy);
        assert_eq!(
            kept.omp_sessions_other_than(&legacy),
            Some(normal.as_path())
        );
        drop(guard);

        let custom = tmp.join("agent");
        for (key, value, root) in [
            (
                "OMP_PROFILE",
                "work",
                home.join(".omp/profiles/work/agent/sessions"),
            ),
            ("PI_CONFIG_DIR", "other", home.join("other/agent/sessions")),
            (
                "PI_CODING_AGENT_DIR",
                custom.to_str().unwrap(),
                custom.join("sessions"),
            ),
        ] {
            let _guard = layout_env(&home, &[(key, Some(value))]);
            let paths = Paths::resolve().unwrap();
            assert_eq!(paths.sessions_root, root);
            assert!(paths.omp_sessions_other_than(&root).is_none());
            assert!(!root.exists());
        }
        let _guard = layout_env(&home, &[("OMP_PROFILE", Some("Not valid"))]);
        let unresolved = Paths::resolve().unwrap();
        assert!(unresolved.omp_sessions_root.is_err());
        assert_eq!(unresolved.sessions_root, legacy);
        assert!(legacy.join("-project/old.jsonl").is_file());
        assert!(!normal.exists());
    }

    /// The "Image could not be loaded" bug: omp writes blobs to its agent dir
    /// unless `$XDG_DATA_HOME/omp` already exists, and the daemon only looked
    /// in `~/.local/share/omp/blobs`.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn blob_dirs_follow_omps_data_dir_and_keep_the_old_location() {
        let tmp = scratch("blobs");
        let home = tmp.join("home");
        let xdg = tmp.join("xdg-data");
        std::fs::create_dir_all(&home).unwrap();
        let home_s = home.to_string_lossy().into_owned();
        let env = |data: Option<String>, agent: Option<String>, profile: Option<&str>| {
            testenv::set_env_owned(&[
                ("HOME", Some(home_s.clone())),
                ("XDG_DATA_HOME", data),
                ("XDG_STATE_HOME", None),
                ("XDG_CONFIG_HOME", None),
                ("XDG_CACHE_HOME", None),
                ("PI_CODING_AGENT_DIR", agent),
                ("PI_CONFIG_DIR", None),
                ("OMP_PROFILE", profile.map(str::to_owned)),
                ("PI_PROFILE", None),
            ])
        };

        // Default install: the agent dir first, then the pre-move location.
        let g = env(None, None, None);
        assert_eq!(
            omp_blob_dirs(&home),
            vec![
                home.join(".omp/agent/blobs"),
                home.join(".local/share/omp/blobs")
            ]
        );
        drop(g);

        // XDG_DATA_HOME set but `<it>/omp` absent: omp still uses the agent dir.
        let xdg_s = xdg.to_string_lossy().into_owned();
        let g = env(Some(xdg_s.clone()), None, None);
        assert_eq!(
            omp_blob_dirs(&home),
            vec![home.join(".omp/agent/blobs"), xdg.join("omp/blobs")]
        );
        drop(g);

        // Once `<XDG_DATA_HOME>/omp` exists omp adopts it; no duplicate entry.
        std::fs::create_dir_all(xdg.join("omp")).unwrap();
        let g = env(Some(xdg_s.clone()), None, None);
        assert_eq!(omp_blob_dirs(&home), vec![xdg.join("omp/blobs")]);
        drop(g);

        // An overridden agent dir keeps its data beside it, XDG or not.
        let agent = tmp.join("agent");
        let g = env(
            Some(xdg_s.clone()),
            Some(agent.to_string_lossy().into_owned()),
            None,
        );
        assert_eq!(
            omp_blob_dirs(&home),
            vec![agent.join("blobs"), xdg.join("omp/blobs")]
        );
        drop(g);

        // A profile ignores the override and lives under its own XDG subdir.
        std::fs::create_dir_all(xdg.join("omp/profiles/work")).unwrap();
        let g = env(
            Some(xdg_s),
            Some(agent.to_string_lossy().into_owned()),
            Some("work"),
        );
        assert_eq!(
            omp_agent_dir(&home).unwrap(),
            home.join(".omp/profiles/work/agent")
        );
        assert_eq!(
            omp_blob_dirs(&home),
            vec![xdg.join("omp/profiles/work/blobs"), xdg.join("omp/blobs")]
        );
        drop(g);
    }

    #[test]
    fn migration_copies_legacy_state_once_and_never_clobbers() {
        let tmp = scratch("migrate");
        let home = tmp.join("home");
        let state = tmp.join("state");
        std::fs::create_dir_all(home.join(".omp")).unwrap();
        std::fs::write(home.join(".omp/omp-remote.token"), "legacy-token\n").unwrap();
        std::fs::write(home.join(".omp/omp-remote.push.json"), "{}").unwrap();
        std::fs::write(
            home.join(".omp/omp-remote.vapid.json"),
            "{\"publicKey\":\"x\"}",
        )
        .unwrap();
        let _g = testenv::set_env(&[
            ("HOME", Some(home.to_str().unwrap())),
            ("USERPROFILE", None),
            ("XDG_DATA_HOME", None),
            ("XDG_STATE_HOME", None),
            ("XDG_CONFIG_HOME", None),
            ("OMP_PULSE_STATE_DIR", None),
            ("OMP_REMOTE_STATE_DIR", Some(state.to_str().unwrap())),
        ]);

        let paths = Paths::resolve().unwrap();
        // The state-dir env override is honoured.
        assert_eq!(paths.state_dir, state);
        // All three legacy files were copied to the new state dir.
        assert_eq!(
            std::fs::read_to_string(&paths.token_file).unwrap(),
            "legacy-token\n"
        );
        assert!(paths.vapid_file.is_file());
        assert!(paths.push_file.is_file());

        // A newer token that appeared at the target must never be clobbered.
        std::fs::write(&paths.token_file, "newer-token\n").unwrap();
        let paths2 = Paths::resolve().unwrap();
        assert_eq!(
            std::fs::read_to_string(&paths2.token_file).unwrap(),
            "newer-token\n"
        );

        // Nothing migrates when no legacy state exists.
        let empty_home = tmp.join("empty-home");
        std::fs::create_dir_all(&empty_home).unwrap();
        drop(_g);
        let _g = testenv::set_env(&[
            ("HOME", Some(empty_home.to_str().unwrap())),
            ("USERPROFILE", None),
            ("XDG_DATA_HOME", None),
            // XDG_STATE_HOME must be cleared too: leaving it set pointed the
            // resolver at the developer's REAL state dir, so this assertion
            // read a real token and failed for the wrong reason.
            ("XDG_STATE_HOME", None),
            ("XDG_CONFIG_HOME", None),
            ("OMP_REMOTE_STATE_DIR", None),
            ("OMP_PULSE_STATE_DIR", None),
        ]);
        let paths3 = Paths::resolve().unwrap();
        assert!(!paths3.token_file.exists());
    }

    #[test]
    fn omp_discovery_finds_windows_names_in_home_dirs() {
        // A Windows user's omp is `omp.exe` or `omp.cmd` under .bun\bin, and a
        // service's PATH often will not include it, so the home-dir fallback has
        // to know those names. Checking only `omp` reported "not found" while omp
        // worked in the user's own terminal.
        let tmp = scratch("ompnames");
        let home = tmp.join("home");
        std::fs::create_dir_all(home.join(".bun/bin")).unwrap();
        std::fs::write(home.join(".bun/bin/omp.cmd"), "@echo off\n").unwrap();
        let kvs = vec![
            ("HOME", Some(home.to_str().unwrap().to_string())),
            ("USERPROFILE", None),
            ("OMP_BIN", None),
            // An empty PATH forces the home-dir fallback, which is the branch
            // under test.
            ("PATH", Some(String::new())),
        ];
        let _g = testenv::set_env_owned(&kvs);
        let found = find_omp_binary().expect("omp.cmd in .bun/bin must be found");
        assert!(
            found.ends_with("omp.cmd"),
            "expected omp.cmd, got {}",
            found.display()
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn a_live_descriptor_is_not_stolen_or_deleted_by_another_process() {
        // Both halves of the ownership rule, because each was a real bug: a
        // second instance overwrote the live daemon's descriptor, and its
        // shutdown then deleted it, after which doctor probed the packaged
        // default and called a healthy daemon unreachable.
        let tmp = scratch("runtime");
        std::fs::create_dir_all(&tmp).unwrap();
        let paths = Paths {
            state_dir: tmp.clone(),
            runtime_file: tmp.join("daemon.json"),
            ..Paths::default()
        };

        let ours = std::process::id();
        let mine = RuntimeInfo {
            bind: "10.0.0.1".into(),
            port: 7681,
            pid: ours,
            version: "0.1.0".into(),
            build: "abc".into(),
            daemon_id: "def".into(),
        };
        write_runtime(&paths, &mine);
        assert_eq!(read_runtime(&paths).map(|r| r.port), Some(7681));

        // A different LIVE pid must not take the file over. Our own pid is the
        // only one guaranteed alive in a test, so the incumbent is us and the
        // challenger claims a different (dead) pid: the rule under test is
        // "leave a live incumbent alone", so use a challenger write and assert
        // the incumbent survived.
        let theirs = RuntimeInfo {
            bind: "10.0.0.2".into(),
            port: 7999,
            pid: u32::MAX,
            version: "0.1.0".into(),
            build: "abc".into(),
            daemon_id: "def".into(),
        };
        write_runtime(&paths, &theirs);
        assert_eq!(
            read_runtime(&paths).map(|r| r.port),
            Some(7681),
            "a live incumbent's descriptor must not be overwritten"
        );

        // Another process clearing must not remove our descriptor. Simulate by
        // writing a descriptor owned by a dead pid, then clearing as ourselves:
        // the file is not ours, so it must survive.
        std::fs::write(&paths.runtime_file, serde_json::to_vec(&theirs).unwrap()).unwrap();
        clear_runtime(&paths);
        assert!(
            paths.runtime_file.exists(),
            "clear_runtime must only remove a descriptor it owns"
        );

        // And our own is removed.
        write_runtime(&paths, &mine);
        clear_runtime(&paths);
        assert!(!paths.runtime_file.exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn find_omp_binary_prefers_env_then_home_dirs() {
        let tmp = scratch("bin");
        let home = tmp.join("home");
        std::fs::create_dir_all(home.join(".bun/bin")).unwrap();
        std::fs::write(home.join(".bun/bin/omp"), "#!/bin/sh\n").unwrap();
        let _g = testenv::set_env(&[
            ("HOME", Some(home.to_str().unwrap())),
            ("OMP_BIN", None),
            // No omp anywhere on PATH.
            ("PATH", Some(tmp.join("empty").to_str().unwrap())),
        ]);
        assert_eq!(find_omp_binary(), Some(home.join(".bun/bin/omp")));
        // ~/.local/bin/omp is checked after ~/.bun/bin/omp.
        drop(_g);
        let _g = testenv::set_env(&[
            ("HOME", Some(home.to_str().unwrap())),
            ("PATH", Some(tmp.join("empty").to_str().unwrap())),
            ("OMP_BIN", None),
        ]);
        std::fs::create_dir_all(home.join(".local/bin")).unwrap();
        std::fs::remove_file(home.join(".bun/bin/omp")).unwrap();
        std::fs::write(home.join(".local/bin/omp"), "#!/bin/sh\n").unwrap();
        assert_eq!(find_omp_binary(), Some(home.join(".local/bin/omp")));
        // OMP_BIN wins even when the file does not exist: spawn fails loudly
        // later and `doctor` diagnoses it — a silent PATH fallback would hide
        // a wrong env setting.
        drop(_g);
        let _g = testenv::set_env(&[
            ("HOME", Some(home.to_str().unwrap())),
            ("PATH", Some(tmp.join("empty").to_str().unwrap())),
            ("OMP_BIN", Some("/definitely/not/omp")),
        ]);
        assert_eq!(
            find_omp_binary(),
            Some(PathBuf::from("/definitely/not/omp"))
        );
    }

    /// The bug this defends against cost hours: a machine with two installs, a
    /// service whose PATH contains neither, and a fallback that chose by
    /// DIRECTORY ORDER. The daemon spawned `~/.bun/bin/omp` 17.2.15 while every
    /// manual check, run from a shell whose PATH found `~/.local/bin/omp`
    /// 17.3.3, passed. Children died on negotiate, the command palette was
    /// empty, and nothing in the logs named a version.
    /// Unix only: the stubs are `#!/bin/sh` scripts, which Windows cannot run.
    #[cfg(unix)]
    #[test]
    fn newest_omp_version_wins_over_directory_order() {
        let tmp = scratch("ompver");
        let home = tmp.join("home");
        std::fs::create_dir_all(home.join(".bun/bin")).unwrap();
        std::fs::create_dir_all(home.join(".local/bin")).unwrap();
        // Stubs that answer --version the way the real binary does. `.bun` is
        // checked first by the directory walk and must still LOSE.
        let stub = |path: &std::path::Path, version: &str| {
            std::fs::write(path, format!("#!/bin/sh\necho 'omp/{version}'\n")).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
                // A test that starts a program at this moment passes on the
                // write handle for an instant, and nobody can run the stub.
                while std::process::Command::new(path)
                    .output()
                    .is_err_and(|e| e.kind() == std::io::ErrorKind::ExecutableFileBusy)
                {
                    std::thread::yield_now();
                }
            }
        };
        stub(&home.join(".bun/bin/omp"), "17.2.15");
        stub(&home.join(".local/bin/omp"), "17.3.3");
        let _g = testenv::set_env(&[
            ("HOME", Some(home.to_str().unwrap())),
            ("OMP_BIN", None),
            ("PATH", Some(tmp.join("empty").to_str().unwrap())),
        ]);
        assert_eq!(
            find_omp_binary(),
            Some(home.join(".local/bin/omp")),
            "17.3.3 in .local must beat 17.2.15 in .bun despite .bun being searched first"
        );
        // And the comparison is numeric, not lexicographic: 17.9.0 < 17.10.0.
        stub(&home.join(".bun/bin/omp"), "17.10.0");
        stub(&home.join(".local/bin/omp"), "17.9.0");
        assert_eq!(
            find_omp_binary(),
            Some(home.join(".bun/bin/omp")),
            "17.10.0 must beat 17.9.0"
        );
    }
}

/// What a running daemon publishes about itself, so `doctor` and `pair` do not
/// have to guess how it was launched.
///
/// WHY: a service unit passes `--bind`/`--port` on the command line, and those
/// values appear in neither the config file nor the environment of a later
/// `omp-pulse doctor`. Without this, doctor reports the DEFAULT address, tells
/// the operator their daemon is unreachable, and is wrong on both counts.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct RuntimeInfo {
    pub bind: String,
    pub port: u16,
    pub pid: u32,
    pub version: String,
    /// The web client being served.
    pub build: String,
    /// The daemon itself (`assets::DAEMON_ID`). A daemon from before it had an
    /// identity of its own may still be running, and `pair` has to find it.
    #[serde(default)]
    pub daemon_id: String,
}

/// Publish the runtime descriptor. Best effort: a daemon that cannot write it
/// still serves, it just makes its tools guess again.
///
/// A LIVE descriptor belonging to another process is left alone. The first daemon
/// on a state dir owns it, so a second instance cannot redirect `doctor` and
/// `pair` at itself: sharing a state dir is already a misconfiguration (they
/// contend for the token and push store) and the startup warning names it, but
/// the tools should keep pointing at the instance that was there first.
pub fn write_runtime(paths: &Paths, info: &RuntimeInfo) {
    if let Some(other) = read_runtime(paths)
        && other.pid != info.pid
    {
        return;
    }
    if let Ok(body) = serde_json::to_vec_pretty(info) {
        let tmp = paths.runtime_file.with_extension("json.tmp");
        if std::fs::write(&tmp, &body).is_ok() {
            let _ = std::fs::rename(&tmp, &paths.runtime_file);
        }
    }
}

/// Remove OUR descriptor on clean shutdown, so a stale file never sends a tool
/// to an address nothing is listening on.
///
/// Only removes the file when it still describes THIS process. A second instance
/// sharing the state dir used to wipe the live daemon's descriptor when it exited,
/// after which `doctor` probed the packaged default and reported the healthy
/// daemon as unreachable - the exact failure this file exists to prevent.
pub fn clear_runtime(paths: &Paths) {
    let ours = std::process::id();
    // Someone else's descriptor, or an unreadable one, is left alone.
    if let Ok(raw) = std::fs::read_to_string(&paths.runtime_file)
        && let Ok(info) = serde_json::from_str::<RuntimeInfo>(&raw)
        && info.pid == ours
    {
        let _ = std::fs::remove_file(&paths.runtime_file);
    }
}

/// The descriptor of this user's daemon while it is alive, or None. A pid that
/// no longer exists means the file is stale (a crash, or a kill -9), and stale
/// beats absent only if you like being lied to.
///
/// The process must be this user's own. `setup` and `pair` send the owner
/// credential to the address in this file, and after a crash another user of
/// the computer could hold both the pid and the port.
pub fn read_runtime(paths: &Paths) -> Option<RuntimeInfo> {
    runtime_at(&paths.runtime_file)
}

pub(crate) fn runtime_at(file: &Path) -> Option<RuntimeInfo> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let raw = std::fs::read_to_string(file).ok()?;
    let info: RuntimeInfo = serde_json::from_str(&raw).ok()?;
    // Nothing at all for a process that isn't there.
    let owner = |pid: u32| {
        let pid = Pid::from_u32(pid);
        let mut sys = System::new();
        sys.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing().with_user(UpdateKind::Always),
        );
        sys.process(pid).map(|process| process.user_id().cloned())
    };
    (owner(info.pid)? == owner(std::process::id())?).then_some(info)
}
