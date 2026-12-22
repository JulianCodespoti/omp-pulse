//! Running the daemon as the user's own background service.
//!
//! Everything stays inside the current user's account: no root and no
//! administrator. Each platform uses the manager it ships with:
//!
//! * **Linux** (`systemd`): a user unit. Without systemd nothing would read
//!   it, so [`supported`] is false there and setup says to run `serve`.
//! * **macOS** (`launchd`): a LaunchAgent in the user's `gui/<uid>` domain.
//! * **Windows** (`task_scheduler`): a task at this user's own logon. A real
//!   Windows service needs an administrator to register it.
//!
//! A [`Definition`] spells out what the daemon would otherwise work out
//! differently from the terminal that installed it: its address, the folder
//! for Pulse's state, and the variables that tell omp where its files are. The
//! state folder is a flag and not a variable, because the daemon's omp
//! children inherit its variables, and a test daemon that an agent starts
//! would then have used the live state.
//!
//! Installing over a running service updates the definition and leaves the
//! daemon alone. A restart ends every turn it hosts, so that is a separate,
//! deliberate step: [`restart`].
//!
//! The managers are reached through [`Run`], so the steps for every platform
//! are tested on all of them. This module is synchronous and starts processes:
//! it serves one-shot commands and `doctor`, never the daemon's async core.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use clap::Parser as _;

use crate::cli::{Cli, Command, ServeArgs, ServiceArgs, ServiceCommand};
use crate::paths::{self, OwnDirs};
use crate::server::device_auth::DeviceRegistry;

// Unix only under test: both build `/`-separated paths for their platform.
#[cfg(any(target_os = "macos", all(test, unix)))]
mod launchd;
#[cfg(any(windows, test))]
pub mod supervisor;
#[cfg(any(target_os = "linux", all(test, unix)))]
mod systemd;
#[cfg(any(windows, test))]
mod task_scheduler;

/// How the manager starts the daemon.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Definition {
    /// Every flag `serve` gets, including ones that were added by hand.
    pub serve: ServeArgs,
    /// Variables an install took from a terminal. The next install updates them.
    pub carried: Vec<(String, String)>,
    /// Variables that were added by hand. An install leaves them alone.
    pub by_hand: Vec<(String, String)>,
}

/// The service as the manager has it now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Registered {
    pub definition: Definition,
    pub running: bool,
    /// Where its daemon keeps Pulse's state.
    pub state_dir: PathBuf,
    /// Where its daemon looks for `config.toml` and plugins.
    pub config_dir: PathBuf,
    /// The manager's own words about it.
    pub detail: String,
}

/// What [`install`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Installed {
    /// False when a daemon was already running: it keeps its old definition
    /// until it restarts.
    pub started: bool,
    /// Where the definition is, for someone who wants to read it.
    pub place: String,
}

trait Manager {
    /// `Err` when the manager itself can't be asked.
    fn registered(&self) -> Result<Option<Registered>, String>;
    /// Write the definition, have the daemon start at login, and start it now
    /// unless it is already running.
    fn install(
        &self,
        exe: &Path,
        definition: &Definition,
        current: Option<&Registered>,
    ) -> Result<Installed, String>;
    /// Start the daemon again under the definition as it is now.
    fn restart(&self) -> Result<(), String>;
    /// Stop the daemon and forget it. Fine when there is nothing to forget.
    fn uninstall(&self) -> Result<(), String>;
}

/// What a command answered.
#[derive(Debug, Clone, Default)]
struct Reply {
    ok: bool,
    stdout: String,
    stderr: String,
}

impl Reply {
    /// Why it failed, in its own words.
    fn reason(&self) -> String {
        [&self.stderr, &self.stdout]
            .into_iter()
            .map(|text| text.trim())
            .find(|text| !text.is_empty())
            .unwrap_or("it gave no reason")
            .to_string()
    }
}

/// Runs one command to its end. `Err` when it can't be started at all.
type Run<'a> = &'a dyn Fn(&str, &[&str]) -> Result<Reply, String>;

fn run(command: &str, args: &[&str]) -> Result<Reply, String> {
    let output = std::process::Command::new(command)
        .args(args)
        .output()
        .map_err(|e| format!("cannot run {command}: {e}"))?;
    Ok(Reply {
        ok: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

/// The service manager this platform would use, for display.
/// `"unsupported"` covers every platform with no user-level manager (the
/// daemon still runs fine in the foreground).
pub fn manager_name() -> &'static str {
    if cfg!(target_os = "linux") {
        "systemd (user)"
    } else if cfg!(target_os = "macos") {
        "launchd"
    } else if cfg!(windows) {
        "Task Scheduler"
    } else {
        "unsupported"
    }
}

/// This computer's manager, or why there is none to use.
#[cfg(target_os = "linux")]
fn manager() -> Result<Box<dyn Manager>, String> {
    // `systemctl` exists on sysvinit Debian without systemd being PID 1, so
    // the program alone is no proof: this folder exists only under systemd.
    if !on_path("systemctl") || !Path::new("/run/systemd/system").is_dir() {
        return Err(
            "systemd isn't running on this system, and Pulse has no other way to start itself \
             here. Run it with `omp-pulse serve`."
                .to_string(),
        );
    }
    Ok(Box::new(systemd::Systemd {
        run: &run,
        process: &process,
        home: home()?,
    }))
}

#[cfg(target_os = "macos")]
fn manager() -> Result<Box<dyn Manager>, String> {
    Ok(Box::new(launchd::Launchd {
        run: &run,
        home: home()?,
        // SAFETY: getuid takes no arguments and cannot fail.
        uid: unsafe { libc::getuid() },
    }))
}

#[cfg(windows)]
fn manager() -> Result<Box<dyn Manager>, String> {
    Ok(Box::new(task_scheduler::TaskScheduler {
        run: &run,
        user: current_user(),
        scratch: std::env::temp_dir(),
    }))
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn manager() -> Result<Box<dyn Manager>, String> {
    Err("Pulse can't run in the background on this system. Run it with `omp-pulse serve`.".into())
}

/// True when this computer has a manager that can run the daemon.
pub fn supported() -> bool {
    manager().is_ok()
}

/// The service as it is registered now, or `None` when it isn't.
pub fn registered() -> Result<Option<Registered>, String> {
    manager()?.registered()
}

/// Register `definition` and start it, unless a daemon already runs.
pub fn install(definition: &Definition, current: Option<&Registered>) -> Result<Installed, String> {
    manager()?.install(&own_exe()?, definition, current)
}

/// Restart the daemon under its current definition. This ends every turn it
/// hosts: the caller checks that there is none.
pub fn restart() -> Result<(), String> {
    manager()?.restart()
}

pub fn uninstall() -> Result<(), String> {
    manager()?.uninstall()
}

/// Where the daemon's log is when the service runs it: a command to read it,
/// or its file.
pub fn log_place(log_dir: &Path) -> String {
    let file = if cfg!(target_os = "linux") {
        return "journalctl --user -u omp-pulse.service -n 50".to_string();
    } else if cfg!(target_os = "macos") {
        "launchd.stderr.log"
    } else {
        "service.log"
    };
    log_dir.join(file).display().to_string()
}

/// The address for the service: what was asked for, else what it has, else
/// `otherwise`. Going straight to the config file put a service that had been
/// given its own address back to the default at every reinstall.
pub fn address(
    (bind, port): (Option<String>, Option<u16>),
    current: Option<&Registered>,
    otherwise: (String, u16),
) -> (String, u16) {
    let has = current.map(|service| &service.definition.serve);
    (
        bind.or_else(|| has?.bind.clone()).unwrap_or(otherwise.0),
        port.or_else(|| has?.port).unwrap_or(otherwise.1),
    )
}

/// True when the system, and not a user's manager, runs the daemon: an
/// administrator can set it up that way on a server.
pub fn runs_system_wide() -> bool {
    cfg!(target_os = "linux")
        && run("systemctl", &["is-active", "--quiet", "omp-pulse.service"])
            .is_ok_and(|reply| reply.ok)
}

/// True when the service ends with this user's last login session. systemd
/// stops the user manager then, and an ssh session is a login like any other:
/// Pulse was gone seconds after logging out of the computer it was set up on.
pub fn stops_at_logout() -> bool {
    #[cfg(target_os = "linux")]
    {
        // SAFETY: getuid takes no arguments and cannot fail.
        let uid = unsafe { libc::getuid() }.to_string();
        run(
            "loginctl",
            &["show-user", &uid, "--property=Linger", "--value"],
        )
        .is_ok_and(|reply| reply.stdout.trim() == "no")
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

impl Definition {
    /// The definition to install: what the service already has, at this
    /// address and with this terminal's variables for omp. The second part
    /// says which variables stay as they are, and why.
    ///
    /// `config_dir` is where this terminal finds `config.toml`.
    pub fn plan(
        current: Option<&Registered>,
        (bind, port): (&str, u16),
        state_dir: &Path,
        config_dir: &Path,
        terminal: Vec<(String, String)>,
    ) -> (Self, Vec<String>) {
        let mut plan = current.map_or_else(Self::default, |service| service.definition.clone());
        plan.serve.bind = Some(bind.to_string());
        plan.serve.port = Some(port);
        plan.serve.state_dir = Some(state_dir.to_path_buf());
        let mut notes = Vec::new();
        for (name, value) in terminal {
            if let Some((_, kept)) = plan.by_hand.iter().find(|(key, _)| *key == name) {
                if *kept != value {
                    notes.push(format!(
                        "{name} stays \"{kept}\" in the service, where it was added by hand. \
                         This terminal has \"{value}\"."
                    ));
                }
                continue;
            }
            // It moves Pulse's own config folder too. A service that has its
            // settings and plugins somewhere else would lose them.
            let settled = current.map(|service| &service.config_dir);
            if name == "XDG_CONFIG_HOME"
                && let Some(kept) = settled
                && !paths::same_dir(kept, config_dir)
                && holds_settings(kept)
            {
                notes.push(format!(
                    "XDG_CONFIG_HOME isn't passed on, because the service has its settings in {}. \
                     To use {} instead, move that folder there and run this again.",
                    kept.display(),
                    config_dir.display()
                ));
                continue;
            }
            match plan.carried.iter_mut().find(|(key, _)| *key == name) {
                Some(entry) => entry.1 = value,
                None => plan.carried.push((name, value)),
            }
        }
        (plan, notes)
    }
}

fn holds_settings(config_dir: &Path) -> bool {
    config_dir.join("config.toml").is_file()
        || std::fs::read_dir(config_dir.join("plugins"))
            .is_ok_and(|mut plugins| plugins.next().is_some())
}

impl Registered {
    /// Read a definition back. `var` looks up a variable as the service's
    /// daemon has it; `taken` names the ones an install took from a terminal.
    #[cfg(any(target_os = "linux", target_os = "macos", windows, test))]
    fn read(
        argv: &[String],
        env: Vec<(String, String)>,
        taken: &[String],
        var: &dyn Fn(&str) -> Option<OsString>,
    ) -> Option<Self> {
        let serve = serve_args(argv);
        let dirs = OwnDirs::of(var)?;
        let (carried, by_hand) = env.into_iter().partition(|(name, _)| taken.contains(name));
        Some(Self {
            state_dir: serve.state_dir.clone().unwrap_or(dirs.state),
            config_dir: dirs.config,
            definition: Definition {
                serve,
                carried,
                by_hand,
            },
            running: false,
            detail: String::new(),
        })
    }
}

/// The flags `serve` gets on this command line, read by the CLI's own parser.
/// None of them for a command that isn't ours, such as a wrapper script.
#[cfg(any(target_os = "linux", target_os = "macos", windows, test))]
fn serve_args(argv: &[String]) -> ServeArgs {
    match Cli::try_parse_from(argv).ok().and_then(|cli| cli.command) {
        Some(Command::Serve(serve)) => serve,
        Some(Command::Service(ServiceArgs {
            command: ServiceCommand::Run(run),
        })) => run.serve,
        _ => ServeArgs::default(),
    }
}

/// Goes before the names of the variables an install took from a terminal, in
/// a comment of the definition. The next install updates those and tells them
/// apart from the ones somebody added by hand.
#[cfg(any(target_os = "linux", target_os = "macos", all(test, unix)))]
const TAKEN: &str = "Taken from the terminal by omp-pulse:";

#[cfg(any(target_os = "linux", target_os = "macos", all(test, unix)))]
fn taken_line(carried: &[(String, String)]) -> Option<String> {
    let names: Vec<&str> = carried.iter().map(|(name, _)| name.as_str()).collect();
    (!names.is_empty()).then(|| format!("{TAKEN} {}", names.join(" ")))
}

#[cfg(any(target_os = "linux", target_os = "macos", all(test, unix)))]
fn taken_names(definition: &str) -> Vec<String> {
    definition
        .lines()
        .filter_map(|line| line.split_once(TAKEN))
        .flat_map(|(_, names)| names.split_whitespace())
        .filter(|name| *name != "-->")
        .map(str::to_owned)
        .collect()
}

#[cfg(any(target_os = "macos", windows, test))]
fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

/// The state folder that holds this user's Pulse, when more than one could:
/// the service's own, the one this terminal's variables lead to, or the
/// platform's default. `None` when that is what a command uses anyway, or when
/// the terminal names the folder itself.
///
/// A terminal can have an `XDG_STATE_HOME` that the service never had, for
/// instance because it was exported after Pulse was set up. Commands that
/// followed the terminal alone found an empty folder, and a service installed
/// from there started with new keys: every phone had to pair again.
pub fn state_dir_in_use(service: Option<&Registered>) -> Option<PathBuf> {
    if paths::state_dir_is_named() {
        return None;
    }
    let terminal = OwnDirs::of(&|name| std::env::var_os(name))?.state;
    let default = OwnDirs::of(&|_| None)?.state;
    let chosen = choose_state_dir(
        service.map(|service| service.state_dir.as_path()),
        &terminal,
        &default,
    );
    (chosen != terminal).then(|| chosen.to_path_buf())
}

fn choose_state_dir<'a>(
    service: Option<&'a Path>,
    terminal: &'a Path,
    default: &'a Path,
) -> &'a Path {
    let first = |folders: [Option<&'a Path>; 3], holds: &dyn Fn(&Path) -> bool| {
        folders
            .into_iter()
            .flatten()
            .find(|dir| dir.is_dir() && holds(dir))
    };
    // A daemon that this terminal started is the one it means.
    let here_first = [Some(terminal), service, Some(default)];
    let service_first = [service, Some(terminal), Some(default)];
    first(here_first, &|dir| {
        paths::runtime_at(&dir.join("daemon.json")).is_some()
    })
    .or_else(|| {
        // A registry that can't be read counts: never start afresh beside it.
        first(service_first, &|dir| {
            DeviceRegistry::open(dir).map_or(true, |known| known.active_count() > 0)
        })
    })
    .or_else(|| first(service_first, &holds_credential))
    .unwrap_or(terminal)
}

fn holds_credential(state_dir: &Path) -> bool {
    state_dir.join("token").is_file()
}

/// Refuse to move the service to another state folder: the one it has holds
/// every pairing and the keys that phones get notifications with. This only
/// happens when a terminal names a folder of its own.
pub fn keeps_its_state(service: &Registered, state_dir: &Path) -> Result<(), String> {
    if paths::same_dir(&service.state_dir, state_dir) || !holds_credential(&service.state_dir) {
        return Ok(());
    }
    Err(format!(
        "The background service keeps its pairings in {}, but this terminal points Pulse to {}. \
         Nothing was changed.\n\
         To manage the service, unset OMP_PULSE_STATE_DIR here. To run a second Pulse with its \
         own pairings, use `omp-pulse serve`.",
        service.state_dir.display(),
        state_dir.display()
    ))
}

/// This program as the user's PATH names it, else where it really is.
///
/// Homebrew links it from a folder that carries the version, and an upgrade
/// deletes that folder. A service pointing into it no longer started.
fn own_exe() -> Result<PathBuf, String> {
    let exe =
        std::env::current_exe().map_err(|e| format!("cannot find this program's path: {e}"))?;
    let path = std::env::var_os("PATH").unwrap_or_default();
    Ok(name_on_path(&exe, &path).unwrap_or(exe))
}

fn name_on_path(exe: &Path, path: &std::ffi::OsStr) -> Option<PathBuf> {
    let real = exe.canonicalize().ok()?;
    let name = exe.file_name()?;
    std::env::split_paths(path)
        .map(|dir| dir.join(name))
        .find(|named| named.is_absolute() && named.canonicalize().is_ok_and(|to| to == real))
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn home() -> Result<PathBuf, String> {
    paths::home_dir().ok_or_else(|| "cannot find the home directory (set HOME)".to_string())
}

#[cfg(target_os = "linux")]
fn on_path(name: &str) -> bool {
    use std::os::unix::fs::PermissionsExt as _;
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path).any(|dir| {
        std::fs::metadata(dir.join(name))
            .is_ok_and(|file| file.is_file() && file.permissions().mode() & 0o111 != 0)
    })
}

/// A running process as the system has it.
#[cfg(any(target_os = "linux", all(test, unix)))]
struct Process {
    argv: Vec<String>,
    env: Vec<(String, String)>,
}

#[cfg(target_os = "linux")]
fn process(pid: u32) -> Option<Process> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let pid = Pid::from_u32(pid);
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing()
            .with_cmd(UpdateKind::Always)
            .with_environ(UpdateKind::Always),
    );
    let process = sys.process(pid)?;
    let text = |words: &[OsString]| -> Vec<String> {
        words
            .iter()
            .map(|word| word.to_string_lossy().into_owned())
            .collect()
    };
    Some(Process {
        argv: text(process.cmd()),
        env: pairs(&text(process.environ())),
    })
}

/// `NAME=value` words as pairs.
#[cfg(any(target_os = "linux", windows, test))]
fn pairs(words: &[String]) -> Vec<(String, String)> {
    words
        .iter()
        .filter_map(|word| word.split_once('='))
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect()
}

/// This account's security identifier, which names it to Task Scheduler
/// whatever the account is called.
#[cfg(windows)]
fn current_user() -> Option<String> {
    use std::fmt::Write as _;
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let pid = Pid::from_u32(std::process::id());
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing().with_user(UpdateKind::Always),
    );
    let user = sys.process(pid)?.user_id()?;
    // `to_string` panics when the conversion fails, which this type allows.
    let mut sid = String::new();
    write!(sid, "{}", **user).ok()?;
    Some(sid)
}

#[cfg(test)]
mod tests;
