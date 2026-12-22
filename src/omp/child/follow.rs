//! Keeping each child registered under the file omp really writes.
//!
//! omp leaves a session file it may not write (another omp holds it, or it
//! changed on disk) and goes on in a copy. Newer versions do that as they open
//! the file, older ones at the first write, in the middle of the turn a phone
//! just started. A child still filed under the original then answers for a
//! conversation that no longer gets its turns, and the next child opened on
//! the original never had them.

use super::*;
use crate::sessions::jsonl;
use crate::types::ChildEvent;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// A child that can take a call, and the session file it writes: the one the
/// caller named, or the copy its conversation went on in.
pub(super) struct Ready {
    pub(super) child: Arc<Child>,
    pub(super) session: String,
}

/// How long omp may take to write out the copy it has moved to.
const COPY_WRITTEN: Duration = Duration::from_secs(10);
const COPY_POLL: Duration = Duration::from_millis(50);

/// Copies our agents moved to. Before omp 18.13.2 nothing in such a file tells
/// it from a fork, so what was seen is all there is to go by.
static COPIES: std::sync::LazyLock<Mutex<HashSet<String>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));

/// Whether `file` is the copy omp made of `original`, once it is on disk.
pub(super) async fn is_copy(file: &str, original: &str) -> bool {
    let (file, original) = (Path::new(file), Path::new(original));
    if file.parent() != original.parent() {
        return false;
    }
    let until = tokio::time::Instant::now() + COPY_WRITTEN;
    loop {
        let header = jsonl::parse_header(file);
        if header.id.is_some() {
            return header.copied_from(&jsonl::parse_header(original));
        }
        if tokio::time::Instant::now() >= until {
            return false;
        }
        tokio::time::sleep(COPY_POLL).await;
    }
}

/// The file a switch to `asked` ended on, from the state read after it.
///
/// INVARIANT: a child is registered under this file and no other, and nothing
/// is sent to it before. Filing it under `asked` regardless put the first
/// message into a file no chat showed.
pub(super) async fn landing(state: &Value, asked: &str) -> Result<String, String> {
    match settle::other_file(state, asked) {
        None => Ok(asked.to_string()),
        Some(file) if is_copy(file, asked).await => Ok(file.to_string()),
        Some(_) => Err("the agent opened a different conversation".to_string()),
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
) -> crate::authority::session_state::SourceStamp {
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
    lock_poisoned(&child.copied_from).clear();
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
    retired: crate::authority::session_state::SourceStamp,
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
    lock_poisoned(&child.copied_from).push(original.to_string());
    lock_poisoned(&COPIES).insert(copy.to_string());
}

/// Follow a registered child to the copy omp went on in, turn and open
/// questions included. `false` when the child ended or moved meanwhile.
pub(super) fn follow_copy(
    tx: &broadcast::Sender<ChildEvent>,
    children: &Mutex<HashMap<String, Arc<Child>>>,
    child: &Arc<Child>,
    epoch: u64,
    copy: &str,
) -> bool {
    let (from, retired) = {
        let mut map = lock_poisoned(children);
        let mut gate = lock_poisoned(&child.gate);
        let from = lock_poisoned(&child.session).clone();
        if !child.alive.load(Ordering::SeqCst)
            || gate.phase != ChildPhase::Active
            || child.binding_epoch.load(Ordering::SeqCst) != epoch
            || map.contains_key(copy)
            || !map
                .get(&from)
                .is_some_and(|current| Arc::ptr_eq(current, child))
        {
            return false;
        }
        // omp also moves for bookkeeping of its own. Nobody is taken to a
        // copy that holds nothing they did.
        let leads = gate.asked_to_write || child_working_locked(child, &gate, now_ms());
        let earlier = std::mem::take(&mut *lock_poisoned(&child.copied_from));
        let retired = rekey_locked(tx, &mut map, &mut gate, child, copy);
        lock_poisoned(&child.retained_agents).rebind(child.binding_epoch.load(Ordering::SeqCst));
        *lock_poisoned(&child.copied_from) = earlier;
        note_copy(child, &from, copy);
        if leads {
            let _ = tx.send(ChildEvent::Continued {
                session: from.clone(),
                copy: copy.to_string(),
                writer: child_identity(child),
            });
            resume_locked(tx, child, copy);
        }
        (from, retired)
    };
    announce_rekey(tx, child, &from, copy, retired);
    metrics::inc("child_followed_copy");
    info!("omp continued {from} in a copy: {copy}");
    true
}

/// Tell a session that has just got this child what the child is in the middle
/// of: whoever opens the copy sees the turn running and can answer its question.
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

impl ChildManager {
    /// The file the next call for this conversation belongs in: `asked`, or
    /// the copy it went on in.
    pub(super) async fn current_file(&self, asked: &str) -> String {
        let session = PathBuf::from(asked);
        let observed = lock_poisoned(&COPIES).clone();
        let in_use: Vec<String> = lock_poisoned(&self.children).keys().cloned().collect();
        // It reads the header of every later session in the folder.
        tokio::task::spawn_blocking(move || jsonl::newest_copy(&session, &observed, &in_use))
            .await
            .ok()
            .flatten()
            .and_then(|copy| copy.into_os_string().into_string().ok())
            .unwrap_or_else(|| asked.to_string())
    }

    /// The live child for a session or, when it writes a copy of it, for that:
    /// a phone that has not followed yet can still stop its turn.
    pub(super) fn child_or_copy(&self, asked: &str) -> Option<Ready> {
        let map = lock_poisoned(&self.children);
        let live = |child: &&Arc<Child>| child.alive.load(Ordering::SeqCst);
        let child = map.get(asked).filter(live).or_else(|| {
            map.values().filter(live).find(|child| {
                lock_poisoned(&child.copied_from)
                    .iter()
                    .any(|original| original == asked)
            })
        })?;
        Some(Ready {
            session: lock_poisoned(&child.session).clone(),
            child: Arc::clone(child),
        })
    }

    /// A person's call for `asked` goes to a copy of it. Whoever has the
    /// original open follows, or its turn would run in a chat nobody sees.
    pub(super) fn lead_to_copy(&self, asked: &str, ready: &Ready) {
        if ready.session != asked {
            let _ = self.tx.send(ChildEvent::Continued {
                session: asked.to_string(),
                copy: ready.session.clone(),
                writer: child_identity(&ready.child),
            });
        }
    }
}

// Every test drives a real process through a script.
#[cfg(all(test, unix))]
mod tests;
