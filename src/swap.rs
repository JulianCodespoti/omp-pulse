//! Replacing the running daemon with another build, without ending what it runs.
//!
//! WHY: a restart ends every agent the daemon hosts, so an update used to wait
//! for a moment when none was at work. With a few chats going there is no such
//! moment, and an update could wait for hours. Here the process stays and only
//! its program changes, by exec(2): the agents keep their parent, their pipes
//! stay open and connections wait in the listener's queue meanwhile. What the
//! daemon knows about its agents goes along in [`Baggage`].
//!
//! In order: the new build is asked whether it understands what it would be
//! given ([`check`]); no call to an agent is half done ([`Desk::quiet`]); sockets
//! are asked to dial again; the agents are handed over; exec. Until the new
//! program says [`arrived`] it has touched no agent, and whatever goes wrong
//! before that puts the old one back in place, agents and all ([`go_back`]).

use crate::omp::child::Agents;
use crate::omp::desktop::handover::{self as desktop, Links};
use crate::server::http::AppState;
use crate::types::ChildEvent;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::ffi::{CString, OsString};
use std::io::{Read as _, Seek as _, Write as _};
use std::os::fd::{AsRawFd as _, BorrowedFd, FromRawFd as _, OwnedFd, RawFd};
use std::os::unix::ffi::{OsStrExt as _, OsStringExt as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use tracing::{info, warn};

/// `<baggage file>,<program file>`, for the program that takes over.
const BAGGAGE: &str = "OMP_PULSE_SWAP";
/// Why the next program gave up, for the one that is back.
const CAME_BACK: &str = "OMP_PULSE_SWAP_FAILED";
/// How long the new program may take to get ready before the old one is put back.
const ARRIVE_WITHIN: Duration = Duration::from_secs(20);
/// How long the new build may take to say whether it understands the baggage.
const CHECK_WITHIN: Duration = Duration::from_secs(15);
/// How long an update waits for calls to agents to be over. They take moments,
/// except a shell command that a person started.
const QUIET_WITHIN: Duration = Duration::from_secs(15 * 60);
const LOOK_AGAIN: Duration = Duration::from_millis(25);
/// How long an update waits for requests that change something. One that takes
/// longer waits for something else, which has a reason of its own below.
const CHANGES_WITHIN: Duration = Duration::from_secs(10);

/// What one daemon leaves the next. Only the listener and the agents matter to
/// anything but looks, so nothing else in here can stop a swap.
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Baggage {
    listener: Option<RawFd>,
    pub agents: Agents,
    /// The terminals that are linked, and dial again.
    pub links: Links,
    pub states: Value,
    pub streams: Value,
    pub activity: Value,
    /// When the computer slept, as `(from, to)`.
    pub asleep: Vec<(u64, u64)>,
    pub alerts: Value,
    /// Messages that wait for a free agent.
    pub sends: Value,
    /// Chats that open on the computer once their turn is over.
    pub handoffs: Vec<String>,
}

impl Baggage {
    /// The ids of the messages that wait for a free agent.
    pub fn held_commands(&self) -> HashSet<String> {
        let sends = self.sends.as_array().into_iter().flatten();
        sends
            .filter_map(|send| send["commandId"].as_str().map(str::to_owned))
            .collect()
    }

    fn files(&self) -> impl Iterator<Item = RawFd> {
        self.listener.into_iter().chain(self.agents.files())
    }

    /// The port, which was never let go of.
    pub fn listener(&mut self) -> Result<std::net::TcpListener, String> {
        let file = self
            .listener
            .take()
            .ok_or("the last daemon left no listener")?;
        // SAFETY: open until this program has [`arrived`], and used before that.
        let port = unsafe { BorrowedFd::borrow_raw(file) };
        // Another handle on it: a start that fails closes its own, and the last
        // program needs one to come back to.
        port.try_clone_to_owned()
            .map(std::net::TcpListener::from)
            .and_then(|listener| listener.set_nonblocking(true).map(|()| listener))
            .map_err(|e| format!("the port that was handed over does not work: {e}"))
    }
}

/// The program files of a swap that has not been settled.
struct Underway {
    baggage: OwnedFd,
    /// The program that was here before.
    program: OwnedFd,
    files: Vec<RawFd>,
    /// One of these, which nobody else closes.
    _port: Option<OwnedFd>,
    /// This is that program, back again. There is nothing to go back to.
    back: bool,
}

static UNDERWAY: Mutex<Option<Underway>> = Mutex::new(None);
static LAST_FAILURE: OnceLock<String> = OnceLock::new();
/// Where this program was started from. A build replaces the file, and
/// `/proc/self/exe` then names one that is gone.
static PROGRAM: OnceLock<PathBuf> = OnceLock::new();

/// Take what the program before this one left, if there was one. To be called
/// first of all: the environment can only be changed while there is one thread,
/// and nothing may be started that would inherit the open files.
pub fn receive() -> Option<Baggage> {
    if let Ok(program) = std::env::current_exe() {
        let _ = PROGRAM.set(without_deleted(program));
    }
    let passed = std::env::var(BAGGAGE).ok()?;
    let failure = std::env::var(CAME_BACK).ok();
    // SAFETY: this is the only thread.
    unsafe {
        std::env::remove_var(BAGGAGE);
        std::env::remove_var(CAME_BACK);
    }
    let (baggage, program) = passed.split_once(',')?;
    let [baggage, program] = [baggage, program].map(|file| {
        let file = file.parse::<RawFd>().ok().filter(|file| *file > 2)?;
        inherit(file, false).ok()?;
        // SAFETY: named by the program before this one, which is gone.
        Some(unsafe { OwnedFd::from_raw_fd(file) })
    });
    let (baggage, program) = (baggage?, program?);
    let read = read(&baggage);
    let files = match &read {
        Ok(baggage) => baggage.files().collect(),
        Err(_) => Vec::new(),
    };
    for file in &files {
        let _ = inherit(*file, false);
    }
    let port = read.as_ref().ok().and_then(|baggage| baggage.listener);
    *underway() = Some(Underway {
        baggage,
        program,
        files,
        // SAFETY: left open for this program by the last one, which is gone.
        _port: port.map(|file| unsafe { OwnedFd::from_raw_fd(file) }),
        back: failure.is_some(),
    });
    if let Some(failure) = failure {
        let _ = LAST_FAILURE.set(failure);
    }
    match read {
        Ok(baggage) => Some(baggage),
        Err(error) => {
            go_back(&error);
            None
        }
    }
}

fn read(file: &OwnedFd) -> Result<Baggage, String> {
    let mut file = std::fs::File::from(file.try_clone().map_err(|e| e.to_string())?);
    let mut text = Vec::new();
    file.rewind()
        .and_then(|()| file.read_to_end(&mut text))
        .map_err(|e| format!("cannot read what the last daemon left: {e}"))?;
    parse(&text)
}

fn parse(text: &[u8]) -> Result<Baggage, String> {
    serde_json::from_slice(text)
        .map_err(|e| format!("does not understand what this daemon knows about its agents: {e}"))
}

fn underway() -> std::sync::MutexGuard<'static, Option<Underway>> {
    UNDERWAY.lock().unwrap_or_else(|p| p.into_inner())
}

/// Go back to the last program unless this one [`arrived`] in time.
pub fn watch_over_arrival() {
    if underway().is_none() {
        return;
    }
    std::thread::spawn(|| {
        std::thread::sleep(ARRIVE_WITHIN);
        go_back("it was not ready in time");
    });
}

/// This program works, and is about to talk to the agents: there is no way back
/// from here.
pub fn arrived() {
    if let Some(underway) = underway().take() {
        match LAST_FAILURE.get().filter(|_| underway.back) {
            Some(error) => warn!(error, "the new build did not start; this one is back"),
            None => info!("took over from the last build"),
        }
    }
}

/// Put the last program back in place, if this one has not [`arrived`]. Returns
/// only when there is none, or when it cannot be started either: macOS cannot
/// start a program from an open file, so there the check before is all there is.
pub fn go_back(why: &str) {
    // Held until this process is another program: a panic and the clock can both
    // come here.
    let guard = underway();
    let Some(last) = guard.as_ref().filter(|last| !last.back) else {
        return;
    };
    eprintln!("omp-pulse: the new build did not start ({why}); going back to the last one");
    let program = format!("/proc/self/fd/{}", last.program.as_raw_fd());
    let files = last.files.iter().copied();
    let passed = [last.baggage.as_raw_fd(), last.program.as_raw_fd()];
    for file in files.chain(passed) {
        let _ = inherit(file, true);
    }
    let error = exec(
        Path::new(&program),
        &[
            (BAGGAGE, format!("{},{}", passed[0], passed[1])),
            (CAME_BACK, why.to_owned()),
        ],
    );
    eprintln!("omp-pulse: cannot go back either: {error}");
}

/// Whether `file` stays open in the program that takes this one's place.
fn inherit(file: RawFd, inherit: bool) -> std::io::Result<()> {
    let flags = if inherit { 0 } else { libc::FD_CLOEXEC };
    // SAFETY: fcntl(2) with F_SETFD takes plain integers and touches no memory.
    match unsafe { libc::fcntl(file, libc::F_SETFD, flags) } {
        -1 => Err(std::io::Error::last_os_error()),
        _ => Ok(()),
    }
}

/// Become `program`, with the arguments this one has. Returns only when that
/// fails, with nothing changed. `Command::exec` would have reset SIGPIPE by then.
fn exec(program: &Path, extra: &[(&str, String)]) -> std::io::Error {
    let entry = |key: OsString, value: OsString| {
        let mut entry = key.into_vec();
        entry.push(b'=');
        entry.extend(value.into_vec());
        CString::new(entry)
    };
    let environment = std::env::vars_os()
        .filter(|(key, _)| key != BAGGAGE && key != CAME_BACK)
        .map(|(key, value)| entry(key, value))
        .chain(
            extra
                .iter()
                .map(|(key, value)| entry((*key).into(), value.replace('\0', " ").into())),
        );
    let arguments = std::env::args_os().map(|argument| CString::new(argument.into_vec()));
    let made = (|| {
        Ok::<_, std::ffi::NulError>((
            CString::new(program.as_os_str().as_bytes())?,
            arguments.collect::<Result<Vec<_>, _>>()?,
            environment.collect::<Result<Vec<_>, _>>()?,
        ))
    })();
    let (program, arguments, environment) = match made {
        Ok(made) => made,
        Err(error) => return error.into(),
    };
    let pointers = |list: &[CString]| {
        let ends = std::iter::once(std::ptr::null());
        list.iter()
            .map(|text| text.as_ptr())
            .chain(ends)
            .collect::<Vec<_>>()
    };
    let (arguments, environment) = (pointers(&arguments), pointers(&environment));
    // SAFETY: both lists end in a null pointer, and every other one points into
    // a CString that lives until the end of this function.
    unsafe { libc::execve(program.as_ptr(), arguments.as_ptr(), environment.as_ptr()) };
    std::io::Error::last_os_error()
}

fn without_deleted(program: PathBuf) -> PathBuf {
    let path = program.as_os_str().as_bytes();
    match path.strip_suffix(b" (deleted)") {
        Some(path) => PathBuf::from(OsString::from_vec(path.to_vec())),
        None => program,
    }
}

/// What the new build says on `omp-pulse can-take-over`, given the baggage the
/// running one would leave it.
///
/// # Errors
///
/// Why it cannot.
pub fn can_take_over() -> Result<(), String> {
    let mut text = Vec::new();
    std::io::stdin()
        .read_to_end(&mut text)
        .map_err(|e| e.to_string())?;
    parse(&text).map(|_| ())
}

/// Where the running daemon's updates are asked for and followed.
#[derive(Default)]
pub struct Desk {
    /// Requests under way that change something.
    changes: AtomicUsize,
    asked: Notify,
    progress: Mutex<Progress>,
}

#[derive(Clone, Default)]
enum Progress {
    #[default]
    None,
    /// For this to be over, since then.
    Waiting(String, Instant),
    Failed(String),
}

/// A request that changes something, until it has been answered.
pub struct Change(Arc<Desk>);

impl Drop for Change {
    fn drop(&mut self) {
        self.0.changes.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Desk {
    pub fn change(self: &Arc<Self>) -> Change {
        self.changes.fetch_add(1, Ordering::SeqCst);
        Change(Arc::clone(self))
    }

    fn busy(&self, state: &AppState, waited: Duration) -> Option<String> {
        if waited < CHANGES_WITHIN && self.changes.load(Ordering::SeqCst) > 0 {
            return Some("a request that changes something".to_string());
        }
        on_its_way(state)
            .or_else(|| state.children.in_transit())
            .or_else(|| {
                // These run in processes of their own, which this one reads from.
                let other = state.children.other_work()
                    || crate::omp::admin::working()
                    || crate::plugins::action_running();
                other.then(|| "dictation, an install or a plugin".to_string())
            })
    }

    fn progress(&self) -> std::sync::MutexGuard<'_, Progress> {
        self.progress.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn status(&self) -> Value {
        match &*self.progress() {
            Progress::Waiting(reason, _) => json!({ "state": "waiting", "for": reason }),
            Progress::Failed(error) => json!({ "state": "failed", "error": error }),
            Progress::None => match LAST_FAILURE.get() {
                Some(error) => json!({ "state": "failed", "error": error }),
                None => json!({ "state": "none" }),
            },
        }
    }

    pub fn ask(&self) {
        *self.progress() = Progress::Waiting("its turn".to_string(), Instant::now());
        self.asked.notify_one();
    }

    /// Something began at the last moment: wait for that as well.
    pub fn ask_again(&self, reason: String) {
        info!(reason, "not yet");
        if let Progress::Waiting(what, _) = &mut *self.progress() {
            *what = reason;
        }
        self.asked.notify_one();
    }

    pub fn failed(&self, error: String) {
        warn!(%error, "stayed on this build");
        *self.progress() = Progress::Failed(error);
    }

    /// Resolves when an update was asked for and no call to an agent is under
    /// way. Whether agents are at work makes no difference.
    pub async fn quiet(&self, state: &AppState) {
        loop {
            self.asked.notified().await;
            loop {
                let Progress::Waiting(_, since) = *self.progress() else {
                    break;
                };
                let Some(reason) = self.busy(state, since.elapsed()) else {
                    return;
                };
                if since.elapsed() > QUIET_WITHIN {
                    self.failed(format!("still waiting for {reason}"));
                    break;
                }
                *self.progress() = Progress::Waiting(reason, since);
                tokio::time::sleep(LOOK_AGAIN).await;
            }
        }
    }
}

/// What was begun for a person and is between two places.
fn on_its_way(state: &AppState) -> Option<String> {
    if crate::server::http::sends_under_way() {
        return Some("a message that is being sent".to_string());
    }
    let opening = state.desktop_handoffs.opening();
    opening.then(|| "a chat that is opening on the computer".to_string())
}

/// Whether the build that is installed where this one was can take over.
///
/// # Errors
///
/// Why not. The daemon goes on as it was.
pub async fn check(state: &AppState) -> Result<(), String> {
    let program = PROGRAM.get().ok_or("this program's file is not known")?;
    let baggage = Baggage {
        agents: state.children.rehearse(),
        ..Baggage::default()
    };
    let text = serde_json::to_vec(&baggage).map_err(|e| e.to_string())?;
    let mut asked = tokio::process::Command::new(program)
        .arg("can-take-over")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("cannot start {}: {e}", program.display()))?;
    let answer = async {
        if let Some(mut stdin) = asked.stdin.take() {
            use tokio::io::AsyncWriteExt as _;
            // One that does not read it says why on stderr.
            let _ = stdin.write_all(&text).await;
        }
        asked.wait_with_output().await
    };
    let answer = tokio::time::timeout(CHECK_WITHIN, answer)
        .await
        .map_err(|_| "the new build does not answer".to_string())?
        .map_err(|e| e.to_string())?;
    if answer.status.success() {
        return Ok(());
    }
    let why = String::from_utf8_lossy(&answer.stderr);
    let why = why.lines().find(|line| !line.trim().is_empty());
    Err(format!(
        "the new build cannot take over: {}",
        why.unwrap_or("it does not say why").trim()
    ))
}

/// Hand everything to the build that is installed where this one was, and become
/// it. Requests must have ended by now.
/// `stopping` says whether this daemon was told to stop in the meantime, which the
/// next one would not hear of.
///
/// Returns why this program is still here, listening to its agents as before.
pub async fn leave(
    state: &AppState,
    listener: BorrowedFd<'_>,
    stopping: impl Fn() -> bool,
) -> Stayed {
    let handed = match state.children.hand_over().await {
        Ok(handed) => handed,
        Err(reason) => return Stayed::Busy(reason),
    };
    let why = match depart(state, listener, &handed.agents, stopping).await {
        Ok(never) => match never {},
        Err(why) => why,
    };
    state.children.keep(handed);
    why
}

/// Why this program did not leave.
pub enum Stayed {
    /// Something began at the last moment, and is over in a moment too.
    Busy(String),
    Failed(String),
}

impl From<String> for Stayed {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

impl From<&str> for Stayed {
    fn from(error: &str) -> Self {
        Self::Failed(error.to_owned())
    }
}

async fn depart(
    state: &AppState,
    listener: BorrowedFd<'_>,
    agents: &Agents,
    stopping: impl Fn() -> bool,
) -> Result<std::convert::Infallible, Stayed> {
    let program = PROGRAM.get().ok_or("this program's file is not known")?;
    // What the agents said last is still on its way to the phones, the alerts
    // and the journal.
    let routed = Arc::new(Notify::new());
    let _ = state
        .children
        .event_sender()
        .send(ChildEvent::Reached(Arc::clone(&routed)));
    tokio::time::timeout(Duration::from_secs(5), routed.notified())
        .await
        .map_err(|_| "what the agents said last was not dealt with".to_string())?;
    state.push.closed().await;

    // In this order: one that stops waiting after the first line is sent by the
    // next daemon, as no agent takes it from this one any more.
    let sends = crate::server::http::held_sends();
    let handoffs = state.desktop_handoffs.waiting();
    if let Some(reason) = on_its_way(state) {
        return Err(Stayed::Busy(reason));
    }
    let links = desktop::carry();
    let mut sessions = links.sessions();
    sessions.extend(agents.sessions());
    let section = |value: Result<Value, serde_json::Error>| value.unwrap_or_default();
    let baggage = json!({
        "listener": listener.as_raw_fd(),
        "agents": agents,
        "links": links,
        "states": section(serde_json::to_value(state.session_states.carry(&sessions))),
        "streams": state.hub.carry_streams(&sessions),
        "activity": crate::authority::activity::carry(&sessions),
        "asleep": crate::authority::activity::asleep(),
        "alerts": state.push.carry(),
        "sends": sends,
        "handoffs": handoffs,
    });
    let baggage = write(&state.cfg.state_dir, &baggage)
        .map_err(|e| format!("cannot write down what this daemon knows: {e}"))?;
    let current = std::fs::File::open("/proc/self/exe")
        .or_else(|_| std::fs::File::open(program))
        .map_err(|e| format!("cannot keep this build to go back to: {e}"))?;
    crate::telemetry::flush();

    let files = agents.files().chain([
        listener.as_raw_fd(),
        baggage.as_raw_fd(),
        current.as_raw_fd(),
    ]);
    let files: Vec<RawFd> = files.collect();
    for file in &files {
        inherit(*file, true).map_err(|e| format!("cannot pass on an open file: {e}"))?;
    }
    let passed = format!("{},{}", baggage.as_raw_fd(), current.as_raw_fd());
    if stopping() {
        return Err("this daemon was told to stop".into());
    }
    info!(program = %program.display(), chats = sessions.len(), "making way for another build");
    let error = exec(program, &[(BAGGAGE, passed)]);
    for file in files {
        let _ = inherit(file, false);
    }
    Err(format!("cannot start {}: {error}", program.display()).into())
}

/// A file without a name: it holds questions from chats, and must not be found by
/// a later daemon.
fn write(state_dir: &Path, baggage: &Value) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt as _;
    let path = state_dir.join(format!("swap.{}.json", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?;
    std::fs::remove_file(&path)?;
    serde_json::to_writer(std::io::BufWriter::new(&mut file), baggage)?;
    file.flush()?;
    Ok(file)
}

#[cfg(test)]
mod tests;
