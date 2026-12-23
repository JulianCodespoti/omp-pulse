//! The daemon's shared notification inbox: one bounded, durable list of recent
//! notifications with shared read/dismissed state, and the cursor-addressed
//! stream clients resume from.
//!
//! Every notification the daemon raises is recorded here BEFORE it reaches a
//! transport, so a push or SSE event never names a notification that a restart
//! could forget. Each daemon
//! has one inbox and a durable `daemonId`; paired devices share its read and
//! dismissed state, and a client that knows two computers keeps one cursor per
//! `daemonId`.
//!
//! There is one counter, `rev`. It is bumped by every change (a new
//! notification, a read, a dismissal), persisted with the records, and is the
//! only thing a cursor (`v1.<daemonId>.<rev>`) names. A notification's
//! `created` revision is its position in the stream; its `updated` revision is
//! the last change a reconnecting client may have missed. The first file is
//! seeded from the wall clock so numeric `Last-Event-ID`s persisted by older
//! phones (which were wall-clock seeded too) stay below every new revision.
//!
//! Three rules the clients depend on:
//! - Delivered is not read, and read is not an answered question: acknowledging
//!   only moves the flags here; the dialog's own resolution is separate.
//! - Catch-up never alerts for something already read or dismissed. Whether an
//!   item is still unread is decided when its event is SENT, not when the
//!   backlog was computed, so an acknowledgement landing mid-backlog wins.
//! - A cursor the daemon cannot honour (another daemon's, unparseable, from the
//!   future, or older than what eviction forgot) gets a silent snapshot rather
//!   than a guess.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use p256::elliptic_curve::rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::broadcast;
use tracing::warn;

use super::alerts::KIND_AGENT_END;

#[cfg(test)]
mod tests;

/// Notifications retained (and persisted). A burst of sessions finishing
/// together, plus what a phone left in a pocket for a day has not looked at.
pub const INBOX_CAPACITY: usize = 100;
/// Most bytes one recorded payload may serialise to; a larger one is refused.
/// With [`INBOX_CAPACITY`] this bounds the file at about 800 KB, and in
/// practice records are under 1 KB because titles and bodies are clipped to
/// [`TITLE_MAX_BYTES`] and [`BODY_MAX_BYTES`] first.
pub const MAX_RECORD_BYTES: usize = 8192;
pub const TITLE_MAX_BYTES: usize = 256;
pub const BODY_MAX_BYTES: usize = 1024;
/// Longest session path the debug route accepts (a real path is bounded by
/// the OS); keeps its recorded notification inside [`MAX_RECORD_BYTES`].
pub const MAX_SESSION_PATH_BYTES: usize = 4096;
/// Longest accepted notification id in an acknowledgement. Ids are
/// `<32 hex>-<digits>`; anything longer cannot match.
pub const MAX_ID_LEN: usize = 96;
/// Live fan-out depth. A subscriber that lags past it reconciles from the
/// inbox instead of losing anything.
const EVENT_CHANNEL_CAPACITY: usize = 32;
const STORE_VERSION: u64 = 1;
const CURSOR_PREFIX: &str = "v1.";

/// Persisted shape of one notification. `payload` is exactly what
/// `push_payload` built, so the inbox never re-declares its fields.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Record {
    id: String,
    created: u64,
    updated: u64,
    read: bool,
    dismissed: bool,
    /// Listed only. No phone has alerted for it, nor may one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    quiet: bool,
    /// Quiet until it is decided whether to tell it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    held_back: bool,
    /// Some browser may not have been sent the alert yet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    unsent: bool,
    /// A finished turn nobody has checked, the latest of its chat. Reading it is
    /// not checking it: the reply says what was done, and the work itself may
    /// still be wrong.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    to_check: bool,
    /// When it was recorded, or told if that came later (epoch ms). A file from
    /// before this was kept has none, which makes the record old.
    #[serde(default)]
    at: u64,
    /// Revisions it was alerted under before. A phone that was away since may
    /// still show it under the id of one of them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    earlier: Vec<u64>,
    payload: Value,
}

impl Record {
    /// Neither read nor dismissed anywhere.
    fn unread(&self) -> bool {
        !self.read && !self.dismissed
    }

    /// Still worth alerting for.
    fn alerts(&self) -> bool {
        self.unread() && !self.quiet
    }

    /// By the wall clock, as a restart may lie in between.
    fn age(&self) -> Duration {
        Duration::from_millis(now_millis().saturating_sub(self.at))
    }

    /// The wire `Notification`: the push payload plus identity and shared state.
    fn view(&self, daemon_id: &str) -> Value {
        let mut view = self.payload.clone();
        if let Some(object) = view.as_object_mut() {
            object.insert("daemonId".into(), json!(daemon_id));
            object.insert("notificationId".into(), json!(self.id));
            object.insert("read".into(), json!(self.read));
            object.insert("dismissed".into(), json!(self.dismissed));
            object.insert("toCheck".into(), json!(self.to_check));
        }
        view
    }
}

#[derive(Serialize, Deserialize)]
struct Stored {
    version: u64,
    #[serde(rename = "daemonId")]
    daemon_id: String,
    rev: u64,
    floor: u64,
    notifications: Vec<Record>,
}

#[derive(Clone)]
struct State {
    daemon_id: String,
    /// Last revision handed out. Never decreases, across restarts too.
    rev: u64,
    /// Highest `updated` revision of any record eviction has forgotten. A
    /// cursor below it may have missed a change to a forgotten record.
    floor: u64,
    /// Oldest first; `created` ascends.
    records: VecDeque<Record>,
}

/// What changed. Carries only identity: subscribers read the record's current
/// state when they send, so a queued event can never outlive an acknowledgement.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EventKind {
    New,
    State,
}

#[derive(Clone, Debug)]
pub struct Event {
    pub rev: u64,
    pub kind: EventKind,
    id: String,
}

/// The exact-id acknowledgement a client may make.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AckState {
    Read,
    Dismissed,
    /// The work of a finished turn was approved.
    Checked,
}

impl AckState {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "read" => Some(Self::Read),
            "dismissed" => Some(Self::Dismissed),
            "checked" => Some(Self::Checked),
            _ => None,
        }
    }
}

#[derive(Debug)]
pub enum AckError {
    /// The client addressed a different (or a replaced) daemon identity.
    DaemonMismatch,
    /// The change could not be made durable and was rolled back.
    Persist(String),
}

pub struct Ack {
    pub cursor: String,
    /// Views of the notifications whose state actually changed.
    pub updated: Vec<Value>,
}

pub struct Inbox {
    /// `None` keeps the inbox in memory only: the one-shot CLI commands must
    /// never write over (or race) the running daemon's file.
    path: Option<PathBuf>,
    state: Mutex<State>,
    events: broadcast::Sender<Arc<Event>>,
    /// One change at a time: see [`Inbox::commit`].
    writer: tokio::sync::Semaphore,
}

fn random_hex(bytes: usize) -> String {
    let mut raw = vec![0u8; bytes];
    OsRng.fill_bytes(&mut raw);
    raw.iter().map(|b| format!("{b:02x}")).collect()
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
        .max(1)
}

fn fresh_state() -> State {
    State {
        daemon_id: random_hex(16),
        rev: now_millis(),
        floor: 0,
        records: VecDeque::new(),
    }
}

fn serialise(state: &State) -> Result<String, String> {
    serde_json::to_string(&json!({
        "version": STORE_VERSION,
        "daemonId": state.daemon_id,
        "rev": state.rev,
        "floor": state.floor,
        "notifications": state.records,
    }))
    .map_err(|e| format!("cannot serialise the notification inbox: {e}"))
}

/// `text` cut to at most `max` bytes at a character boundary. Titles and
/// bodies are clipped with this before they are recorded.
pub fn clip(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn cursor_for(daemon_id: &str, rev: u64) -> String {
    format!("{CURSOR_PREFIX}{daemon_id}.{rev}")
}

impl Inbox {
    /// Open the inbox persisted at `path`, creating it on first run. An
    /// unreadable file is moved aside and replaced by a new identity rather
    /// than failing startup: clients see a new `daemonId` and resynchronise
    /// from a silent snapshot.
    pub fn open(path: PathBuf) -> Arc<Self> {
        let state = match std::fs::read_to_string(&path) {
            Ok(raw) => match parse_store(&raw) {
                Ok(state) => state,
                Err(e) => {
                    warn!(path = %path.display(), error = %e,
                        "notification inbox unreadable; starting a new one");
                    let mut aside = path.as_os_str().to_os_string();
                    aside.push(".corrupt");
                    let _ = std::fs::rename(&path, PathBuf::from(aside));
                    fresh_state()
                }
            },
            Err(_) => fresh_state(),
        };
        let inbox = Self::with(Some(path), state);
        // Persist the identity at once: a daemon that never raises a
        // notification must still present the same id after a restart.
        if let Some(path) = &inbox.path
            && let Err(e) =
                serialise(&inbox.lock()).and_then(|json| super::write_atomic(path, &json))
        {
            warn!(error = %e, "cannot persist the notification inbox");
        }
        inbox
    }

    /// Volatile inbox with its own identity, for one-shot CLI commands.
    pub fn memory() -> Arc<Self> {
        Self::with(None, fresh_state())
    }

    fn with(path: Option<PathBuf>, state: State) -> Arc<Self> {
        Arc::new(Self {
            path,
            state: Mutex::new(state),
            events: broadcast::channel(EVENT_CHANNEL_CAPACITY).0,
            writer: tokio::sync::Semaphore::new(1),
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn daemon_id(&self) -> String {
        self.lock().daemon_id.clone()
    }

    /// The cursor naming the inbox as it is now.
    pub fn cursor(&self) -> String {
        let state = self.lock();
        cursor_for(&state.daemon_id, state.rev)
    }

    /// `GET /api/notifications` and the stream's `snapshot` event share this.
    pub fn snapshot(&self) -> Value {
        snapshot_of(&self.lock())
    }

    /// Apply one change atomically and fail closed: the change is made on a
    /// copy, written to disk off the async workers, and only then becomes the
    /// live state and is announced. A failed write therefore changes nothing,
    /// issues no id and sends no event, and the inbox in memory never runs
    /// ahead of the file (so no id can be handed out twice after a restart).
    /// `mutate` returns the events that announce its change: none for one that
    /// no client can see, and `None` when nothing changed.
    ///
    /// Changes run one at a time behind `writer`, so at most one blocking
    /// thread is ever busy with inbox I/O. The work is spawned, so a caller
    /// that goes away (a dropped HTTP request) cannot leave the file ahead of
    /// memory by abandoning the step half way.
    async fn commit<R, E>(
        self: &Arc<Self>,
        mutate: impl FnOnce(&mut State) -> Result<(R, Option<Vec<Event>>), E> + Send + 'static,
        write_failed: fn(String) -> E,
    ) -> Result<R, E>
    where
        R: Send + 'static,
        E: Send + 'static,
    {
        let this = Arc::clone(self);
        let task = crate::task::spawn(async move {
            let _writer = this.writer.acquire().await;
            let mut next = this.lock().clone();
            let (result, events) = mutate(&mut next)?;
            let Some(events) = events else {
                return Ok(result);
            };
            if let Some(path) = this.path.clone() {
                let json = serialise(&next).map_err(write_failed)?;
                crate::task::spawn_blocking(move || super::write_atomic(&path, &json))
                    .await
                    .map_err(|e| format!("inbox write task failed: {e}"))
                    .and_then(|written| written)
                    .map_err(write_failed)?;
            }
            // Under the lock, like every subscription: a subscriber's backlog
            // and live receiver are taken atomically against this swap.
            let mut state = this.lock();
            *state = next;
            for event in events {
                let _ = this.events.send(Arc::new(event));
            }
            Ok(result)
        });
        match task.await {
            Ok(result) => result,
            Err(e) => Err(write_failed(format!("inbox task failed: {e}"))),
        }
    }

    /// Record a new notification (payload from `push_payload`) and return its
    /// wire view, once it is durable. Fails, recording nothing, when the write
    /// fails or the payload exceeds [`MAX_RECORD_BYTES`].
    pub async fn record(self: &Arc<Self>, payload: Value) -> Result<Value, String> {
        self.add(payload, false).await
    }

    /// Record a notification that no phone alerts for yet: the app lists it,
    /// unread. [`Inbox::announce`] makes an alert of it, and
    /// [`Inbox::keep_quiet`] leaves it at that.
    pub async fn record_quietly(self: &Arc<Self>, payload: Value) -> Result<Value, String> {
        self.add(payload, true).await
    }

    async fn add(self: &Arc<Self>, payload: Value, quiet: bool) -> Result<Value, String> {
        let size = payload.to_string().len();
        if size > MAX_RECORD_BYTES {
            return Err(format!(
                "notification is {size} bytes, over {MAX_RECORD_BYTES}"
            ));
        }
        self.commit(
            move |next| {
                next.rev += 1;
                let rev = next.rev;
                let record = Record {
                    id: format!("{}-{rev}", next.daemon_id),
                    created: rev,
                    updated: rev,
                    read: false,
                    dismissed: false,
                    quiet,
                    held_back: quiet,
                    unsent: true,
                    to_check: payload["kind"] == KIND_AGENT_END,
                    at: now_millis(),
                    earlier: Vec::new(),
                    payload,
                };
                let view = record.view(&next.daemon_id);
                let event = Event {
                    rev,
                    kind: if quiet {
                        EventKind::State
                    } else {
                        EventKind::New
                    },
                    id: record.id.clone(),
                };
                if record.to_check {
                    // This turn went on from the one before, so checking it checks both.
                    let session = &record.payload["sessionPath"];
                    for earlier in &mut next.records {
                        earlier.to_check &= earlier.payload["sessionPath"] != *session;
                    }
                }
                next.records.push_back(record);
                while next.records.len() > INBOX_CAPACITY {
                    // Work still to be checked outlives notifications that are only history:
                    // on a busy day a chat finished in the morning was forgotten by the evening.
                    let settled = next.records.iter().position(|r| !r.to_check);
                    if let Some(evicted) = next.records.remove(settled.unwrap_or(0)) {
                        next.floor = next.floor.max(evicted.updated);
                    }
                }
                Ok((view, Some(vec![event])))
            },
            std::convert::identity,
        )
        .await
    }

    /// Alert for a notification that was recorded quietly, or once more for one
    /// that nobody has read. It moves to the end under a new id, because every
    /// client alerts for an id once. `None` when it has been read, dismissed or
    /// forgotten since.
    pub async fn announce(self: &Arc<Self>, id: &str) -> Result<Option<Value>, String> {
        let id = id.to_string();
        self.commit(
            move |next| {
                let index = next.records.iter().position(|r| r.id == id && r.unread());
                let Some(mut record) = index.and_then(|index| next.records.remove(index)) else {
                    return Ok((None, None));
                };
                next.rev += 1;
                let rev = next.rev;
                if !record.quiet {
                    record.earlier.push(record.created);
                }
                record.id = format!("{}-{rev}", next.daemon_id);
                record.created = rev;
                record.updated = rev;
                record.quiet = false;
                record.held_back = false;
                record.unsent = true;
                record.at = now_millis();
                let view = record.view(&next.daemon_id);
                let event = Event {
                    rev,
                    kind: EventKind::New,
                    id: record.id.clone(),
                };
                next.records.push_back(record);
                Ok((Some(view), Some(vec![event])))
            },
            std::convert::identity,
        )
        .await
    }

    /// Nobody will be told of `id`, which was recorded quietly.
    pub async fn keep_quiet(self: &Arc<Self>, id: &str) -> Result<(), String> {
        self.clear(id, |record| &mut record.held_back).await
    }

    /// Every browser has been sent the alert `id`, or never will be.
    pub async fn sent(self: &Arc<Self>, id: &str) -> Result<(), String> {
        self.clear(id, |record| &mut record.unsent).await
    }

    /// Take a mark off a record that only the next daemon would look at.
    async fn clear(
        self: &Arc<Self>,
        id: &str,
        mark: fn(&mut Record) -> &mut bool,
    ) -> Result<(), String> {
        let id = id.to_string();
        self.commit(
            move |next| {
                let record = next.records.iter_mut().find(|r| r.id == id);
                let marked = record.is_some_and(|record| std::mem::take(mark(record)));
                Ok(((), marked.then(Vec::new)))
            },
            std::convert::identity,
        )
        .await
    }

    /// Nothing the agent has finished in `session` so far needs checking. Its
    /// notification stays as it is: it may not have been told yet, and an agent
    /// in a loop goes on by itself at once. Without `tell`, clients hear with
    /// the next change, which is on its way: each one is a request from every
    /// phone that is on.
    pub async fn settle(self: &Arc<Self>, session: &str, tell: bool) -> Result<(), String> {
        let session = session.to_string();
        self.commit(
            move |next| {
                let mut events = Vec::new();
                let mut settled = false;
                for record in &mut next.records {
                    if !record.to_check || record.payload["sessionPath"] != session {
                        continue;
                    }
                    settled = true;
                    record.to_check = false;
                    if tell {
                        next.rev += 1;
                        record.updated = next.rev;
                        events.push(Event {
                            rev: next.rev,
                            kind: EventKind::State,
                            id: record.id.clone(),
                        });
                    }
                }
                Ok(((), settled.then_some(events)))
            },
            std::convert::identity,
        )
        .await
    }

    /// The ids of what was recorded quietly and never decided, because the
    /// daemon was killed first, and how long ago that was.
    pub fn held_back(&self) -> Vec<(String, Duration)> {
        let state = self.lock();
        let held_back = |r: &&Record| r.held_back && r.unread();
        let records = state.records.iter().filter(held_back);
        records.map(|r| (r.id.clone(), r.age())).collect()
    }

    /// The alerts that may not have gone out to every browser, unless they are
    /// older than `oldest`.
    pub fn unsent(&self, oldest: Duration) -> Vec<Value> {
        let state = self.lock();
        let unsent = |r: &&Record| r.unsent && r.alerts() && r.age() <= oldest;
        let records = state.records.iter().filter(unsent);
        records.map(|r| r.view(&state.daemon_id)).collect()
    }

    /// The ids of the notifications of `kind` that nobody has read.
    pub fn unread(&self, kind: &str) -> Vec<String> {
        let state = self.lock();
        let unread = state.records.iter().filter(|r| r.unread());
        unread
            .filter(|r| r.payload["kind"] == kind)
            .map(|r| r.id.clone())
            .collect()
    }

    /// The sessions whose finished turn is one of `ids` and not checked.
    pub fn to_check(&self, ids: &[String]) -> Vec<String> {
        let state = self.lock();
        let open = |r: &&Record| r.to_check && ids.contains(&r.id);
        let records = state.records.iter().filter(open);
        records
            .filter_map(|r| r.payload["sessionPath"].as_str().map(str::to_owned))
            .collect()
    }

    /// Mark exact notification ids read, dismissed or checked. Unknown ids (never
    /// existed, or evicted) are ignored and already-set flags are untouched,
    /// so the call is idempotent and a repeat creates no revision. Either the
    /// whole change is durable or none of it applies.
    pub async fn acknowledge(
        self: &Arc<Self>,
        daemon_id: &str,
        ids: &[String],
        to: AckState,
    ) -> Result<Ack, AckError> {
        let (daemon_id, ids) = (daemon_id.to_string(), ids.to_vec());
        self.commit(
            move |next| {
                if next.daemon_id != daemon_id {
                    return Err(AckError::DaemonMismatch);
                }
                let mut changed: Vec<usize> = Vec::new();
                let mut events = Vec::new();
                for id in &ids {
                    let Some(index) = next.records.iter().position(|r| &r.id == id) else {
                        continue;
                    };
                    let Record {
                        read,
                        dismissed,
                        to_check,
                        ..
                    } = next.records[index];
                    let after = match to {
                        AckState::Read => (true, dismissed, to_check),
                        AckState::Dismissed => (true, true, to_check),
                        AckState::Checked => (true, dismissed, false),
                    };
                    if (read, dismissed, to_check) == after {
                        continue;
                    }
                    next.rev += 1;
                    let rev = next.rev;
                    let record = &mut next.records[index];
                    (record.read, record.dismissed, record.to_check) = after;
                    record.updated = rev;
                    events.push(Event {
                        rev,
                        kind: EventKind::State,
                        id: record.id.clone(),
                    });
                    changed.push(index);
                }
                let updated = changed
                    .iter()
                    .map(|index| next.records[*index].view(&next.daemon_id))
                    .collect();
                let ack = Ack {
                    cursor: cursor_for(&next.daemon_id, next.rev),
                    updated,
                };
                Ok((ack, (!events.is_empty()).then_some(events)))
            },
            AckError::Persist,
        )
        .await
    }

    /// Every inbox change, for the web client's invalidation frame.
    pub fn subscribe_changes(&self) -> broadcast::Receiver<Arc<Event>> {
        self.events.subscribe()
    }

    /// Open a stream. `last_event_id` is the reconnecting client's cursor.
    pub fn subscribe(self: &Arc<Self>, mode: Mode, last_event_id: Option<&str>) -> Subscription {
        let state = self.lock();
        // Taken under the same lock as every publication: nothing can be
        // published between this receiver and the backlog below.
        let live = self.events.subscribe();
        let from = match mode {
            Mode::Inbox => last_event_id.and_then(|raw| parse_cursor(&state.daemon_id, raw)),
            Mode::Legacy => last_event_id.and_then(|raw| raw.trim().parse::<u64>().ok()),
        };
        let (pending, delivered) = backlog(&state, mode, from);
        Subscription {
            inbox: Arc::clone(self),
            mode,
            live,
            pending,
            delivered,
            covered: state.rev,
        }
    }

    /// The current wire view of `id`, if still retained.
    fn view_of(&self, id: &str, only_alerts: bool) -> Option<Value> {
        let state = self.lock();
        state
            .records
            .iter()
            .find(|r| r.id == id)
            .filter(|r| !only_alerts || r.alerts())
            .map(|r| r.view(&state.daemon_id))
    }

    /// What a push about `id` may claim now. One the inbox has forgotten, a
    /// hundred notifications later, may claim nothing.
    pub fn standing(&self, id: &str) -> Standing {
        let state = self.lock();
        let record = state.records.iter().find(|r| r.id == id);
        let latest = record.and_then(|record| {
            let tag = &record.payload["tag"];
            let mut shown = state.records.iter().filter(|r| !r.quiet);
            shown.rfind(|r| r.payload["tag"] == *tag)
        });
        Standing {
            unread: record.is_some_and(Record::unread),
            latest: latest.is_some_and(|r| r.id == id),
        }
    }
}

fn snapshot_of(state: &State) -> Value {
    let listed = state.records.iter().map(|record| {
        let mut view = record.view(&state.daemon_id);
        view["at"] = json!(record.at);
        view
    });
    json!({
        "daemonId": state.daemon_id,
        "cursor": cursor_for(&state.daemon_id, state.rev),
        "notifications": listed.collect::<Vec<_>>(),
    })
}

/// What a push about a notification may still claim, asked as it is sent.
pub struct Standing {
    /// Nobody has read or dismissed it.
    pub unread: bool,
    /// Nothing recorded since has taken its notification slot (its `tag`).
    pub latest: bool,
}

/// The revision a cursor names, only when it is this daemon's.
fn parse_cursor(daemon_id: &str, raw: &str) -> Option<u64> {
    let (owner, rev) = raw.trim().strip_prefix(CURSOR_PREFIX)?.rsplit_once('.')?;
    (owner == daemon_id).then(|| rev.parse().ok()).flatten()
}

fn parse_store(raw: &str) -> Result<State, String> {
    let stored: Stored = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if stored.version != STORE_VERSION {
        return Err(format!("unsupported inbox version {}", stored.version));
    }
    if stored.daemon_id.is_empty() {
        return Err("inbox has no daemon id".to_string());
    }
    let mut records: VecDeque<Record> = stored.notifications.into();
    while records.len() > INBOX_CAPACITY {
        records.pop_front();
    }
    // A hand-edited file must not hand out a revision twice.
    let rev = records.iter().map(|r| r.updated).fold(stored.rev, u64::max);
    Ok(State {
        daemon_id: stored.daemon_id,
        rev,
        floor: stored.floor,
        records,
    })
}

/// How a stream speaks. `Legacy` is the pre-inbox contract (numeric ids, only
/// `notify` events); `Inbox` is `?inbox=1`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Mode {
    Inbox,
    Legacy,
}

#[derive(Debug)]
enum Item {
    Snapshot {
        rev: u64,
        data: Value,
    },
    Notify {
        id: String,
        rev: u64,
    },
    State {
        id: String,
        rev: u64,
    },
    /// `id` is settled, and the client knows it as `known_as`.
    Settled {
        id: String,
        known_as: String,
        rev: u64,
    },
}

/// What a resume owes a client, and the revision it is then current through.
/// `from` is a cursor the daemon honours, if any. A snapshot (inbox mode) is
/// owed when there is none, or it cannot be honoured; legacy mode replays the
/// unread backlog from 0, as the ring always did.
fn backlog(state: &State, mode: Mode, from: Option<u64>) -> (VecDeque<Item>, u64) {
    match mode {
        Mode::Inbox => match from.filter(|rev| *rev >= state.floor && *rev <= state.rev) {
            None => (
                VecDeque::from([Item::Snapshot {
                    rev: state.rev,
                    data: snapshot_of(state),
                }]),
                state.rev,
            ),
            Some(from) => {
                let mut changed: Vec<&Record> =
                    state.records.iter().filter(|r| r.updated > from).collect();
                changed.sort_by_key(|r| r.updated);
                let items = changed
                    .into_iter()
                    .filter_map(|r| {
                        let (id, rev) = (r.id.clone(), r.updated);
                        if r.created > from {
                            // New to the client: alert only if still unread. But
                            // it may show the same question from before.
                            let known = r.earlier.iter().rfind(|rev| **rev <= from);
                            if r.alerts() {
                                Some(Item::Notify { id, rev })
                            } else {
                                known.map(|known| Item::Settled {
                                    id,
                                    known_as: format!("{}-{known}", state.daemon_id),
                                    rev,
                                })
                            }
                        } else {
                            Some(Item::State { id, rev })
                        }
                    })
                    .collect();
                (items, from)
            }
        },
        Mode::Legacy => {
            let from = from.filter(|rev| *rev <= state.rev).unwrap_or(0);
            let items = state
                .records
                .iter()
                .filter(|r| r.created > from && r.alerts())
                .map(|r| Item::Notify {
                    id: r.id.clone(),
                    rev: r.created,
                })
                .collect();
            (items, from)
        }
    }
}

/// One SSE frame's worth of delivery.
#[derive(Debug)]
pub struct Delivery {
    /// SSE `id:`: a cursor (inbox mode) or a number (legacy).
    pub id: String,
    /// SSE `event:` name.
    pub event: &'static str,
    pub data: Value,
}

/// One subscriber's view of the inbox: its backlog, then the live fan-out.
/// A publication is either in the backlog or on the live receiver, never both
/// and never neither: both are taken under the inbox lock, and `covered` drops
/// live events a later reconcile already accounted for.
pub struct Subscription {
    inbox: Arc<Inbox>,
    mode: Mode,
    live: broadcast::Receiver<Arc<Event>>,
    pending: VecDeque<Item>,
    /// Highest revision this subscriber has handled (sent or deliberately
    /// skipped); where a reconcile resumes from.
    delivered: u64,
    /// Live events at or below this revision are already covered.
    covered: u64,
}

impl Subscription {
    fn event_id(&self, rev: u64) -> String {
        match self.mode {
            Mode::Inbox => cursor_for(&self.inbox.daemon_id(), rev),
            Mode::Legacy => rev.to_string(),
        }
    }

    /// The next delivery, backlog before live. `None` once the inbox is gone.
    pub async fn next(&mut self) -> Option<Delivery> {
        loop {
            while let Some(item) = self.pending.pop_front() {
                if let Some(delivery) = self.resolve(item) {
                    return Some(delivery);
                }
            }
            match self.live.recv().await {
                Ok(event) => {
                    if event.rev <= self.covered {
                        continue;
                    }
                    let item = match event.kind {
                        EventKind::New => Item::Notify {
                            id: event.id.clone(),
                            rev: event.rev,
                        },
                        EventKind::State => Item::State {
                            id: event.id.clone(),
                            rev: event.rev,
                        },
                    };
                    if let Some(delivery) = self.resolve(item) {
                        return Some(delivery);
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => self.reconcile(),
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    }

    /// Turn an item into a frame using the record's state NOW. An alert for
    /// something read or dismissed since the item was queued is dropped.
    fn resolve(&mut self, item: Item) -> Option<Delivery> {
        match item {
            Item::Snapshot { rev, data } => {
                self.delivered = self.delivered.max(rev);
                Some(Delivery {
                    id: self.event_id(rev),
                    event: "snapshot",
                    data,
                })
            }
            Item::Notify { id, rev } => {
                self.delivered = self.delivered.max(rev);
                let data = self.inbox.view_of(&id, true)?;
                Some(Delivery {
                    id: self.event_id(rev),
                    event: "notify",
                    data,
                })
            }
            Item::Settled { id, known_as, rev } => {
                self.delivered = self.delivered.max(rev);
                let mut data = self.inbox.view_of(&id, false)?;
                data["notificationId"] = json!(known_as);
                Some(Delivery {
                    id: self.event_id(rev),
                    event: "state",
                    data,
                })
            }
            Item::State { id, rev } => {
                self.delivered = self.delivered.max(rev);
                // A legacy phone cannot clear anything, so it is told nothing.
                if self.mode == Mode::Legacy {
                    return None;
                }
                let data = self.inbox.view_of(&id, false)?;
                Some(Delivery {
                    id: self.event_id(rev),
                    event: "state",
                    data,
                })
            }
        }
    }

    /// The receiver fell behind the fan-out: recompute what is owed from
    /// where this subscriber got to, exactly as a reconnect would.
    fn reconcile(&mut self) {
        let state = self.inbox.lock();
        let from = Some(self.delivered);
        let (pending, delivered) = backlog(&state, self.mode, from);
        self.pending = pending;
        self.delivered = delivered;
        self.covered = state.rev;
    }
}
