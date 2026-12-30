//! The other computers whose chats Director sees and acts on, and, on such a
//! computer, where Director lives.
//!
//! The phone has one list of the chats of all computers, and each of them had a
//! Director that knew only its own: asked how things stood, it left out half of
//! them. Now it lives on one computer, which pairs with every other as a phone does,
//! with a code that works once, for a credential that either side takes back. Only
//! this computer calls. The others need not reach it.
//!
//! How a chat stands comes over as its own computer has read it (`Chat` and
//! `Story`), and of the stories only those that have changed. So the note, the
//! search, the jobs and the drafts treat all chats alike, and what a computer that is
//! off had is told as it was last.
//!
//! A chat of another computer goes by `pulse://<computer>/<its path there>`.

use super::director_brief::{Chat, Place, Reach};
use super::director_room::Room;
use crate::sessions::jsonl::Story;
use crate::telemetry::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

const FILE: &str = "computers.json";
const HOME: &str = "home.json";
const SCHEME: &str = "pulse://";
/// How many chats come with their story. The search reads as many (`director_talk.rs`).
pub const STORIES: usize = 30;
const CONNECT: Duration = Duration::from_secs(3);
/// The first answer holds the story of every recent chat.
const READ: Duration = Duration::from_secs(20);
const ACT: Duration = Duration::from_secs(25);
/// Director answers with what it has when a computer takes longer than this, and has
/// the rest for the next question.
const WAIT: Duration = Duration::from_millis(1_500);
/// The same for one that did not answer the last time.
const WAIT_AWAY: Duration = Duration::from_millis(150);
/// Until then one that did not answer is not asked again for each thing.
const AWAY: Duration = Duration::from_secs(10);
const MOST_BYTES: u64 = 48 * 1024 * 1024;

/// What is kept of a computer this one directs.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Linked {
    id: String,
    name: String,
    url: String,
    token: String,
    /// What this computer is called there, to be able to leave.
    device: String,
}

/// A story, and the state of the file that it was read from.
struct Known {
    mark: String,
    story: Arc<Story>,
}

/// The chats of another computer as they were last read.
#[derive(Default)]
struct Read {
    chats: Vec<Chat>,
    stories: HashMap<String, Known>,
    asleep: Vec<(u64, u64)>,
    room: Option<Room>,
    /// When (epoch ms), and when that was asked for.
    at: Option<u64>,
    asked: Option<Instant>,
    trouble: Option<Trouble>,
}

/// Why a computer did not do what it was asked.
#[derive(Debug, Clone, Copy)]
enum Trouble {
    /// It is off, asleep or out of reach.
    Away(Instant),
    /// It has taken the credential back.
    Refused,
}

pub struct Computer {
    linked: Linked,
    agent: ureq::Agent,
    read: Mutex<Read>,
    /// One question at a time: whoever comes meanwhile gets the same answer.
    asking: tokio::sync::Mutex<()>,
}

/// What a computer answered.
pub struct Reply {
    pub status: u16,
    pub body: Vec<u8>,
}

pub struct Computers {
    state_dir: PathBuf,
    all: Mutex<Vec<Arc<Computer>>>,
}

/// A row of `POST /api/director/stand`.
#[derive(Deserialize)]
struct Row {
    chat: Chat,
    #[serde(default)]
    mark: String,
    #[serde(default)]
    story: Option<Story>,
}

#[derive(Deserialize)]
struct Stand {
    chats: Vec<Row>,
    #[serde(default)]
    asleep: Vec<(u64, u64)>,
    room: Option<Room>,
}

/// The chats of other computers as one question sees them, whatever is read
/// meanwhile.
#[derive(Default)]
pub struct Others {
    pub chats: Vec<Chat>,
    stories: HashMap<String, Arc<Story>>,
    pub places: Vec<Place>,
}

impl Others {
    pub fn story(&self, path: &str) -> Option<&Arc<Story>> {
        self.stories.get(path)
    }
}

/// The computer and the path there of a chat that is on another one.
pub fn elsewhere(path: &str) -> Option<(&str, &str)> {
    path.strip_prefix(SCHEME)?.split_once('/')
}

/// How a chat of another computer is called on this one.
pub fn on(computer: &str, path: &str) -> String {
    format!("{SCHEME}{computer}/{path}")
}

/// What a computer is called: the first part of its address, as on the phone
/// (`computerName` in `session-format.ts`).
pub fn name_of(url: &str) -> String {
    let host = url.split_once("://").map_or(url, |(_, rest)| rest);
    let host = host.split(['/', '?', '#']).next().unwrap_or(host);
    let host = host.rsplit_once('@').map_or(host, |(_, host)| host);
    let bare = host.rsplit_once(':').map_or(host, |(name, port)| {
        if port.parse::<u16>().is_ok() {
            name
        } else {
            host
        }
    });
    if bare.parse::<std::net::Ipv4Addr>().is_ok() || bare.starts_with('[') {
        return bare.to_owned();
    }
    bare.split('.').next().unwrap_or(bare).to_owned()
}

/// The address and the code of a pairing link (`https://host/app/#pair=CODE`).
fn parse_link(link: &str) -> Result<(String, String), String> {
    let wrong = || {
        "That is not a pairing link. `omp-pulse pair --role control` on the other computer prints one."
            .to_owned()
    };
    let link = link.trim();
    let (address, code) = link.split_once("#pair=").ok_or_else(wrong)?;
    let secure = address.starts_with("https://") || address.starts_with("http://");
    let base = address.trim_end_matches('/').trim_end_matches("/app");
    let host = name_of(base);
    let hex = !code.is_empty() && code.bytes().all(|byte| byte.is_ascii_alphanumeric());
    if !secure || !hex || host.is_empty() {
        return Err(wrong());
    }
    Ok((base.to_owned(), code.to_owned()))
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(CONNECT))
        // The credential goes to the address that it is for, and nowhere else.
        .max_redirects(0)
        .http_status_as_error(false)
        .build()
        .new_agent()
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn ask(
    agent: &ureq::Agent,
    url: &str,
    token: Option<&str>,
    method: &str,
    body: Option<&[u8]>,
    limit: Duration,
) -> Result<Reply, ureq::Error> {
    let mut request = ureq::http::Request::builder()
        .method(method)
        .uri(url)
        .header("accept", "application/json");
    if let Some(token) = token {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    if body.is_some() {
        request = request.header("content-type", "application/json");
    }
    let request = request.body(body.unwrap_or_default())?;
    let request = agent
        .configure_request(request)
        .timeout_global(Some(limit))
        .allow_non_standard_methods(true)
        .build();
    let mut response = agent.run(request)?;
    let status = response.status().as_u16();
    let body = response.body_mut().with_config().limit(MOST_BYTES);
    Ok(Reply {
        status,
        body: body.read_to_vec()?,
    })
}

/// An answer that is an object, or why there is none.
fn object(reply: &Reply) -> Result<Value, String> {
    let said: Value = serde_json::from_slice(&reply.body).unwrap_or_default();
    if (200..300).contains(&reply.status) && said["ok"] == true {
        return Ok(said);
    }
    let error = said["error"].as_str().map(str::to_owned);
    Err(error.unwrap_or_else(|| format!("it answered {}", reply.status)))
}

impl Computer {
    fn new(linked: Linked) -> Arc<Self> {
        Arc::new(Self {
            linked,
            agent: agent(),
            read: Mutex::default(),
            asking: tokio::sync::Mutex::default(),
        })
    }

    pub fn name(&self) -> &str {
        &self.linked.name
    }

    /// Ask it for something of its API: `path` with its query.
    ///
    /// # Errors
    ///
    /// A sentence saying why nobody answered.
    pub fn call(&self, method: &str, path: &str, body: Option<&[u8]>) -> Result<Reply, String> {
        let away =
            matches!(lock(&self.read).trouble, Some(Trouble::Away(at)) if at.elapsed() < AWAY);
        if away {
            return Err(self.out_of_reach());
        }
        self.send(method, path, body, ACT)
    }

    fn out_of_reach(&self) -> String {
        format!("{} is out of reach. It may be off or asleep.", self.name())
    }

    fn send(
        &self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
        limit: Duration,
    ) -> Result<Reply, String> {
        let url = format!("{}/api/{path}", self.linked.url);
        let token = Some(self.linked.token.as_str());
        match ask(&self.agent, &url, token, method, body, limit) {
            // Passed on as it is, the phone would take it for its own credential and
            // ask for a new pairing.
            Ok(reply) if reply.status == 401 => {
                lock(&self.read).trouble = Some(Trouble::Refused);
                Err(format!(
                    "{} no longer lets Director in. Pair the two again.",
                    self.name()
                ))
            }
            Ok(reply) => {
                lock(&self.read).trouble = None;
                Ok(reply)
            }
            Err(error) => {
                tracing::info!(computer = %self.linked.id, %error, "a computer did not answer");
                lock(&self.read).trouble = Some(Trouble::Away(Instant::now()));
                Err(self.out_of_reach())
            }
        }
    }

    /// Read how its chats stand, if nobody has since `asked`.
    async fn bring_up_to_date(self: Arc<Self>, asked: Instant) {
        let _one_at_a_time = self.asking.lock().await;
        if lock(&self.read).asked.is_some_and(|at| at >= asked) {
            return;
        }
        let computer = Arc::clone(&self);
        let _ = crate::task::spawn_blocking(move || computer.read_chats()).await;
    }

    fn read_chats(&self) {
        let began = Instant::now();
        let known: HashMap<String, String> = {
            let read = lock(&self.read);
            let known = read.stories.iter();
            known
                .map(|(path, known)| (path.clone(), known.mark.clone()))
                .collect()
        };
        let body = json!({ "known": known }).to_string();
        let answer = self.send("POST", "director/stand", Some(body.as_bytes()), READ);
        let Ok(reply) = answer else {
            return;
        };
        let stand = match (reply.status, serde_json::from_slice::<Stand>(&reply.body)) {
            (200, Ok(stand)) => stand,
            (status, _) => {
                tracing::warn!(computer = %self.linked.id, status, "a computer could not tell how its chats stand");
                lock(&self.read).trouble = Some(Trouble::Away(Instant::now()));
                return;
            }
        };
        let mut read = lock(&self.read);
        let mut before = std::mem::take(&mut read.stories);
        read.chats.clear();
        for Row { chat, mark, story } in stand.chats {
            let known = match story {
                Some(story) => Some(Known {
                    mark,
                    story: Arc::new(story),
                }),
                None => before.remove(&chat.path).filter(|known| known.mark == mark),
            };
            if let Some(known) = known {
                read.stories.insert(chat.path.clone(), known);
            }
            read.chats.push(chat);
        }
        read.asleep = stand.asleep;
        read.room = stand.room;
        read.at = Some(now_ms());
        read.asked = Some(began);
    }

    /// Whether it answered the last time.
    fn answers(&self) -> bool {
        lock(&self.read).trouble.is_none()
    }

    fn reach(read: &Read) -> Reach {
        match (read.trouble, read.at) {
            (Some(Trouble::Refused), _) => Reach::Refused,
            (Some(Trouble::Away(_)), Some(at)) => Reach::Since(at),
            (_, None) => Reach::Never,
            (None, Some(_)) => Reach::Now,
        }
    }

    fn add_to(&self, others: &mut Others, now: u64, late: bool) {
        let read = lock(&self.read);
        // One that has just gone to sleep refuses nothing, it is only silent: what is
        // known of it is from before, and must not be told as how it is now.
        let reach = match (Self::reach(&read), read.at) {
            (Reach::Now, Some(at)) if late => Reach::Since(at),
            (reach, _) => reach,
        };
        let mut asleep = read.asleep.clone();
        // What nobody can see is not silence.
        if let Reach::Since(at) = reach {
            asleep.push((at, now));
        }
        others.places.push(Place {
            name: self.name().to_owned(),
            asleep,
            reach,
            room: read.room.clone(),
        });
        if reach == Reach::Refused {
            return;
        }
        let id = &self.linked.id;
        for chat in &read.chats {
            let path = on(id, &chat.path);
            if let Some(known) = read.stories.get(&chat.path) {
                others
                    .stories
                    .insert(path.clone(), Arc::clone(&known.story));
            }
            others.chats.push(Chat {
                path,
                computer: self.name().to_owned(),
                ..chat.clone()
            });
        }
    }
}

impl Computers {
    /// The computers that this one directs, as they were kept.
    pub fn open(state_dir: &Path) -> Self {
        let linked = read_linked(state_dir).unwrap_or_else(|error| {
            // Nothing is lost: it is not written again before it can be read.
            tracing::error!(%error, "the other computers are unknown");
            Vec::new()
        });
        Self {
            state_dir: state_dir.to_owned(),
            all: Mutex::new(linked.into_iter().map(Computer::new).collect()),
        }
    }

    pub fn all(&self) -> Vec<Arc<Computer>> {
        lock(&self.all).clone()
    }

    pub fn get(&self, id: &str) -> Option<Arc<Computer>> {
        let all = lock(&self.all);
        all.iter().find(|one| one.linked.id == id).cloned()
    }

    /// The computer that a chat of another one is on, and its path there.
    pub fn of<'a>(&self, path: &'a str) -> Option<(Arc<Computer>, &'a str)> {
        let (id, path) = elsewhere(path)?;
        Some((self.get(id)?, path))
    }

    /// Draft polling needs only a few stories, not a copy of every linked chat.
    pub fn known_story(&self, path: &str) -> Option<Arc<Story>> {
        let (computer, local) = self.of(path)?;
        let read = lock(&computer.read);
        if Computer::reach(&read) == Reach::Refused {
            return None;
        }
        read.stories
            .get(local)
            .map(|known| Arc::clone(&known.story))
    }

    /// Share an overlapping read with the roster; don't make the drawer wait.
    pub fn refresh_for_draft(&self, id: &str) {
        let Some(computer) = self.get(id) else { return };
        match lock(&computer.read).trouble {
            Some(Trouble::Refused) => return,
            Some(Trouble::Away(at)) if at.elapsed() < AWAY => return,
            _ => {}
        }
        crate::task::spawn(computer.bring_up_to_date(Instant::now()));
    }

    /// The other computers' chats as they are now, or as they were when a computer
    /// takes too long.
    pub async fn chats(&self) -> Others {
        let asked = Instant::now();
        let all = self.all();
        let reads = all.iter().map(|computer| {
            let wait = if computer.answers() { WAIT } else { WAIT_AWAY };
            let read = crate::task::spawn(Arc::clone(computer).bring_up_to_date(asked));
            // Not ended when it takes longer: the next question has it.
            async move { tokio::time::timeout(wait, read).await.is_err() }
        });
        let late = futures_util::future::join_all(reads).await;
        Self::told(all.iter().zip(late))
    }

    /// The same without asking anybody.
    pub fn known(&self) -> Others {
        Self::told(self.all().iter().map(|computer| (computer, false)))
    }

    /// `late`: it was asked just now, and has yet to answer.
    fn told<'a>(all: impl Iterator<Item = (&'a Arc<Computer>, bool)>) -> Others {
        let mut others = Others::default();
        let now = now_ms();
        for (computer, late) in all {
            computer.add_to(&mut others, now, late);
        }
        others
    }

    /// For whoever may see which computers there are. Without credentials.
    pub fn view(&self) -> Vec<Value> {
        let all = self.all();
        let view = all.iter().map(|computer| {
            let read = lock(&computer.read);
            let (reach, at) = match Computer::reach(&read) {
                Reach::Now => ("online", read.at),
                Reach::Since(at) => ("offline", Some(at)),
                Reach::Refused => ("refused", read.at),
                Reach::Never if read.trouble.is_some() => ("offline", None),
                Reach::Never => ("unknown", None),
            };
            let Linked { id, name, url, .. } = &computer.linked;
            json!({ "id": id, "name": name, "url": url, "reach": reach, "seen": at })
        });
        view.collect()
    }

    /// Pair with the computer that `link` is of. `address` is this one's, for the
    /// phone to find Director from there.
    ///
    /// # Errors
    ///
    /// A sentence saying why the two are not linked.
    pub fn add(&self, link: &str, address: &str) -> Result<Value, String> {
        if let Some(home) = home(&self.state_dir) {
            return Err(format!(
                "Director lives on {} for this computer. Run this there.",
                home.name
            ));
        }
        let (url, code) = parse_link(link)?;
        let there = name_of(&url);
        let here = name_of(address);
        let agent = agent();
        let ask = |token: Option<&str>, method: &str, path: &str, body: Value| {
            let url = format!("{url}/api/{path}");
            let body = body.to_string();
            let reply = ask(&agent, &url, token, method, Some(body.as_bytes()), ACT);
            let reply = reply.map_err(|error| format!("{there} did not answer: {error}"))?;
            object(&reply).map_err(|error| format!("{there} refused: {error}"))
        };
        let paired = ask(
            None,
            "POST",
            "pair",
            json!({ "code": code, "name": format!("Director on {here}") }),
        )?;
        let token = paired["token"].as_str().unwrap_or_default().to_owned();
        let device = paired["device"]["id"].as_str().unwrap_or_default();
        let device = device.to_owned();
        let leave = || {
            let _ = ask(
                Some(&token),
                "DELETE",
                &format!("devices/{device}"),
                json!({}),
            );
        };
        if paired["device"]["capabilities"]["control"] != true {
            leave();
            return Err(format!(
                "That code only lets Director read. `omp-pulse pair --role control` on {there} prints one that also lets it send."
            ));
        }
        let told = ask(
            Some(&token),
            "POST",
            "director/home",
            json!({ "name": here, "url": address }),
        );
        let told = match told {
            Ok(told) => told,
            Err(error) => {
                leave();
                return Err(error);
            }
        };
        let mut before = None;
        let id = self.save(|all| {
            // Paired again: the one before is of no more use.
            let again = all.iter().position(|one| one.linked.url == url);
            before = again.map(|at| all.remove(at));
            let taken = |id: &str| all.iter().any(|one| one.linked.id == id);
            let id = id_of(&there, taken);
            all.push(Computer::new(Linked {
                id: id.clone(),
                name: there.clone(),
                url: url.clone(),
                token: token.clone(),
                device: device.clone(),
            }));
            Ok(id)
        });
        let id = id.inspect_err(|_| leave())?;
        if let Some(before) = before {
            before.leave();
        }
        Ok(json!({ "id": id, "name": there, "url": url, "jobs": told["jobs"] }))
    }

    /// Give the credential back and forget the computer. One that is off keeps its
    /// record of it until somebody removes that there.
    ///
    /// # Errors
    ///
    /// A sentence saying why it is still linked.
    pub fn remove(&self, id: &str) -> Result<bool, String> {
        let gone = self.save(|all| {
            let at = all.iter().position(|one| one.linked.id == id);
            let at = at.ok_or_else(|| format!("There is no computer {id} here."))?;
            Ok(all.remove(at))
        })?;
        Ok(gone.leave())
    }

    fn save<T>(
        &self,
        change: impl FnOnce(&mut Vec<Arc<Computer>>) -> Result<T, String>,
    ) -> Result<T, String> {
        // Not over a file that this build cannot read.
        read_linked(&self.state_dir)?;
        let mut kept = lock(&self.all);
        let mut all = kept.clone();
        let done = change(&mut all)?;
        let linked: Vec<&Linked> = all.iter().map(|one| &one.linked).collect();
        write(&self.state_dir.join(FILE), &linked)?;
        *kept = all;
        Ok(done)
    }
}

impl Computer {
    fn leave(&self) -> bool {
        let path = format!("devices/{}", self.linked.device);
        self.send("DELETE", &path, None, ACT)
            .is_ok_and(|reply| object(&reply).is_ok())
    }
}

fn id_of(name: &str, taken: impl Fn(&str) -> bool) -> String {
    let plain = name.to_lowercase();
    let plain: String = plain
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let more = (2..).map(|n| format!("{plain}-{n}"));
    let mut ids = std::iter::once(plain.clone()).chain(more);
    ids.find(|id| !taken(id)).unwrap_or(plain)
}

fn read_linked(state_dir: &Path) -> Result<Vec<Linked>, String> {
    let path = state_dir.join(FILE);
    match std::fs::read(&path) {
        Ok(raw) => serde_json::from_slice(&raw)
            .map_err(|error| format!("{} cannot be read: {error}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(format!("{} cannot be read: {error}", path.display())),
    }
}

/// Written whole and swapped in, for its owner alone: it can hold credentials.
fn write(path: &Path, what: &impl Serialize) -> Result<(), String> {
    let failed = |error: std::io::Error| format!("{} cannot be written: {error}", path.display());
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder).map_err(failed)?;
    }
    let body = serde_json::to_vec_pretty(what).map_err(|error| error.to_string())?;
    let next = path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&next).map_err(failed)?;
    file.write_all(&body)
        .and_then(|()| file.sync_all())
        .map_err(failed)?;
    drop(file);
    std::fs::rename(&next, path).map_err(failed)
}

/// Where Director lives for a computer that another one directs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Home {
    pub name: String,
    pub url: String,
    /// The credential that says so: when it is taken back, Director is here again.
    pub device: String,
}

fn home(state_dir: &Path) -> Option<Home> {
    let raw = std::fs::read(state_dir.join("director").join(HOME)).ok()?;
    serde_json::from_slice(&raw).ok()
}

/// Where Director lives, if that is another computer that is still let in.
pub fn director_home(
    state_dir: &Path,
    devices: &super::device_auth::DeviceRegistry,
) -> Option<Home> {
    home(state_dir).filter(|home| !devices.is_revoked(&home.device))
}

impl Computers {
    /// Another computer has paired with this one, and its Director knows these chats
    /// from now on.
    ///
    /// # Errors
    ///
    /// A sentence saying why not.
    pub fn move_in_with(&self, home: &Home) -> Result<(), String> {
        let ours: Vec<String> = self.all().iter().map(|one| one.name().to_owned()).collect();
        if !ours.is_empty() {
            return Err(format!(
                "its own Director looks after {}. `omp-pulse director remove` there lets go of them",
                ours.join(", ")
            ));
        }
        if !home.url.starts_with("https://") && !home.url.starts_with("http://") {
            return Err("that is no address".into());
        }
        write(&self.state_dir.join("director").join(HOME), home)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::jsonl::StoryTurn;
    use std::io::{BufRead, BufReader, Read as _};
    use std::net::TcpListener;

    fn folder(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("pulse-computers-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A computer that answers with `answers`, one after the other, and tells what it
    /// was asked: the first line, whose credential, and the body.
    fn other(answers: Vec<(u16, Value)>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let served = std::thread::spawn(move || {
            let mut asked = Vec::new();
            for (status, answer) in answers {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let (mut first, mut bearer, mut length) = (String::new(), String::new(), 0);
                reader.read_line(&mut first).unwrap();
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    let line = line.trim().to_lowercase();
                    if let Some(token) = line.strip_prefix("authorization: bearer ") {
                        bearer = token.to_owned();
                    }
                    if let Some(size) = line.strip_prefix("content-length: ") {
                        length = size.parse().unwrap();
                    }
                    if line.is_empty() {
                        break;
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let first = first.trim().trim_end_matches(" HTTP/1.1");
                let body = String::from_utf8(body).unwrap();
                asked.push(format!("{first} [{bearer}] {body}"));
                let answer = answer.to_string();
                write!(
                    stream,
                    "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}",
                    answer.len()
                )
                .unwrap();
            }
            asked
        });
        (url, served)
    }

    fn paired(role_controls: bool) -> (u16, Value) {
        let device = json!({"id":"device-1","capabilities":{"control":role_controls}});
        (200, json!({"ok":true,"token":"secret","device":device}))
    }

    fn row(path: &str, mark: &str, story: Option<&Story>) -> Value {
        let chat = Chat {
            path: path.into(),
            title: "Printer".into(),
            active_at: 7,
            ..Chat::default()
        };
        json!({ "chat": chat, "mark": mark, "story": story })
    }

    #[test]
    fn a_link_a_name_and_a_path_say_what_they_are_of() {
        let (url, code) = parse_link(" https://desk.tail1.ts.net/app/#pair=ab12 ").unwrap();
        assert_eq!(
            (url.as_str(), code.as_str()),
            ("https://desk.tail1.ts.net", "ab12")
        );
        for wrong in [
            "",
            "https://desk/app/",
            "desk/#pair=ab12",
            "https://desk/#pair=",
            "ftp://desk/#pair=ab",
        ] {
            assert!(parse_link(wrong).is_err(), "{wrong}");
        }
        assert_eq!(name_of("https://desk.tail1.ts.net/app/"), "desk");
        assert_eq!(name_of("http://192.168.1.5:7681"), "192.168.1.5");
        let path = on("desk", r"C:\Users\Sam Lee\a.jsonl");
        assert_eq!(
            elsewhere(&path),
            Some(("desk", r"C:\Users\Sam Lee\a.jsonl"))
        );
        assert_eq!(
            elsewhere(&on("desk", "/s/a.jsonl")),
            Some(("desk", "/s/a.jsonl"))
        );
        assert_eq!(elsewhere("/s/a.jsonl"), None);
    }

    #[tokio::test]
    async fn a_linked_computer_is_known_until_it_takes_the_credential_back() {
        let dir = folder("link");
        let story = Story {
            turns: vec![StoryTurn {
                request: "Fix the spooler".into(),
                generated: true,
                ..StoryTurn::default()
            }],
            ..Story::default()
        };
        let (url, served) = other(vec![
            paired(true),
            (200, json!({"ok":true,"jobs":["Morning summary"]})),
            (
                200,
                json!({"ok":true,"asleep":[[1,2]],"chats":[row("/s/a.jsonl","m1",Some(&story))]}),
            ),
            (
                200,
                json!({"ok":true,"chats":[row("/s/a.jsonl","m1",None), row("/s/b.jsonl","m2",None)]}),
            ),
            (200, json!({"ok":true,"sessions":[]})),
            (401, json!({"ok":false,"error":"unauthorized"})),
        ]);
        let computers = Computers::open(&dir);
        let added = computers
            .add(
                &format!("{url}/app/#pair=c0de"),
                "https://laptop.tail1.ts.net",
            )
            .unwrap();
        assert_eq!(added["jobs"][0], "Morning summary");
        let id = added["id"].as_str().unwrap().to_owned();

        let first = computers.chats().await;
        let path = on(&id, "/s/a.jsonl");
        assert_eq!(
            computers.known_story(&path).unwrap().turns[0].request,
            "Fix the spooler"
        );
        assert_eq!(first.chats[0].path, path);
        assert_eq!(first.chats[0].computer, computers.all()[0].name());
        assert_eq!(first.places[0].asleep, [(1, 2)]);
        // Only a story that has changed comes again, and one that never came is unread.
        let second = computers.chats().await;
        let turn = &second.story(&path).unwrap().turns[0];
        assert_eq!(
            (turn.request.as_str(), turn.generated),
            ("Fix the spooler", true)
        );
        assert_eq!(second.chats.len(), 2);
        assert!(second.story(&on(&id, "/s/b.jsonl")).is_none());

        let computer = computers.get(&id).unwrap();
        assert_eq!(
            computer
                .call("GET", "sessions?limit=1", None)
                .unwrap()
                .status,
            200
        );
        assert!(
            computer
                .call("GET", "sessions", None)
                .is_err_and(|error| error.contains("no longer lets"))
        );
        assert_eq!(computers.view()[0]["reach"], "refused");
        assert!(!computers.view()[0].to_string().contains("secret"));
        let after = computers.known();
        assert_eq!(after.places[0].reach, Reach::Refused);
        assert!(computers.known_story(&path).is_none());
        assert!(after.chats.is_empty());

        let asked = served.join().unwrap();
        assert!(
            asked[0].starts_with("POST /api/pair [] ") && asked[0].contains("Director on laptop")
        );
        assert!(
            asked[1].starts_with("POST /api/director/home [secret] ")
                && asked[1].contains("https://laptop.tail1.ts.net")
        );
        assert!(asked[2].ends_with(r#"{"known":{}}"#));
        assert!(
            asked[3].ends_with(r#"{"known":{"/s/a.jsonl":"m1"}}"#),
            "{}",
            asked[3]
        );
        // It is known after a start as well.
        assert_eq!(Computers::open(&dir).all()[0].linked.token, "secret");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join(FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "it holds credentials");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn one_that_is_off_is_told_as_it_was_and_not_waited_for_each_time() {
        let dir = folder("away");
        let story = Story::default();
        let (url, served) = other(vec![
            paired(true),
            (200, json!({"ok":true,"jobs":[]})),
            (
                200,
                json!({"ok":true,"chats":[row("/s/a.jsonl","m1",Some(&story))]}),
            ),
        ]);
        let computers = Computers::open(&dir);
        computers
            .add(&format!("{url}/app/#pair=c0de"), "https://laptop")
            .unwrap();
        assert_eq!(computers.chats().await.places[0].reach, Reach::Now);
        served.join().unwrap();
        let off = computers.chats().await;
        assert!(matches!(off.places[0].reach, Reach::Since(_)));
        assert_eq!(off.chats.len(), 1);
        assert_eq!(
            off.places[0].asleep.len(),
            1,
            "what nobody sees is not silence"
        );
        let computer = &computers.all()[0];
        // Windows tries a closed port for two seconds, longer than anybody waits for it.
        while computer.answers() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let began = Instant::now();
        assert!(
            computer
                .call("GET", "sessions", None)
                .is_err_and(|error| error.contains("out of reach"))
        );
        assert!(began.elapsed() < Duration::from_millis(100));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_code_that_only_reads_is_given_back() {
        let dir = folder("read");
        let (url, served) = other(vec![paired(false), (200, json!({"ok":true}))]);
        let computers = Computers::open(&dir);
        let refused = computers.add(&format!("{url}/app/#pair=c0de"), "https://laptop");
        assert!(refused.unwrap_err().contains("--role control"));
        assert!(computers.all().is_empty());
        assert!(served.join().unwrap()[1].starts_with("DELETE /api/devices/device-1 [secret]"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn director_has_one_home() {
        let dir = folder("home");
        let devices = crate::server::device_auth::DeviceRegistry::open(&dir).unwrap();
        let code = devices
            .issue_pairing_code(crate::server::device_auth::DeviceRole::Control, None)
            .unwrap();
        let device = devices
            .redeem_pairing_code(&code.code, None)
            .unwrap()
            .device
            .id;
        let home = Home {
            name: "laptop".into(),
            url: "https://laptop".into(),
            device: device.clone(),
        };
        let computers = Computers::open(&dir);
        assert_eq!(director_home(&dir, &devices), None);
        computers.move_in_with(&home).unwrap();
        assert_eq!(director_home(&dir, &devices), Some(home));
        // It has none of its own to add another one to.
        let refused = computers.add("https://attic/app/#pair=c0de", "https://desk");
        assert!(refused.unwrap_err().contains("lives on laptop"));
        devices.revoke(&device).unwrap();
        assert_eq!(director_home(&dir, &devices), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
