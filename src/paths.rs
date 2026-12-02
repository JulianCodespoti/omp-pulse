//! Platform-aware paths. Resolves every filesystem location
//! the daemon touches ONCE at startup: our own state follows the platform
//! convention (`directories`), while the session store follows omp's OWN
//! layout rules (profile, `PI_CODING_AGENT_DIR`, the XDG data dir): see
//! [`omp_sessions_root`] and [`default_sessions_root`].

use std::path::{Component, Path, PathBuf};

use directories::BaseDirs;

/// Every filesystem location the daemon uses, resolved once at startup.
#[derive(Debug, Clone)]
pub struct Paths {
    /// `<config_dir>/omp-pulse/config.toml`. `config_dir` is Linux
    /// `$XDG_CONFIG_HOME` else `~/.config`, macOS `~/Library/Application
    /// Support`, Windows `%APPDATA%`.
    pub config_file: PathBuf,
    /// Our own state: token, VAPID keys, push store, collab link registry,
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
    /// `<state_dir>/collab.json` — the collab link registry.
    pub collab_file: PathBuf,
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
    /// Where the daemon reads and writes sessions when nothing overrides it
    /// (`OMP_PULSE_SESSIONS_ROOT`, `sessions_root` in config.toml): omp's own
    /// session store, unless that is a different folder and the one earlier
    /// releases used already holds sessions (see [`default_sessions_root`]).
    pub sessions_root: PathBuf,
    /// omp's own session store ([`omp_sessions_root`]), or why it cannot be
    /// resolved (an invalid `OMP_PROFILE`). Kept next to `sessions_root` so a
    /// caller can tell when Pulse and omp use different folders, and so the
    /// daemon refuses to guess when an invalid profile leaves nothing to follow.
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
    ///
    /// The default sessions root follows omp's own layout
    /// ([`omp_sessions_root`]). Releases before that always used
    /// `$XDG_DATA_HOME|~/.local/share` + `omp/sessions` wherever omp kept its
    /// sessions, so when omp's store is just the implicit default (no profile,
    /// no `PI_CODING_AGENT_DIR`, no `PI_CONFIG_DIR`) a folder like that which
    /// already holds sessions stays the default: nothing is moved, copied or
    /// deleted, no chat disappears and no second writer appears. A store the
    /// user selected explicitly is always followed
    /// ([`default_sessions_root`]).
    pub fn resolve() -> Result<Paths, String> {
        let home = home_dir().ok_or_else(|| {
            "cannot determine home directory (set HOME or USERPROFILE)".to_string()
        })?;
        let base =
            BaseDirs::new().ok_or_else(|| "cannot determine base directories".to_string())?;
        let state_dir = state_dir_env().unwrap_or_else(|| platform_state_dir(&base));
        let layout = omp_layout(&home);
        let explicit_store = layout.as_ref().is_ok_and(|layout| layout.explicit_store);
        let omp_sessions_root = layout.map(|layout| layout.data_dir().join("sessions"));
        let paths = Paths {
            config_file: base.config_dir().join("omp-pulse").join("config.toml"),
            token_file: state_dir.join("token"),
            vapid_file: state_dir.join("vapid.json"),
            push_file: state_dir.join("push.json"),
            collab_file: state_dir.join("collab.json"),
            log_dir: state_dir.join("logs"),
            runtime_file: state_dir.join("daemon.json"),
            plugins_dir: env_nonempty("OMP_PULSE_PLUGINS_DIR")
                .unwrap_or_else(|| base.config_dir().join("omp-pulse").join("plugins")),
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
}

/// omp's own session store: `<omp data dir>/sessions`. omp's data dir is
/// `$XDG_DATA_HOME/omp` (per profile) when that directory already exists, the
/// platform is Linux or macOS and the agent dir is not overridden, otherwise
/// the agent dir itself. A default install is therefore
/// `~/.omp/agent/sessions`, NOT `~/.local/share/omp/sessions`: omp never
/// adopts the XDG location without `XDG_DATA_HOME` pointing at an existing
/// `omp` directory. Verified against omp 18.10.4 and 19.4.1
/// (`packages/utils/src/dirs.ts`, `DirResolver`).
pub fn omp_sessions_root(home: &Path) -> Result<PathBuf, String> {
    omp_layout(home).map(|layout| layout.data_dir().join("sessions"))
}

/// Where Pulse looked for sessions before it followed omp's layout:
/// `$XDG_DATA_HOME` (else `~/.local/share`) + `omp/sessions`, on every
/// platform. Pulse also WROTE its phone-started sessions there
/// (`--session-dir`), so this folder can hold chats omp itself never lists.
fn legacy_sessions_root(home: &Path) -> PathBuf {
    xdg_data_home(home).join("omp").join("sessions")
}

/// The sessions root a daemon uses when nothing overrides it.
///
/// omp's own store ([`omp_sessions_root`]) is the answer, with one exception:
/// if omp's store is only the IMPLICIT default and the folder earlier releases
/// used ([`legacy_sessions_root`]) is a DIFFERENT directory that already holds
/// sessions, it stays the root. Those are chats started from the phone (the
/// Android guest keeps every conversation there), and switching would hide
/// them with no way back short of editing the config. Staying put is also what
/// keeps a single writer: moving or copying the files would risk a second copy
/// that diverges the moment either is resumed.
///
/// `explicit_store` (a named profile, a `PI_CODING_AGENT_DIR` other than the
/// default, a relocated `PI_CONFIG_DIR`) turns that exception off: the user
/// chose a store, and showing or writing the default profile's chats in it
/// would be wrong. The old folder is then simply not read; pointing
/// `sessions_root` at it brings it back.
///
/// Fail closed: a legacy folder that cannot be read counts as holding sessions,
/// and an omp layout that cannot be resolved (invalid profile) keeps the legacy
/// folder rather than guessing a new one (the daemon refuses to start on it
/// unless a root is set explicitly). The choice depends only on the legacy
/// folder's contents, which this daemon never populates once it has chosen
/// omp's store, so it does not flip back and forth between runs.
pub fn default_sessions_root(
    home: &Path,
    omp_root: &Result<PathBuf, String>,
    explicit_store: bool,
) -> PathBuf {
    let legacy = legacy_sessions_root(home);
    match omp_root {
        Ok(omp) if explicit_store || same_dir(omp, &legacy) || !holds_sessions(&legacy) => {
            omp.clone()
        }
        _ => legacy,
    }
}

/// Whether `root` holds at least one session file: a stray `<root>/*.jsonl`
/// (the startup refile moves those into place) or `<root>/<project>/*.jsonl`.
/// Stops at the first one. Anything unreadable counts as history, so a folder
/// that cannot be proven empty is never abandoned.
fn holds_sessions(root: &Path) -> bool {
    let is_jsonl = |path: &Path| path.extension().is_some_and(|ext| ext == "jsonl");
    match std::fs::metadata(root) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return false,
        Err(e) => return e.kind() != std::io::ErrorKind::NotFound,
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return true;
    };
    for entry in entries {
        let Ok(entry) = entry else { return true };
        let path = entry.path();
        if path.is_dir() {
            let Ok(inner) = std::fs::read_dir(&path) else {
                return true;
            };
            for file in inner {
                match file {
                    Ok(file) if is_jsonl(&file.path()) => return true,
                    Ok(_) => {}
                    Err(_) => return true,
                }
            }
        } else if is_jsonl(&path) {
            return true;
        }
    }
    false
}

/// Two paths name the same directory: equal, or both resolve to one place
/// (a symlinked `~/.local/share`).
fn same_dir(a: &Path, b: &Path) -> bool {
    a == b
        || matches!(
            (std::fs::canonicalize(a), std::fs::canonicalize(b)),
            (Ok(a), Ok(b)) if a == b
        )
}

impl Paths {
    /// omp's own session store when it is a DIFFERENT folder than `root`, the
    /// one this daemon actually reads (usually [`Paths::sessions_root`], which
    /// stays on the folder earlier releases used when that holds sessions):
    /// sessions started in a terminal then land where the phone does not look.
    /// `None` when they agree, or when omp's store cannot be resolved.
    pub fn omp_sessions_other_than(&self, root: &Path) -> Option<&Path> {
        let omp = self.omp_sessions_root.as_deref().ok()?;
        (!same_dir(omp, root)).then_some(omp)
    }
}

/// omp's agent directory, resolved exactly as omp's `getAgentDir()` does: a
/// named profile (`OMP_PROFILE`/`PI_PROFILE`) puts it under
/// `<config root>/profiles/<name>/agent` and ignores `PI_CODING_AGENT_DIR`;
/// otherwise `PI_CODING_AGENT_DIR` wins, else `<config root>/agent`. The
/// config root is `PI_CONFIG_DIR` (relative to home) or `~/.omp`.
pub fn omp_agent_dir(home: &Path) -> Result<PathBuf, String> {
    omp_layout(home).map(|layout| layout.agent_dir)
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

/// omp's `agent.db` (settings and auth storage): `<data dir>/agent.db`, as
/// upstream `getAgentDbPath` resolves it. `None` when the layout is invalid.
pub fn omp_agent_db_path(home: &Path) -> Option<PathBuf> {
    omp_layout(home)
        .ok()
        .map(|layout| layout.data_dir().join("agent.db"))
}

/// Linux and macOS: the only platforms where omp redirects its data dir to
/// `$XDG_DATA_HOME/omp` (`process.platform === "linux" || "darwin"`). Windows
/// ignores `XDG_DATA_HOME` entirely.
const XDG_PLATFORM: bool = cfg!(any(target_os = "linux", target_os = "macos"));

struct OmpLayout {
    agent_dir: PathBuf,
    profile: Option<String>,
    /// `PI_CODING_AGENT_DIR` moved the agent dir away from its default; omp
    /// then keeps data beside it instead of under `XDG_DATA_HOME`.
    overridden: bool,
    /// The user selected a store beyond omp's defaults: a named profile, an
    /// overriding `PI_CODING_AGENT_DIR`, or a `PI_CONFIG_DIR` other than
    /// `~/.omp`. Pulse must follow it rather than keep an older folder.
    explicit_store: bool,
}

impl OmpLayout {
    /// omp's "data" directory: sessions, blobs, `agent.db`. The XDG one only
    /// when it already exists (omp never creates it on its own), else the
    /// agent dir.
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

/// omp's directory layout, resolved exactly as `getAgentDir()` and its
/// `DirResolver` do: the config root is `<home>/<PI_CONFIG_DIR | .omp>`
/// (`path.join`, so a leading `/` does not make it absolute); a named profile
/// (`OMP_PROFILE`, else `PI_PROFILE`) puts the agent dir under
/// `<config root>/profiles/<name>/agent` and ignores `PI_CODING_AGENT_DIR`;
/// otherwise `PI_CODING_AGENT_DIR` wins, else `<config root>/agent`.
fn omp_layout(home: &Path) -> Result<OmpLayout, String> {
    let config_root = match env_string("PI_CONFIG_DIR") {
        Some(raw) => join_under(home, Path::new(&raw)),
        None => lexical_clean(&home.join(".omp")),
    };
    // An EMPTY `OMP_PROFILE` selects the default profile; only an unset one
    // falls through to `PI_PROFILE`.
    let profile_env = match std::env::var("OMP_PROFILE") {
        Ok(value) => value,
        Err(_) => std::env::var("PI_PROFILE").unwrap_or_default(),
    };
    let relocated = config_root != lexical_clean(&home.join(".omp"));
    if let Some(profile) = normalize_profile(&profile_env)? {
        let agent_dir = config_root.join("profiles").join(&profile).join("agent");
        return Ok(OmpLayout {
            agent_dir,
            profile: Some(profile),
            overridden: false,
            explicit_store: true,
        });
    }
    // A `PI_CODING_AGENT_DIR` equal to a profile's own agent dir was exported
    // by a parent omp that activated that profile; it is not an override.
    let inherited_profile_dir = std::env::var("PI_PROFILE")
        .ok()
        .and_then(|raw| normalize_profile(&raw).ok().flatten())
        .map(|profile| config_root.join("profiles").join(profile).join("agent"));
    let default_dir = config_root.join("agent");
    let agent_dir = match env_string("PI_CODING_AGENT_DIR")
        .filter(|raw| inherited_profile_dir.as_deref().and_then(Path::to_str) != Some(raw.as_str()))
    {
        Some(raw) => make_absolute(Path::new(&raw))?,
        None => default_dir.clone(),
    };
    let overridden = agent_dir != default_dir;
    Ok(OmpLayout {
        overridden,
        agent_dir,
        profile: None,
        explicit_store: overridden || relocated,
    })
}

fn xdg_data_home(home: &Path) -> PathBuf {
    env_string("XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/share"))
}

/// `path.resolve(path)`: absolute against the working directory, `.` and `..`
/// collapsed.
fn make_absolute(path: &Path) -> Result<PathBuf, String> {
    if path.is_absolute() {
        return Ok(lexical_clean(path));
    }
    std::env::current_dir()
        .map(|cwd| lexical_clean(&cwd.join(path)))
        .map_err(|e| format!("cannot resolve omp agent directory: {e}"))
}

/// `path.join(home, rel)`: `rel` stays under `home` even when it starts with a
/// separator, and `.`/`..` collapse.
fn join_under(home: &Path, rel: &Path) -> PathBuf {
    let tail: PathBuf = rel
        .components()
        .filter(|c| !matches!(c, Component::Prefix(_) | Component::RootDir))
        .collect();
    lexical_clean(&home.join(tail))
}

/// Collapse `.` and `..` without touching the filesystem, as Node's
/// `path.normalize` does (omp compares these strings; symlinks are not
/// followed).
fn lexical_clean(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(_)) => {
                    out.pop();
                }
                // `/..` is `/`.
                Some(Component::RootDir | Component::Prefix(_)) => {}
                _ => out.push(".."),
            },
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// A set, non-empty environment variable, untrimmed: omp tests these for
/// truthiness only.
fn env_string(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

/// omp's `normalizeProfileName`: blank and `default` mean the default profile
/// (`None`); anything that is not a valid profile name is an error.
fn normalize_profile(raw: &str) -> Result<Option<String>, String> {
    let name = raw.trim();
    if name.is_empty() || name == "default" {
        return Ok(None);
    }
    if is_valid_profile(name) {
        return Ok(Some(name.to_owned()));
    }
    Err(format!(
        "invalid omp profile {name:?}; expected lowercase letters, digits, '.', '_' or '-', not ending in '.' and not a Windows device name"
    ))
}

fn is_valid_profile(profile: &str) -> bool {
    profile.len() <= 64
        && !profile.ends_with('.')
        && profile
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && profile
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
        && !is_windows_device_name(profile)
}

/// `CON`, `PRN`, `AUX`, `NUL`, `COM0-9`, `LPT0-9`, alone or with an extension:
/// omp rejects them as profile names on every platform.
fn is_windows_device_name(profile: &str) -> bool {
    let stem = profile.split('.').next().unwrap_or(profile);
    matches!(stem, "con" | "prn" | "aux" | "nul")
        || ((stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.len() == 4
            && stem.ends_with(|c: char| c.is_ascii_digit()))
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

fn state_dir_env() -> Option<PathBuf> {
    env_nonempty("OMP_PULSE_STATE_DIR").or_else(|| env_nonempty("OMP_REMOTE_STATE_DIR"))
}

/// Our own state follows platform convention, NOT omp's XDG rule.
#[cfg(target_os = "linux")]
fn platform_state_dir(base: &BaseDirs) -> PathBuf {
    std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| base.home_dir().join(".local/state"))
        .join("omp-pulse")
}

/// macOS (`~/Library/Application Support/omp-pulse`) and Windows
/// (`%APPDATA%\omp-pulse`) both derive from the platform config base.
#[cfg(not(target_os = "linux"))]
fn platform_state_dir(base: &BaseDirs) -> PathBuf {
    base.config_dir().join("omp-pulse")
}

/// Copy legacy `~/.omp` state into the new location. Copy, never move: the
/// old files stay put, so the author's existing scripts, systemd unit and the
/// `term`/`doctor` paths that still read `~/.omp/omp-remote.token` keep
/// working. Copy is also idempotent — a second resolve is a no-op.
fn migrate_legacy_state(paths: &Paths) {
    let legacy_dir = paths.home.join(".omp");
    let pairs: [(&str, &Path); 4] = [
        ("omp-remote.token", paths.token_file.as_path()),
        ("omp-remote.push.json", paths.push_file.as_path()),
        ("omp-remote.vapid.json", paths.vapid_file.as_path()),
        ("omp-pulse.collab.json", paths.collab_file.as_path()),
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
            collab_file: base.join("collab.json"),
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
    /// tests cannot hide git or mkfifo with a temporary PATH override.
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

    /// Pin every variable omp's layout and Pulse's defaults read, so a
    /// developer's own `PI_CODING_AGENT_DIR` or `XDG_DATA_HOME` can never
    /// reach an assertion. `extra` overrides the baseline.
    fn layout_env(home: &Path, extra: &[(&str, Option<&str>)]) -> testenv::EnvGuard {
        let state = home.parent().unwrap().join("state");
        let mut kvs: Vec<(String, Option<String>)> = vec![
            ("HOME", Some(home.to_string_lossy().into_owned())),
            ("USERPROFILE", None),
            ("XDG_DATA_HOME", None),
            ("XDG_STATE_HOME", None),
            ("XDG_CONFIG_HOME", None),
            ("XDG_CACHE_HOME", None),
            ("PI_CODING_AGENT_DIR", None),
            ("PI_CONFIG_DIR", None),
            ("OMP_PROFILE", None),
            ("PI_PROFILE", None),
            (
                "OMP_PULSE_STATE_DIR",
                Some(state.to_string_lossy().into_owned()),
            ),
            ("OMP_REMOTE_STATE_DIR", None),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
        kvs.extend(
            extra
                .iter()
                .map(|(k, v)| (k.to_string(), v.map(str::to_owned))),
        );
        testenv::set_env_owned(&kvs)
    }

    fn write_session(root: &Path, project: &str, name: &str) {
        let dir = root.join(project);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(name), b"{\"type\":\"session\"}\n").unwrap();
    }

    fn s(path: &Path) -> &str {
        path.to_str().unwrap()
    }

    /// omp keeps sessions beside its config, NOT under `~/.local/share`: the
    /// XDG data dir is adopted only when `XDG_DATA_HOME` is set, the platform
    /// is Linux or macOS, the agent dir is not overridden and `<it>/omp`
    /// already exists. Pulse used to assume `~/.local/share/omp/sessions` and
    /// so looked where omp had never written.
    #[test]
    fn omp_sessions_root_follows_omps_layout() {
        let tmp = scratch("layout");
        let home = tmp.join("home");
        let xdg = tmp.join("xdg");
        std::fs::create_dir_all(&home).unwrap();
        let agent_sessions = home.join(".omp/agent/sessions");

        // Fresh machine.
        let g = layout_env(&home, &[]);
        assert_eq!(omp_sessions_root(&home).unwrap(), agent_sessions);
        drop(g);

        // `XDG_DATA_HOME` alone adopts nothing: `<it>/omp` does not exist yet.
        let g = layout_env(&home, &[("XDG_DATA_HOME", Some(s(&xdg)))]);
        assert_eq!(omp_sessions_root(&home).unwrap(), agent_sessions);
        assert_eq!(
            omp_agent_db_path(&home).unwrap(),
            home.join(".omp/agent/agent.db")
        );
        drop(g);

        // A migrated install: `<XDG_DATA_HOME>/omp` exists. Windows ignores it.
        std::fs::create_dir_all(xdg.join("omp")).unwrap();
        let migrated_sessions = if XDG_PLATFORM {
            xdg.join("omp/sessions")
        } else {
            agent_sessions.clone()
        };
        let g = layout_env(&home, &[("XDG_DATA_HOME", Some(s(&xdg)))]);
        assert_eq!(omp_sessions_root(&home).unwrap(), migrated_sessions);
        assert_eq!(
            omp_agent_db_path(&home).unwrap(),
            migrated_sessions.parent().unwrap().join("agent.db")
        );
        drop(g);

        // An agent dir override keeps its data beside it, XDG or not.
        let custom = tmp.join("custom-agent");
        let g = layout_env(
            &home,
            &[
                ("XDG_DATA_HOME", Some(s(&xdg))),
                ("PI_CODING_AGENT_DIR", Some(s(&custom))),
            ],
        );
        assert_eq!(omp_sessions_root(&home).unwrap(), custom.join("sessions"));
        drop(g);

        // The "override" is spelled like the default: not an override at all.
        let spelled = format!("{}/.omp/x/../agent/", home.display());
        let g = layout_env(
            &home,
            &[
                ("XDG_DATA_HOME", Some(s(&xdg))),
                ("PI_CODING_AGENT_DIR", Some(&spelled)),
            ],
        );
        assert_eq!(omp_sessions_root(&home).unwrap(), migrated_sessions);
        drop(g);

        // `PI_CONFIG_DIR` is joined under home like Node's `path.join`, even
        // when it starts with a separator.
        let g = layout_env(&home, &[("PI_CONFIG_DIR", Some(".config/omp-alt"))]);
        assert_eq!(
            omp_sessions_root(&home).unwrap(),
            home.join(".config/omp-alt/agent/sessions")
        );
        drop(g);
        let g = layout_env(&home, &[("PI_CONFIG_DIR", Some("/srv/omp-cfg"))]);
        assert_eq!(
            omp_sessions_root(&home).unwrap(),
            home.join("srv/omp-cfg/agent/sessions")
        );
        drop(g);
    }

    /// A named profile has its own agent dir, ignores `PI_CODING_AGENT_DIR`,
    /// and adopts XDG only when the PROFILE's own XDG folder exists (never
    /// because the base `<xdg>/omp` does), so its location cannot move after
    /// first use.
    #[test]
    fn named_profiles_get_their_own_sessions() {
        let tmp = scratch("profiles");
        let home = tmp.join("home");
        let xdg = tmp.join("xdg");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(xdg.join("omp")).unwrap();
        let work = home
            .join(".omp")
            .join("profiles")
            .join("work")
            .join("agent");
        let custom = tmp.join("custom-agent");

        let g = layout_env(
            &home,
            &[
                ("OMP_PROFILE", Some("work")),
                ("XDG_DATA_HOME", Some(s(&xdg))),
                ("PI_CODING_AGENT_DIR", Some(s(&custom))),
            ],
        );
        // The base XDG dir exists, the profile's does not: stays under ~/.omp.
        assert_eq!(omp_sessions_root(&home).unwrap(), work.join("sessions"));
        assert_eq!(omp_agent_dir(&home).unwrap(), work);
        drop(g);

        std::fs::create_dir_all(xdg.join("omp/profiles/work")).unwrap();
        let g = layout_env(
            &home,
            &[
                ("OMP_PROFILE", Some("work")),
                ("XDG_DATA_HOME", Some(s(&xdg))),
            ],
        );
        let expected = if XDG_PLATFORM {
            xdg.join("omp/profiles/work/sessions")
        } else {
            work.join("sessions")
        };
        assert_eq!(omp_sessions_root(&home).unwrap(), expected);
        drop(g);

        // `PI_PROFILE` is the legacy spelling; an EMPTY `OMP_PROFILE` still
        // selects the default profile instead of falling through to it.
        let default_sessions = home.join(".omp/agent/sessions");
        let g = layout_env(&home, &[("PI_PROFILE", Some("work"))]);
        assert_eq!(omp_sessions_root(&home).unwrap(), work.join("sessions"));
        drop(g);
        for blank in ["", "default", "  "] {
            let g = layout_env(
                &home,
                &[("OMP_PROFILE", Some(blank)), ("PI_PROFILE", Some("work"))],
            );
            assert_eq!(omp_sessions_root(&home).unwrap(), default_sessions);
            drop(g);
        }

        // A parent omp exports the profile's agent dir as PI_CODING_AGENT_DIR;
        // with the default profile selected that is inherited state, not an
        // override. A genuinely different dir still is one.
        let inherited = work.to_string_lossy().into_owned();
        let g = layout_env(
            &home,
            &[
                ("OMP_PROFILE", Some("")),
                ("PI_PROFILE", Some("work")),
                ("PI_CODING_AGENT_DIR", Some(&inherited)),
            ],
        );
        assert_eq!(omp_sessions_root(&home).unwrap(), default_sessions);
        drop(g);
        let g = layout_env(
            &home,
            &[
                ("OMP_PROFILE", Some("")),
                ("PI_PROFILE", Some("work")),
                ("PI_CODING_AGENT_DIR", Some(s(&custom))),
            ],
        );
        assert_eq!(omp_sessions_root(&home).unwrap(), custom.join("sessions"));
        drop(g);

        // Names omp rejects are errors, never a guessed directory.
        for bad in ["Work", "../x", "work.", "nul", "con.txt", "com1", "-x"] {
            let g = layout_env(&home, &[("OMP_PROFILE", Some(bad))]);
            assert!(
                omp_sessions_root(&home).is_err(),
                "{bad:?} must be rejected"
            );
            drop(g);
        }
        for good in ["a.b_c-1", "com10", "9"] {
            let g = layout_env(&home, &[("OMP_PROFILE", Some(good))]);
            assert!(omp_sessions_root(&home).is_ok(), "{good:?} is valid");
            drop(g);
        }
    }

    /// Sessions that earlier releases wrote to the XDG-only folder must not
    /// vanish from the phone because the default moved to omp's own store.
    #[test]
    fn default_root_never_hides_history_from_earlier_releases() {
        let tmp = scratch("default-root");
        let home = tmp.join("home");
        let xdg = tmp.join("xdg");
        std::fs::create_dir_all(&home).unwrap();
        let omp = home.join(".omp/agent/sessions");
        let legacy = home.join(".local/share/omp/sessions");
        let ok = |p: &Path| Ok::<PathBuf, String>(p.to_path_buf());
        let g = layout_env(&home, &[]);

        // Fresh: nothing anywhere.
        assert_eq!(default_sessions_root(&home, &ok(&omp), false), omp);
        // Folders and files that are not sessions are not history.
        std::fs::create_dir_all(legacy.join("-empty-project")).unwrap();
        std::fs::write(legacy.join("notes.txt"), b"x").unwrap();
        std::fs::write(legacy.join("-empty-project/readme.md"), b"x").unwrap();
        assert_eq!(default_sessions_root(&home, &ok(&omp), false), omp);

        // One session is enough: the old folder stays, and omp's own store
        // having sessions too does not flip it back (no flip-flopping, no
        // second writer).
        write_session(&legacy, "-proj", "2026-01-01T00-00-00-000Z_a.jsonl");
        assert_eq!(default_sessions_root(&home, &ok(&omp), false), legacy);
        write_session(&omp, "-proj", "2026-02-02T00-00-00-000Z_b.jsonl");
        assert_eq!(default_sessions_root(&home, &ok(&omp), false), legacy);
        // Nothing was moved, copied or deleted.
        assert!(
            legacy
                .join("-proj/2026-01-01T00-00-00-000Z_a.jsonl")
                .is_file()
        );
        assert!(omp.join("-proj/2026-02-02T00-00-00-000Z_b.jsonl").is_file());
        assert!(!omp.join("-proj/2026-01-01T00-00-00-000Z_a.jsonl").exists());

        // A store the user selected (profile, custom agent dir, relocated
        // config dir) is always followed, populated old folder or not: the old
        // folder's chats belong to the default store, not to this one.
        assert_eq!(default_sessions_root(&home, &ok(&omp), true), omp);

        // An invalid omp profile leaves nothing to follow: keep the old one.
        assert_eq!(
            default_sessions_root(&home, &Err("invalid omp profile".into()), true),
            legacy
        );

        // A session stranded directly at the old root counts as history too.
        std::fs::remove_dir_all(&legacy).unwrap();
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("stray.jsonl"), b"{}\n").unwrap();
        assert_eq!(default_sessions_root(&home, &ok(&omp), false), legacy);
        drop(g);

        // omp's own store IS the old folder (XDG adopted): the answer is that folder.
        let g = layout_env(&home, &[("XDG_DATA_HOME", Some(s(&xdg)))]);
        let shared = xdg.join("omp/sessions");
        write_session(&shared, "-proj", "2026-03-03T00-00-00-000Z_c.jsonl");
        assert_eq!(default_sessions_root(&home, &ok(&shared), false), shared);
        drop(g);
    }

    /// End to end through `Paths::resolve`: fresh, previously used (old
    /// history kept for the implicit layout, nothing touched), an explicitly
    /// selected store (profile, custom agent dir, relocated config dir: the
    /// populated old folder must NOT shadow it), and an invalid profile.
    #[test]
    fn resolve_picks_the_default_sessions_root_without_touching_history() {
        let tmp = scratch("resolve-root");
        let home = tmp.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let omp = home.join(".omp/agent/sessions");
        let legacy = home.join(".local/share/omp/sessions");
        let custom = tmp.join("custom-agent");
        let profile = home.join(".omp/profiles/work/agent/sessions");
        let relocated = home.join(".config/omp-alt/agent/sessions");

        let g = layout_env(&home, &[]);
        let fresh = Paths::resolve().unwrap();
        assert_eq!(fresh.sessions_root, omp);
        assert_eq!(fresh.omp_sessions_root.as_ref().unwrap(), &omp);
        assert!(
            fresh
                .omp_sessions_other_than(&fresh.sessions_root)
                .is_none()
        );
        // Resolving creates nothing under omp's store.
        assert!(!home.join(".omp").exists());
        drop(g);

        // A profile follows ITS omp store while there is no earlier history.
        let g = layout_env(&home, &[("OMP_PROFILE", Some("work"))]);
        let profiled = Paths::resolve().unwrap();
        assert_eq!(profiled.omp_sessions_root.as_ref().unwrap(), &profile);
        assert_eq!(profiled.sessions_root, profile);
        drop(g);

        // Earlier releases wrote phone-started chats to the XDG-only folder.
        // With the implicit layout they stay the default, in place, and the
        // difference with omp's own store is reported.
        write_session(&legacy, "-proj", "2026-01-01T00-00-00-000Z_a.jsonl");
        let g = layout_env(&home, &[]);
        let used = Paths::resolve().unwrap();
        assert_eq!(used.sessions_root, legacy);
        assert_eq!(
            used.omp_sessions_other_than(&used.sessions_root),
            Some(omp.as_path())
        );
        drop(g);
        // A PI_CODING_AGENT_DIR / PI_CONFIG_DIR that merely spells the default
        // selects nothing: still the implicit layout.
        let spelled = format!("{}/.omp/x/../agent", home.display());
        let g = layout_env(&home, &[("PI_CODING_AGENT_DIR", Some(&spelled))]);
        assert_eq!(Paths::resolve().unwrap().sessions_root, legacy);
        drop(g);
        let g = layout_env(&home, &[("PI_CONFIG_DIR", Some(".omp"))]);
        assert_eq!(Paths::resolve().unwrap().sessions_root, legacy);
        drop(g);

        // Explicit stores win over the populated old folder. Choosing the
        // work profile must not show, or write to, the default profile's chats.
        let g = layout_env(&home, &[("OMP_PROFILE", Some("work"))]);
        let profiled = Paths::resolve().unwrap();
        assert_eq!(profiled.sessions_root, profile);
        assert!(
            profiled
                .omp_sessions_other_than(&profiled.sessions_root)
                .is_none()
        );
        drop(g);
        let g = layout_env(&home, &[("PI_CODING_AGENT_DIR", Some(s(&custom)))]);
        let custom_agent = Paths::resolve().unwrap();
        assert_eq!(custom_agent.sessions_root, custom.join("sessions"));
        assert!(
            custom_agent
                .omp_sessions_other_than(&custom_agent.sessions_root)
                .is_none()
        );
        drop(g);
        let g = layout_env(&home, &[("PI_CONFIG_DIR", Some(".config/omp-alt"))]);
        assert_eq!(Paths::resolve().unwrap().sessions_root, relocated);
        drop(g);

        // No file was moved or created along the way.
        assert!(
            legacy
                .join("-proj/2026-01-01T00-00-00-000Z_a.jsonl")
                .is_file()
        );
        assert!(
            !home.join(".omp").exists(),
            "nothing created for omp's store"
        );
        assert!(!custom.exists());

        // Invalid profile: resolving still works; the error is carried and
        // the daemon keeps the old folder instead of guessing.
        let g = layout_env(&home, &[("OMP_PROFILE", Some("Not Valid"))]);
        let invalid = Paths::resolve().unwrap();
        assert!(invalid.omp_sessions_root.is_err());
        assert_eq!(invalid.sessions_root, legacy);
        assert!(
            invalid
                .omp_sessions_other_than(&invalid.sessions_root)
                .is_none()
        );
        drop(g);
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
        std::fs::write(home.join(".omp/omp-pulse.collab.json"), "[]").unwrap();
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
        // All four legacy files were copied to the new state dir.
        assert_eq!(
            std::fs::read_to_string(&paths.token_file).unwrap(),
            "legacy-token\n"
        );
        assert!(paths.vapid_file.is_file());
        assert!(paths.push_file.is_file());
        assert!(paths.collab_file.is_file());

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
    pub build: String,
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

/// The descriptor of a daemon that is still alive, or None. A pid that no
/// longer exists means the file is stale (a crash, or a kill -9), and stale
/// beats absent only if you like being lied to.
pub fn read_runtime(paths: &Paths) -> Option<RuntimeInfo> {
    let raw = std::fs::read_to_string(&paths.runtime_file).ok()?;
    let info: RuntimeInfo = serde_json::from_str(&raw).ok()?;
    let mut sys = sysinfo::System::new();
    let pid = sysinfo::Pid::from_u32(info.pid);
    sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), true);
    sys.process(pid).map(|_| info)
}
