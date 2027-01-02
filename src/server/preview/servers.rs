//! Which servers on this computer a chat may want to show: what listens on
//! loopback, which of it was started in the chat's project folder or by its
//! agent, and what its pages are called.
//!
//! Nobody has to name a port. An agent starts `vite` in the background and the
//! chat offers the page. Only servers of the chat itself are asked for a page;
//! of all others nothing is known but what is open.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::{
    body::{Body, to_bytes},
    extract::Request,
    http::header,
};
use futures_util::{
    FutureExt as _,
    future::{BoxFuture, Shared, join_all},
};
use serde::Serialize;
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tokio::time::timeout;

use super::{Preview, modules::Modules, page, wire};

/// The list does not wait longer for a page's name: a server that compiles its
/// first page takes its time, and is being warmed meanwhile.
const NAME_WITHIN: Duration = Duration::from_millis(1200);
/// A server that says nothing for this long is not warming up.
const GIVE_UP: Duration = Duration::from_secs(45);
/// A page may be given another title while its server runs on.
const LOOK_AGAIN: Duration = Duration::from_secs(5 * 60);
/// One that had nothing to say may have been busy.
const TRY_AGAIN: Duration = Duration::from_secs(30);
/// From here on the system picks the port, for a server that does not care which one it
/// gets: most often that of a test. Linux starts here, macOS and Windows at 49152.
const PICKED: u16 = 32768;
/// Such a server is asked when it is still there after this long. Tests count what their
/// servers are asked, and Pulse's two requests made some fail while a phone had the chat
/// open. Less than the phone waits until it looks again (`use-preview-servers.ts`).
const STAYS: Duration = Duration::from_secs(3);
/// How much of a page is read for its title and scripts.
const READ: usize = 512 * 1024;
/// A script longer than this is not read for its imports.
const LONGEST: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Server {
    pub port: u16,
    /// What its first page is called.
    pub title: Option<String>,
    /// The program: `node`, `python3`.
    pub program: Option<String>,
    /// Whether it answers with a page.
    pub page: bool,
    /// Whether it belongs to the chat that asks.
    pub mine: bool,
}

/// Something that listens on loopback. `id` is another one when a server was
/// restarted on its port.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Listener {
    port: u16,
    id: u64,
    pid: Option<u32>,
    /// Only reached when nothing answers on the same port over IPv4 (`wire::connect`).
    v6: bool,
}

/// A look at one server. Whoever asks while it lasts waits for the same one.
struct Look {
    id: u64,
    done: Shared<BoxFuture<'static, ()>>,
    until: Instant,
    /// None while it lasts, and if the server had nothing to say.
    seen: Option<Seen>,
}

struct Seen {
    page: bool,
    title: Option<String>,
    modules: Arc<Modules>,
}

/// What dev servers said about themselves, by port.
#[derive(Default)]
pub struct Servers {
    looks: Mutex<HashMap<u16, Look>>,
    /// Apart from the looks: a server that no chat claims can be opened too.
    tls: Mutex<HashMap<u16, (Instant, bool)>>,
    /// The scripts of a project are read whole, so one project at a time.
    following: tokio::sync::Mutex<()>,
    /// Since when that what listens now is known, by its port and `Listener::id`.
    met: Mutex<HashMap<(u16, u64), Instant>>,
}

fn lock<T>(of: &Mutex<T>) -> MutexGuard<'_, T> {
    of.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Servers {
    /// The ports of those in `open`, which is all that listens, that are there to stay.
    fn staying(&self, open: impl Iterator<Item = Listener>, now: Instant) -> HashSet<u16> {
        let mut met = lock(&self.met);
        let before = std::mem::take(&mut *met);
        let since = |known| before.get(&known).copied().unwrap_or(now);
        *met = open
            .map(|Listener { port, id, .. }| ((port, id), since((port, id))))
            .collect();
        let stays = |port, since| port < PICKED || now.duration_since(since) >= STAYS;
        met.iter()
            .filter(|((port, _), since)| stays(*port, **since))
            .map(|((port, _), _)| *port)
            .collect()
    }

    /// What came of a look, unless another server has taken the port since.
    fn change(&self, listener: Listener, change: impl FnOnce(&mut Look)) {
        if let Some(look) = lock(&self.looks).get_mut(&listener.port)
            && look.id == listener.id
        {
            change(look);
        }
    }

    /// What a page of this server imports, as far as it is known.
    pub fn modules(&self, port: u16) -> Arc<Modules> {
        let looks = lock(&self.looks);
        let seen = looks.get(&port).and_then(|look| look.seen.as_ref());
        seen.map_or_else(Arc::default, |seen| Arc::clone(&seen.modules))
    }

    /// It went away, or speaks differently now.
    pub fn forget(&self, port: u16) {
        lock(&self.looks).remove(&port);
        lock(&self.tls).remove(&port);
    }

    /// Whether to speak TLS with this server.
    pub async fn is_tls(&self, port: u16) -> bool {
        let is_recent = |(at, _): &(Instant, bool)| at.elapsed() < LOOK_AGAIN;
        let known = lock(&self.tls).get(&port).copied();
        if let Some((_, tls)) = known.filter(is_recent) {
            return tls;
        }
        let Ok(tls) = wire::speaks_tls(port).await else {
            return false;
        };
        let mut all = lock(&self.tls);
        all.retain(|_, known| is_recent(known));
        all.insert(port, (Instant::now(), tls));
        tls
    }
}

/// The servers of this computer: those of the chat `session` first, which has its
/// project in `project` and its agent in the process `agent`, and a newer page
/// before an older one.
pub async fn list(
    preview: &Arc<Preview>,
    session: &str,
    agent: Option<u32>,
    project: Option<PathBuf>,
) -> Vec<Server> {
    let session = PathBuf::from(session);
    let find = move || find(&session, agent, project.as_deref());
    let found = crate::task::spawn_blocking(find).await;
    let mut found = found.unwrap_or_default();
    found.retain(|(listener, _)| preview.may_show(listener.port));

    let open = found.iter().map(|(listener, _)| *listener);
    let staying = preview.servers.staying(open, Instant::now());
    let asked = found
        .iter()
        .filter(|(listener, program)| program.is_some() && staying.contains(&listener.port));
    let looks = asked.map(|(listener, _)| timeout(NAME_WITHIN, look_at(preview, *listener)));
    join_all(looks).await;

    let looks = lock(&preview.servers.looks);
    let mut servers: Vec<Server> = found
        .into_iter()
        .map(|(Listener { port, id, .. }, program)| {
            let mine = program.is_some();
            let look = looks.get(&port).filter(|look| mine && look.id == id);
            let seen = look.and_then(|look| look.seen.as_ref());
            Server {
                port,
                title: seen.and_then(|seen| seen.title.clone()),
                program,
                // One that is still at its first page is taken to have one.
                page: seen.map_or(mine && staying.contains(&port), |seen| seen.page),
                mine,
            }
        })
        .collect();
    servers.sort_by_key(|server| (!server.mine, !server.page));
    servers
}

/// Ask a server what it is, unless that is known or is being asked.
fn look_at(preview: &Arc<Preview>, listener: Listener) -> Shared<BoxFuture<'static, ()>> {
    let mut looks = lock(&preview.servers.looks);
    looks.retain(|_, look| Instant::now() < look.until);
    if let Some(look) = looks.get(&listener.port)
        && look.id == listener.id
    {
        return look.done.clone();
    }
    // A task of its own, so that it goes on when the list has stopped waiting.
    let task = crate::task::spawn(look(Arc::clone(preview), listener));
    let done = task.map(drop).boxed().shared();
    let look = Look {
        id: listener.id,
        done: done.clone(),
        until: Instant::now() + LOOK_AGAIN,
        seen: None,
    };
    looks.insert(listener.port, look);
    done
}

async fn look(preview: Arc<Preview>, listener: Listener) {
    let servers = &preview.servers;
    let answer = timeout(GIVE_UP, first_page(servers, listener.port)).await;
    let Ok(Some((seen, html))) = answer else {
        servers.change(listener, |look| look.until = Instant::now() + TRY_AGAIN);
        return;
    };
    servers.change(listener, |look| look.seen = Some(seen));
    // The list has the page's name now, and does not wait for this.
    let preview = Arc::clone(&preview);
    crate::task::spawn(async move {
        let servers = &preview.servers;
        let _turn = servers.following.lock().await;
        let tls = servers.is_tls(listener.port).await;
        let load = |path: String| async move { script(listener.port, tls, &path).await };
        if let Ok(modules) = timeout(GIVE_UP, Modules::of(&html, load)).await {
            servers.change(listener, |look| {
                if let Some(seen) = &mut look.seen {
                    seen.modules = Arc::new(modules);
                }
            });
        }
    });
}

fn ask(port: u16, path: &str, accept: &str) -> Option<Request> {
    Request::get(path)
        .header(header::HOST, format!("localhost:{port}"))
        .header(header::ACCEPT, accept)
        .header(header::USER_AGENT, "OMP Pulse")
        .body(Body::empty())
        .ok()
}

/// The text of a script, if that is what the server has at `path`.
async fn script(port: u16, tls: bool, path: &str) -> Option<String> {
    let answer = wire::send(port, tls, ask(port, path, "*/*")?).await.ok()?;
    let kind = answer.headers().get(header::CONTENT_TYPE)?.to_str().ok()?;
    if !answer.status().is_success() || !kind.contains("javascript") {
        return None;
    }
    let body = Body::new(answer.into_body());
    let text = to_bytes(body, LONGEST).await.ok()?;
    Some(String::from_utf8_lossy(&text).into_owned())
}

/// What a server has at its root: what it is, and its text if it is a page.
async fn first_page(servers: &Servers, port: u16) -> Option<(Seen, String)> {
    let seen = |page, title| Seen {
        page,
        title,
        modules: Arc::default(),
    };
    let tls = servers.is_tls(port).await;
    let request = ask(port, "/", "text/html,*/*;q=0.8")?;
    let Ok(answer) = wire::send(port, tls, request).await else {
        return Some((seen(false, None), String::new()));
    };
    if answer.status().is_redirection() {
        return Some((seen(true, None), String::new()));
    }
    let kind = answer.headers().get(header::CONTENT_TYPE);
    if !kind.is_some_and(|kind| kind.as_bytes().starts_with(b"text/html")) {
        return Some((seen(false, None), String::new()));
    }
    let html = to_bytes(Body::new(answer.into_body()), READ).await.ok()?;
    let html = String::from_utf8_lossy(&html).into_owned();
    Some((seen(true, page::title(&html)), html))
}

/// What omp tells every command that it runs: the file of the chat that it is for.
const RAN_FOR: &str = "PI_SESSION_FILE=";

/// Everything that listens, with its program if it belongs to the chat.
fn find(
    session: &Path,
    agent: Option<u32>,
    project: Option<&Path>,
) -> Vec<(Listener, Option<String>)> {
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .without_tasks()
            .with_cwd(UpdateKind::Always)
            .with_environ(UpdateKind::Always),
    );
    let running: HashMap<u32, Running> = system
        .processes()
        .iter()
        .map(|(pid, process)| {
            let mut told = process.environ().iter().filter_map(|told| told.to_str());
            let running = Running {
                parent: process.parent().map(sysinfo::Pid::as_u32),
                folder: process.cwd().map(Path::to_path_buf),
                chat: told.find_map(|told| told.strip_prefix(RAN_FOR).map(PathBuf::from)),
                started: process.start_time(),
                program: process.name().to_string_lossy().into_owned(),
            };
            (pid.as_u32(), running)
        })
        .collect();
    let project = project.and_then(|folder| folder.canonicalize().ok());
    let mine = of_chat(&running, session, agent, project.as_deref());
    let named = |listener: Listener| {
        let pid = listener.pid.filter(|pid| mine.contains(pid));
        let program = pid.and_then(|pid| Some(running.get(&pid)?.program.clone()));
        (listener, program)
    };
    let mut found: Vec<_> = reached(listeners(&mine)).into_iter().map(named).collect();
    newest_first(&mut found, &running);
    found
}

/// The listeners that a preview gets to. A port can have one on IPv4 and one on IPv6, of
/// one server or of two, and only the first is asked (`wire::connect`).
fn reached(mut open: Vec<Listener>) -> Vec<Listener> {
    open.sort_by_key(|listener| listener.v6);
    let mut ports = HashSet::new();
    open.retain(|listener| ports.insert(listener.port));
    open
}

/// Linux numbers its sockets per processor, so only the processes say which of two
/// servers came last. Those that start in the same second are told apart by their
/// numbers, which count up.
fn newest_first(found: &mut [(Listener, Option<String>)], running: &HashMap<u32, Running>) {
    found.sort_by_key(|(Listener { pid, .. }, _)| {
        let process = pid.and_then(|pid| running.get(&pid));
        std::cmp::Reverse((process.map(|process| process.started), *pid))
    });
}

struct Running {
    parent: Option<u32>,
    folder: Option<PathBuf>,
    /// The chat whose agent ran it, or what it came from.
    chat: Option<PathBuf>,
    /// In seconds.
    started: u64,
    program: String,
}

/// The processes that belong to a chat: what its agent started, and what runs in
/// its project folder, as a server that a person started there shows the same project.
///
/// Whose child a process is does not say enough. One that was sent to the background
/// has lost its parent, and omp runs services apart from every chat: a dev server that
/// an agent started in another checkout was never offered. But whatever a command of
/// omp's starts goes on naming the chat.
fn of_chat(
    running: &HashMap<u32, Running>,
    session: &Path,
    agent: Option<u32>,
    project: Option<&Path>,
) -> HashSet<u32> {
    // A helper of the agent has its own file, in a folder that is called as the chat's file is.
    let name = session.file_stem();
    let ran_for = |process: &Running| {
        let file = process.chat.iter().flat_map(|file| file.ancestors());
        file.filter_map(Path::file_stem)
            .any(|part| Some(part) == name)
    };
    // In the home folder everything would be of every chat.
    let home = crate::paths::home_dir().and_then(|home| home.canonicalize().ok());
    let project = project.filter(|folder| {
        folder.parent().is_some() && !home.as_deref().is_some_and(|home| home.starts_with(folder))
    });
    let started = |pid: u32| {
        let mut at = Some(pid);
        // As deep as no tree of processes is, should one ever lead back to itself.
        for _ in 0..64 {
            let Some(here) = at else { return false };
            if Some(here) == agent {
                return here != pid;
            }
            at = running.get(&here).and_then(|process| process.parent);
        }
        false
    };
    let browsers = ["chrom", "headless_shell", "firefox", "msedge"];
    running
        .iter()
        .filter(|(pid, process)| {
            // An agent's browser listens for the agent, and omp for its own parts.
            !browsers
                .iter()
                .any(|name| process.program.starts_with(name))
                && !process.program.starts_with("omp")
                && (ran_for(process)
                    || started(**pid)
                    || project.is_some_and(|project| {
                        let folder = process.folder.as_deref();
                        folder.is_some_and(|folder| folder.starts_with(project))
                    }))
        })
        .map(|(pid, _)| *pid)
        .collect()
}

/// What listens on loopback or everywhere, and who of `mine` does.
#[cfg(target_os = "linux")]
fn listeners(mine: &HashSet<u32>) -> Vec<Listener> {
    let tables: Vec<String> = ["/proc/net/tcp", "/proc/net/tcp6"]
        .iter()
        .filter_map(|table| std::fs::read_to_string(table).ok())
        .collect();
    if tables.is_empty() {
        return guesses(mine);
    }
    let mut owners: HashMap<u64, u32> = HashMap::new();
    for pid in mine {
        let files = std::fs::read_dir(format!("/proc/{pid}/fd"));
        let links = files.into_iter().flatten().flatten();
        for link in links.filter_map(|file| std::fs::read_link(file.path()).ok()) {
            let socket = link.to_str().and_then(|link| link.strip_prefix("socket:["));
            if let Some(inode) = socket.and_then(|rest| rest.trim_end_matches(']').parse().ok()) {
                owners.insert(inode, *pid);
            }
        }
    }
    let open = tables.iter().flat_map(|table| from_proc(table));
    open.map(|(port, inode, v6)| Listener {
        port,
        id: inode,
        pid: owners.get(&inode).copied(),
        v6,
    })
    .collect()
}

/// Port and inode of what a `/proc/net/tcp` table says is listening, and whether
/// that is the table of IPv6.
#[cfg(target_os = "linux")]
fn from_proc(table: &str) -> impl Iterator<Item = (u16, u64, bool)> {
    const LISTENING: &str = "0A";
    table.lines().skip(1).filter_map(|line| {
        let columns: Vec<&str> = line.split_whitespace().collect();
        let (address, port) = columns.get(1)?.split_once(':')?;
        let here = matches!(
            address,
            "0100007F"
                | "00000000"
                | "00000000000000000000000001000000"
                | "00000000000000000000000000000000"
        );
        let port = u16::from_str_radix(port, 16).ok()?;
        let listens = columns.get(3) == Some(&LISTENING) && here && port >= 1024;
        listens.then_some((port, columns.get(9)?.parse().ok()?, address.len() > 8))
    })
}

/// Android keeps the table of sockets from apps, so on the phone itself only
/// trying shows what is there. Everything in its Linux belongs to its chats.
#[cfg(target_os = "linux")]
fn guesses(mine: &HashSet<u32>) -> Vec<Listener> {
    const USUAL: [u16; 16] = [
        3000, 3001, 4000, 4173, 4200, 4321, 5000, 5173, 5174, 6006, 8000, 8001, 8080, 8081, 8888,
        9000,
    ];
    let open = |port: &u16| {
        let here = std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, *port));
        std::net::TcpStream::connect_timeout(&here, Duration::from_millis(100)).is_ok()
    };
    let pid = mine.iter().next().copied();
    USUAL
        .into_iter()
        .filter(open)
        .map(|port| Listener {
            port,
            id: 1,
            pid,
            v6: false,
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn listeners(_mine: &HashSet<u32>) -> Vec<Listener> {
    let asked = std::process::Command::new("/usr/sbin/lsof")
        .args(["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"])
        .output();
    asked.map_or_else(
        |_| Vec::new(),
        |said| from_lsof(&String::from_utf8_lossy(&said.stdout)),
    )
}

/// `lsof -Fpn`: a line `p<pid>` for each process, then `n<address>` for each of
/// its sockets.
#[cfg(any(target_os = "macos", test))]
fn from_lsof(said: &str) -> Vec<Listener> {
    let mut pid = None;
    let mut found = Vec::new();
    for line in said.lines() {
        if let Some(process) = line.strip_prefix('p') {
            pid = process.parse().ok();
        } else if let Some(address) = line.strip_prefix('n')
            && let Some(port) = open_here(address)
        {
            found.push(Listener {
                port,
                id: pid.unwrap_or(0).into(),
                pid,
                v6: address.starts_with('['),
            });
        }
    }
    found
}

#[cfg(windows)]
fn listeners(_mine: &HashSet<u32>) -> Vec<Listener> {
    let asked = std::process::Command::new("netstat")
        .args(["-ano"])
        .output();
    asked.map_or_else(
        |_| Vec::new(),
        |said| from_netstat(&String::from_utf8_lossy(&said.stdout)),
    )
}

/// `netstat -ano`. The word for "listening" is in the computer's language, but a
/// socket that listens is the one whose other end is port 0.
#[cfg(any(windows, test))]
fn from_netstat(said: &str) -> Vec<Listener> {
    said.lines()
        .filter_map(|line| {
            let columns: Vec<&str> = line.split_whitespace().collect();
            let [protocol, address, other, .., pid] = columns[..] else {
                return None;
            };
            let listens = protocol.eq_ignore_ascii_case("tcp") && other.ends_with(":0");
            let port = open_here(address).filter(|_| listens)?;
            let pid: u32 = pid.parse().ok()?;
            Some(Listener {
                port,
                id: pid.into(),
                pid: Some(pid),
                v6: address.starts_with('['),
            })
        })
        .collect()
}

/// The port of an address that loopback reaches.
#[cfg(any(windows, target_os = "macos", test))]
fn open_here(address: &str) -> Option<u16> {
    let (host, port) = address.rsplit_once(':')?;
    let here = matches!(host, "*" | "127.0.0.1" | "0.0.0.0" | "[::1]" | "[::]");
    port.parse().ok().filter(|port| here && *port >= 1024)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::preview::tests::{Fixture, dev_server};
    use axum::{Router, http::Method, response::Html, routing::any};
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn process(parent: u32, folder: &Path, program: &str) -> Running {
        Running {
            parent: Some(parent),
            folder: Some(folder.to_path_buf()),
            chat: None,
            started: 0,
            program: program.into(),
        }
    }

    #[test]
    fn a_chat_has_what_its_agent_started_and_what_runs_in_its_folder() {
        let root = std::env::temp_dir().join("projects");
        let (shop, other) = (root.join("shop"), root.join("other"));
        let chats = root.join("sessions");
        let apart = |chat| Running {
            chat: Some(chat),
            ..process(1, &other, "node")
        };
        let running = HashMap::from([
            (10, process(1, &shop, "omp")),
            (11, process(10, &other, "bash")),
            (12, process(11, &other, "node")),
            (13, process(1, &shop.join("web"), "node")),
            (14, process(1, &root.join("shop-two"), "node")),
            (15, process(10, &shop, "chrome")),
            (16, process(16, &other, "odd")),
            (17, apart(chats.join("a.jsonl"))),
            (18, apart(chats.join("a").join("Helper.jsonl"))),
            (19, apart(chats.join("b.jsonl"))),
        ]);
        let of = |agent, project: Option<&Path>| {
            let chat = of_chat(&running, &chats.join("a.jsonl"), agent, project);
            let mut pids: Vec<u32> = chat.into_iter().collect();
            pids.sort_unstable();
            pids
        };
        assert_eq!(of(Some(10), Some(&shop)), [11, 12, 13, 17, 18]);
        assert_eq!(of(None, Some(&shop)), [13, 17, 18]);
        assert_eq!(of(Some(10), None), [11, 12, 17, 18]);
        let root = shop.ancestors().last();
        assert_eq!(of(None, root), [17, 18], "the whole disk is no project");
    }

    #[test]
    fn the_server_that_started_last_is_offered_first() {
        let at = |started| Running {
            started,
            ..process(1, Path::new("shop"), "node")
        };
        let running = HashMap::from([(7, at(200)), (30, at(100)), (31, at(100))]);
        let listener = |port, id, pid| {
            let v6 = false;
            (Listener { port, id, pid, v6 }, None)
        };
        let mut found = [
            listener(1, 90, Some(30)),
            listener(2, 10, Some(31)),
            listener(3, 50, None),
            listener(4, 20, Some(7)),
        ];
        newest_first(&mut found, &running);
        assert_eq!(found.map(|(listener, _)| listener.port), [4, 2, 1, 3]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_says_what_listens_where_a_phone_can_be_taken() {
        let table = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 777 1 0 100 0 0 10 0
   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 778 1 0 100 0 0 10 0
   2: 0100007F:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 779 1 0 100 0 0 10 0
   3: 0501A8C0:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 780 1 0 100 0 0 10 0
   4: 0100007F:1435 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 781 1 0 20 4 30 10 -1";
        let found: Vec<_> = from_proc(table).collect();
        assert_eq!(found, [(5173, 777, false), (3000, 778, false)]);
    }

    #[test]
    fn a_mac_and_windows_say_it_in_their_own_way() {
        let listener = |port, pid: u32, v6| Listener {
            port,
            id: pid.into(),
            pid: Some(pid),
            v6,
        };
        let lsof = "p501\nf23\nn127.0.0.1:5173\nf24\nn[::1]:5173\np88\nf9\nn*:3000\nn192.168.1.5:8080\nn*:80\n";
        assert_eq!(
            from_lsof(lsof),
            [
                listener(5173, 501, false),
                listener(5173, 501, true),
                listener(3000, 88, false)
            ]
        );
        let netstat = "\r\nAktive Verbindungen\r\n\r\n  Proto  Lokale Adresse  Remoteadresse  Status  PID\r\n  TCP    127.0.0.1:5173         0.0.0.0:0              ABHÖREN         4711\r\n  TCP    127.0.0.1:5173         127.0.0.1:50000        HERGESTELLT     4711\r\n  TCP    [::]:3000              [::]:0                 ABHÖREN         12\r\n  UDP    0.0.0.0:5353           *:*                                    99\r\n";
        assert_eq!(
            from_netstat(netstat),
            [listener(5173, 4711, false), listener(3000, 12, true)]
        );
    }

    /// Somebody else's server on IPv4, and the chat's on IPv6 at the same port.
    #[test]
    fn what_a_preview_does_not_get_to_is_not_offered() {
        let listener = |port, pid, v6| Listener {
            port,
            id: 1,
            pid: Some(pid),
            v6,
        };
        let [mine, other, alone] = [
            listener(5173, 7, true),
            listener(5173, 8, false),
            listener(3000, 7, true),
        ];
        assert_eq!(reached(vec![mine, alone, other]), [other, alone]);
    }

    /// A page server on loopback in this very process, which is no child of ours.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_server_is_found_and_named_without_a_port() {
        let html = Html("<head><title>Roast &amp; Co</title></head>");
        let port = dev_server(Router::new().fallback(move || async move { html })).await;
        let found = listeners(&HashSet::from([std::process::id()]));
        let found = found.into_iter().find(|found| found.port == port).unwrap();
        assert_eq!((found.pid, found.v6), (Some(std::process::id()), false));
        let (seen, _) = first_page(&Servers::default(), port).await.unwrap();
        assert!(seen.page);
        assert_eq!(seen.title.as_deref(), Some("Roast & Co"));
    }

    /// The system picks the ports of a test's servers, and each lives for a moment.
    #[test]
    fn a_server_of_a_test_is_left_alone() {
        let servers = Servers::default();
        let listener = |port, id| Listener {
            port,
            id,
            pid: None,
            v6: false,
        };
        let staying = |open: [Listener; 2], now| {
            let mut ports = Vec::from_iter(servers.staying(open.into_iter(), now));
            ports.sort_unstable();
            ports
        };
        let start = Instant::now();
        let [vite, test, next] = [listener(5173, 1), listener(41753, 2), listener(41753, 3)];
        assert_eq!(staying([vite, test], start), [5173]);
        assert_eq!(staying([vite, test], start + STAYS), [5173, 41753]);
        // The server of the next test got the same port.
        assert_eq!(staying([vite, next], start + STAYS), [5173]);
    }

    /// Two phones have the chat open while the dev server compiles its first page.
    #[tokio::test]
    async fn a_server_is_asked_once_and_stays_known() {
        let asked = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&asked);
        let page = move |method: Method| {
            count.fetch_add(usize::from(method == Method::GET), Ordering::Relaxed);
            async { Html("<title>Shop</title>") }
        };
        let port = dev_server(Router::new().fallback(any(page))).await;
        let fixture = Fixture::new().await;
        let preview = &fixture.preview;
        let listener = |id| Listener {
            port,
            id,
            pid: None,
            v6: false,
        };
        let title = || {
            let looks = lock(&preview.servers.looks);
            looks[&port]
                .seen
                .as_ref()
                .and_then(|seen| seen.title.clone())
        };
        tokio::join!(look_at(preview, listener(1)), look_at(preview, listener(1)));
        assert_eq!(asked.load(Ordering::Relaxed), 1);
        // Opening it asks how it wants to be spoken to, which is no news of the page.
        lock(&preview.servers.tls).clear();
        assert!(!preview.servers.is_tls(port).await);
        look_at(preview, listener(1)).await;
        assert_eq!(asked.load(Ordering::Relaxed), 1);
        assert_eq!(title().as_deref(), Some("Shop"));
        // Another server on its port.
        look_at(preview, listener(2)).await;
        assert_eq!(asked.load(Ordering::Relaxed), 2);
    }
}
