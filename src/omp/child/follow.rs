//! Keeping each child registered under the file omp really writes, and each
//! call on the file it is meant for.
//!
//! omp leaves a session file it may not write (another omp holds it, or it
//! changed on disk) and goes on in a copy. Newer versions do that as they open
//! the file, older ones at the first write, in the middle of the turn a phone
//! just started. It also moves the file itself when a chat changes folder. A
//! child still filed under the old name then answers for a conversation that no
//! longer gets its turns, and the next child opened there never had them.

use super::*;
use crate::authority::session_state::{SourceIdentity, SourceStamp};
use crate::sessions::jsonl;
use crate::types::ChildEvent;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// A session file as one request means it.
///
/// "The chat" is two files once omp went on in a copy: the row somebody
/// touched, and the file the conversation goes on in. Calls that took a bare
/// path all went to the second, and deleting the original deleted the
/// conversation instead. Nothing turns a path into a `Chat`: whoever calls the
/// agent says which of the two it is for, and decides ownership for that one.
#[derive(Clone, Debug)]
pub struct Chat {
    asked: String,
    file: String,
    purpose: Purpose,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Purpose {
    Row,
    Look,
    Act,
}

impl Chat {
    /// This very file: to delete, rename or export the row somebody touched.
    /// Refused while another omp holds it, since ours would go on in a copy.
    pub fn row(file: &str) -> Self {
        Self {
            asked: file.to_string(),
            file: file.to_string(),
            purpose: Purpose::Row,
        }
    }

    /// Where the conversation goes on, to read from its agent or to have one
    /// ready. Refused while another omp holds it: a copy is made for a message,
    /// and looking at a chat must not leave one behind.
    pub async fn look(children: &ChildManager, asked: &str) -> Self {
        Self::going_on(children, asked, Purpose::Look).await
    }

    /// Where the conversation goes on, for what a person does in it: a
    /// message, Stop, an answer, a setting. Phones that still show the file it
    /// was asked for are taken there.
    pub async fn act(children: &ChildManager, asked: &str) -> Self {
        Self::going_on(children, asked, Purpose::Act).await
    }

    async fn going_on(children: &ChildManager, asked: &str, purpose: Purpose) -> Self {
        Self {
            file: children.current_file(asked).await,
            asked: asked.to_string(),
            purpose,
        }
    }

    /// The file it is for. Whoever owns this one decides about the call.
    pub fn file(&self) -> &str {
        &self.file
    }
}

/// A child that can take a call, and the session file it writes: the one the
/// caller named, or the copy its conversation went on in.
pub(super) struct Ready {
    pub(super) child: Arc<Child>,
    pub(super) session: String,
}

/// How long omp may take to write out the copy it has moved to, and any other
/// file it is on without having said so.
const COPY_WRITTEN: Duration = Duration::from_secs(10);
const FILE_WRITTEN: Duration = Duration::from_secs(1);
const FILE_POLL: Duration = Duration::from_millis(50);

/// Copies our agents moved to. Before omp 18.13.2 nothing in such a file tells
/// it from a fork, so what was seen is all there is to go by.
static COPIES: std::sync::LazyLock<Mutex<HashSet<String>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));

#[cfg(unix)]
pub(super) fn copies() -> Vec<String> {
    lock_poisoned(&COPIES).iter().cloned().collect()
}

#[cfg(unix)]
pub(super) fn note_copies(copies: Vec<String>) {
    lock_poisoned(&COPIES).extend(copies);
}

/// What the registry calls a session file. omp names it by the path it was
/// given, which can lead through a symlink, and requests come with the resolved
/// one. The file need not be there yet.
pub(super) fn canonical(file: &str) -> String {
    let path = Path::new(file);
    crate::paths::canonicalize_plain(path)
        .ok()
        .or_else(|| {
            let folder = crate::paths::canonicalize_plain(path.parent()?).ok()?;
            Some(folder.join(path.file_name()?))
        })
        .and_then(|path| path.into_os_string().into_string().ok())
        .unwrap_or_else(|| file.to_string())
}

/// What the file named by the `get_state` answer `state` has to do with
/// `session`, once it is on disk. `copied` when it should be a copy.
pub(super) async fn kin(state: &Value, file: &str, session: &str, copied: bool) -> Kin {
    let Some(id) = jsonl::session_id(Path::new(session)) else {
        return Kin::Unrelated;
    };
    if state.get("sessionId").and_then(Value::as_str) == Some(&id) && !Path::new(session).exists() {
        return Kin::Moved;
    }
    let written = if copied { COPY_WRITTEN } else { FILE_WRITTEN };
    let until = tokio::time::Instant::now() + written;
    loop {
        let header = jsonl::parse_header(Path::new(file));
        if header.id.is_some() {
            return if header.continuation_of.is_some_and(|source| source == id) {
                Kin::Continues
            } else if header.parent_session.is_some_and(|source| source == id) {
                Kin::Names
            } else {
                Kin::Unrelated
            };
        }
        if tokio::time::Instant::now() >= until {
            return Kin::Unrelated;
        }
        tokio::time::sleep(FILE_POLL).await;
    }
}

/// The file a switch to `asked` ended on, from the state read after it.
///
/// INVARIANT: a child is registered under this file and no other, and nothing
/// is sent to it before. Filing it under `asked` regardless put the first
/// message into a file no chat showed.
pub(super) async fn landing(state: &Value, asked: &str) -> Result<String, String> {
    let Some(file) = settle::other_file(state, asked) else {
        return Ok(asked.to_string());
    };
    // An omp that makes copies as it opens a file also marks them.
    match kin(state, file, asked, true).await {
        Kin::Continues => Ok(canonical(file)),
        _ => Err("the agent opened a different conversation".to_string()),
    }
}

/// Move `child` to the session file `to` wherever its session is named, and
/// return the stamp that retires its old binding. The caller holds the routes
/// and the gate, knows no other child has `to`, and sends the retirement.
pub(super) fn rekey_locked(
    tx: &broadcast::Sender<ChildEvent>,
    map: &mut HashMap<String, Arc<Child>>,
    gate: &mut ChildGate,
    child: &Arc<Child>,
    to: &str,
) -> SourceStamp {
    let mut binding = lock_poisoned(&child.session);
    let _ = tx.send(ChildEvent::Event {
        session: binding.clone(),
        event: json!({"type":"extension_ui_snapshot","requests":[]}),
        source: Some(child_source_stamp(child)),
    });
    let retired = child_source_stamp(child);
    map.remove(binding.as_str());
    child.binding_epoch.fetch_add(1, Ordering::SeqCst);
    lock_poisoned(&child.feedback).clear();
    lock_poisoned(&child.came_from).clear();
    gate.asked_to_write = false;
    *binding = to.to_string();
    map.insert(binding.clone(), Arc::clone(child));
    touch_locked(child);
    retired
}

/// The rest of a move that everyone outside the locks learns about.
pub(super) fn announce_rekey(
    tx: &broadcast::Sender<ChildEvent>,
    child: &Child,
    from: &str,
    to: &str,
    retired: SourceStamp,
) {
    child.gate_changed();
    let _ = tx.send(ChildEvent::Event {
        session: from.to_string(),
        event: json!({"type":"session_binding_retired"}),
        source: Some(retired),
    });
    crate::authority::owner::release(from, child.pid);
    let _ = crate::authority::owner::declare(to, child.pid, "rpc");
}

/// Record that `child` writes `copy`, which omp made of `original`.
pub(super) fn note_copy(child: &Child, original: &str, copy: &str) {
    lock_poisoned(&child.came_from).push(original.to_string());
    lock_poisoned(&COPIES).insert(copy.to_string());
}

/// File a registered child under the session omp is on now, turn and open
/// questions included. Either the conversation went there and everyone goes
/// along, or the child has only left it, and it is free for another agent.
///
/// `false` when the child ended or moved meanwhile, or somebody else has that
/// session.
pub(super) fn refile(
    tx: &broadcast::Sender<ChildEvent>,
    children: &Mutex<HashMap<String, Arc<Child>>>,
    child: &Arc<Child>,
    epoch: u64,
    to: &str,
    kin: Kin,
) -> bool {
    let to = canonical(to);
    let (from, retired) = {
        let mut map = lock_poisoned(children);
        if map.contains_key(&to) || spawn::refuse_linked(&to).is_err() {
            return false;
        }
        let mut gate = lock_poisoned(&child.gate);
        let from = lock_poisoned(&child.session).clone();
        if !child.alive.load(Ordering::SeqCst)
            || gate.phase != ChildPhase::Active
            || child.binding_epoch.load(Ordering::SeqCst) != epoch
            || !map
                .get(&from)
                .is_some_and(|current| Arc::ptr_eq(current, child))
        {
            return false;
        }
        let went = gate.conversation_went(kin);
        let moved = kin == Kin::Moved;
        // omp also makes copies for bookkeeping of its own. Nobody is taken to
        // one that holds nothing they did.
        let leads =
            went && (moved || gate.asked_to_write || child_working_locked(child, &gate, now_ms()));
        let earlier = std::mem::take(&mut *lock_poisoned(&child.came_from));
        let retired = rekey_locked(tx, &mut map, &mut gate, child, &to);
        lock_poisoned(&child.retained_agents).rebind(child.binding_epoch.load(Ordering::SeqCst));
        if went {
            *lock_poisoned(&child.came_from) = earlier;
            if moved {
                lock_poisoned(&child.came_from).push(from.clone());
                child.changed_folder.store(true, Ordering::SeqCst);
            } else {
                note_copy(child, &from, &to);
            }
        }
        if leads {
            let _ = tx.send(ChildEvent::Continued {
                session: from.clone(),
                file: to.clone(),
                writer: Some(child_identity(child)),
                moved,
            });
        }
        resume_locked(tx, child, &to);
        (from, retired)
    };
    announce_rekey(tx, child, &from, &to, retired);
    metrics::inc("child_refiled");
    info!(?kin, "omp left {from} for {to}");
    true
}

/// Tell a session that has just got this child what the child is in the middle
/// of: whoever opens it sees the turn running and can answer its question.
fn resume_locked(tx: &broadcast::Sender<ChildEvent>, child: &Child, session: &str) {
    let send = |event: Value| {
        let _ = tx.send(ChildEvent::Event {
            session: session.to_string(),
            event,
            source: Some(child_source_stamp(child)),
        });
    };
    if child.streaming.load(Ordering::SeqCst) {
        let mut start = json!({"type": "agent_start"});
        if let Some(command_id) = lock_poisoned(&child.active_prompt).command_id() {
            start["commandId"] = json!(command_id);
        }
        send(start);
    }
    let now = now_ms();
    for dialog in lock_poisoned(&child.pending_ui).values() {
        send(dialog.replay(now));
    }
}

/// An agent has said things before it had this chat, which nobody could hear: a
/// phone is told of them when it connects, and this one has been here for a while.
pub(super) fn catch_up(tx: &broadcast::Sender<ChildEvent>, child: &Child, session: &str) {
    let _bound = lock_poisoned(&child.gate);
    let _ = tx.send(ChildEvent::Event {
        session: session.to_string(),
        event: lock_poisoned(&child.feedback).snapshot(now_ms()),
        source: Some(child_source_stamp(child)),
    });
    resume_locked(tx, child, session);
}

/// By the time in their names, whatever folder they are in.
fn made_later(a: &Ready, b: &Ready) -> std::cmp::Ordering {
    let name = |ready: &Ready| Path::new(&ready.session).file_name().map(ToOwned::to_owned);
    name(a).cmp(&name(b))
}

impl ChildManager {
    /// The file the next call for this conversation belongs in: `asked`, where
    /// it was moved to, or the copy it went on in.
    pub(super) async fn current_file(&self, asked: &str) -> String {
        let session = PathBuf::from(asked);
        let observed = lock_poisoned(&COPIES).clone();
        let in_use: Vec<String> = lock_poisoned(&self.children).keys().cloned().collect();
        let ours = self.newest_from(asked).map(|ready| ready.session);
        // It reads the folder, and the header of every new file in it.
        tokio::task::spawn_blocking(move || {
            let new = in_use.iter().any(|file| session == Path::new(file));
            let moved = (!new && !session.exists())
                .then(|| jsonl::moved_to(&session))
                .flatten();
            let session = moved.as_deref().unwrap_or(&session);
            jsonl::newest_copy(session, &observed, &in_use)
                // Two messages in a row end up in one copy, although an omp that
                // was in the middle of a turn has added to the original since.
                .or_else(|| {
                    let ours = PathBuf::from(ours?);
                    jsonl::goes_on_from(&ours, session).then_some(ours)
                })
                .or(moved)
        })
        .await
        .ok()
        .flatten()
        .and_then(|file| file.into_os_string().into_string().ok())
        .unwrap_or_else(|| asked.to_string())
    }

    /// The live agent that went on from `asked`, the newest if several did.
    fn newest_from(&self, asked: &str) -> Option<Ready> {
        lock_poisoned(&self.children)
            .iter()
            .filter(|(_, child)| {
                child.alive.load(Ordering::SeqCst)
                    && lock_poisoned(&child.came_from)
                        .iter()
                        .any(|file| file == asked)
            })
            .map(|(session, child)| Ready {
                child: Arc::clone(child),
                session: session.clone(),
            })
            .max_by(made_later)
    }

    /// The agent that already works on a chat, for a call that must not start
    /// one: a phone that has not followed yet can still stop its turn.
    pub(super) fn running(&self, chat: &Chat) -> Option<Ready> {
        if let Some(child) = self.child(&chat.file) {
            return Some(Ready {
                child,
                session: chat.file.clone(),
            });
        }
        match chat.purpose {
            Purpose::Row => None,
            Purpose::Look | Purpose::Act => self.newest_from(&chat.asked),
        }
    }

    pub fn has_agent(&self, chat: &Chat) -> bool {
        self.running(chat).is_some()
    }

    /// The transcript omp named for a subagent of this chat. It is not always
    /// beside the chat's own file: an agent started before omp went on in a
    /// copy stays beside the original.
    pub fn subagent_file(&self, chat: &Chat, agent_id: &str) -> Option<String> {
        let ready = self.running(chat)?;
        lock_poisoned(&ready.child.retained_agents).file(agent_id)
    }

    /// The file whose agent [`Self::running`] finds, else the chat's own.
    pub fn working_file(&self, chat: &Chat) -> String {
        self.running(chat)
            .map_or_else(|| chat.file.clone(), |ready| ready.session)
    }

    /// Take phones that still show the file a person's call was for to the one
    /// it went to. Its turn would run in a chat nobody sees.
    pub(super) fn lead(&self, chat: &Chat, to: &str, writer: Option<SourceIdentity>) {
        if chat.purpose == Purpose::Act && to != chat.asked {
            let _ = self.tx.send(ChildEvent::Continued {
                session: chat.asked.clone(),
                file: to.to_string(),
                writer,
                moved: !Path::new(&chat.asked).exists(),
            });
        }
    }

    /// The same for a call that a desktop omp took.
    pub fn lead_to_desktop(&self, chat: &Chat) {
        self.lead(chat, &chat.file, None);
    }
}

impl Chat {
    /// Whether omp may go on in a copy for this call.
    pub(super) fn may_copy(&self) -> bool {
        self.purpose == Purpose::Act
    }

    pub(super) fn only_looks(&self) -> bool {
        self.purpose == Purpose::Look
    }

    pub(super) fn is_row(&self) -> bool {
        self.purpose == Purpose::Row
    }
}

// Every test drives a real process through a script.
#[cfg(all(test, unix))]
mod tests;
