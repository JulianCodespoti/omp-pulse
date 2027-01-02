//! WS client registry / fan-out hub.
//!
//! Clients attach per session and receive frames pushed by the router task
//! and watcher. Two measured pathologies
//! shape this design (evidence in docs/internals/performance.md):
//!
//! * **Unbounded per-client memory** (F2): a stalled phone used to pin RSS at
//!   2.55x the appended bytes because every client's queue was an
//!   `mpsc::unbounded_channel()`. Queues here are bounded LAST-VALUE CACHES:
//!   a newer supersedable frame REPLACES a pending one instead of queueing
//!   behind it, so memory has a hard ceiling (`ws_queue_cap` frames) and a
//!   slow link automatically receives fewer, larger-step updates — the drain
//!   rate is the adaptation signal, no timers, no RTT estimation.
//! * **Streaming amplification** (F5): full-message snapshots cost 39–76x the
//!   reply size on the wire because every `message_update` re-sends the whole
//!   accumulating message. Frames here carry an optional DELTA tagged with the
//!   `base_seq` it continues from; the hub delivers the delta only to a client
//!   whose last delivered seq equals `base_seq`, and the canonical full text
//!   to everyone else. Correctness is structural, not conditional: full text
//!   is always valid, so every fallback is safe by construction.
//! * **Hidden audiences** (battery): the web app keeps its socket open while
//!   the phone is locked or the app is backgrounded, so the watcher's tail
//!   and 250 ms stat loop stayed hot for a pocketed phone, and the reply being
//!   written streamed into a page nobody saw. [`WsHub::has_audience`] counts
//!   only VISIBLE clients with headroom, and a hidden client is not sent what a
//!   later frame says again. Shown again, it is brought what it was not sent
//!   over the same socket ([`Outgoing::Tail`], [`Outgoing::Live`]). The hub
//!   wakes the parked watcher whenever an audience can appear.
//! * **Orders on top of orders**: a client that lost frames is ordered to fetch
//!   again once, and is told nothing more until it has read everything sent
//!   before ([`Outgoing::Ask`]). One phone was given 165 orders in two minutes,
//!   each drained into a socket that nobody was reading.
//!
//! All hub methods are synchronous and lock-scoped; the only `.await` in the
//! module is [`ClientRx::recv`], which touches nothing but the client's own
//! queue. No lock is held across an `.await`.

pub(crate) mod checkpoint;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::Notify;

use crate::metrics;
use crate::types::SharedConfig;

/// Opaque identifier for one attached WS client.
pub type ClientId = u64;

/// Called whenever a session may have just gained an audience (see
/// [`WsHub::set_audience_wake`]). Must be cheap and non-blocking: it runs on
/// socket tasks and on the receive path.
pub type AudienceWake = Box<dyn Fn() + Send + Sync>;

/// Shared between the hub and every [`ClientRx`], so a receiver can fire the
/// wake without reaching back into the hub. Empty until main.rs wires it.
type WakeHook = Arc<OnceLock<AudienceWake>>;

fn fire(hook: &WakeHook) {
    if let Some(wake) = hook.get() {
        wake();
    }
}

/// Which frames are idempotent SNAPSHOTS and may therefore be conflated
/// (a newer frame fully contains an older one with the same key).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Collapse {
    /// lifecycle, entries, bash_result, error — never collapsed.
    None,
    /// supersedable per assistant message id.
    Update(Arc<str>),
    /// Full agent roster: supersedable only by another roster. Never silently
    /// evict its latest snapshot; a delivery gap must be signaled with resync.
    Agents,
    /// Watcher partial line, keyed by its anchor byte offset: a newer partial
    /// at the same anchor is the same unterminated line grown further, and the
    /// client keeps only the latest text per offset. Never a delta chain.
    Partial(u64),
}

impl Collapse {
    /// Whether the next frame of its chain, or the live cut, says all of this
    /// again. A roster does not count: the last one may stay the last.
    fn is_said_again(&self) -> bool {
        matches!(self, Collapse::Update(_) | Collapse::Partial(_))
    }
}

/// Entries of a chat's file as its clients are sent them, and the bytes that
/// they are.
pub fn entries_frame(from: u64, to: u64, entries: Vec<serde_json::Value>) -> Arc<str> {
    // `Value::Array` moves the batch into the frame; `json!(entries)` deep-cloned
    // every entry (tool outputs included) just to print it.
    let entries = serde_json::Value::Array(entries);
    Arc::from(format!(
        r#"{{"type":"entries","from":{from},"to":{to},"entries":{entries}}}"#
    ))
}

/// What a `lean` client (data saver) is sent for a frame, when that differs
/// from everyone else. Nothing here changes what a frame MEANS: `text` stays
/// canonical and valid for every client, and a lean client is only ever sent
/// less than a full one, never different content.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Lean {
    /// The same frame as everyone else.
    #[default]
    Same,
    /// Live tool output. A lean client shows a running tool and then its
    /// result, so it is never sent the progress in between.
    Progress,
    /// A delta that moves only the thinking text: nothing a lean client
    /// shows. Unlike `Progress` it is sent in full when it replaced an older
    /// pending frame, because that frame's content lives only in this one.
    Thinking,
    /// The delta without its thinking edit.
    Delta(Arc<str>),
}

/// The queue accounts exact canonical wire bytes, even if every receiver
/// takes a delta. Count without allocating a growing String; serialize a full
/// fallback at most once, after releasing the queue lock. LazyLock drops the
/// captured event on first use and also on eviction without a receiver.
type FullEncoder = Box<dyn FnOnce() -> Arc<str> + Send + Sync>;
pub struct FrameText {
    bytes: usize,
    full: FullText,
}

enum FullText {
    Ready(Arc<str>),
    Deferred(std::sync::LazyLock<Arc<str>, FullEncoder>),
}

impl From<Arc<str>> for FrameText {
    fn from(text: Arc<str>) -> Self {
        Self {
            bytes: text.len(),
            full: FullText::Ready(text),
        }
    }
}

#[derive(Default)]
struct CountBytes(usize);
impl std::io::Write for CountBytes {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 += bytes.len();
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl FrameText {
    pub fn json<T: serde::Serialize + Send + Sync + 'static>(value: T, defer: bool) -> Self {
        if !defer {
            return Self::from(Arc::from(
                serde_json::to_string(&value).expect("event serializes"),
            ));
        }
        let mut count = CountBytes::default();
        serde_json::to_writer(&mut count, &value).expect("event serializes");
        let bytes = count.0;
        let encode: FullEncoder = Box::new(move || {
            let mut buf = Vec::with_capacity(bytes);
            serde_json::to_writer(&mut buf, &value).expect("event serializes");
            debug_assert_eq!(buf.len(), bytes);
            Arc::from(String::from_utf8(buf).expect("JSON is UTF-8"))
        });
        Self {
            bytes,
            full: FullText::Deferred(std::sync::LazyLock::new(encode)),
        }
    }
    pub(crate) fn len(&self) -> usize {
        self.bytes
    }
    fn canonical(&self) -> &Arc<str> {
        match &self.full {
            FullText::Ready(s) => s,
            FullText::Deferred(s) => s,
        }
    }
}

/// One broadcast frame. `text` is canonical and valid for EVERY client,
/// always; `delta` is a smaller increment that is valid ONLY for a client
/// whose last delivered seq equals `base_seq`.
pub struct OutFrame {
    /// from [`WsHub::next_seq`], monotone per session.
    pub seq: u64,
    /// canonical; valid for every client always.
    pub text: FrameText,
    /// `(base_seq, smaller frame)` — valid iff this client's position in THIS
    /// frame's collapse chain is exactly `base_seq`.
    pub delta: Option<(u64, Arc<str>)>,
    pub collapse: Collapse,
    /// What a lean client is sent instead; see [`Lean`].
    pub lean: Lean,
}

/// Capabilities a client advertises on attach (`?caps=delta,defl,bundle,lean`;
/// unknown tokens are ignored upstream). The default is a legacy client that
/// gets byte-identical frames to yesterday's protocol.
#[derive(Clone, Copy, Default, Debug)]
pub struct ClientCaps {
    /// accepts `{"type":"md",...}` delta frames.
    pub delta: bool,
    /// accepts raw-deflate BINARY frames for large frames.
    pub deflate: bool,
    /// accepts the first-screen `bundle` frame.
    pub bundle: bool,
    /// data saver: no live tool output and no live thinking text (see [`Lean`]).
    pub lean: bool,
}

/// What a client's socket does next.
#[derive(Debug, PartialEq, Eq)]
pub enum Outgoing {
    /// Send this frame.
    Frame(Arc<str>),
    /// Ask whether the client reads, and report it with [`ClientRx::answered`].
    /// A socket takes frames long after its phone has stopped reading them.
    Ask,
    /// Send what the chat's file holds from this offset on: the watcher passed
    /// it by while nobody was looking.
    Tail(u64),
    /// Send the reply being written and the tools running, if there are any.
    Live,
}

/// One pending frame plus whether a newer frame ever superseded it. `collapsed`
/// entries MUST be delivered as full text — the delta's base frame was
/// replaced before it was ever delivered (see [`resolve`]).
struct Queued {
    frame: Arc<OutFrame>,
    collapsed: bool,
}

/// What one push did, for hub-level accounting (all cheap atomics; nothing
/// here is on a per-frame hot path except the `len`).
#[derive(Default, Debug, PartialEq, Eq)]
struct PushOutcome {
    /// frames removed as superseded (in-place replace or overflow drop).
    superseded: u64,
    /// queue was cleared to a single resync order.
    resynced: bool,
    /// queue length after the push (high-water mark input).
    len: usize,
}

/// Whether a client that lost frames has shown that it reads again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Proof {
    /// It has not fallen behind.
    NotNeeded,
    /// It is to be asked.
    Due,
    /// It was, and has not answered.
    Asked,
}

/// The entries and their EXACT canonical-byte total, owned by ONE mutex.
///
/// The total IS the queue's memory bound (`budget`) and every frame can be
/// megabytes, so it is consulted on every push and every back-pressure check.
/// Keeping it beside the entries under the same lock makes it impossible to
/// change one without the other, and every mutation adjusts it in O(1) instead
/// of re-summing every queued frame's text (an O(frames) walk on the per-frame
/// hot path, repeated once per eviction iteration).
///
/// Bytes are counted on the CANONICAL `text` — the largest form a client can
/// be sent — so a client is never charged less than it can be made to hold.
struct QueueState {
    entries: VecDeque<Queued>,
    /// Sum of `entries[i].frame.text.len()`. Invariant: always exactly that
    /// sum, maintained only through the mutators below.
    bytes: usize,
    /// Frames were thrown away that no later one was sure to say again: the
    /// newest state of the reply being written, or of a running tool. See
    /// [`Outgoing::Live`].
    owes_live: bool,
    /// A resync order is among `entries`.
    ///
    /// INVARIANT: there is never a second one. The phone fetches when it reads
    /// the order, so one that has not gone out yet covers everything dropped
    /// until it does.
    ordered: bool,
    /// While this is needed, `entries` is that order alone and every frame is
    /// dropped: it goes out once the client has read all that was sent before.
    proof: Proof,
    /// The page reported itself hidden (backgrounded app, locked phone).
    hidden: bool,
    /// Frames that only the socket tells were thrown away while the page was
    /// hidden. It is ordered to fetch when it is shown, not before: nobody is
    /// looking, and a page that comes back over a new socket never needs it.
    missed: bool,
    /// The first offset of the chat's file that was passed by for this client.
    skipped_from: Option<u64>,
}

impl QueueState {
    fn len(&self) -> usize {
        self.entries.len()
    }

    /// Position of the first pending frame in `key`'s chain, or `None`.
    fn find(&self, key: &Collapse) -> Option<usize> {
        self.entries
            .iter()
            .position(|entry| entry.frame.collapse == *key)
    }

    /// Append a new pending frame.
    fn push_back(&mut self, frame: Arc<OutFrame>) {
        self.bytes += frame.text.len();
        self.entries.push_back(Queued {
            frame,
            collapsed: false,
        });
    }

    /// Replace the pending frame at `pos` IN PLACE, marking it `collapsed`
    /// (its delta base is gone, so it must go out as full text). The newer
    /// frame takes the older one's slot, so delivery order is unchanged.
    fn replace_at(&mut self, pos: usize, frame: Arc<OutFrame>) {
        let entry = &mut self.entries[pos];
        self.bytes -= entry.frame.text.len();
        self.bytes += frame.text.len();
        entry.frame = frame;
        entry.collapsed = true;
    }

    /// Drop the entry at `pos`.
    fn remove_at(&mut self, pos: usize) {
        self.owes_live = true;
        let entry = self.entries.remove(pos).expect("pos is in range");
        self.bytes -= entry.frame.text.len();
    }

    fn pop_front(&mut self) -> Option<Queued> {
        let entry = self.entries.pop_front()?;
        self.bytes -= entry.frame.text.len();
        if entry.frame.seq == 0 {
            self.ordered = false;
        }
        Some(entry)
    }

    /// Discard every pending frame.
    fn clear(&mut self) {
        self.owes_live = true;
        self.entries.clear();
        self.bytes = 0;
        self.ordered = false;
    }

    /// Discard every pending frame and leave exactly one (tiny) resync order.
    /// It covers a skipped tail as well. `false` when an order was waiting
    /// already, which this one stands for.
    fn reset_to_order(&mut self, reason: &'static str) -> bool {
        let is_new = !self.ordered;
        self.clear();
        self.push_back(resync_frame(reason));
        self.ordered = true;
        self.skipped_from = None;
        is_new
    }

    /// Sum of the queued canonical texts, recomputed from the entries. Test
    /// oracle for the incrementally maintained `bytes`; never used to make a
    /// decision.
    #[cfg(test)]
    fn sum_entry_bytes(&self) -> usize {
        self.entries.iter().map(|e| e.frame.text.len()).sum()
    }
}

/// One client's bounded frame queue. Frames are idempotent SNAPSHOTS except
/// for deltas, so this is a LAST-VALUE CACHE: a newer supersedable frame
/// replaces a pending one instead of queueing behind it (docs/internals/performance.md F2 — a
/// stalled phone used to pin RSS at 2.55x the appended bytes). The drain rate
/// is the adaptation signal: a slow link naturally receives fewer, larger
/// updates, with no timers and no RTT estimation.
struct ClientQueue {
    /// Entries plus their exact canonical-byte total, under ONE lock: the
    /// total is the memory bound, so it must never be able to drift from the
    /// entries it accounts for.
    q: Mutex<QueueState>,
    notify: Notify,
    closed: AtomicBool,
    cap: usize,
    /// This client is on the data saver, so it is never sent `Lean::Progress`.
    lean: bool,
    /// Byte budget across all pending frames, compared against
    /// [`QueueState::bytes`]. The frame COUNT is not a memory bound on its own:
    /// a watcher `entries`/`partial` frame can be megabytes, so a 64-frame
    /// queue is hundreds of MiB. Measured with a count-only cap, a non-reading
    /// client still grew daemon RSS 182 MiB while 150 MiB was appended — better
    /// than the 383 MiB before conflation, but still not a bound. This is the
    /// bound.
    budget: usize,
}

impl ClientQueue {
    fn new(cap: usize, budget: usize, lean: bool) -> Self {
        Self {
            q: Mutex::new(QueueState {
                entries: VecDeque::with_capacity(cap.min(16)),
                bytes: 0,
                owes_live: false,
                ordered: false,
                proof: Proof::NotNeeded,
                hidden: false,
                missed: false,
                skipped_from: None,
            }),
            notify: Notify::new(),
            closed: AtomicBool::new(false),
            cap,
            lean,
            budget,
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, QueueState> {
        self.q.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn is_full(&self, state: &QueueState) -> bool {
        state.len() >= self.cap || state.bytes >= self.budget
    }

    /// Can this queue accept another frame without tripping a ceiling? Used as
    /// back-pressure: a full queue means the client is not draining, so there is
    /// no point producing more for it. Reads the maintained total, so this is
    /// O(1) on the watcher's per-append path.
    ///
    /// Never while an order waits. Without that, back-pressure oscillates:
    /// overflow clears the queue to one order, which restores headroom, so the
    /// producer resumes immediately and overflows again — measured 123 resyncs
    /// and the full +321 MiB during a 150 MiB append.
    fn has_headroom(&self) -> bool {
        let state = self.state();
        !state.ordered && !self.is_full(&state)
    }

    fn is_hidden(&self) -> bool {
        self.state().hidden
    }

    /// Turn a queue sitting AT a ceiling into a stalled one holding a resync
    /// order. `true` when it did.
    ///
    /// The watcher's audience gate skips the tail (jumping its offset to EOF,
    /// sending nothing) once no client has headroom, on the premise that every
    /// such client holds a resync order and will refetch over HTTP. A queue
    /// can reach exactly `cap` frames without overflowing — `push` only acts
    /// past a ceiling, and evicting a supersedable frame leaves it at `cap` —
    /// so a slow but draining phone lost the skipped entries with nothing
    /// ever telling it to refetch. This makes the premise true whenever the
    /// gate closes.
    fn resync_if_full(&self) -> bool {
        let mut state = self.state();
        if self.closed.load(Ordering::Relaxed) || state.ordered || !self.is_full(&state) {
            return false;
        }
        state.reset_to_order("queue full");
        state.proof = Proof::Due;
        self.notify.notify_one();
        true
    }

    /// Push one frame. Conflates supersedable frames; never exceeds `cap`.
    fn push(&self, frame: Arc<OutFrame>) -> PushOutcome {
        // WHY before anything is counted: a command's progress was queued for a
        // phone on the data saver, which is never sent it. Each update was over
        // the byte budget by itself, so each ordered that phone to fetch again:
        // 165 orders in two minutes, for frames it would not have been sent.
        if self.lean && frame.lean == Lean::Progress {
            metrics::inc("ws_lean_skipped");
            return PushOutcome::default();
        }
        let mut state = self.state();
        if self.closed.load(Ordering::Relaxed) {
            return PushOutcome::default();
        }
        // The order that waits, or the one it gets when it is shown, is read
        // later than this frame would have been, and covers it.
        if state.proof != Proof::NotNeeded || state.missed {
            state.owes_live = true;
            return PushOutcome::default();
        }
        // Nobody sees the reply grow on a hidden page, and `hide` has noted that
        // it is owed the newest state. What nothing says again still goes out:
        // the page may come back over another socket, which could not tell it.
        if state.hidden && frame.collapse.is_said_again() {
            return PushOutcome::default();
        }
        // Replacements can grow just as much as newly queued frames. Both paths
        // must enforce the byte ceiling; an early return here let a slow phone
        // retain arbitrarily large streaming snapshots.
        let newest_seq = frame.seq;
        let replacement = if matches!(frame.collapse, Collapse::None) {
            None
        } else {
            state.find(&frame.collapse)
        };
        let mut superseded = 0;
        if let Some(pos) = replacement {
            state.replace_at(pos, frame);
            superseded = 1;
        } else {
            state.push_back(frame);
        }
        while state.len() > self.cap || state.bytes > self.budget {
            // Keep lifecycle frames, the newest frame and the latest agent roster.
            // An agent completion may have no later update: silently dropping
            // that snapshot can leave a client showing a finished agent forever.
            // Recheck both ceilings after every removal using the cached total.
            let drop_pos = state.entries.iter().position(|entry| {
                entry.frame.seq != newest_seq
                    && !matches!(entry.frame.collapse, Collapse::None | Collapse::Agents)
            });
            if let Some(pos) = drop_pos {
                state.remove_at(pos);
                superseded += 1;
                continue;
            }
            // No safe eviction remains. Signal the gap rather than silently losing
            // lifecycle/agent state or retaining an oversized snapshot. An agent
            // observer must invalidate certainty on resync before recovering.
            // On a hidden page the signal waits until somebody looks at it.
            if state.hidden && !state.ordered {
                state.clear();
                state.missed = true;
                return PushOutcome {
                    superseded,
                    ..PushOutcome::default()
                };
            }
            let resynced = state.reset_to_order("queue overflow");
            state.proof = Proof::Due;
            self.notify.notify_one();
            return PushOutcome {
                superseded,
                resynced,
                len: 1,
            };
        }
        self.notify.notify_one();
        PushOutcome {
            superseded,
            resynced: false,
            len: state.len(),
        }
    }

    /// Mark the queue closed and wake any blocked receiver; pushes after this
    /// are dropped. Called by `detach` once the client is out of the maps.
    fn close(&self) {
        self.closed.store(true, Ordering::Relaxed);
        self.notify.notify_waiters();
    }

    /// The page is hidden. `false` when it already was.
    fn hide(&self) -> bool {
        let mut state = self.state();
        // From now on the reply grows without it.
        state.owes_live = true;
        !std::mem::replace(&mut state.hidden, true)
    }

    /// The page is shown, and is brought what it was not sent.
    fn show(&self) -> Shown {
        let mut state = self.state();
        if !std::mem::replace(&mut state.hidden, false) {
            return Shown::default();
        }
        let ordered = std::mem::take(&mut state.missed);
        if ordered {
            // Without asking first: it has just spoken, so it reads.
            state.reset_to_order("hidden");
        }
        self.notify.notify_one();
        Shown {
            changed: true,
            ordered,
        }
    }

    /// The watcher passed the file by from `from` on. A client that is, or will
    /// be, ordered to fetch reads that with the rest.
    fn skip_tail(&self, from: u64) {
        let mut state = self.state();
        if state.ordered || state.missed {
            return;
        }
        state.skipped_from = Some(state.skipped_from.map_or(from, |first| first.min(from)));
        self.notify.notify_one();
    }

    /// Put an order behind the frames that wait. `false` when one waits already.
    fn order(&self, reason: &'static str) -> bool {
        let mut state = self.state();
        if self.closed.load(Ordering::Relaxed) || state.ordered {
            return false;
        }
        let frame = resync_frame(reason);
        if state.len() >= self.cap || state.bytes.saturating_add(frame.text.len()) > self.budget {
            state.reset_to_order(reason);
        } else {
            state.push_back(frame);
            state.ordered = true;
        }
        self.notify.notify_one();
        true
    }

    /// Force the queue to a single `resync` order, discarding any stale
    /// pending frames. Used when the router lost broadcast events to
    /// `Lagged` — those events are gone forever, so every client must
    /// refetch history over HTTP (seq 0 clears per-chain delta positions
    /// in `ClientRx::try_next`). The frame is tiny so it always fits.
    fn force_resync(&self, reason: &'static str) {
        let mut state = self.state();
        if self.closed.load(Ordering::Relaxed) {
            return;
        }
        state.reset_to_order(reason);
        state.missed = false;
        self.notify.notify_one();
    }
}

/// What became of a client whose page was shown.
#[derive(Default)]
struct Shown {
    /// It was hidden until now.
    changed: bool,
    /// It was ordered to fetch: frames were lost that only the socket tells.
    ordered: bool,
}

/// The one frame that must never be conflated or dropped: it orders the phone
/// to refetch history (the UI already does that on reconnect), so a client
/// that overflowed a bounded queue can always recover.
///
/// `seq` is 0, which `next_seq` never hands out (it increments first), so the
/// only frames that can carry 0 are resyncs — [`ClientRx::try_next`] uses that
/// to reset the client's stream position after a resync.
fn resync_frame(reason: &'static str) -> Arc<OutFrame> {
    Arc::new(OutFrame {
        seq: 0,
        // Fixed ASCII reasons only — never interpolate untrusted text here.
        text: Arc::<str>::from(format!(r#"{{"type":"resync","reason":"{reason}"}}"#)).into(),
        delta: None,
        collapse: Collapse::None,
        lean: Lean::Same,
    })
}

/// Resolved payload for one client: the frame text to put on the wire.
struct Resolved {
    text: Arc<str>,
    was_delta: bool,
}

/// THE correctness hinge of the conflation design (docs/internals/performance.md F2/F5). A delta is
/// an INCREMENT over the text of the frame at `base_seq`, so it is only valid
/// when this client's last delivered frame IS that base. An entry marked
/// `collapsed` lost its base frame to a superseding frame — the increment's
/// base is gone — so it must go out as the canonical full text EVEN when the
/// client's last_seq happens to equal the delta's base (the base frame was
/// replaced before it was ever delivered to this queue). Rule:
/// `delta iff !collapsed && caps.delta && chain_pos(collapse) == Some(base_seq)`, and the
/// canonical full text otherwise.
///
/// Full text is ALWAYS correct (frames are idempotent snapshots), so every
/// fallback below is safe by construction.
fn resolve(entry: &Queued, caps: ClientCaps, chains: &ChainPos) -> Option<Resolved> {
    let in_step = |base: u64| {
        !entry.collapsed && caps.delta && chains.get(&entry.frame.collapse) == Some(base)
    };
    if caps.lean {
        match &entry.frame.lean {
            Lean::Thinking if !entry.collapsed => return None,
            Lean::Delta(lean) => {
                if entry
                    .frame
                    .delta
                    .as_ref()
                    .is_some_and(|(base, _)| in_step(*base))
                {
                    return Some(Resolved {
                        text: Arc::clone(lean),
                        was_delta: true,
                    });
                }
            }
            // Progress never enters a lean client's queue: `ClientQueue::push`.
            Lean::Same | Lean::Thinking | Lean::Progress => {}
        }
    }
    Some(
        if let Some((_, d)) = entry
            .frame
            .delta
            .as_ref()
            .filter(|(base, _)| in_step(*base))
        {
            Resolved {
                text: Arc::clone(d),
                was_delta: true,
            }
        } else {
            Resolved {
                text: Arc::clone(entry.frame.text.canonical()),
                was_delta: false,
            }
        },
    )
}

/// Where a client stands in each independent delta CHAIN.
///
/// WHY NOT ONE COUNTER: a delta continues one specific chain — an assistant
/// message, or the session's state snapshot — but a session's frames interleave
/// (watcher partials, heartbeats, a second message, tool events). With a single
/// global position, any frame landing between two updates desynchronised the
/// client and forced a full snapshot: measured ZERO delta frames across a live
/// turn, the whole saving lost to interleaving. Position is therefore per key.
///
/// Bounded by construction: a session has one live assistant message plus its
/// state in practice, and past `CHAIN_SLOTS` the oldest entry is evicted, so a
/// long session cannot grow this.
#[derive(Default)]
struct ChainPos {
    slots: Vec<(Collapse, u64)>,
}

/// Live chains per client. One streaming message + state is the real case; 4
/// leaves room for a tool-call chain and a second message without unbounded
/// growth.
const CHAIN_SLOTS: usize = 4;

impl ChainPos {
    fn get(&self, key: &Collapse) -> Option<u64> {
        self.slots.iter().find(|(k, _)| k == key).map(|(_, s)| *s)
    }

    /// Record the client's position in `key`'s chain. `Collapse::None` and
    /// `Collapse::Partial` frames never form a chain (nothing can be a delta
    /// against them), so they are not stored — that keeps the slots for
    /// chains that matter.
    fn set(&mut self, key: &Collapse, seq: u64) {
        if matches!(key, Collapse::None | Collapse::Partial(_)) {
            return;
        }
        if let Some(slot) = self.slots.iter_mut().find(|(k, _)| k == key) {
            slot.1 = seq;
            return;
        }
        if self.slots.len() == CHAIN_SLOTS {
            self.slots.remove(0);
        }
        self.slots.push((key.clone(), seq));
    }

    fn clear(&mut self) {
        self.slots.clear();
    }
}

/// A client's view of its queue: the per-client resolution state (which
/// frames it has seen) plus the capability bits it advertised on attach.
pub struct ClientRx {
    queue: Arc<ClientQueue>,
    caps: ClientCaps,
    /// Per-chain stream position. Empty = fresh attach: the first delivery of
    /// any chain is ALWAYS full text, so a client can never receive an
    /// increment for a message whose base it never saw.
    chains: ChainPos,
    counters: Arc<HubCounters>,
    audience_wake: WakeHook,
}

impl ClientRx {
    /// What to do next for THIS client, a frame already resolved: delta when in
    /// step, full text otherwise. Returns `None` once the client is detached
    /// (the hub closes the queue and wakes any blocked receiver).
    pub async fn recv(&mut self) -> Option<Outgoing> {
        loop {
            if let Some(next) = self.try_next() {
                return Some(next);
            }
            if self.queue.closed.load(Ordering::Relaxed) {
                return None;
            }
            self.queue.notify.notified().await;
        }
    }

    /// The client answered [`Outgoing::Ask`]: it has read everything sent to it,
    /// so the order goes out now, and every frame from here on follows it.
    pub fn answered(&mut self) {
        let mut state = self.queue.state();
        if state.proof == Proof::Asked {
            state.proof = Proof::NotNeeded;
        }
    }

    /// Sync and non-blocking. A pop also gives the frame's bytes back to the
    /// queue's budget, so a draining client regains headroom exactly as fast as
    /// it consumes.
    fn try_next(&mut self) -> Option<Outgoing> {
        loop {
            let (entry, audience_restored) = {
                let mut state = self.queue.state();
                match state.proof {
                    Proof::NotNeeded => {}
                    Proof::Due => {
                        state.proof = Proof::Asked;
                        return Some(Outgoing::Ask);
                    }
                    Proof::Asked => return None,
                }
                if !state.hidden
                    && let Some(from) = state.skipped_from.take()
                {
                    return Some(Outgoing::Tail(from));
                }
                let was_shut = state.ordered || self.queue.is_full(&state);
                let Some(entry) = state.pop_front() else {
                    // The queue threw frames away, or the page was hidden, and
                    // nothing waits any more. History has every finished reply,
                    // but the one being written is nowhere else, and a model that
                    // goes quiet to think left the phone without it, or with half
                    // of it, until it spoke again.
                    if state.hidden || !self.caps.bundle || !std::mem::take(&mut state.owes_live) {
                        return None;
                    }
                    // Every chain starts over, because the cut may be further on
                    // than the last base.
                    self.chains.clear();
                    return Some(Outgoing::Live);
                };
                let is_shut = state.ordered || self.queue.is_full(&state);
                (entry, was_shut && !is_shut)
            };
            // A full queue can drain between the watcher's headroom check and its
            // resync insertion. Wake on that transition even without an order,
            // or the watcher can park after the only available wake has passed.
            if audience_restored {
                fire(&self.audience_wake);
            }
            let Some(resolved) = resolve(&entry, self.caps, &self.chains) else {
                // A frame this lean client is never sent. It was popped, so its
                // bytes are back in the budget, but it was not delivered, so the
                // client's chain positions stay where they were: the next delta
                // then names a base this client does not hold and ships whole.
                metrics::inc("ws_lean_skipped");
                continue;
            };
            // A resync (the only frame that can carry seq 0) resets every stream
            // position: the client is refetching history, so nothing it "has" from
            // before is a valid delta base anymore. Next delivery per chain is full.
            if entry.frame.seq == 0 {
                self.chains.clear();
            } else {
                self.chains.set(&entry.frame.collapse, entry.frame.seq);
            }
            if resolved.was_delta {
                self.counters.delta_sent.fetch_add(1, Ordering::Relaxed);
            } else {
                self.counters.full_sent.fetch_add(1, Ordering::Relaxed);
            }
            return Some(Outgoing::Frame(resolved.text));
        }
    }

    /// The capability bits this client advertised on attach — the socket
    /// writer needs `deflate`/`bundle` to pick encodings.
    pub fn caps(&self) -> ClientCaps {
        self.caps
    }
}

/// Per-client registry entry: session path + bounded queue + caps. The queue
/// knows whether the page is hidden. The child reaper reads that, so a pocketed
/// phone with a chat open stops pinning a ~380 MB omp child for the full idle
/// TTL, and so does the watcher's audience ([`WsHub::has_audience`]), so the
/// same phone stops keeping the tail and its 250 ms stat loop awake. Never
/// consulted for notifications: those come from the child/desktop link event
/// stream.
type ClientEntry = (String, Arc<ClientQueue>, ClientCaps);

/// State guarded by a single mutex; every method holds it only for the
/// duration of its own synchronous work.
struct Inner {
    live: checkpoint::Checkpoints,
    /// client id -> (session path, queue, caps). `detach` must remove from
    /// BOTH maps to keep them consistent.
    clients: HashMap<ClientId, ClientEntry>,
    /// session path -> ids of clients attached to that session.
    by_session: HashMap<String, HashSet<ClientId>>,
    /// Monotone per-session frame sequence. Every frame that enters a
    /// client's queue carries a seq, so a client's `last_seq` can only match a
    /// delta's `base_seq` when it actually received that frame (see
    /// [`resolve`]). Pruned when a session's last client leaves, so
    /// never-revisited sessions cannot leak counters forever.
    seqs: HashMap<String, u64>,
}

/// Hub-wide delivery counters shared between the hub (push side) and every
/// `ClientRx` (recv side) so [`WsHub::stats`] reports both sides with atomics
/// only — no extra lock beyond the map lookups.
#[derive(Default)]
struct HubCounters {
    /// frames superseded by a newer one (in-place collapse or overflow drop).
    collapsed: AtomicU64,
    /// queues cleared to a single resync order.
    resyncs: AtomicU64,
    /// deepest any queue has ever been (per-push `len` high-water mark).
    queue_peak: AtomicU64,
    delta_sent: AtomicU64,
    full_sent: AtomicU64,
}

/// Registry of attached WS clients plus per-session fan-out.
pub struct WsHub {
    inner: Mutex<Inner>,
    next_id: AtomicU64,
    counters: Arc<HubCounters>,
    /// Whether the next daemon is about to take the sockets' place.
    leaving: tokio::sync::watch::Sender<bool>,
    audience_wake: WakeHook,
    queue_cap: usize,
    queue_bytes: usize,
}

impl WsHub {
    /// Create an empty hub. Client ids start at 1 (0 is never a valid id).
    pub fn new(config: SharedConfig) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Inner {
                live: checkpoint::Checkpoints::default(),
                clients: HashMap::new(),
                by_session: HashMap::new(),
                seqs: HashMap::new(),
            }),
            next_id: AtomicU64::new(1),
            counters: Arc::new(HubCounters::default()),
            leaving: tokio::sync::watch::channel(false).0,
            audience_wake: Arc::new(OnceLock::new()),
            // A 0 cap would turn every push into a resync; treat it as a
            // misconfiguration and floor it at 1.
            queue_cap: config.ws_queue_cap.max(1),
            queue_bytes: config.ws_queue_bytes.max(4096),
        })
    }

    /// Install the watcher's audience wake (main.rs, once at boot; a second
    /// call is ignored). Fired on every event that can turn "no audience"
    /// into "audience": a client attaching, a client reporting visible, and
    /// a stalled client draining. With no audience the watcher's tick parks
    /// instead of stat-ing every watched file 4×/s for nobody.
    pub fn set_audience_wake(&self, wake: AudienceWake) {
        let _ = self.audience_wake.set(wake);
    }

    /// Register a new client for `session_path` and hand back its frame
    /// receiver. The caller owns the receiver and pumps it to the socket.
    pub fn attach(&self, session_path: String, caps: ClientCaps) -> (ClientId, ClientRx) {
        let (id, rx, _) = self.attach_with_checkpoint(session_path, caps);
        (id, rx)
    }

    /// Called by the serial router only after accepting the source stamp.
    /// Publish the cut before checking client_count: a racing viewer either
    /// sees the snapshot or is already registered for the upcoming full frame.
    pub fn observe_stream(
        &self,
        session: &str,
        state: &crate::authority::session_state::SessionState,
        sequence: u64,
        event: &Arc<serde_json::Value>,
    ) {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .live
            .record(session, state, sequence, event);
    }
    /// A missed terminal event can invalidate any cached in-flight answer.
    pub fn forget_streams(&self) {
        self.inner.lock().unwrap_or_else(|p| p.into_inner()).live =
            checkpoint::Checkpoints::default();
    }
    pub fn forget_stream(&self, session: &str) {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .live
            .clear(session);
    }

    /// The replies being written in `sessions`, for the next daemon.
    pub fn carry_streams(&self, sessions: &HashSet<String>) -> serde_json::Value {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        serde_json::to_value(inner.live.carry(sessions)).unwrap_or_default()
    }

    /// Go on with the replies the daemon before this one was passing on. A phone
    /// that reconnects in the middle of one is shown all of it so far.
    pub fn take_streams(&self, carried: serde_json::Value, daemon: &str) {
        match serde_json::from_value(carried) {
            Ok(carried) => {
                let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                inner.live.take(carried, daemon);
            }
            Err(error) => tracing::warn!(%error, "replies being written show from their next word"),
        }
    }

    /// Ask every socket to close: the next daemon is about to answer in place of
    /// this one. `false` when it stays after all.
    pub fn leave(&self, leaving: bool) {
        self.leaving.send_replace(leaving);
    }

    /// Resolves once the sockets should close.
    pub async fn left(&self) {
        let mut leaving = self.leaving.subscribe();
        let _ = leaving.wait_for(|leaving| *leaving).await;
    }

    /// Resolves once every socket has been told and is gone.
    pub async fn deserted(&self) {
        while !self.nobody_is_here() {
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        }
    }

    fn nobody_is_here(&self) -> bool {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.clients.is_empty()
    }

    /// The reply being written and the tools running, for a client that already
    /// follows the session. None while there is neither.
    pub(crate) fn live_frame(&self, session: &str, lean: bool) -> Option<Arc<str>> {
        let cut = {
            let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            inner.live.get(session)
        }?;
        let frame = serde_json::json!({ "type": "live", "live": cut.replay(lean) });
        Some(Arc::from(frame.to_string()))
    }

    pub(crate) fn attach_with_checkpoint(
        &self,
        session_path: String,
        caps: ClientCaps,
    ) -> (ClientId, ClientRx, Option<checkpoint::Snapshot>) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let queue = Arc::new(ClientQueue::new(
            self.queue_cap,
            self.queue_bytes,
            caps.lean,
        ));
        let rx = ClientRx {
            queue: Arc::clone(&queue),
            caps,
            chains: ChainPos::default(),
            counters: Arc::clone(&self.counters),
            audience_wake: Arc::clone(&self.audience_wake),
        };
        let snapshot = {
            let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            inner
                .clients
                .insert(id, (session_path.clone(), queue, caps));
            inner
                .by_session
                .entry(session_path.clone())
                .or_default()
                .insert(id);
            if caps.bundle {
                inner.live.get(&session_path)
            } else {
                None
            }
        };
        // A new client is visible until it says otherwise: wake a parked
        // watcher (outside the hub lock, like every other wake).
        fire(&self.audience_wake);
        self.viewers_changed(&session_path);
        (id, rx, snapshot)
    }

    /// Remove a client from the registry and the per-session index. No-op for
    /// unknown ids; the session key (and its seq counter) is dropped once its
    /// last client leaves.
    pub fn detach(&self, id: ClientId) {
        // Collect the queue to close OUTSIDE the lock: closing wakes the
        // client's blocked recv, and waking must never happen under the hub
        // mutex (it would serialize teardown behind every broadcast).
        let mut to_close: Vec<Arc<ClientQueue>> = Vec::new();
        let mut left = None;
        {
            let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if let Some((session, queue, _)) = inner.clients.remove(&id) {
                if let Some(set) = inner.by_session.get_mut(&session) {
                    set.remove(&id);
                    if set.is_empty() {
                        inner.by_session.remove(&session);
                        // Last client gone: drop the session's sequence
                        // counter so never-revisited sessions cannot leak it
                        // forever. A reattach starts at last_seq = None, so
                        // the reset is invisible (first frame is always full).
                        inner.seqs.remove(&session);
                    }
                }
                to_close.push(queue);
                left = Some(session);
            }
        }
        for queue in to_close {
            queue.close();
        }
        if let Some(session) = left {
            self.viewers_changed(&session);
        }
    }

    /// Tell the desktop omp linked to `session`, if any, whether a VISIBLE client
    /// is watching it: an owner nobody is looking at (including a locked phone
    /// whose page is hidden) stops sending per-token frames and cloning every
    /// token in the desktop TUI. Outside the hub lock, like every other wake;
    /// the link reads the count itself, under its own lock, so racing attaches,
    /// detaches and visibility flips converge on the final count
    /// (`desktop::audience_changed`).
    fn viewers_changed(&self, session: &str) {
        crate::omp::desktop::audience_changed(session, || self.visible_count(session));
    }

    /// Fan a frame out to every client of `session_path`. Fan-out is Arc
    /// clones only — never a per-client byte copy (the old code did
    /// `tx.send(msg.to_string())` per client under the hub mutex, docs/internals/performance.md F7).
    /// Queue handles are collected under the lock; the per-client queue work
    /// (and its notify) happens OUTSIDE it.
    pub fn broadcast_frame(&self, session_path: &str, frame: OutFrame) {
        let frame = Arc::new(frame);
        let targets: Vec<Arc<ClientQueue>> = {
            let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            let Some(ids) = inner.by_session.get(session_path) else {
                // No clients: drop the per-session counter too — a session
                // that never has a phone attached must not grow `seqs`
                // forever. Safe: with no clients, no client has seen any seq
                // we hand out next, so a restart at 1 cannot collide.
                inner.seqs.remove(session_path);
                return;
            };
            ids.iter()
                .filter_map(|id| inner.clients.get(id).map(|(_, q, _)| Arc::clone(q)))
                .collect()
        };
        for queue in targets {
            let out = queue.push(Arc::clone(&frame));
            self.counters
                .collapsed
                .fetch_add(out.superseded, Ordering::Relaxed);
            if out.resynced {
                self.note_resync(session_path, "queue full");
            }
            self.counters
                .queue_peak
                .fetch_max(out.len as u64, Ordering::Relaxed);
        }
    }

    /// Shim for call sites that only have a pre-serialized frame string
    /// (watcher events, the router task). Delivered as a
    /// non-collapsible full frame — and it CONSUMES a sequence number, so a
    /// client whose last delivery was a lifecycle frame can never match a
    /// delta base it didn't actually see (producers only base deltas on the
    /// seqs next_seq returned to THEM; see [`resolve`]).
    pub fn broadcast(&self, session_path: &str, msg: &str) {
        self.broadcast_frame(
            session_path,
            OutFrame {
                seq: self.next_seq(session_path),
                text: Arc::<str>::from(msg).into(),
                delta: None,
                collapse: Collapse::None,
                lean: Lean::Same,
            },
        );
    }

    /// Every resync order goes through here: a client that gets one refetches
    /// history, so how often and why is the first question about a chat that
    /// falls behind.
    fn note_resync(&self, session: &str, why: &str) {
        self.counters.resyncs.fetch_add(1, Ordering::Relaxed);
        metrics::inc("ws_resync");
        crate::telemetry::record(
            "resync",
            || serde_json::json!({ "chat": crate::telemetry::chat_id(session), "why": why }),
        );
    }

    /// Force every attached client to resynchronise.
    ///
    /// INVARIANT: `broadcast::Lagged` means `n` events are gone forever.
    /// Continuing from the hole would wedge the transcript (the phone would
    /// show a truncated conversation). The only safe recovery is a `resync`
    /// (seq 0) which `ClientRx::try_next` uses to clear per-chain delta
    /// positions — the next delivery per chain is then a full snapshot
    /// (`delta.rs` suffix-replacement keyed by `base_seq` always falls back
    /// to full text when the base is missing, so correctness is structural).
    /// The frame is tiny, so it always fits the bounded byte budget.
    pub fn resync_all(&self, reason: &'static str) {
        // Collect every live queue OUTSIDE any per-queue lock; the hub mutex
        // is held only for the snapshot of ids.
        let targets: Vec<Arc<ClientQueue>> = {
            let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            inner
                .clients
                .values()
                .map(|(_, q, _)| Arc::clone(q))
                .collect()
        };
        for q in targets {
            q.force_resync(reason);
            self.note_resync("every chat", reason);
            self.counters.queue_peak.fetch_max(1, Ordering::Relaxed);
        }
    }

    /// Number of clients currently attached to `session_path`.
    pub fn client_count(&self, session_path: &str) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner
            .by_session
            .get(session_path)
            .map_or(0, |ids| ids.len())
    }

    /// Record a client's page visibility. Unknown ids are ignored: a frame can
    /// race its own socket's detach.
    ///
    /// Becoming visible is an audience event: the parked watcher is woken to
    /// tail for the client again, and its queue brings what it was not sent
    /// while it was hidden. Only frames that were lost, and that the daemon can
    /// not say again, cost it an order to fetch history over HTTP.
    pub fn set_visible(&self, id: ClientId, visible: bool) {
        let Some((session, queue)) = self.client(id) else {
            return;
        };
        // Outside the hub lock, like every other wake.
        if !visible {
            if queue.hide() {
                self.viewers_changed(&session);
            }
            return;
        }
        let shown = queue.show();
        if shown.ordered {
            self.note_resync(&session, "shown again");
            self.counters.queue_peak.fetch_max(1, Ordering::Relaxed);
        }
        if shown.changed {
            fire(&self.audience_wake);
            self.viewers_changed(&session);
        }
    }

    /// What the watcher passed by for this client is too much to send, or cannot
    /// be read: it fetches history instead.
    pub(crate) fn order_instead_of_tail(&self, id: ClientId) {
        let Some((session, queue)) = self.client(id) else {
            return;
        };
        if queue.order("hidden") {
            self.note_resync(&session, "shown again");
        }
    }

    fn client(&self, id: ClientId) -> Option<(String, Arc<ClientQueue>)> {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let (session, queue, _) = inner.clients.get(&id)?;
        Some((session.clone(), Arc::clone(queue)))
    }

    /// Clients attached to `session_path` whose page is visible: the child
    /// reaper's notion of "someone is looking", and whether the reply being
    /// written is encoded at all. Tailing uses [`Self::has_audience`];
    /// notifications ignore visibility.
    pub fn visible_count(&self, session_path: &str) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.by_session.get(session_path).map_or(0, |ids| {
            ids.iter()
                .filter_map(|id| inner.clients.get(id))
                .filter(|(_, queue, _)| !queue.is_hidden())
                .count()
        })
    }

    /// Hand out the next monotone-per-session sequence number. Producers call
    /// this once per frame they build and stamp the result into `OutFrame.seq`
    /// (and use it as the next frame's `delta.base_seq` when the delta extends
    /// the text that frame carried).
    pub fn next_seq(&self, session_path: &str) -> u64 {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        // Reuse the borrowed key on live frames; entry() would allocate it each time.
        if let Some(n) = inner.seqs.get_mut(session_path) {
            *n += 1;
            return *n;
        }
        inner.seqs.insert(session_path.to_owned(), 1);
        1
    }

    /// Is anyone able to use a tail of `session_path` right now? The
    /// watcher's audience policy: true when at least one attached client is
    /// VISIBLE and its queue has headroom. Reading and parsing an appended
    /// tail is O(appended) work whose only consumer is a client queue, so:
    ///
    /// * every queue full (the client is not draining): stop tailing rather
    ///   than buffer on its behalf. Measured: appending 150 MiB with one
    ///   non-reading client attached cost +320 MiB of daemon RSS parsing
    ///   frames nobody could accept; with this gate it costs 0.
    /// * only hidden clients (locked phone, backgrounded app; the web app
    ///   keeps its socket open there): nobody can see the frames, yet the
    ///   tail and the watcher's 250 ms stat loop kept a pocketed phone awake.
    ///   [`Self::tail_skipped`] notes from where, and they are brought it when
    ///   they are shown.
    ///
    /// A visible laptop next to a hidden phone keeps the tail running, and
    /// the hidden phone still receives those frames (bounded by its caps).
    pub fn has_audience(&self, session_path: &str) -> bool {
        let full: Vec<Arc<ClientQueue>> = {
            let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            let Some(ids) = inner.by_session.get(session_path) else {
                return false;
            };
            let visible = ids
                .iter()
                .filter_map(|id| inner.clients.get(id).map(|(_, queue, _)| queue))
                .filter(|queue| !queue.is_hidden());
            if visible.clone().any(|queue| queue.has_headroom()) {
                return true;
            }
            visible.map(Arc::clone).collect()
        };
        // The caller is about to skip a tail no visible client received: each
        // must hold a resync order for it (see `resync_if_full`). That also
        // makes the drain that clears the stall wake the parked watcher.
        // Outside the hub lock, like every other wake.
        for queue in full {
            if queue.resync_if_full() {
                self.note_resync(session_path, "queue full, tail skipped");
            }
        }
        false
    }

    /// The watcher advanced past a tail it did not deliver, which began at
    /// `from`. A client brings itself up to date from there once it is visible.
    /// One that already is, because it was shown between the audience check and
    /// this, does so at once.
    pub fn tail_skipped(&self, session_path: &str, from: u64) {
        for queue in self.queues(session_path) {
            queue.skip_tail(from);
        }
    }

    /// The chat's file was rewritten, and its clients are told to read it again:
    /// an offset noted before that means nothing now.
    pub fn tail_rewritten(&self, session_path: &str) {
        for queue in self.queues(session_path) {
            queue.state().skipped_from = None;
        }
    }

    /// The queues of everyone in a chat, for work outside the hub lock.
    fn queues(&self, session_path: &str) -> Vec<Arc<ClientQueue>> {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let ids = inner.by_session.get(session_path).into_iter().flatten();
        ids.filter_map(|id| inner.clients.get(id).map(|(_, queue, _)| Arc::clone(queue)))
            .collect()
    }

    /// (any, all) of the visible clients, under one lock. A legacy receiver
    /// always needs the full snapshot, so a mixed audience shouldn't pay for a
    /// counting pass.
    pub(crate) fn delta_audience(&self, session_path: &str) -> (bool, bool) {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let Some(ids) = inner.by_session.get(session_path) else {
            return (false, false);
        };
        let mut any = false;
        let mut all = true;
        for id in ids {
            let Some((_, queue, caps)) = inner.clients.get(id) else {
                continue;
            };
            if queue.is_hidden() {
                continue;
            }
            let delta = caps.delta;
            any |= delta;
            all &= delta;
            if any && !all {
                break;
            }
        }
        (any, any && all)
    }

    /// Observability for the whole conflation design (`/api/status` surfaces
    /// this): how many clients/sessions are live, how the delivery paths have
    /// behaved (frames superseded, queues resynced, deepest queue), and the
    /// delta/full split per delivered frame.
    pub fn stats(&self) -> serde_json::Value {
        let counters = (
            self.counters.collapsed.load(Ordering::Relaxed),
            self.counters.resyncs.load(Ordering::Relaxed),
            self.counters.queue_peak.load(Ordering::Relaxed),
            self.counters.delta_sent.load(Ordering::Relaxed),
            self.counters.full_sent.load(Ordering::Relaxed),
        );
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        serde_json::json!({
            "clients": inner.clients.len(),
            "sessions": inner.by_session.len(),
            "collapsed": counters.0,
            "resyncs": counters.1,
            "queue_peak": counters.2,
            "delta_sent": counters.3,
            "full_sent": counters.4,
        })
    }
}

#[cfg(test)]
impl ClientRx {
    /// The next frame, for a client that reads everything at once. The live cut
    /// is the hub's to make, so it is passed over.
    pub(crate) fn try_recv(&mut self) -> Option<Arc<str>> {
        loop {
            match self.try_next()? {
                Outgoing::Frame(text) => return Some(text),
                Outgoing::Ask => self.answered(),
                Outgoing::Live => {}
                Outgoing::Tail(from) => panic!("the file is owed from {from}"),
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::types::Config;

    fn frame(
        seq: u64,
        text: &str,
        delta: Option<(u64, &str)>,
        collapse: Collapse,
    ) -> Arc<OutFrame> {
        Arc::new(OutFrame {
            seq,
            text: Arc::<str>::from(text).into(),
            delta: delta.map(|(base, d)| (base, Arc::from(d))),
            collapse,
            lean: Lean::Same,
        })
    }

    fn update(id: &str, seq: u64, full: &str, delta: Option<(u64, &str)>) -> Arc<OutFrame> {
        frame(seq, full, delta, Collapse::Update(Arc::from(id)))
    }

    fn queue(cap: usize) -> (Arc<ClientQueue>, Arc<HubCounters>) {
        (
            Arc::new(ClientQueue::new(cap, 1 << 20, false)),
            Arc::new(HubCounters::default()),
        )
    }

    /// (seq, collapsed) per pending entry, in queue order — the queue's shape,
    /// read independently of its cached byte total.
    fn pending(q: &ClientQueue) -> Vec<(u64, bool)> {
        let guard = q.q.lock().unwrap();
        guard
            .entries
            .iter()
            .map(|e| (e.frame.seq, e.collapsed))
            .collect()
    }

    /// The queue's maintained byte total, and the same total recomputed from
    /// the entries. They must always agree — the maintained one is what the
    /// byte budget is enforced against, so a drift would silently move the
    /// memory bound.
    fn accounted_bytes(q: &ClientQueue) -> (usize, usize) {
        let guard = q.q.lock().unwrap();
        (guard.bytes, guard.sum_entry_bytes())
    }

    /// A receiver whose `m1` chain already sits at `at`. Tests seed the chain
    /// the frames under test belong to, since positions are per chain now.
    fn rx(q: Arc<ClientQueue>, caps: ClientCaps, at: Option<u64>) -> ClientRx {
        rx_on(q, caps, Collapse::Update(Arc::from("m1")), at)
    }

    fn rx_on(q: Arc<ClientQueue>, caps: ClientCaps, key: Collapse, at: Option<u64>) -> ClientRx {
        let mut chains = ChainPos::default();
        if let Some(seq) = at {
            chains.set(&key, seq);
        }
        ClientRx {
            queue: q,
            caps,
            chains,
            counters: Arc::new(HubCounters::default()),
            audience_wake: Arc::new(OnceLock::new()),
        }
    }

    /// The client's position in a message's chain, for assertions.
    fn pos(r: &ClientRx, id: &str) -> Option<u64> {
        r.chains.get(&Collapse::Update(Arc::from(id)))
    }

    #[test]
    fn update_collapses_in_place_preserving_position() {
        let (q, _) = queue(8);
        q.push(update("m1", 1, "one", None));
        q.push(update("m2", 2, "two", None));
        // A newer m1 frame supersedes the pending m1 at position 0 — it must
        // replace it IN PLACE (not jump the queue past m2), depth stays 2.
        let out = q.push(update("m1", 3, "three", None));
        assert_eq!(out.superseded, 1);
        assert_eq!(pending(&q), vec![(3, true), (2, false)]);
    }

    #[test]
    fn different_message_ids_do_not_collapse() {
        let (q, _) = queue(8);
        q.push(update("m1", 1, "a", None));
        q.push(update("m2", 2, "b", None));
        assert_eq!(pending(&q), vec![(1, false), (2, false)]);
    }

    #[test]
    fn partials_collapse_per_anchor_and_never_take_a_chain_slot() {
        let (q, _) = queue(8);
        q.push(frame(1, "par", None, Collapse::Partial(10)));
        q.push(update("m1", 2, "u", None));
        let out = q.push(frame(3, "partial", None, Collapse::Partial(10)));
        assert_eq!(out.superseded, 1);
        // A new anchor is a different line: it queues behind, never replaces.
        q.push(frame(4, "next", None, Collapse::Partial(40)));
        assert_eq!(pending(&q), vec![(3, true), (2, false), (4, false)]);

        let mut r = rx(Arc::clone(&q), ClientCaps::default(), None);
        for _ in 0..3 {
            r.try_recv().unwrap();
        }
        assert_eq!(r.chains.slots.len(), 1, "only the message chain is tracked");
        assert_eq!(pos(&r, "m1"), Some(2));
    }

    #[test]
    fn agent_snapshots_conflate_independently_from_other_frames() {
        let (q, _) = queue(8);
        q.push(frame(2, "agents-one", None, Collapse::Agents));
        q.push(frame(3, "lifecycle", None, Collapse::None));
        q.push(update("m1", 4, "message", None));
        let agents = q.push(frame(6, "agents-empty", None, Collapse::Agents));
        assert_eq!(agents.superseded, 1);
        assert!(!agents.resynced);
        assert_eq!(pending(&q), vec![(6, true), (3, false), (4, false)]);
        let guard = q.q.lock().unwrap();
        let texts: Vec<_> = guard
            .entries
            .iter()
            .map(|entry| entry.frame.text.canonical().as_ref())
            .collect();
        assert_eq!(texts, ["agents-empty", "lifecycle", "message"]);
        assert_eq!(guard.bytes, guard.sum_entry_bytes());
    }

    #[test]
    fn agent_snapshot_survives_pressure_by_evicting_an_unrelated_update() {
        let (q, _) = queue(2);
        q.push(frame(1, "agents", None, Collapse::Agents));
        q.push(update("m1", 2, "message", None));
        let out = q.push(frame(3, "lifecycle", None, Collapse::None));
        assert_eq!(out.superseded, 1);
        assert!(!out.resynced);
        assert_eq!(pending(&q), vec![(1, false), (3, false)]);
        assert_eq!(accounted_bytes(&q), (15, 15));
    }

    #[test]
    fn agent_snapshot_count_pressure_signals_resync_instead_of_silent_eviction() {
        let (q, _) = queue(2);
        q.push(frame(1, "agents", None, Collapse::Agents));
        q.push(frame(2, "lifecycle", None, Collapse::None));
        let out = q.push(frame(3, "lifecycle-two", None, Collapse::None));
        assert!(out.resynced);
        assert_eq!(out.superseded, 0);
        assert_eq!(pending(&q), vec![(0, false)]);
        let guard = q.q.lock().unwrap();
        assert_eq!(
            guard.entries[0].frame.text.canonical().as_ref(),
            r#"{"type":"resync","reason":"queue overflow"}"#
        );
        assert_eq!(guard.bytes, guard.sum_entry_bytes());
    }

    #[test]
    fn agent_snapshot_byte_pressure_signals_resync_instead_of_silent_eviction() {
        let q = ClientQueue::new(8, 128, false);
        q.push(frame(1, &"a".repeat(80), None, Collapse::Agents));
        let out = q.push(frame(2, &"b".repeat(80), None, Collapse::None));
        assert!(out.resynced);
        assert_eq!(out.superseded, 0);
        assert_eq!(pending(&q), vec![(0, false)]);
        let (accounted, summed) = accounted_bytes(&q);
        assert_eq!(accounted, summed);
        assert!(accounted <= 128);
    }

    #[test]
    fn agent_snapshot_after_undelivered_resync_cannot_remove_the_loss_signal() {
        for cap in [1, 2] {
            let (q, _) = queue(cap);
            q.force_resync("test gap");
            q.push(frame(1, "agents-one", None, Collapse::Agents));
            q.push(frame(2, "agents-two", None, Collapse::Agents));
            let mut r = rx(Arc::clone(&q), ClientCaps::default(), None);
            let signal: serde_json::Value = serde_json::from_str(&r.try_recv().unwrap()).unwrap();
            assert_eq!(signal["type"], "resync");
            if cap == 2 {
                assert_eq!(r.try_recv().as_deref(), Some("agents-two"));
            }
            assert!(r.try_recv().is_none());
            assert_eq!(accounted_bytes(&q), (0, 0));
        }
    }

    #[test]
    fn growing_agent_snapshot_fits_after_evicting_unrelated_update_by_bytes() {
        let q = ClientQueue::new(8, 128, false);
        q.push(frame(1, &"a".repeat(40), None, Collapse::Agents));
        q.push(update("m1", 2, &"b".repeat(60), None));
        q.push(frame(3, "lifecycle", None, Collapse::None));
        let out = q.push(frame(4, &"a".repeat(100), None, Collapse::Agents));
        assert!(!out.resynced);
        assert_eq!(
            out.superseded, 2,
            "old roster replaced and unrelated update evicted"
        );
        assert_eq!(pending(&q), vec![(4, true), (3, false)]);
        assert_eq!(accounted_bytes(&q), (109, 109));
    }

    #[test]
    fn growing_agent_snapshot_replacement_resyncs_with_exact_byte_accounting() {
        let q = ClientQueue::new(8, 128, false);
        q.push(frame(1, "old agents", None, Collapse::Agents));
        q.push(frame(2, "lifecycle", None, Collapse::None));
        let out = q.push(frame(3, &"a".repeat(129), None, Collapse::Agents));
        assert!(out.resynced);
        assert_eq!(out.superseded, 1);
        assert_eq!(pending(&q), vec![(0, false)]);
        let guard = q.q.lock().unwrap();
        assert_eq!(
            guard.entries[0].frame.text.canonical().as_ref(),
            r#"{"type":"resync","reason":"queue overflow"}"#
        );
        assert_eq!(guard.bytes, guard.sum_entry_bytes());
        assert!(guard.bytes <= 128);
    }

    #[test]
    fn none_frames_never_collapse_or_drop_while_collapsible_exists() {
        let (q, _) = queue(2);
        q.push(frame(1, "lifecycle", None, Collapse::None));
        q.push(update("m1", 2, "update", None));
        // Over cap (3 > 2): the OLDEST collapsible (the update) is dropped as
        // superseded-in-spirit; BOTH lifecycle frames must survive.
        let out = q.push(frame(3, "lifecycle2", None, Collapse::None));
        assert_eq!(out.superseded, 1);
        assert!(!out.resynced);
        assert_eq!(pending(&q), vec![(1, false), (3, false)]);
    }

    #[test]
    fn overflow_with_nothing_collapsible_leaves_one_resync() {
        let (q, _) = queue(2);
        q.push(frame(1, "a", None, Collapse::None));
        q.push(frame(2, "b", None, Collapse::None));
        // Nothing older is collapsible (both pending frames are lifecycle), so
        // the client is hopelessly behind: CLEAR everything and leave exactly
        // one resync order — even the just-pushed update is discarded, but a
        // resync means the phone refetches history and lives.
        let out = q.push(update("m1", 3, "c", None));
        assert!(out.resynced);
        assert_eq!(out.superseded, 0);
        let entries = pending(&q);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0], (0, false));
        let (accounted, summed) = accounted_bytes(&q);
        assert_eq!(accounted, summed, "the byte total drifted from the entries");
        let guard = q.q.lock().unwrap();
        assert_eq!(
            guard.entries[0].frame.text.canonical().as_ref(),
            r#"{"type":"resync","reason":"queue overflow"}"#
        );
        // The cleared queue is charged for the resync order alone — a stale
        // total would keep charging for frames the client no longer holds.
        assert_eq!(accounted, guard.entries[0].frame.text.len());
    }

    #[test]
    fn collapse_replaces_never_drops_lifecycle_in_front() {
        let (q, _) = queue(2);
        q.push(update("m1", 1, "u1", None));
        q.push(frame(2, "lifecycle", None, Collapse::None));
        // Over cap: the OLDEST collapsible (m1, position 0) goes; the
        // lifecycle frame in front must not be dropped instead.
        let out = q.push(update("m2", 3, "u2", None));
        assert_eq!(out.superseded, 1);
        assert_eq!(pending(&q), vec![(2, false), (3, false)]);
    }

    #[test]
    fn overflow_never_drops_the_just_pushed_frame() {
        let (q, _) = queue(2);
        q.push(frame(1, "a", None, Collapse::None));
        q.push(frame(2, "b", None, Collapse::None));
        // With nothing older collapsible, the fresh update must NOT be dropped
        // to make room — the only safe outcome is clear + resync.
        let out = q.push(update("m1", 3, "c", None));
        assert!(out.resynced);
        assert_eq!(pending(&q), vec![(0, false)]);
    }

    #[test]
    fn collapsed_entry_resolves_to_full_text_even_when_in_step() {
        let (q, _) = queue(8);
        // seq 6 supersedes seq 5 in the queue; its delta extends seq 5's text.
        q.push(update("m1", 5, "FULL-5", Some((4, "D5"))));
        q.push(update("m1", 6, "FULL-6", Some((5, "D6"))));
        let mut r = rx(
            Arc::clone(&q),
            ClientCaps {
                delta: true,
                ..Default::default()
            },
            // Matches the delta's base — yet the base frame was replaced
            // before delivery, so the increment MUST NOT go out.
            Some(5),
        );
        assert_eq!(&*r.try_recv().unwrap(), "FULL-6");
        assert_eq!(pos(&r, "m1"), Some(6));
    }

    #[test]
    fn in_step_delta_client_gets_delta() {
        let (q, _) = queue(8);
        q.push(update("m1", 5, "FULL-5", Some((4, "D5"))));
        let mut r = rx(
            Arc::clone(&q),
            ClientCaps {
                delta: true,
                ..Default::default()
            },
            Some(4),
        );
        assert_eq!(&*r.try_recv().unwrap(), "D5");
        assert_eq!(pos(&r, "m1"), Some(5));
    }

    #[test]
    fn out_of_step_client_gets_full_text() {
        let (q, _) = queue(8);
        q.push(update("m1", 5, "FULL-5", Some((4, "D5"))));
        let mut r = rx(
            Arc::clone(&q),
            ClientCaps {
                delta: true,
                ..Default::default()
            },
            Some(3),
        );
        assert_eq!(&*r.try_recv().unwrap(), "FULL-5");
        assert_eq!(pos(&r, "m1"), Some(5));
    }

    fn lean_update(
        id: &str,
        seq: u64,
        full: &str,
        delta: Option<(u64, &str)>,
        lean: Lean,
    ) -> Arc<OutFrame> {
        Arc::new(OutFrame {
            seq,
            text: Arc::<str>::from(full).into(),
            delta: delta.map(|(base, d)| (base, Arc::from(d))),
            collapse: Collapse::Update(Arc::from(id)),
            lean,
        })
    }

    /// What the web app says it can take, on a phone without the data saver.
    const PAGE: ClientCaps = ClientCaps {
        delta: true,
        deflate: true,
        bundle: true,
        lean: false,
    };

    fn sent(text: &str) -> Option<Outgoing> {
        Some(Outgoing::Frame(Arc::from(text)))
    }

    const LEAN_CAPS: ClientCaps = ClientCaps {
        delta: true,
        deflate: false,
        bundle: false,
        lean: true,
    };

    #[test]
    fn a_lean_client_is_not_sent_tool_progress_and_keeps_its_chains() {
        // The bug: progress over the byte budget ordered the client to fetch the
        // chat again, though it is never sent any.
        let q = Arc::new(ClientQueue::new(8, 64, true));
        let progress = "PROGRESS".repeat(64);
        for seq in 1..=5 {
            let out = q.push(lean_update("tool:c1", seq, &progress, None, Lean::Progress));
            assert_eq!(out, PushOutcome::default());
        }
        q.push(frame(6, "RESULT", None, Collapse::None));
        let mut lean = rx(Arc::clone(&q), LEAN_CAPS, None);
        assert_eq!(&*lean.try_recv().unwrap(), "RESULT");
        assert_eq!(
            pos(&lean, "tool:c1"),
            None,
            "a frame never sent moves no position"
        );
        assert!(lean.try_recv().is_none());
        assert_eq!(accounted_bytes(&q), (0, 0));

        let (q, _) = queue(8);
        q.push(lean_update("tool:c1", 5, "PROGRESS", None, Lean::Progress));
        let mut full = rx(
            Arc::clone(&q),
            ClientCaps {
                delta: true,
                ..Default::default()
            },
            None,
        );
        assert_eq!(
            &*full.try_recv().unwrap(),
            "PROGRESS",
            "everyone else still gets it"
        );
    }

    #[test]
    fn deferred_snapshot_preserves_budget_and_shares_exact_fallback() {
        let value = serde_json::json!({"text":"\n\"\\雪".repeat(2048)});
        let expected = serde_json::to_string(&value).unwrap();
        let frame = Arc::new(OutFrame {
            seq: 5,
            text: FrameText::json(value, true),
            delta: Some((4, Arc::from("d"))),
            collapse: Collapse::Update(Arc::from("m1")),
            lean: Lean::Same,
        });
        let FullText::Deferred(lazy) = &frame.text.full else {
            panic!()
        };
        let small = ClientQueue::new(8, expected.len() - 1, false);
        assert!(small.push(frame.clone()).resynced);
        assert_eq!(frame.text.len(), expected.len());
        let (q, _) = queue(8);
        q.push(frame.clone());
        assert_eq!(rx(q, LEAN_CAPS, Some(4)).try_recv().as_deref(), Some("d"));
        assert!(std::sync::LazyLock::get(lazy).is_none());
        let (q, _) = queue(8);
        q.push(update("m1", 4, "old", None));
        q.push(frame.clone());
        let full = rx(q, LEAN_CAPS, Some(4)).try_recv().unwrap();
        assert_eq!(full.as_ref(), expected);
        let (q, _) = queue(8);
        q.push(frame.clone());
        assert!(Arc::ptr_eq(
            &full,
            &rx(q, ClientCaps::default(), None).try_recv().unwrap()
        ));
    }

    #[test]
    #[ignore = "manual snapshot construction microbenchmark"]
    fn snapshot_cost() {
        let updates: Vec<_> = (1..=256).map(|i| Arc::new(serde_json::json!({
            "type":"event", "event":{"type":"message_update", "message":{"role":"assistant",
            "content":[{"type":"text", "text":"Streaming line of code and prose.\n".repeat(i * 8)}]}}
        }))).collect();
        for defer in [false, true, false, true] {
            let start = std::time::Instant::now();
            let mut bytes = 0;
            for _ in 0..8 {
                for update in &updates {
                    let frame = FrameText::json(Arc::clone(update), defer);
                    bytes += std::hint::black_box(&frame).len();
                }
            }
            eprintln!(
                "deferred={defer}, {bytes} canonical bytes, {:?}",
                start.elapsed()
            );
        }
    }

    #[test]
    fn a_lean_client_gets_the_delta_without_thinking_when_in_step() {
        let build = || {
            let (q, _) = queue(8);
            q.push(lean_update(
                "m1",
                5,
                "FULL-5",
                Some((4, "D5+THINK")),
                Lean::Delta(Arc::from("D5")),
            ));
            q
        };
        let mut lean = rx(build(), LEAN_CAPS, Some(4));
        assert_eq!(&*lean.try_recv().unwrap(), "D5");
        assert_eq!(pos(&lean, "m1"), Some(5));
        let mut full = rx(
            build(),
            ClientCaps {
                delta: true,
                ..Default::default()
            },
            Some(4),
        );
        assert_eq!(&*full.try_recv().unwrap(), "D5+THINK");
        // Out of step it is the canonical text, thinking included: that is
        // what re-bases a chain.
        let mut behind = rx(build(), LEAN_CAPS, Some(3));
        assert_eq!(&*behind.try_recv().unwrap(), "FULL-5");
    }

    #[test]
    fn a_thinking_only_update_is_skipped_unless_it_replaced_a_pending_frame() {
        // Alone, it says nothing a lean client shows.
        let (q, _) = queue(8);
        q.push(lean_update(
            "m1",
            5,
            "FULL-5",
            Some((4, "TH")),
            Lean::Thinking,
        ));
        let mut lean = rx(Arc::clone(&q), LEAN_CAPS, Some(4));
        assert!(lean.try_recv().is_none());
        assert_eq!(pos(&lean, "m1"), Some(4), "the client still holds seq 4");
        // The next delta names the skipped frame as its base, which this
        // client never held: it gets the whole text.
        q.push(lean_update("m1", 6, "FULL-6", Some((5, "D6")), Lean::Same));
        assert_eq!(&*lean.try_recv().unwrap(), "FULL-6");
        assert_eq!(pos(&lean, "m1"), Some(6));

        // Replacing an older pending update, it carries that update's text
        // too, so it must be delivered.
        let (q, _) = queue(8);
        q.push(lean_update("m1", 5, "FULL-5", Some((4, "D5")), Lean::Same));
        q.push(lean_update(
            "m1",
            6,
            "FULL-6",
            Some((5, "TH")),
            Lean::Thinking,
        ));
        let mut lean = rx(Arc::clone(&q), LEAN_CAPS, Some(4));
        assert_eq!(&*lean.try_recv().unwrap(), "FULL-6");
    }

    #[test]
    fn fresh_client_first_frame_is_full_text() {
        let (q, _) = queue(8);
        q.push(update("m1", 5, "FULL-5", Some((4, "D5"))));
        let mut r = rx(
            Arc::clone(&q),
            ClientCaps {
                delta: true,
                ..Default::default()
            },
            None,
        );
        assert_eq!(&*r.try_recv().unwrap(), "FULL-5");
        assert_eq!(pos(&r, "m1"), Some(5));
    }

    #[test]
    fn a_queue_exactly_at_cap_gets_a_resync_before_the_gate_closes() {
        // `push` only acts PAST a ceiling, so a draining phone can sit at exactly
        // `cap` with no resync order while the watcher's gate skips the tail.
        let q = Arc::new(ClientQueue::new(2, 1 << 20, false));
        q.push(frame(1, "lifecycle-1", None, Collapse::None));
        assert!(!q.resync_if_full(), "below the ceiling nothing changes");
        q.push(frame(2, "lifecycle-2", None, Collapse::None));
        assert!(!q.has_headroom());
        assert!(q.resync_if_full());
        assert!(
            !q.resync_if_full(),
            "a pending resync order is not re-issued"
        );
        let mut r = rx(Arc::clone(&q), ClientCaps::default(), None);
        assert_eq!(
            &*r.try_recv().unwrap(),
            r#"{"type":"resync","reason":"queue full"}"#
        );
        assert!(r.try_recv().is_none());
        assert!(q.has_headroom());
    }

    #[test]
    fn non_delta_client_gets_full_text_and_advances_seq() {
        let (q, _) = queue(8);
        q.push(update("m1", 5, "FULL-5", Some((4, "D5"))));
        let mut r = rx(Arc::clone(&q), ClientCaps::default(), Some(4));
        assert_eq!(&*r.try_recv().unwrap(), "FULL-5");
        assert_eq!(pos(&r, "m1"), Some(5));
    }

    #[test]
    fn a_stalled_client_stops_advertising_headroom() {
        // Back-pressure must LATCH. Clearing an overflowed queue to one resync
        // order restores depth and bytes, so without the stall flag the producer
        // resumes instantly and overflows again — 123 resyncs and the full
        // +321 MiB were measured that way during a 150 MiB append.
        let q = Arc::new(ClientQueue::new(2, 1 << 20, false));
        assert!(q.has_headroom());
        for seq in 1..=4 {
            q.push(frame(seq, "lifecycle", None, Collapse::None));
        }
        assert!(
            !q.has_headroom(),
            "an overflowed client must not look ready"
        );
        let mut r = rx(Arc::clone(&q), ClientCaps::default(), None);
        assert_eq!(
            &*r.try_recv().unwrap(),
            r#"{"type":"resync","reason":"queue overflow"}"#
        );
        assert!(
            q.has_headroom(),
            "draining proves the client is consuming again"
        );
    }

    #[test]
    fn growing_collapsed_frame_resyncs_before_exceeding_budget() {
        let q = Arc::new(ClientQueue::new(64, 4096, false));
        q.push(update("m1", 1, "small", None));
        q.push(update("m1", 2, &"x".repeat(8192), None));
        let mut r = rx(Arc::clone(&q), ClientCaps::default(), None);
        assert_eq!(
            r.try_recv().as_deref(),
            Some(r#"{"type":"resync","reason":"queue overflow"}"#)
        );
        q.push(update("m1", 3, "recovered", Some((2, "delta"))));
        assert_eq!(r.try_recv().as_deref(), Some("recovered"));
    }

    #[test]
    fn oversized_frame_after_collapsible_update_still_resyncs() {
        let q = Arc::new(ClientQueue::new(64, 4096, false));
        q.push(update("m1", 1, "small", None));
        q.push(frame(2, &"x".repeat(8192), None, Collapse::None));
        let mut r = rx(q, ClientCaps::default(), None);
        assert_eq!(
            r.try_recv().as_deref(),
            Some(r#"{"type":"resync","reason":"queue overflow"}"#)
        );
    }

    #[test]
    fn one_oversized_frame_cannot_outgrow_the_byte_budget() {
        // A watcher `entries`/`partial` frame can be megabytes, so a count-only
        // ceiling is not a memory bound. Budget 4 KiB here: a 16 KiB frame must
        // become a resync order, not a queued 16 KiB.
        let q = Arc::new(ClientQueue::new(64, 4096, false));
        let big: String = "x".repeat(16 * 1024);
        let out = q.push(frame(1, &big, None, Collapse::None));
        assert!(out.resynced, "an oversized frame must trigger resync");
        assert_eq!(out.len, 1);
        let mut r = rx(Arc::clone(&q), ClientCaps::default(), None);
        assert_eq!(
            &*r.try_recv().unwrap(),
            r#"{"type":"resync","reason":"queue overflow"}"#
        );
    }

    #[test]
    fn many_medium_frames_stay_inside_the_byte_budget() {
        // Under the count cap but over the byte budget: the queue must still
        // collapse to a resync rather than hold megabytes for one slow phone.
        let q = Arc::new(ClientQueue::new(64, 8192, false));
        let chunk: String = "y".repeat(2048);
        for seq in 1..=8 {
            q.push(frame(seq, &chunk, None, Collapse::None));
        }
        let (accounted, summed) = accounted_bytes(&q);
        assert_eq!(accounted, summed, "the byte total drifted from the entries");
        assert!(accounted <= 8192, "queued {accounted} B exceeds the budget");
    }

    #[test]
    fn byte_total_tracks_entries_across_every_mutation_path() {
        // The queue keeps an incrementally maintained byte total instead of
        // re-summing the queued frames. Every mutation must move it by exactly
        // the bytes that entered or left: insert, in-place replacement (which
        // can grow or shrink the frame), safe eviction, overflow resync,
        // forced resync, and the receiver pop. Any drift is invisible until a
        // stalled client is charged the wrong amount and either outgrows its
        // memory bound or is resynced while nearly empty, so it is checked
        // after each step of a mixed operation sequence.
        let q = Arc::new(ClientQueue::new(4, 512, false));
        let mut r = rx(Arc::clone(&q), ClientCaps::default(), None);
        // Deterministic xorshift: a failing step is reproducible.
        fn xorshift(seed: &mut u64) -> u64 {
            *seed ^= *seed << 13;
            *seed ^= *seed >> 7;
            *seed ^= *seed << 17;
            *seed
        }
        let mut seed = 0x2545_f491_4f6c_dd1d_u64;
        for step in 0..2_000u64 {
            let roll = xorshift(&mut seed);
            let size = (roll >> 8) as usize % 300;
            match roll % 5 {
                // Insert a lifecycle frame, then an update that can land on
                // an existing slot for the same chain (replacement, growing or
                // shrinking) or open a new one.
                0 => {
                    let text = "z".repeat(size);
                    q.push(frame(step + 1, &text, None, Collapse::None));
                }
                1 => {
                    let id = format!("m{}", roll % 3);
                    let text = "z".repeat(size);
                    q.push(update(&id, step + 1, &text, None));
                }
                // Receiver pop, forced resync, back-pressure probe.
                2 => {
                    let _ = r.try_recv();
                }
                3 if roll % 20 == 3 => q.force_resync("router lagged"),
                _ => {
                    let _ = q.has_headroom();
                }
            }
            let (accounted, summed) = accounted_bytes(&q);
            assert_eq!(
                accounted, summed,
                "byte total drifted from the queued entries at step {step}"
            );
        }
        // The mixed sequence above need not reach the oversize path, so drive
        // it directly: a frame past the budget must leave exactly the resync
        // order charged, not the frame that was discarded.
        let mut resynced = 0;
        for step in 0..64u64 {
            let big = "y".repeat(4096);
            let out = q.push(frame(step + 1, &big, None, Collapse::None));
            resynced += usize::from(out.resynced);
            let _ = r.try_recv();
            let (accounted, summed) = accounted_bytes(&q);
            assert_eq!(
                accounted, summed,
                "byte total drifted from the entries at oversize step {step}"
            );
        }
        assert!(resynced > 0, "an oversize push must have resynced");
    }

    #[test]
    fn interleaved_frames_do_not_break_a_delta_chain() {
        // THE REGRESSION THIS DESIGN EXISTS TO PREVENT: a session's frames
        // interleave (watcher partials, heartbeats, other messages). With one
        // global stream position, the unrelated frame at seq 6 desynchronised
        // the client and every following update fell back to a full snapshot —
        // measured as ZERO delta frames across a live turn. Positions are per
        // chain, so m1's chain is untouched by anything that is not m1.
        // Drain as each frame arrives: a client that has NOT drained gets its
        // pending m1 frames conflated instead (`same_key_frames_collapse...`),
        // which is the other half of the design.
        let (q, _) = queue(8);
        let mut r = rx(
            Arc::clone(&q),
            ClientCaps {
                delta: true,
                ..Default::default()
            },
            Some(4),
        );
        q.push(update("m1", 5, "FULL-5", Some((4, "D5"))));
        assert_eq!(&*r.try_recv().unwrap(), "D5");
        assert_eq!(pos(&r, "m1"), Some(5));
        q.push(frame(6, "PARTIAL", None, Collapse::None));
        assert_eq!(&*r.try_recv().unwrap(), "PARTIAL");
        assert_eq!(
            pos(&r, "m1"),
            Some(5),
            "an unrelated frame must not move m1"
        );
        q.push(update("m1", 7, "FULL-7", Some((5, "D7"))));
        assert_eq!(&*r.try_recv().unwrap(), "D7");
        assert_eq!(pos(&r, "m1"), Some(7));
    }

    #[test]
    fn a_delta_never_crosses_message_chains() {
        // m2's delta claims base 5, and the client's m1 chain IS at 5 — but the
        // bases belong to different chains, so m2 must arrive as full text.
        let (q, _) = queue(8);
        q.push(update("m1", 5, "FULL-5", None));
        q.push(update("m2", 6, "FULL-6", Some((5, "D6"))));
        let mut r = rx(
            Arc::clone(&q),
            ClientCaps {
                delta: true,
                ..Default::default()
            },
            Some(4),
        );
        assert_eq!(&*r.try_recv().unwrap(), "FULL-5");
        assert_eq!(&*r.try_recv().unwrap(), "FULL-6");
        assert_eq!(pos(&r, "m2"), Some(6));
    }

    #[test]
    fn same_key_frames_collapse_to_newest_full() {
        // The mechanism this file exists for: a client that has not drained
        // receives ONE frame carrying the newest snapshot instead of every
        // intermediate one, and it must be the FULL form because the collapsed
        // entry's delta base was replaced before delivery.
        let (q, _) = queue(8);
        q.push(update("m1", 5, "FULL-5", Some((4, "D5"))));
        q.push(update("m1", 6, "FULL-6", Some((5, "D6"))));
        let mut r = rx(
            Arc::clone(&q),
            ClientCaps {
                delta: true,
                ..Default::default()
            },
            Some(5),
        );
        assert_eq!(&*r.try_recv().unwrap(), "FULL-6");
        assert_eq!(pos(&r, "m1"), Some(6));
        assert!(r.try_recv().is_none(), "the superseded frame must be gone");
    }

    #[test]
    fn resync_resets_stream_position_and_breaks_delta_chain() {
        let (q, _) = queue(1);
        q.push(frame(1, "a", None, Collapse::None));
        q.push(frame(2, "b", None, Collapse::None)); // over cap -> clear + resync
        let mut r = rx(
            Arc::clone(&q),
            ClientCaps {
                delta: true,
                ..Default::default()
            },
            None,
        );
        assert_eq!(
            &*r.try_recv().unwrap(),
            r#"{"type":"resync","reason":"queue overflow"}"#
        );
        // The client's stream position is gone: nothing it "has" can be a
        // delta base. Even a producer "no prior frame" base-0 delta must not
        // be sent; the next delivery is full text.
        assert_eq!(pos(&r, "m1"), None);
        q.push(update("m1", 1, "FULL-1", Some((0, "D0"))));
        assert_eq!(&*r.try_recv().unwrap(), "FULL-1");
        assert_eq!(pos(&r, "m1"), Some(1));
    }

    #[test]
    fn closed_queue_drops_pushes_and_drains() {
        let (q, _) = queue(2);
        q.push(update("m1", 1, "a", None));
        q.close();
        let out = q.push(update("m1", 2, "b", None));
        assert_eq!(out, PushOutcome::default());
        // The entry queued before close still drains; after that, None.
        let mut r = rx(q, ClientCaps::default(), None);
        assert_eq!(&*r.try_recv().unwrap(), "a");
        assert!(r.try_recv().is_none());
    }

    #[test]
    fn push_outcome_counts_superseded_only_on_collapse() {
        let (q, _) = queue(8);
        assert_eq!(q.push(update("m1", 1, "a", None)).superseded, 0);
        assert_eq!(q.push(update("m1", 2, "b", None)).superseded, 1);
        assert_eq!(q.push(update("m2", 3, "c", None)).superseded, 0);
    }

    pub(crate) fn test_config() -> Config {
        let tmp = std::env::temp_dir();
        Config {
            // Speech-to-text is off in tests: no interpreter, no model.
            asr_python: None,
            asr_model_dir: None,
            asr_threads: 6,
            host: "127.0.0.1".into(),
            port: 0,
            sessions_root: tmp.clone(),
            omp_bin: tmp.clone(),
            // Embedded assets in tests; the fixture never serves the app.
            public_dir: None,
            token_hash: None,
            max_children: 1,
            push_store_path: tmp.clone(),
            vapid_path: tmp.clone(),
            state_dir: tmp.clone(),
            home: tmp,
            watch_interval_ms: 250,
            ws_queue_cap: 4,
            ws_queue_bytes: 1 << 20,
            child_idle_secs: 900,
            child_unwatched_secs: 300,
            child_recent_secs: 0,
            child_rss_mb: 0,
            child_lean_js: false,
            prewarm_on_attach: false,
            owner_cache_ms: 3000,
            ws_deflate_min: 4096,
            // Test-only Default: temp-dir based, never touches the real state.
            paths: Arc::new(crate::paths::Paths::default()),
            terminal: crate::types::TerminalPreference::Auto,
            saved_images: Default::default(),
            previews: Default::default(),
        }
    }

    /// A full queue throws away the newest state of the reply first, since a
    /// later token says it again. A model gone quiet says nothing more: the
    /// phone sat without the reply until it spoke.
    #[test]
    fn what_a_full_queue_threw_away_is_owed_once_it_runs_dry() {
        let q = Arc::new(ClientQueue::new(2, 1 << 20, false));
        let mut rx = rx(Arc::clone(&q), PAGE, None);
        q.push(update("m1", 1, "half a reply", None));
        assert_eq!(rx.try_next(), sent("half a reply"));
        assert_eq!(rx.try_next(), None, "nothing was lost");

        q.push(update(
            "m1",
            2,
            "half a reply and more",
            Some((1, " and more")),
        ));
        q.push(frame(3, "tool", None, Collapse::None));
        q.push(frame(4, "tool", None, Collapse::None));
        assert_eq!(rx.try_next(), sent("tool"));
        assert_eq!(rx.try_next(), sent("tool"));
        assert_eq!(rx.try_next(), Some(Outgoing::Live));
        assert_eq!(rx.try_next(), None, "once");

        // The cut can be further on than the last frame delivered, so no delta may build on that one.
        q.push(update("m1", 5, "whole", Some((1, "tail"))));
        assert_eq!(rx.try_next(), sent("whole"));
    }

    /// The next token of the reply that is being written in `s1`.
    fn word(hub: &WsHub, n: u64) {
        let seq = hub.next_seq("s1");
        hub.broadcast_frame(
            "s1",
            OutFrame {
                seq,
                text: Arc::<str>::from(format!("reply {n}")).into(),
                delta: Some((seq - 1, Arc::from(format!("+{n}")))),
                collapse: Collapse::Update(Arc::from("m1")),
                lean: Lean::Same,
            },
        );
    }

    fn orders(hub: &WsHub) -> u64 {
        hub.stats()["resyncs"].as_u64().unwrap()
    }

    /// A slow link takes a frame now and then while the reply grows. Everything
    /// it missed is in the newest frame, so it is never told to fetch.
    #[test]
    fn a_slow_phone_under_a_streaming_reply_is_ordered_nothing() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (_id, mut rx) = hub.attach("s1".into(), PAGE);
        let mut last = None;
        for n in 1..=500 {
            word(&hub, n);
            if n % 10 == 0 {
                last = rx.try_next();
            }
        }
        assert_eq!(last, sent("reply 500"));
        assert_eq!(orders(&hub), 0);
    }

    /// The bug: an order that reached the socket gave a phone that was asleep a
    /// clean slate, so its queue overflowed again and it was ordered again, for
    /// as long as it slept. It is one gap, and it is told of it once.
    #[test]
    fn a_phone_that_reads_nothing_is_ordered_once_and_only_when_it_reads_again() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (_id, mut rx) = hub.attach("s1".into(), PAGE);
        // The socket takes one frame at a time, long after the phone has stopped
        // reading what it takes.
        let mut taken = Vec::new();
        for n in 1..=500 {
            word(&hub, n);
            hub.broadcast("s1", "tool ended");
            if n % 10 == 0 {
                taken.extend(rx.try_next());
            }
        }
        assert_eq!(taken.last(), Some(&Outgoing::Ask));
        assert!(!hub.has_audience("s1"), "nothing is read for it meanwhile");
        assert_eq!(orders(&hub), 1);

        rx.answered();
        assert_eq!(
            rx.try_next(),
            sent(r#"{"type":"resync","reason":"queue overflow"}"#)
        );
        assert_eq!(rx.try_next(), Some(Outgoing::Live));
        assert_eq!(rx.try_next(), None);
        assert!(hub.has_audience("s1"));
        word(&hub, 501);
        assert_eq!(rx.try_next(), sent("reply 501"), "whole: nothing to add to");
        assert_eq!(orders(&hub), 1);
    }

    /// Nobody sees a reply grow in a pocket. The page is brought the newest of it
    /// when it is shown, and what only the socket tells arrives at once.
    #[test]
    fn a_reply_that_grows_on_a_hidden_page_is_brought_when_it_is_shown() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (id, mut rx) = hub.attach("s1".into(), PAGE);
        word(&hub, 1);
        assert_eq!(rx.try_next(), sent("reply 1"));
        hub.set_visible(id, false);
        for n in 2..=500 {
            word(&hub, n);
        }
        hub.broadcast("s1", "command output");
        assert_eq!(rx.try_next(), sent("command output"));
        assert_eq!(rx.try_next(), None);
        hub.tail_skipped("s1", 100);
        hub.set_visible(id, true);
        assert_eq!(rx.try_next(), Some(Outgoing::Tail(100)));
        assert_eq!(rx.try_next(), Some(Outgoing::Live));
        assert_eq!(rx.try_next(), None);
        assert_eq!(orders(&hub), 0);
    }

    /// Frames that nothing says again were lost while nobody looked: one order,
    /// and not before somebody does.
    #[test]
    fn a_hidden_page_that_lost_frames_is_ordered_once_when_it_is_shown() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (id, mut rx) = hub.attach("s1".into(), PAGE);
        hub.set_visible(id, false);
        for _ in 0..100 {
            hub.broadcast("s1", "command output");
        }
        hub.tail_skipped("s1", 100);
        assert_eq!(rx.try_next(), None);
        assert_eq!(orders(&hub), 0);
        hub.set_visible(id, true);
        assert_eq!(
            rx.try_next(),
            sent(r#"{"type":"resync","reason":"hidden"}"#),
            "which brings the skipped tail as well"
        );
        assert_eq!(rx.try_next(), Some(Outgoing::Live));
        assert_eq!(rx.try_next(), None);
        hub.set_visible(id, false);
        hub.set_visible(id, true);
        assert_eq!(rx.try_next(), Some(Outgoing::Live));
        assert_eq!(orders(&hub), 1);
    }

    /// An offset noted before the file was rewritten may be anywhere in it now.
    #[test]
    fn a_rewritten_file_is_not_brought_from_an_old_offset() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (id, mut rx) = hub.attach("s1".into(), ClientCaps::default());
        hub.set_visible(id, false);
        hub.tail_skipped("s1", 100);
        hub.tail_rewritten("s1");
        hub.set_visible(id, true);
        assert_eq!(rx.try_next(), None);
    }

    #[test]
    fn hub_next_seq_is_monotone_and_prunes_with_last_client() {
        let hub = WsHub::new(Arc::new(test_config()));
        assert_eq!(hub.next_seq("s1"), 1);
        assert_eq!(hub.next_seq("s1"), 2);
        assert_eq!(hub.next_seq("s2"), 1);
        let (id, _rx) = hub.attach("s1".into(), ClientCaps::default());
        assert_eq!(hub.client_count("s1"), 1);
        assert_eq!(hub.next_seq("s1"), 3);
        drop(_rx);
        hub.detach(id);
        assert_eq!(hub.client_count("s1"), 0);
        // Last client gone: the counter is pruned, so it restarts at 1. No
        // client exists to have seen the old seqs, so nothing can collide.
        assert_eq!(hub.next_seq("s1"), 1);
    }

    #[test]
    fn a_hidden_page_still_receives_but_does_not_count_as_visible() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (a, mut ra) = hub.attach("s1".into(), ClientCaps::default());
        let (b, _rb) = hub.attach("s1".into(), ClientCaps::default());
        assert_eq!(hub.visible_count("s1"), 2);
        hub.set_visible(a, false);
        hub.set_visible(b, false);
        assert_eq!(hub.visible_count("s1"), 0);
        // What only the socket tells reaches a hidden page too.
        assert_eq!(hub.client_count("s1"), 2);
        hub.broadcast("s1", r#"{"type":"event"}"#);
        assert_eq!(ra.try_recv().as_deref(), Some(r#"{"type":"event"}"#));
        hub.set_visible(b, true);
        assert_eq!(hub.visible_count("s1"), 1);
        // A detached client is not one that can be hidden or shown.
        hub.detach(a);
        hub.set_visible(a, true);
        assert_eq!(hub.visible_count("s1"), 1);
    }

    /// Counts audience wakes, so tests can see exactly when the hub would
    /// restart a parked watcher.
    fn counted_wakes(hub: &WsHub) -> Arc<AtomicU64> {
        let wakes = Arc::new(AtomicU64::new(0));
        let counter = Arc::clone(&wakes);
        hub.set_audience_wake(Box::new(move || {
            counter.fetch_add(1, Ordering::Relaxed);
        }));
        wakes
    }

    #[test]
    fn only_a_visible_client_with_headroom_is_an_audience() {
        // The bug: the web app keeps its socket open while the phone is
        // locked, so counting every client kept the watcher's tail and 250 ms
        // stat loop awake in a pocket.
        let hub = WsHub::new(Arc::new(test_config()));
        assert!(!hub.has_audience("s1"), "no clients, no audience");
        let (phone, _rp) = hub.attach("s1".into(), ClientCaps::default());
        assert!(hub.has_audience("s1"));
        hub.set_visible(phone, false);
        assert!(!hub.has_audience("s1"), "a hidden-only audience is none");
        // A visible laptop beside the hidden phone keeps the tail running.
        let (laptop, mut rl) = hub.attach("s1".into(), ClientCaps::default());
        assert!(hub.has_audience("s1"));
        // ...unless the laptop is not draining: its full queue is no audience,
        // and it is handed a resync order before the tail is skipped.
        for _ in 0..test_config().ws_queue_cap {
            hub.broadcast("s1", r#"{"type":"event"}"#);
        }
        assert!(!hub.has_audience("s1"));
        assert_eq!(
            rl.try_recv().as_deref(),
            Some(r#"{"type":"resync","reason":"queue full"}"#)
        );
        assert!(hub.has_audience("s1"), "draining restores the audience");
        hub.detach(laptop);
        hub.detach(phone);
    }

    /// The bug: a phone that was put away for a moment was ordered to fetch the
    /// chat again, over HTTP, for a few lines the daemon could have sent it.
    #[test]
    fn a_page_shown_again_is_brought_what_was_skipped_and_ordered_nothing() {
        let hub = WsHub::new(Arc::new(test_config()));
        let wakes = counted_wakes(&hub);
        let (id, mut r) = hub.attach("s1".into(), ClientCaps::default());
        assert_eq!(wakes.load(Ordering::Relaxed), 1, "attach wakes the watcher");
        hub.set_visible(id, false);
        // Asking alone owes nothing: the tick asks without skipping.
        assert!(!hub.has_audience("s1"));
        hub.set_visible(id, true);
        assert_eq!(r.try_next(), None, "no skip, nothing to bring");
        assert_eq!(
            wakes.load(Ordering::Relaxed),
            2,
            "visible wakes the watcher"
        );
        // However many tails were skipped, they are brought at once, from the
        // first, and only when the page is visible.
        hub.set_visible(id, false);
        assert!(!hub.has_audience("s1"));
        hub.tail_skipped("s1", 100);
        hub.tail_skipped("s1", 250);
        assert_eq!(r.try_next(), None, "a hidden page is brought nothing");
        hub.set_visible(id, true);
        assert_eq!(wakes.load(Ordering::Relaxed), 3);
        assert_eq!(r.try_next(), Some(Outgoing::Tail(100)));
        // Repeated visible reports neither bring it again nor wake again.
        hub.set_visible(id, true);
        assert_eq!(r.try_next(), None);
        assert_eq!(wakes.load(Ordering::Relaxed), 3);
        assert_eq!(orders(&hub), 0);
    }

    #[test]
    fn visibility_restored_between_audience_check_and_skip_still_recovers() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (id, mut r) = hub.attach("s1".into(), ClientCaps::default());
        hub.set_visible(id, false);
        assert!(!hub.has_audience("s1"));
        // The exact race: restore observes no debt, then the drainer skips.
        hub.set_visible(id, true);
        assert_eq!(r.try_next(), None);
        hub.tail_skipped("s1", 100);
        hub.tail_skipped("s1", 250);
        assert_eq!(r.try_next(), Some(Outgoing::Tail(100)));
        assert_eq!(r.try_next(), None, "one recovery covers both skips");
    }

    #[test]
    fn hidden_catchup_preserves_queued_live_only_frames() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (id, mut r) = hub.attach("s1".into(), ClientCaps::default());
        hub.set_visible(id, false);
        hub.broadcast("s1", "command output");
        hub.broadcast("s1", "dialog acknowledgement");
        hub.tail_skipped("s1", 100);
        hub.set_visible(id, true);
        assert_eq!(r.try_next(), Some(Outgoing::Tail(100)));
        assert_eq!(r.try_next(), sent("command output"));
        assert_eq!(r.try_next(), sent("dialog acknowledgement"));
        assert_eq!(r.try_next(), None);
        assert_eq!(orders(&hub), 0);
    }

    /// A tail too long to be brought is fetched, in its turn behind what waits.
    #[test]
    fn an_order_instead_of_a_tail_is_one_and_obeys_the_ceilings() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (id, mut r) = hub.attach("s1".into(), ClientCaps::default());
        hub.broadcast("s1", "live");
        hub.order_instead_of_tail(id);
        hub.order_instead_of_tail(id);
        assert_eq!(r.try_next(), sent("live"));
        assert_eq!(r.try_next(), sent(r#"{"type":"resync","reason":"hidden"}"#));
        assert_eq!(r.try_next(), None);
        assert_eq!(orders(&hub), 1);

        let q = ClientQueue::new(1, 64, false);
        q.push(frame(1, "live", None, Collapse::None));
        assert!(q.order("hidden"));
        let state = q.state();
        assert_eq!(state.len(), 1);
        assert!(state.bytes <= 64);
        assert_eq!(state.entries.front().expect("recovery").frame.seq, 0);
    }

    #[test]
    fn a_stalled_client_draining_wakes_the_watcher_once() {
        let hub = WsHub::new(Arc::new(test_config()));
        let wakes = counted_wakes(&hub);
        let (_id, mut r) = hub.attach("s1".into(), ClientCaps::default());
        hub.broadcast("s1", r#"{"type":"event"}"#);
        // An ordinary pop is the hot path: no wake.
        assert!(r.try_recv().is_some());
        assert_eq!(wakes.load(Ordering::Relaxed), 1);
        hub.resync_all("lagged");
        assert!(!hub.has_audience("s1"), "a stalled client is no audience");
        assert!(r.try_recv().is_some());
        assert_eq!(wakes.load(Ordering::Relaxed), 2, "the stall clearing wakes");
        hub.broadcast("s1", r#"{"type":"event"}"#);
        assert!(r.try_recv().is_some());
        assert_eq!(wakes.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn full_queue_draining_wakes_a_parked_watcher_without_a_stall_marker() {
        let mut config = test_config();
        config.ws_queue_cap = 1;
        let hub = WsHub::new(Arc::new(config));
        let wakes = counted_wakes(&hub);
        let (_id, mut rx) = hub.attach("s1".into(), ClientCaps::default());
        hub.broadcast("s1", r#"{"type":"event"}"#);

        // The audience check sees a full queue, then a receiver drains it
        // before resync_if_full acquires the queue lock.
        assert!(!rx.queue.has_headroom());
        assert!(rx.try_recv().is_some());
        assert!(!rx.queue.resync_if_full());
        assert!(hub.has_audience("s1"));
        assert_eq!(
            wakes.load(Ordering::Relaxed),
            2,
            "headroom must wake the parked watcher"
        );
    }
    #[test]
    fn hub_stats_reports_live_state_and_behavior() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (id, _rx) = hub.attach("s1".into(), ClientCaps::default());
        hub.broadcast("s1", r#"{"type":"event"}"#);
        let stats = hub.stats();
        assert_eq!(stats["clients"].as_u64(), Some(1));
        assert_eq!(stats["sessions"].as_u64(), Some(1));
        assert_eq!(stats["full_sent"].as_u64(), Some(0)); // queued, not yet delivered
        assert_eq!(stats["queue_peak"].as_u64(), Some(1));
        drop(_rx);
        hub.detach(id);
        let stats = hub.stats();
        assert_eq!(stats["clients"].as_u64(), Some(0));
        assert_eq!(stats["sessions"].as_u64(), Some(0));
    }

    #[tokio::test]
    async fn hub_delivers_frames_and_closes_on_detach() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (id, mut r) = hub.attach("s1".into(), ClientCaps::default());
        hub.broadcast_frame(
            "s1",
            OutFrame {
                seq: hub.next_seq("s1"),
                text: Arc::<str>::from("hello").into(),
                delta: None,
                collapse: Collapse::None,
                lean: Lean::Same,
            },
        );
        assert_eq!(r.recv().await, sent("hello"));
        hub.detach(id);
        assert_eq!(r.recv().await, None);
    }

    #[tokio::test]
    async fn hub_sends_delta_only_to_in_step_capable_client() {
        let hub = WsHub::new(Arc::new(test_config()));
        let (id1, mut r_delta) = hub.attach(
            "s1".into(),
            ClientCaps {
                delta: true,
                ..Default::default()
            },
        );
        let (id2, mut r_plain) = hub.attach("s1".into(), ClientCaps::default());
        assert_eq!(hub.delta_audience("s1"), (true, false));
        // First frame: no delta yet — both clients get the canonical full text.
        hub.broadcast_frame(
            "s1",
            OutFrame {
                seq: 1,
                text: Arc::<str>::from("F1").into(),
                delta: None,
                collapse: Collapse::Update(Arc::from("m1")),
                lean: Lean::Same,
            },
        );
        assert_eq!(r_delta.recv().await, sent("F1"));
        assert_eq!(r_plain.recv().await, sent("F1"));
        // In-step delta client gets the increment; the legacy client gets the
        // full snapshot — byte-identical to yesterday's protocol.
        hub.broadcast_frame(
            "s1",
            OutFrame {
                seq: 2,
                text: Arc::<str>::from("F1F2").into(),
                delta: Some((1, Arc::from("F2"))),
                collapse: Collapse::Update(Arc::from("m1")),
                lean: Lean::Same,
            },
        );
        assert_eq!(r_delta.recv().await, sent("F2"));
        assert_eq!(r_plain.recv().await, sent("F1F2"));
        let stats = hub.stats();
        assert_eq!(stats["delta_sent"].as_u64(), Some(1));
        assert_eq!(stats["full_sent"].as_u64(), Some(3));
        hub.detach(id1);
        hub.detach(id2);
    }
}
