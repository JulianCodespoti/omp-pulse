//! Turns the daemon's own agents never finished. A tiny journal in the state
//! dir records a session when its child starts a turn and drops it when the
//! turn settles, so the turns still in it when the daemon starts are exactly
//! the ones a kill cut off. Those, and turns whose child died mid-flight, are
//! projected as `interrupted` on the session list and the chat until a new
//! turn starts or the user dismisses it. Nothing is ever resent on its own.
//!
//! It records in the same way whose agent waits for background work. That work
//! dies with the agent, which nobody was told. There is no turn to go on with,
//! so the chat does not show it.

use crate::sessions::jsonl::{TurnEnd, turn_end};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use tracing::warn;

const FILE_NAME: &str = "turns-in-flight.json";
/// Transcript entries examined when deciding whether a journaled turn really
/// was cut off (its closing reply may have reached the file just before the
/// daemon died).
const TAIL_ENTRIES: usize = 64;

/// Why a turn was cut off. The phone words the banner from it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Cause {
    /// The daemon stopped (app killed, crash, restart) while it ran.
    Restart,
    /// The agent process exited while the daemon kept running.
    Exited,
}

/// What went with the process that ran an agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lost {
    /// The turn it was in.
    Turn,
    /// The background work that it was waiting for.
    Work,
}

/// One cut-off turn, as the wire carries it (`interrupted` on list rows,
/// history pages and the socket bundle).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Interruption {
    /// When the turn started (epoch ms).
    pub started_at: u64,
    /// When the daemon found it cut off (epoch ms).
    pub detected_at: u64,
    pub cause: Cause,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Journal {
    /// Session path → when its running turn started (epoch ms).
    #[serde(default)]
    in_flight: HashMap<String, u64>,
    /// Sessions whose agent waits for background work.
    #[serde(default)]
    waiting: HashSet<String>,
    #[serde(default)]
    interrupted: HashMap<String, Interruption>,
}

impl Journal {
    /// Take out what is written down about a running agent: when its turn
    /// started, and whether it waits for background work.
    fn forget(&mut self, session: &str) -> (Option<u64>, bool) {
        let started_at = self.in_flight.remove(session);
        (started_at, self.waiting.remove(session))
    }
}

pub struct TurnJournal {
    /// None for an in-memory journal (tests).
    path: Option<PathBuf>,
    journal: Mutex<Journal>,
    /// The daemon is stopping, and aborts the turns that are in flight.
    closing: AtomicBool,
}

impl TurnJournal {
    /// Load the journal and settle what the previous daemon left running:
    /// every turn still in flight whose transcript does not show it finished
    /// becomes interrupted. Returns the sessions that lost something (for the
    /// one notification), however long ago that was: they wait for the user.
    /// A missing or unreadable file starts empty; this state is a courtesy,
    /// never a reason to refuse to start.
    /// `running` are the sessions whose agents outlived that daemon.
    pub fn open(
        state_dir: &Path,
        now: u64,
        running: &HashSet<String>,
    ) -> (Self, Vec<(String, Lost)>) {
        let path = state_dir.join(FILE_NAME);
        let journal = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                warn!(error = %e, path = %path.display(), "unreadable turn journal; starting empty");
                Journal::default()
            }),
            Err(_) => Journal::default(),
        };
        let journal = Self {
            path: Some(path),
            journal: Mutex::new(journal),
            closing: AtomicBool::new(false),
        };
        // One that the user stopped was settled. An abort that was not is that
        // of a daemon taking its agents with it.
        let lost = journal.recover(now, running, |session, started| {
            turn_end(Path::new(session), started, TAIL_ENTRIES) != TurnEnd::Closed
        });
        (journal, lost)
    }

    #[cfg(test)]
    fn in_memory() -> Self {
        Self {
            path: None,
            journal: Mutex::new(Journal::default()),
            closing: AtomicBool::new(false),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Journal> {
        self.journal.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Move every in-flight turn to `interrupted` when `left_open` says its
    /// transcript never closed it; drop the rest.
    fn recover(
        &self,
        now: u64,
        running: &HashSet<String>,
        left_open: impl Fn(&str, u64) -> bool,
    ) -> Vec<(String, Lost)> {
        let mut journal = self.lock();
        let mut waiting: HashSet<String> = journal
            .waiting
            .extract_if(|session| !running.contains(session))
            .collect();
        let in_flight: Vec<(String, u64)> = journal
            .in_flight
            .extract_if(|session, _| !running.contains(session))
            .collect();
        if in_flight.is_empty() && waiting.is_empty() {
            return Vec::new();
        }
        let mut lost = Vec::new();
        for (session, started_at) in in_flight {
            if left_open(session.as_str(), started_at) {
                waiting.remove(&session);
                journal.interrupted.insert(
                    session.clone(),
                    Interruption {
                        started_at,
                        detected_at: now,
                        cause: Cause::Restart,
                    },
                );
                lost.push((session, Lost::Turn));
            }
        }
        lost.extend(waiting.into_iter().map(|session| (session, Lost::Work)));
        self.persist(&journal);
        lost
    }

    /// A turn started. Any earlier interruption is over: the user (or the
    /// agent) moved on. Only the daemon's own children are `tracked`: a
    /// desktop-owned turn keeps running on the desktop when the daemon dies.
    pub fn started(&self, session: &str, now: u64, tracked: bool) {
        let mut journal = self.lock();
        let mut changed = journal.interrupted.remove(session).is_some();
        if tracked && !journal.in_flight.contains_key(session) {
            journal.in_flight.insert(session.to_owned(), now);
            changed = true;
        }
        if changed {
            self.persist(&journal);
        }
    }

    /// The daemon is stopping. What is in flight now stays so, whatever the end
    /// it is brought to: the transcript tells the next daemon which of these
    /// turns got there by themselves. Their abort used to count as the user's,
    /// and nobody was told. The background work that ends now is for this daemon
    /// to tell, which still knows what was said (`Policy::close`).
    pub fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
        let mut journal = self.lock();
        if !std::mem::take(&mut journal.waiting).is_empty() {
            self.persist(&journal);
        }
    }

    /// The turn settled (finished, failed, stopped): nothing to recover.
    pub fn settled(&self, session: &str) {
        self.change(|journal| journal.in_flight.remove(session).is_some());
    }

    /// Whether the session's agent waits for background work now.
    pub fn waits(&self, session: &str, waits: bool) {
        self.change(|journal| {
            if waits {
                journal.waiting.insert(session.to_owned())
            } else {
                journal.waiting.remove(session)
            }
        });
    }

    /// The daemon gave the session's agent up on purpose, or another omp has the
    /// chat by now. Whatever was still written down here used to come up as cut
    /// off at the next start.
    pub fn released(&self, session: &str) {
        self.change(|journal| journal.forget(session) != (None, false));
    }

    /// The session's agent process exited. What went with it, if anything: a
    /// turn that its transcript leaves open is now interrupted.
    pub fn agent_exited(&self, session: &str, now: u64) -> Option<Lost> {
        if self.closing.load(Ordering::SeqCst) {
            return None;
        }
        self.exited(session, now, |session, started| {
            turn_end(Path::new(session), started, TAIL_ENTRIES) == TurnEnd::Open
        })
    }

    fn exited(
        &self,
        session: &str,
        now: u64,
        left_open: impl Fn(&str, u64) -> bool,
    ) -> Option<Lost> {
        let (started_at, waited) = {
            let mut journal = self.lock();
            let left = journal.forget(session);
            if left != (None, false) {
                self.persist(&journal);
            }
            left
        };
        // A turn whose `agent_end` the router never accepted still sits in
        // flight after it finished; the transcript has the last word, exactly
        // as at startup. Read outside the lock.
        let Some(started_at) = started_at.filter(|at| left_open(session, *at)) else {
            return waited.then_some(Lost::Work);
        };
        let mut journal = self.lock();
        journal.interrupted.insert(
            session.to_owned(),
            Interruption {
                started_at,
                detected_at: now,
                cause: Cause::Exited,
            },
        );
        self.persist(&journal);
        Some(Lost::Turn)
    }

    /// Make a change and save it, but none once the daemon is stopping: what was
    /// written down by then is for the next one.
    fn change(&self, change: impl FnOnce(&mut Journal) -> bool) {
        let mut journal = self.lock();
        if !self.closing.load(Ordering::SeqCst) && change(&mut journal) {
            self.persist(&journal);
        }
    }

    /// The user dismissed the notice. True when there was one.
    pub fn dismiss(&self, session: &str) -> bool {
        let mut journal = self.lock();
        let removed = journal.interrupted.remove(session).is_some();
        if removed {
            self.persist(&journal);
        }
        removed
    }

    pub fn get(&self, session: &str) -> Option<Interruption> {
        self.lock().interrupted.get(session).copied()
    }

    /// Write-then-rename, so a kill mid-write leaves the previous journal.
    /// A failed write is logged and the in-memory state stands. When called
    /// from the daemon's tokio runtime (e.g. `router_task`), disk I/O runs on
    /// the blocking pool behind a serializer mutex so it never stalls streaming
    /// frames or reorders writes.
    fn persist(&self, journal: &Journal) {
        let Some(path) = self.path.as_deref() else {
            return;
        };
        let bytes = match serde_json::to_vec(journal) {
            Ok(bytes) => bytes,
            Err(e) => {
                warn!(error = %e, path = %path.display(), "turn journal serialize failed");
                return;
            }
        };
        let path = path.to_path_buf();
        let seq = NEXT_PERSIST_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn_blocking(move || write_journal_atomic(&path, &bytes, seq));
        } else {
            write_journal_atomic(&path, &bytes, seq);
        }
    }
}

static NEXT_PERSIST_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn write_journal_atomic(path: &Path, bytes: &[u8], seq: u64) {
    static WRITE_STATE: std::sync::LazyLock<Mutex<HashMap<PathBuf, u64>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));
    let mut state = WRITE_STATE.lock().unwrap_or_else(|p| p.into_inner());
    // Never let an older queued blocking write overwrite a newer snapshot.
    if state.get(path).is_some_and(|&written| seq < written) {
        return;
    }
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    let result = (|| -> std::io::Result<()> {
        let mut file = std::fs::File::create(&temporary)?;
        file.write_all(bytes)?;
        drop(file);
        std::fs::rename(&temporary, path)
    })();
    match result {
        Ok(()) => {
            state.insert(path.to_path_buf(), seq);
        }
        Err(e) => {
            warn!(error = %e, path = %path.display(), "turn journal write failed");
        }
    }
}

static JOURNAL: OnceLock<TurnJournal> = OnceLock::new();

/// Open the daemon's journal once at startup; returns the sessions that lost
/// something with the previous daemon.
pub fn init(state_dir: &Path, running: &HashSet<String>) -> Vec<(String, Lost)> {
    let now = crate::authority::activity::now_ms();
    let (journal, lost) = TurnJournal::open(state_dir, now, running);
    let _ = JOURNAL.set(journal);
    lost
}

/// The daemon's journal; None before `init` (and in unit tests).
pub fn journal() -> Option<&'static TurnJournal> {
    JOURNAL.get()
}

/// The session's cut-off turn as the wire shows it: hidden while a live owner
/// is running a turn on it (an agent orphaned by the old daemon that is still
/// finishing, say), whatever the journal says.
pub fn visible(
    session: &str,
    authority: &crate::authority::session_state::SessionState,
) -> Option<Interruption> {
    use crate::authority::session_state::{Connection, Turn};
    if authority.turn == Turn::Running && authority.connection == Connection::Connected {
        return None;
    }
    get(session)
}

/// The session's cut-off turn, if one is showing.
pub fn get(session: &str) -> Option<Interruption> {
    journal()?.get(session)
}

/// What a notification says, and the banner about a turn.
pub fn notice(cause: Cause, lost: Lost) -> &'static str {
    match (lost, cause) {
        (Lost::Turn, Cause::Restart) => "The app closed while the agent was working.",
        (Lost::Turn, Cause::Exited) => "The agent stopped while it was working.",
        (Lost::Work, Cause::Restart) => "Pulse stopped, and its background work with it.",
        (Lost::Work, Cause::Exited) => "The agent stopped, and its background work with it.",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_turn_whose_agent_outlives_the_daemon_is_not_cut_off() {
        let journal = TurnJournal::in_memory();
        journal.started("/s/kept.jsonl", 5, true);
        journal.started("/s/lost.jsonl", 6, true);
        journal.waits("/s/kept.jsonl", true);
        let running = HashSet::from(["/s/kept.jsonl".to_string()]);
        let lost = journal.recover(900, &running, |_, _| true);
        assert_eq!(lost, [("/s/lost.jsonl".to_string(), Lost::Turn)]);
        // And if the daemon dies now, the next one still finds it.
        let lost = journal.recover(901, &HashSet::new(), |_, _| true);
        assert_eq!(lost, [("/s/kept.jsonl".to_string(), Lost::Turn)]);
    }

    #[test]
    fn a_turn_that_never_settled_is_interrupted_at_startup() {
        let journal = TurnJournal::in_memory();
        journal.started("/s/a.jsonl", 100, true);
        journal.started("/s/b.jsonl", 200, true);
        journal.started("/s/done.jsonl", 300, true);
        journal.settled("/s/done.jsonl");
        // b's closing reply reached the transcript before the kill.
        let lost = journal.recover(900, &HashSet::new(), |session, _| session != "/s/b.jsonl");
        assert_eq!(lost, [("/s/a.jsonl".to_string(), Lost::Turn)]);
        assert_eq!(
            journal.get("/s/a.jsonl"),
            Some(Interruption {
                started_at: 100,
                detected_at: 900,
                cause: Cause::Restart
            })
        );
        assert_eq!(journal.get("/s/b.jsonl"), None);
        assert_eq!(journal.get("/s/done.jsonl"), None);
        // Recovery runs once: nothing is left in flight to cut again.
        assert!(
            journal
                .recover(1000, &HashSet::new(), |_, _| true)
                .is_empty()
        );
    }

    const OPEN: fn(&str, u64) -> bool = |_, _| true;

    #[test]
    fn a_new_turn_or_a_dismissal_clears_it() {
        let journal = TurnJournal::in_memory();
        journal.started("/s/a.jsonl", 100, true);
        assert_eq!(journal.exited("/s/a.jsonl", 150, OPEN), Some(Lost::Turn));
        assert_eq!(
            journal.get("/s/a.jsonl").map(|i| i.cause),
            Some(Cause::Exited)
        );
        // A desktop turn is not tracked, but it still moves the chat on.
        journal.started("/s/a.jsonl", 200, false);
        assert_eq!(journal.get("/s/a.jsonl"), None);
        assert_eq!(
            journal.exited("/s/a.jsonl", 250, OPEN),
            None,
            "untracked turns never interrupt"
        );

        journal.started("/s/b.jsonl", 300, true);
        assert_eq!(journal.exited("/s/b.jsonl", 350, OPEN), Some(Lost::Turn));
        assert!(journal.dismiss("/s/b.jsonl"));
        assert!(!journal.dismiss("/s/b.jsonl"));
        assert_eq!(journal.get("/s/b.jsonl"), None);
    }

    #[test]
    fn a_settled_turn_does_not_interrupt_when_its_process_exits() {
        let journal = TurnJournal::in_memory();
        journal.started("/s/a.jsonl", 100, true);
        journal.settled("/s/a.jsonl");
        assert_eq!(journal.exited("/s/a.jsonl", 200, OPEN), None);
        assert_eq!(journal.get("/s/a.jsonl"), None);
        // A finished turn whose end the router missed: the transcript closes it.
        journal.started("/s/b.jsonl", 300, true);
        assert_eq!(journal.exited("/s/b.jsonl", 400, |_, _| false), None);
        assert_eq!(journal.get("/s/b.jsonl"), None);
        assert_eq!(
            journal.exited("/s/b.jsonl", 500, OPEN),
            None,
            "no longer in flight"
        );
    }

    /// A chat whose newest message has this `stopReason`, five seconds into
    /// its turn.
    fn transcript(dir: &Path, name: &str, stop: &str) -> String {
        let path = dir.join(name);
        std::fs::write(
            &path,
            format!(
                "{{\"type\":\"session\",\"id\":\"s\"}}\n\
                 {{\"type\":\"message\",\"timestamp\":\"2026-10-14T10:00:00.000Z\",\"message\":{{\"role\":\"user\",\"content\":\"go\"}}}}\n\
                 {{\"type\":\"message\",\"timestamp\":\"2026-10-14T10:00:05.000Z\",\"message\":{{\"role\":\"assistant\",\"stopReason\":\"{stop}\",\"content\":[]}}}}\n"
            ),
        )
        .unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn the_journal_survives_a_restart_on_disk() {
        let dir =
            std::env::temp_dir().join(format!("omp-pulse-turn-journal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Cut off mid-tool.
        let session = transcript(&dir, "s.jsonl", "toolUse");
        let started = 1_791_972_000_000; // 2026-10-14T10:00:00Z
        {
            let (journal, cut) = TurnJournal::open(&dir, 1, &HashSet::new());
            assert!(cut.is_empty());
            journal.started(&session, started, true);
        }
        let (journal, cut) = TurnJournal::open(&dir, 2, &HashSet::new());
        assert_eq!(cut, [(session.clone(), Lost::Turn)]);
        assert_eq!(journal.get(&session).map(|i| i.started_at), Some(started));
        // Still showing after another restart, until dismissed.
        drop(journal);
        let (journal, cut) = TurnJournal::open(&dir, 3, &HashSet::new());
        assert!(cut.is_empty(), "one notification per interruption");
        assert!(journal.get(&session).is_some());
        assert!(journal.dismiss(&session));
        let (journal, _) = TurnJournal::open(&dir, 4, &HashSet::new());
        assert_eq!(journal.get(&session), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A daemon that stops aborts the turns of its agents, which looks like the
    /// user stopping them: nobody was told, and the chat did not say so either.
    #[test]
    fn a_turn_that_the_daemon_aborted_as_it_stopped_was_cut_off() {
        let dir = std::env::temp_dir().join(format!("omp-pulse-turn-abort-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let started = 1_791_972_000_000; // 2026-10-14T10:00:00Z
        let aborted = transcript(&dir, "aborted.jsonl", "aborted");
        let finished = transcript(&dir, "finished.jsonl", "stop");
        let by_user = transcript(&dir, "by-user.jsonl", "aborted");
        let (journal, _) = TurnJournal::open(&dir, 1, &HashSet::new());
        for session in [&aborted, &finished, &by_user] {
            journal.started(session, started, true);
        }
        journal.settled(&by_user);
        journal.close();
        for session in [&aborted, &finished] {
            journal.settled(session);
            assert_eq!(journal.agent_exited(session, 2), None);
        }
        let (_, cut) = TurnJournal::open(&dir, 3, &HashSet::new());
        assert_eq!(cut, [(aborted, Lost::Turn)]);
        let (_, cut) = TurnJournal::open(&dir, 4, &HashSet::new());
        assert!(cut.is_empty(), "told once");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An agent that waits for background work never goes on after a power cut,
    /// and nobody was told. A daemon that stops in good order says so itself.
    #[test]
    fn background_work_that_died_with_the_daemon_is_known_to_the_next() {
        let dir = std::env::temp_dir().join(format!("omp-pulse-turn-work-{}", std::process::id()));
        for stopped_in_good_order in [false, true] {
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let started = 1_791_972_000_000; // 2026-10-14T10:00:00Z
            let waiting = transcript(&dir, "waiting.jsonl", "stop");
            let woken = transcript(&dir, "woken.jsonl", "toolUse");
            // Its second stop in one run, which omp says less about.
            let again = transcript(&dir, "waiting-again.jsonl", "stop");
            let done = transcript(&dir, "done.jsonl", "stop");
            let given_up = transcript(&dir, "given-up.jsonl", "stop");
            let (journal, _) = TurnJournal::open(&dir, 1, &HashSet::new());
            for session in [&waiting, &again, &woken, &done, &given_up] {
                journal.started(session, started, true);
                journal.waits(session, true);
                journal.settled(session);
            }
            journal.started(&again, started, true);
            journal.started(&woken, started, true);
            journal.waits(&woken, false);
            journal.waits(&done, false);
            journal.released(&given_up);
            if stopped_in_good_order {
                journal.close();
                journal.waits(&done, true);
            }
            let (journal, mut lost) = TurnJournal::open(&dir, 2, &HashSet::new());
            lost.sort_by(|a, b| a.0.cmp(&b.0));
            let work = [(again, Lost::Work), (waiting.clone(), Lost::Work)];
            let mut expected = vec![(woken, Lost::Turn)];
            if !stopped_in_good_order {
                expected.splice(0..0, work);
            }
            assert_eq!(lost, expected);
            assert_eq!(
                journal.get(&waiting),
                None,
                "there is no turn to go on with"
            );
            let (_, lost) = TurnJournal::open(&dir, 3, &HashSet::new());
            assert!(lost.is_empty(), "told once");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
