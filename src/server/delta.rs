//! Prefix-delta encoding for the assistant message stream.
//!
//! Measured F5 (docs/internals/performance.md): every `message_update` frame carries the FULL
//! accumulating message, so a 4032 B reply costs 305.7 KB on the wire — a
//! 75.8× amplification (39.5× for an 821 B reply; 97.5–98.7% of the bytes
//! avoidable). The stream is a monotone prefix (`delta_sum == final_len`
//! exactly across turns), so each update's appended suffix is derivable from
//! one integer of state — the seq — plus the last forwarded text.
//!
//! This module keeps that per-(session, message) LAST-VALUE state and, for
//! every assistant `message_update`, emits an `OutFrame` carrying BOTH the
//! canonical full frame and an optional `{"type":"md",…}` delta tagged with
//! the `base_seq` it continues from. The hub sends the delta ONLY to clients
//! whose last delivered seq equals `base_seq`; everyone else — a client that
//! fell behind, just attached, or had frames conflated — gets the full text,
//! which is exactly what it needs to catch up. Correctness is structural: a
//! full frame is always valid, so a client can never observe a delta against
//! text it does not hold. The one case that must be impossible to get wrong —
//! a REWRITE (the new text is not a prefix extension of the stored text) —
//! simply emits no delta.
//!
//! A delta carries the visible text (`k`/`a`) and the thinking text (`th`),
//! nothing else, so it cannot say that a block appeared. Each message's block
//! sequence is tracked too, and an update that changes it ships the full frame
//! and re-bases the chain: the live tail keeps the order the agent produced.
//!
//! State is pruned on `message_end` / `turn_end` / `agent_end` and bounded
//! per session AND globally, so a session whose agent never ends cannot grow
//! the map forever; eviction costs only future delta compression, never
//! correctness. When no attached client advertises the `delta` capability the
//! encoder does no work at all — nobody consumes deltas.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::Value;

use crate::authority::session_state::SessionState as AuthorityState;
use crate::server::ws::{Collapse, Lean, OutFrame, WsHub};

/// Per-message state: what was last forwarded to this session's clients (at
/// `last_seq`) for one assistant message id.
struct MessageState {
    text: Arc<str>,
    /// Concatenated thinking text, the base of the `th` half of a delta.
    thinking: Arc<str>,
    /// Block sequence at `last_seq`. A delta cannot announce a new block, so a
    /// change here forces a full frame (see [`Block`]).
    shape: Vec<Block>,
    last_seq: u64,
}

/// Per-session delta state. `last_seq` is the session's LRU clock for global
/// eviction — the seq of its most recent delta-tracked update.
#[derive(Default)]
struct SessionState {
    messages: HashMap<String, MessageState>,
    last_seq: u64,
}

/// Authority fingerprint `(binding_epoch, revision)` of the last delta stamp
/// shipped for a session, or `None` when the session had no authority record.
type AuthorityStamp = Option<(u64, u64)>;

/// Everything the encoder tracks, behind one mutex. Every method is
/// synchronous and lock-scoped — no lock is ever held across an `.await`.
struct Inner {
    sessions: HashMap<String, SessionState>,
    /// Total tracked (session, message) entries; kept so the global cap check
    /// is O(1) instead of a per-insert sum over sessions.
    total: usize,
    /// Per-session message-boundary counter (`message_start`/`message_end`),
    /// embedded in every update chain's collapse key.
    ///
    /// WHY per-session (not one global counter): a frame that collapses
    /// replaces the older frame of its chain IN PLACE, ahead of everything
    /// queued since, so a boundary in the key keeps a chain inside one message
    /// (preventing a message without `responseId`/`id` from jumping ahead of
    /// its predecessor's `message_end`). Making the counter per-session stops a
    /// `message_start`/`message_end` on Session B from advancing Session A's
    /// collapse key mid-message, which otherwise broke Session A's delta chain
    /// and conflation and churned `ChainPos`'s 4 slots.
    epochs: HashMap<String, u64>,
    /// Floor for newly inserted `epochs` entries after a cap clear so keys
    /// remain strictly monotonic and never collide with an older queued frame.
    epoch_floor: u64,
    /// Last authority stamp shipped on a delta, per session. Stored inside the
    /// same lock as `sessions` so `stamp_changed` needs neither a second mutex
    /// nor a ~600 B JSON serialization on the unchanged hot path.
    stamps: HashMap<String, AuthorityStamp>,
}

/// Per-session cap on tracked in-flight messages. A session whose agent never
/// emits `message_end` (crashed mid-turn) would otherwise grow without limit;
/// evicting the oldest only costs future deltas.
const MAX_MESSAGES_PER_SESSION: usize = 16;

/// Global cap on tracked (session, message) entries across every session: the
/// daemon has no upper bound on session count, so per-session caps alone
/// would still grow forever under many concurrent streams.
const MAX_TOTAL_MESSAGES: usize = 4096;

/// Cap on sessions whose last delta stamp or boundary epoch is remembered.
const MAX_STAMPED_SESSIONS: usize = 256;

/// Prefix-delta encoder used by the router task so a session's seq space and
/// message state stay coherent across sources.
pub struct DeltaEncoder {
    inner: Mutex<Inner>,
}

impl DeltaEncoder {
    /// Create an empty encoder.
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Inner {
                sessions: HashMap::new(),
                total: 0,
                epochs: HashMap::new(),
                epoch_floor: 0,
                stamps: HashMap::new(),
            }),
        })
    }

    /// Drop cached delta chains and authority stamp memo for `session`.
    /// Called when the router skips encoding events for a session with zero
    /// attached clients so stale chains cannot linger across unwatched turns.
    pub fn reset_session(&self, session: &str) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(chains) = inner.sessions.remove(session) {
            inner.total = inner.total.saturating_sub(chains.messages.len());
        }
        inner.stamps.remove(session);
    }

    /// The per-session message-boundary count an event of type `etype` belongs
    /// to: a boundary event opens a new one for `session` only, leaving every
    /// other session's active chain untouched.
    fn epoch(&self, session: &str, etype: &str) -> u64 {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if matches!(etype, "message_start" | "message_end") {
            if !inner.epochs.contains_key(session) && inner.epochs.len() >= MAX_STAMPED_SESSIONS {
                inner.epoch_floor = inner
                    .epochs
                    .values()
                    .copied()
                    .max()
                    .unwrap_or(inner.epoch_floor)
                    .saturating_add(1);
                inner.epochs.clear();
            }
            let floor = inner.epoch_floor;
            let entry = inner.epochs.entry(session.to_string()).or_insert(floor);
            *entry = entry.saturating_add(1);
            *entry
        } else {
            inner
                .epochs
                .get(session)
                .copied()
                .unwrap_or(inner.epoch_floor)
        }
    }

    /// Whether a delta must carry `sessionState` for `session`.
    ///
    /// A delta is ~45 bytes of text; the authority stamp it travelled with was
    /// ~600, so 93% of the wire for a streaming reply was the same unchanged
    /// object repeated (measured on a real turn: 26.6 KB for ~250 characters).
    /// The stamp is a fence, and a fence only needs saying when it moves: every
    /// full frame carries it, a delta is valid only against a frame the client
    /// holds, so a client that saw the last stamp and sees none now still holds
    /// the current authority. The first delta after anything changes it, and
    /// the first after a prune, are stamped.
    ///
    /// Keyed on `(binding_epoch, revision)` rather than serialized JSON:
    /// `AuthorityState` only changes when `revision` increments, so unchanged
    /// turns skip serializing ~600 B of JSON per token.
    pub fn stamp_changed(&self, session: &str, stamp: AuthorityStamp) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if inner.stamps.get(session).is_some_and(|last| *last == stamp) {
            return false;
        }
        // Bounded like the rest: a lost entry only costs one extra stamp.
        if inner.stamps.len() >= MAX_STAMPED_SESSIONS && !inner.stamps.contains_key(session) {
            inner.stamps.clear();
        }
        inner.stamps.insert(session.to_string(), stamp);
        true
    }

    /// Stamp `out`'s delta — and its [`Lean::Delta`] sibling, if present — with
    /// `sessionState` whenever `authority` has moved since the last stamped
    /// delta on `session`.
    ///
    /// WHY both `out.delta` and `Lean::Delta`: a lean client accepts
    /// `Lean::Delta` and advances its chain position. If only `out.delta` were
    /// stamped while `stamp_changed` recorded the new revision, the lean client
    /// would miss the authority fence and never see it on subsequent deltas.
    pub fn stamp_delta_authority(
        &self,
        session: &str,
        out: &mut OutFrame,
        authority: Option<&AuthorityState>,
    ) {
        let Some((_, payload)) = out.delta.as_mut() else {
            return;
        };
        let stamp = authority.map(|a| (a.binding_epoch, a.revision));
        if !self.stamp_changed(session, stamp) {
            return;
        }
        let metadata = serde_json::to_string(&authority).expect("session authority serializes");
        append_session_state(payload, &metadata);
        if let Lean::Delta(lean_payload) = &mut out.lean {
            append_session_state(lean_payload, &metadata);
        }
    }

    /// Encode one `event` frame (the payload inside
    /// `{"type":"event","event":…}`) into an [`OutFrame`]. Assistant
    /// `message_update`s get a prefix delta; `message_end`/`turn_end`/
    /// `agent_end` retire tracked state; the collapse key is assigned by
    /// event type.
    pub fn encode_event(
        &self,
        hub: &WsHub,
        session: &str,
        frame: Arc<str>,
        event: &Value,
    ) -> OutFrame {
        let etype = event.get("type").and_then(Value::as_str).unwrap_or("");

        // Retire streaming state the moment a message/turn/agent finishes: a
        // finished message can never legally delta again, and a session that
        // never ends must not grow the map forever.
        match etype {
            "message_end" => {
                if let Some(id) = update_msg_id(event) {
                    self.prune_message(session, &id);
                }
            }
            "turn_end" | "agent_end" => self.prune_session(session),
            _ => {}
        }

        let epoch = self.epoch(session, etype);

        let seq = hub.next_seq(session);

        if etype == "message_update" {
            let parts = assistant_update_parts(event);
            // Delta work costs a content copy + state insert per update; when
            // no attached client advertises `delta`, skip it entirely (a
            // client attaching later starts from a full frame — the hub's
            // base_seq gate makes that correct, just uncompressed).
            //
            // The counters exist because this decision failed SILENTLY twice
            // during bring-up (first the chain key, then the audience check),
            // and a wire measurement could only show the absence of deltas,
            // never the reason. /api/status now names the reason.
            let (delta, lean) = match parts {
                Some(streamed) => {
                    if hub.any_delta_client(session) {
                        // Economics live HERE, where both sizes are known: a
                        // delta is worth sending only if it is smaller than the
                        // canonical frame it replaces. The envelope (usage,
                        // contextSnapshot, thinkingSignature, provider, model)
                        // is ~2 KB, so in practice every delta pays — but an
                        // early rewrite of a one-word message would not, and
                        // sending it anyway would cost bytes AND a chain step.
                        match self.core_step_lean(session, streamed, seq) {
                            // The chain's opening frame: a full snapshot is
                            // REQUIRED, there is nothing to extend yet.
                            (Step::Opened, _) => {
                                crate::metrics::inc("delta_first_frame");
                                (None, Lean::Same)
                            }
                            // A block appeared or went away. The full frame is
                            // the only thing that can say so; it re-bases the
                            // chain, so the deltas after it land on the right
                            // block.
                            (Step::Reshaped, _) => {
                                crate::metrics::inc("delta_skip_structure");
                                (None, Lean::Same)
                            }
                            (Step::Delta(base, d), lean) if d.len() < frame.len() => {
                                crate::metrics::inc("delta_built");
                                (Some((base, d)), lean)
                            }
                            // The text stopped prefix-extending: omp rewrote
                            // the message. Correct, and rare.
                            (Step::Delta(..), _) => {
                                crate::metrics::inc("delta_skip_rewrite");
                                (None, Lean::Same)
                            }
                        }
                    } else {
                        crate::metrics::inc("delta_skip_no_audience");
                        (None, Lean::Same)
                    }
                }
                None => {
                    crate::metrics::inc("delta_skip_unparsed");
                    (None, Lean::Same)
                }
            };
            return OutFrame {
                seq,
                text: frame,
                delta,
                collapse: update_collapse(event, epoch),
                lean,
            };
        }

        OutFrame {
            seq,
            text: frame,
            delta: None,
            collapse: if etype == "tool_execution_update" {
                tool_update_collapse(event)
            } else {
                collapse_for(etype)
            },
            lean: if etype == "tool_execution_update" {
                Lean::Progress
            } else {
                Lean::Same
            },
        }
    }

    /// Encode a non-event frame (entries, partial, poll, bash_result, notice,
    /// collab_state, …) with an explicit collapse key. No delta is possible —
    /// only assistant `message_update`s are prefix-diffable.
    pub fn encode_plain(
        &self,
        hub: &WsHub,
        session: &str,
        frame: Arc<str>,
        collapse: Collapse,
    ) -> OutFrame {
        OutFrame {
            seq: hub.next_seq(session),
            text: frame,
            delta: None,
            collapse,
            lean: Lean::Same,
        }
    }

    /// Core: given what is now shipping for (session, message) at `seq`, say
    /// how a client holding the previous frame is brought up to date, and
    /// record this frame as the base for the next update. A [`Step::Delta`]
    /// is valid only against the frame at its `base_seq`; the full frame is
    /// always valid, so `Opened` and `Reshaped` are safe by construction.
    ///
    /// The outcome is read out of THIS pass, never from a second lock, so a
    /// `message_end` or a cap eviction cannot make a counter describe a state
    /// the diff never saw.
    /// Tests read the step alone; the live path asks for the lean form too.
    #[cfg(test)]
    fn core_step(&self, session: &str, streamed: &Streamed, seq: u64) -> Step {
        self.core_step_lean(session, streamed.clone(), seq).0
    }

    /// [`Self::core_step`] plus what a lean client (data saver) is sent for the
    /// same update: the delta without its thinking edit, or nothing when the
    /// update moved only thinking text. A full frame has no lean form: it is
    /// the one thing that re-bases a chain, and a lean client needs that too.
    fn core_step_lean(&self, session: &str, streamed: Streamed, seq: u64) -> (Step, Lean) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let prev = inner
            .sessions
            .get(session)
            .and_then(|s| s.messages.get(&streamed.id));
        let existed = prev.is_some();
        // A delta is a SUFFIX REPLACEMENT, not merely an append.
        //
        // WHY: the append-only form skipped 5 of 33 updates on a 600-word turn
        // (~12 KB of full snapshots) because omp does not only extend text — it
        // also normalises the tail when a block finalises, so the new text is
        // not a prefix-extension of the old. Diffing on the common prefix turns
        // every one of those into "keep N units, append the rest", and the only
        // case left for a full frame is a change so early that the delta would
        // not be smaller.
        let (step, lean) = match prev {
            None => (Step::Opened, Lean::Same),
            // WHY the block sequence gates a delta: the delta carries only the
            // visible text and the thinking text, so the phone learns about a
            // new block (a thought, a tool call, text after a call) from
            // nothing but a full frame. Without this gate the phone kept the
            // first frame's thinking until `message_end`, showed text after a
            // thought it had not finished, and met its tool calls only when
            // the message ended: the live tail did not match what the agent
            // was doing.
            Some(p) if p.shape != streamed.shape => (Step::Reshaped, Lean::Same),
            Some(p) => {
                let thinking = (&*p.thinking != streamed.thinking.as_str())
                    .then(|| suffix_edit(&p.thinking, &streamed.thinking));
                let text = suffix_edit(&p.text, &streamed.text);
                let lean = match (&thinking, text) {
                    // Nothing visible moved: a lean client has nothing to show.
                    (Some(_), (None, "")) => Lean::Thinking,
                    (Some(_), _) => Lean::Delta(Arc::from(delta_frame(
                        &streamed.id,
                        text,
                        None,
                        streamed.generated,
                    ))),
                    (None, _) => Lean::Same,
                };
                (
                    Step::Delta(
                        p.last_seq,
                        Arc::from(delta_frame(
                            &streamed.id,
                            text,
                            thinking,
                            streamed.generated,
                        )),
                    ),
                    lean,
                )
            }
        };

        // Record the FULL content we just shipped at `seq` — including after a
        // rewrite or a reshape, so the next update diffs against the new truth.
        // Moves the extracted buffers instead of copying them a second time.
        let id = streamed.id;
        let entry = MessageState {
            text: Arc::from(streamed.text),
            thinking: Arc::from(streamed.thinking),
            shape: streamed.shape,
            last_seq: seq,
        };
        if !existed {
            if inner.total >= MAX_TOTAL_MESSAGES {
                // Global cap: evict the stalest session wholesale. The key is
                // cloned before the remove so the entry borrow below stays
                // valid even when this very session is the victim.
                if let Some(stale) = inner
                    .sessions
                    .iter()
                    .min_by_key(|(_, s)| s.last_seq)
                    .map(|(k, _)| k.clone())
                    && let Some(removed) = inner.sessions.remove(&stale)
                {
                    inner.total = inner.total.saturating_sub(removed.messages.len());
                }
            }
            let sess = inner.sessions.entry(session.to_string()).or_default();
            let mut pruned = 0usize;
            if sess.messages.len() >= MAX_MESSAGES_PER_SESSION {
                // Per-session cap: evict the oldest tracked message.
                if let Some(stale) = sess
                    .messages
                    .iter()
                    .min_by_key(|(_, m)| m.last_seq)
                    .map(|(k, _)| k.clone())
                {
                    sess.messages.remove(&stale);
                    pruned = 1;
                }
            }
            sess.last_seq = seq;
            sess.messages.insert(id, entry);
            // `total` is touched only after the &mut borrow of `sess` ends.
            inner.total = inner.total.saturating_sub(pruned).saturating_add(1);
        } else if let Some(sess) = inner.sessions.get_mut(session) {
            sess.last_seq = seq;
            sess.messages.insert(id, entry);
        }
        (step, lean)
    }

    /// Drop the tracked state for one finished message id. Also drops the
    /// session entry when its last message is removed, keeping the outer map
    /// at the size of live streaming sessions.
    fn prune_message(&self, session: &str, id: &str) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(sess) = inner.sessions.get_mut(session) {
            let dropped = sess.messages.remove(id).is_some();
            let empty = sess.messages.is_empty();
            if dropped {
                inner.total = inner.total.saturating_sub(1);
            }
            if empty {
                inner.sessions.remove(session);
            }
        }
    }

    /// Drop every tracked message for a session (`turn_end` / `agent_end`).
    fn prune_session(&self, session: &str) {
        // A turn that ends is the point at which a client may have missed any
        // number of frames: the next delta restates the authority.
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.stamps.remove(session);
        if let Some(sess) = inner.sessions.remove(session) {
            inner.total = inner.total.saturating_sub(sess.messages.len());
        }
    }
}

/// The chain identity of a streaming assistant message.
///
/// MEASURED SHAPE, and it is not the obvious one: a LIVE `message_update`
/// carries no `id` at all. Its message object is
/// `{api, content, model, provider, responseId, role, stopReason, timestamp, usage}` —
/// the `id` only appears on the COMMITTED entry once the turn lands. Keying on
/// `id` therefore produced zero deltas across a whole turn, which is exactly
/// what the first A/B run showed. `responseId` is the provider's stable
/// identifier for the response being streamed, so it is the real chain key.
///
/// The `LIVE_CHAIN` fallback is safe because a session streams exactly one
/// assistant message at a time, and the chain is pruned on
/// `message_end`/`turn_end`/`agent_end`.
fn chain_id(message: &Value) -> Option<String> {
    for key in ["responseId", "id"] {
        if let Some(v) = message.get(key).and_then(Value::as_str)
            && !v.is_empty()
        {
            return Some(v.to_string());
        }
    }
    Some(LIVE_CHAIN.to_string())
}

/// Chain key for a live assistant message that identifies itself with neither
/// `responseId` nor `id`.
const LIVE_CHAIN: &str = "live";

/// The chain id of a `message_update` / `message_end` frame, if any.
fn update_msg_id(event: &Value) -> Option<String> {
    event.get("message").and_then(chain_id)
}

/// What a streaming assistant `message_update` carries, split into the parts a
/// delta tracks. Only assistant messages stream — user text arrives as
/// committed entries, not updates.
#[cfg_attr(test, derive(Clone))]
struct Streamed {
    /// Chain id, see [`chain_id`].
    id: String,
    /// Visible text: the diff base of `a`.
    text: String,
    /// Thinking text: the diff base of `th`.
    thinking: String,
    shape: Vec<Block>,
    /// Bytes generated so far across text, thinking and tool-call args; rides along as `g`.
    generated: Option<usize>,
}

/// One content block, reduced to what decides where the phone puts it.
///
/// The phone lays a message out from its blocks in order, skipping text and
/// thinking blocks that are still empty. This is the same view, so two updates
/// with equal `Vec<Block>` ask for the same layout and differ only in text.
/// Tool-call arguments are left out on purpose: they stream constantly, and the
/// phone gets them whole from `tool_execution_start`.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Block {
    Text,
    Thinking,
    /// A tool call or provider-native block: its type and id, so two calls are
    /// two blocks and a thinking block that only carries a signature (redacted
    /// reasoning) is not a `Thinking` block.
    Other(String),
}

/// The streaming parts of an assistant `message_update`, extracted in ONE pass
/// over `content` so every token avoids 4 redundant JSON array walks.
fn assistant_update_parts(event: &Value) -> Option<Streamed> {
    let message = event.get("message")?;
    if message.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let id = chain_id(message)?;
    let content = message.get("content")?;
    match content {
        Value::String(s) => {
            let shape = if s.is_empty() {
                Vec::new()
            } else {
                vec![Block::Text]
            };
            Some(Streamed {
                id,
                generated: Some(s.len()),
                text: s.clone(),
                thinking: String::new(),
                shape,
            })
        }
        Value::Array(items) => {
            let mut text = String::new();
            let mut thinking = String::new();
            let mut shape = Vec::with_capacity(items.len());
            let mut generated = 0usize;
            for item in items {
                let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                match kind {
                    "text" => {
                        if let Some(t) = item.get("text").and_then(Value::as_str) {
                            text.push_str(t);
                            generated += t.len();
                            if !t.is_empty() {
                                shape.push(Block::Text);
                            }
                        }
                    }
                    "thinking" => {
                        let t = item.get("thinking").and_then(Value::as_str);
                        if let Some(t) = t {
                            thinking.push_str(t);
                            generated += t.len();
                        }
                        if t.is_some_and(|v| !v.is_empty()) {
                            shape.push(Block::Thinking);
                        } else if item
                            .get("thinkingSignature")
                            .and_then(Value::as_str)
                            .is_some_and(|v| !v.is_empty())
                        {
                            shape.push(Block::Other("thinking:redacted".to_string()));
                        }
                    }
                    "toolCall" => {
                        if let Some(args) = item.get("partialJson").and_then(Value::as_str) {
                            generated += args.len();
                        }
                        let call_id = ["id", "tool_use_id"]
                            .iter()
                            .find_map(|key| item.get(*key).and_then(Value::as_str))
                            .unwrap_or("");
                        shape.push(Block::Other(format!("{kind}:{call_id}")));
                    }
                    _ => {
                        let call_id = ["id", "tool_use_id"]
                            .iter()
                            .find_map(|key| item.get(*key).and_then(Value::as_str))
                            .unwrap_or("");
                        shape.push(Block::Other(format!("{kind}:{call_id}")));
                    }
                }
            }
            Some(Streamed {
                id,
                text,
                thinking,
                shape,
                generated: Some(generated),
            })
        }
        _ => None,
    }
}

/// How one text differs from the last forwarded one: the UTF-16 length of the
/// shared prefix to keep (absent for a pure append) and the text after it.
type Edit<'a> = (Option<usize>, &'a str);

fn suffix_edit<'a>(old: &str, new: &'a str) -> Edit<'a> {
    let cut = common_prefix_bytes(old, new);
    let appended = &new[cut..];
    if cut == old.len() {
        (None, appended)
    } else {
        // `k` is in UTF-16 units because the consumer is a browser, where
        // `String.prototype.slice` counts exactly those — a byte offset or a
        // scalar count would split an emoji.
        (Some(old[..cut].encode_utf16().count()), appended)
    }
}

/// How a client is brought up to date for one update, see
/// [`DeltaEncoder::core_step`].
#[derive(Debug, PartialEq, Eq)]
enum Step {
    /// First frame of the chain: nothing to extend.
    Opened,
    /// The block sequence changed: only a full frame can say so.
    Reshaped,
    /// `(base_seq, frame)`: valid only for a client whose position is `base_seq`.
    Delta(u64, Arc<str>),
}

#[derive(Serialize)]
struct ThinkingEdit<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    k: Option<usize>,
    a: &'a str,
}

#[derive(Serialize)]
struct DeltaWire<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    k: Option<usize>,
    a: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    th: Option<ThinkingEdit<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    g: Option<usize>,
}

/// Build the wire delta frame:
/// `{"type":"md","id":…,"k"?:…,"a":…,"th"?:{"k"?:…,"a":…},"g"?:…}`.
/// `k`/`a` edit the visible text and `th` the thinking text; both are a suffix
/// replace: truncate to `k` UTF-16 code units (absent: keep all), then append
/// `a`. Serialized directly from borrowed `&str` fields (no intermediate
/// `Value::String` allocations).
fn delta_frame(
    id: &str,
    text: Edit<'_>,
    thinking: Option<Edit<'_>>,
    generated: Option<usize>,
) -> String {
    let wire = DeltaWire {
        kind: "md",
        id,
        k: text.0,
        a: text.1,
        th: thinking.map(|(k, a)| ThinkingEdit { k, a }),
        g: generated,
    };
    // INVARIANT: `DeltaWire` contains only strings and integers; JSON serialization cannot fail.
    serde_json::to_string(&wire).unwrap_or_default()
}

/// Append `"sessionState":<metadata>` to an already-serialized JSON object frame.
fn append_session_state(payload: &mut Arc<str>, metadata: &str) {
    let Some(prefix) = payload.strip_suffix('}') else {
        return;
    };
    let mut stamped = String::with_capacity(payload.len() + metadata.len() + 17);
    stamped.push_str(prefix);
    stamped.push_str(",\"sessionState\":");
    stamped.push_str(metadata);
    stamped.push('}');
    *payload = Arc::from(stamped);
}

/// Byte length of the longest common prefix of `a` and `b`, snapped DOWN to a
/// char boundary so slicing either string there is always valid.
fn common_prefix_bytes(a: &str, b: &str) -> usize {
    let raw = a
        .as_bytes()
        .iter()
        .zip(b.as_bytes())
        .take_while(|(x, y)| x == y)
        .count();
    let mut cut = raw;
    while cut > 0 && !a.is_char_boundary(cut) {
        cut -= 1;
    }
    cut
}

/// Collapse key for a `message_update` frame: always supersedable per message
/// id — a newer update fully contains the older, delta or not — but only when
/// the frame actually carries an id to key on, and only within one message
/// (`epoch` is the encoder's message-boundary count, see
/// [`DeltaEncoder::boundary`]).
fn update_collapse(event: &Value, epoch: u64) -> Collapse {
    if event.get("type").and_then(Value::as_str) != Some("message_update") {
        return Collapse::None;
    }
    // Only ASSISTANT updates form a chain. A user message_update carries no
    // stream to supersede, and giving it a chain key would let conflation drop
    // a frame that nothing else re-sends.
    let message = match event.get("message") {
        Some(m) if m.get("role").and_then(Value::as_str) == Some("assistant") => m,
        _ => return Collapse::None,
    };
    match chain_id(message) {
        Some(id) => Collapse::Update(Arc::from(format!("{id}#{epoch}"))),
        None => Collapse::None,
    }
}

/// Collapse key for a non-update event type. State and agent snapshots have
/// independent keys: only a newer snapshot of the SAME kind contains the older
/// one. Agent snapshots must also survive unrelated queue pressure. Everything else
/// (lifecycle, tool/thinking streams, notice, error, entries, …) is one-shot:
/// conflation would lose frames forever.
fn collapse_for(etype: &str) -> Collapse {
    match etype {
        "live_agents" => Collapse::Agents,
        _ => Collapse::None,
    }
}

/// A `tool_execution_update` carries the tool's ACCUMULATED partial result, so
/// a newer one for the same call fully contains the older: supersedable per
/// call id. One-shot, they queued at ~20 Hz per phone socket and a slow link
/// replayed every intermediate snapshot. Keyed apart from message chains so a
/// call id can never collide with an assistant message id.
fn tool_update_collapse(event: &Value) -> Collapse {
    event
        .get("toolCallId")
        .and_then(Value::as_str)
        .map_or(Collapse::None, |id| {
            Collapse::Update(Arc::from(format!("tool:{id}")))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A streamed assistant message_update event.
    fn update(id: &str, content: &str) -> Value {
        json!({"type": "message_update", "message": {"role": "assistant", "id": id, "content": content}})
    }

    impl DeltaEncoder {
        /// The text-only view of [`DeltaEncoder::core_step`]: a message that is
        /// one text block. `Some((base_seq, frame))` for a delta, `None` when
        /// the full frame has to ship.
        fn core_delta(
            &self,
            session: &str,
            id: &str,
            text: &str,
            generated: Option<usize>,
            seq: u64,
        ) -> Option<(u64, Arc<str>)> {
            let streamed = Streamed {
                id: id.to_string(),
                text: text.to_string(),
                thinking: String::new(),
                shape: vec![Block::Text],
                generated,
            };
            match self.core_step(session, &streamed, seq) {
                Step::Delta(base, frame) => Some((base, frame)),
                Step::Opened | Step::Reshaped => None,
            }
        }
    }

    /// An assistant update with these content blocks, for response `r1`.
    fn blocks(content: Value) -> Streamed {
        assistant_update_parts(&json!({"type": "message_update", "message": {"role": "assistant", "responseId": "r1", "content": content}}))
            .unwrap()
    }

    #[test]
    fn tool_updates_conflate_per_call_and_never_with_messages() {
        let tool = |id: &str| json!({"type": "tool_execution_update", "toolCallId": id});
        assert_eq!(
            tool_update_collapse(&tool("c1")),
            tool_update_collapse(&tool("c1"))
        );
        assert_ne!(
            tool_update_collapse(&tool("c1")),
            tool_update_collapse(&tool("c2"))
        );
        // A call id equal to a message id must not supersede that message's frames.
        assert_ne!(
            tool_update_collapse(&tool("m1")),
            update_collapse(&update("m1", "x"), 0)
        );
        // No id, no key: an unkeyed snapshot must never replace another.
        assert_eq!(
            tool_update_collapse(&json!({"type": "tool_execution_update"})),
            Collapse::None
        );
    }

    #[test]
    fn monotone_prefix_yields_exact_appended_suffix() {
        let enc = DeltaEncoder::new();
        // First update for a message: no stored text -> no delta, but the
        // full text becomes the base for the next update.
        assert_eq!(enc.core_delta("s1", "m1", "Hello, wo", None, 1), None);
        let (base, delta) = enc
            .core_delta("s1", "m1", "Hello, world!", None, 2)
            .unwrap();
        assert_eq!(
            base, 1,
            "delta must continue from the seq that carried the base text"
        );
        assert_eq!(&*delta, r#"{"type":"md","id":"m1","a":"rld!"}"#);
        // Subsequent appends chain from the latest forwarded seq.
        let (base, delta) = enc
            .core_delta("s1", "m1", "Hello, world! How", None, 3)
            .unwrap();
        assert_eq!(base, 2);
        assert_eq!(&*delta, r#"{"type":"md","id":"m1","a":" How"}"#);
    }

    #[test]
    fn a_delta_restates_the_authority_only_when_it_moves() {
        let enc = DeltaEncoder::new();
        let a = Some((1, 5));
        assert!(enc.stamp_changed("s1", a), "the first delta carries it");
        assert!(
            !enc.stamp_changed("s1", a),
            "an unchanged authority is not repeated"
        );
        assert!(!enc.stamp_changed("s1", a));
        assert!(
            enc.stamp_changed("s1", Some((1, 6))),
            "a moved fence is said"
        );
        assert!(
            enc.stamp_changed("s1", Some((2, 6))),
            "a new binding epoch is said"
        );
        assert!(enc.stamp_changed("s2", a), "sessions do not share a memo");
        enc.prune_session("s1");
        assert!(
            enc.stamp_changed("s1", Some((2, 6))),
            "a turn ending restates it"
        );
    }

    #[test]
    fn lean_delta_receives_authority_stamp_when_authority_moves() {
        use crate::authority::session_state::{Capabilities, Confidence, Connection, Owner, Turn};

        let enc = DeltaEncoder::new();
        let authority = AuthorityState {
            daemon_instance_id: "d1".into(),
            revision: 7,
            owner: Owner {
                kind: "child".into(),
                pid: Some(42),
                process_start: Some(100),
            },
            binding_epoch: 2,
            turn: Turn::Running,
            confidence: Confidence::Confirmed,
            connection: Connection::Connected,
            observed_at: 1000,
            activity: None,
            pending_input: None,
            pending_approval: None,
            background_work: false,
            active_agents: 0,
            capabilities: Capabilities::default(),
        };
        let mut out = OutFrame {
            seq: 3,
            text: Arc::from(r#"{"type":"event"}"#),
            delta: Some((
                2,
                Arc::from(r#"{"type":"md","id":"r1","a":"!","th":{"a":"."}}"#),
            )),
            collapse: Collapse::Update(Arc::from("r1#0")),
            lean: Lean::Delta(Arc::from(r#"{"type":"md","id":"r1","a":"!"}"#)),
        };
        enc.stamp_delta_authority("s1", &mut out, Some(&authority));
        let full_delta = &out.delta.as_ref().unwrap().1;
        let Lean::Delta(lean_delta) = &out.lean else {
            panic!("expected Lean::Delta");
        };
        assert!(
            full_delta.contains(r#""sessionState":{"#),
            "full delta must carry the moved authority: {full_delta}"
        );
        assert!(
            lean_delta.contains(r#""sessionState":{"#),
            "lean delta must carry the moved authority too, or a Data Saver client misses the fence: {lean_delta}"
        );
        assert!(
            serde_json::from_str::<Value>(lean_delta).is_ok(),
            "stamped lean delta must remain valid JSON: {lean_delta}"
        );

        // Next delta with unchanged authority stamps neither variant.
        let mut next = OutFrame {
            seq: 4,
            text: Arc::from(r#"{"type":"event"}"#),
            delta: Some((3, Arc::from(r#"{"type":"md","id":"r1","a":"?"}"#))),
            collapse: Collapse::Update(Arc::from("r1#0")),
            lean: Lean::Delta(Arc::from(r#"{"type":"md","id":"r1","a":"?"}"#)),
        };
        enc.stamp_delta_authority("s1", &mut next, Some(&authority));
        assert!(!next.delta.as_ref().unwrap().1.contains("sessionState"));
        let Lean::Delta(next_lean) = &next.lean else {
            panic!("expected Lean::Delta");
        };
        assert!(!next_lean.contains("sessionState"));
    }

    #[test]
    fn delta_escapes_quotes_newlines_and_unicode() {
        // serde_json escapes quotes and control chars; non-ASCII stays
        // literal UTF-8 (the phone's JSON.parse decodes identically).
        let frame = delta_frame("m1", (None, "say \"hi\"\nnext → 😀"), None, None);
        assert_eq!(
            frame,
            r#"{"type":"md","id":"m1","a":"say \"hi\"\nnext → 😀"}"#
        );
    }

    #[test]
    fn block_content_concatenates_for_delta_base() {
        // omp providers also send content as a list of blocks; the delta base
        // is the concatenated text (same rule as bench/wire.py extract_text).
        let e = json!({"type": "message_update", "message": {"role": "assistant", "id": "m1", "content": [{"type": "text", "text": "Hel"}, {"type": "tool", "tool": "x"}, {"type": "text", "text": "lo"}]}});
        let streamed = assistant_update_parts(&e).unwrap();
        assert_eq!(streamed.id, "m1");
        assert_eq!(streamed.text, "Hello");
        let enc = DeltaEncoder::new();
        assert_eq!(
            enc.core_delta("s1", &streamed.id, &streamed.text, None, 1),
            None
        );
        let (_, delta) = enc
            .core_delta("s1", &streamed.id, "Hello, world!", None, 2)
            .unwrap();
        assert_eq!(&*delta, r#"{"type":"md","id":"m1","a":", world!"}"#);
    }

    #[test]
    fn thinking_streams_as_a_delta_and_tool_args_count_as_generated() {
        // A model that is thinking, then streaming a tool call, leaves the
        // visible text unchanged. `g` keeps the live rate moving while the
        // tool arguments stream; the thinking text itself travels as `th`,
        // because without it the phone showed the first frame's few words of
        // thought until the message ended.
        let update = |thinking: &str, args: &str| {
            blocks(json!([
                {"type": "thinking", "thinking": thinking},
                {"type": "text", "text": "Hi"},
                {"type": "toolCall", "id": "t1", "name": "write", "arguments": {}, "partialJson": args},
            ]))
        };
        let enc = DeltaEncoder::new();
        let first = update("Let me", "");
        assert_eq!(first.generated, Some(8));
        assert_eq!(enc.core_step("s1", &first, 1), Step::Opened);
        let next = update("Let me think", r#"{"path":"#);
        assert_eq!(next.text, "Hi", "the text base stays the visible text");
        let Step::Delta(base, delta) = enc.core_step("s1", &next, 2) else {
            panic!("same blocks, more thought: a delta");
        };
        assert_eq!(base, 1);
        assert_eq!(
            &*delta,
            r#"{"type":"md","id":"r1","a":"","th":{"a":" think"},"g":22}"#
        );
    }

    #[test]
    fn a_lean_client_is_never_sent_thinking_text() {
        let enc = DeltaEncoder::new();
        let update = |thinking: &str, text: &str| {
            blocks(json!([
                {"type": "thinking", "thinking": thinking},
                {"type": "text", "text": text},
            ]))
        };
        assert_eq!(
            enc.core_step_lean("s1", update("Plan", "Hi"), 1).0,
            Step::Opened
        );
        // Only the thought moved: nothing a lean client shows.
        let (step, lean) = enc.core_step_lean("s1", update("Plan.", "Hi"), 2);
        assert!(matches!(step, Step::Delta(1, _)));
        assert_eq!(lean, Lean::Thinking);
        // The thought and the text moved: the same delta without `th`.
        let (_, lean) = enc.core_step_lean("s1", update("Plan.. ", "Hi!"), 3);
        assert_eq!(
            lean,
            Lean::Delta(Arc::from(r#"{"type":"md","id":"r1","a":"!","g":10}"#))
        );
        // No thinking edit at all: lean and full clients share the frame.
        let (_, lean) = enc.core_step_lean("s1", update("Plan.. ", "Hi!!"), 4);
        assert_eq!(lean, Lean::Same);
    }

    #[test]
    fn a_new_block_ships_a_full_frame_and_rebases_the_chain() {
        // The phone learns a block exists only from a full frame, so a thought
        // that gives way to text, then to a tool call, must be reshaped twice
        // and delta in between.
        let enc = DeltaEncoder::new();
        let thought = |t: &str| blocks(json!([{"type": "thinking", "thinking": t}]));
        let answer = |t: &str| {
            blocks(json!([
                {"type": "thinking", "thinking": "Plan."},
                {"type": "text", "text": t},
            ]))
        };
        assert_eq!(enc.core_step("s1", &thought("Plan"), 1), Step::Opened);
        assert!(matches!(
            enc.core_step("s1", &thought("Plan."), 2),
            Step::Delta(1, _)
        ));
        // Text appears: a new block.
        assert_eq!(enc.core_step("s1", &answer("Done"), 3), Step::Reshaped);
        // It is the base of what follows: the delta continues from seq 3.
        let Step::Delta(base, delta) = enc.core_step("s1", &answer("Done."), 4) else {
            panic!("text grew inside an existing block");
        };
        assert_eq!(base, 3);
        assert_eq!(&*delta, r#"{"type":"md","id":"r1","a":".","g":10}"#);
        // A tool call after the text: another new block.
        let call = |args: &str| {
            blocks(json!([
                {"type": "thinking", "thinking": "Plan."},
                {"type": "text", "text": "Done."},
                {"type": "toolCall", "id": "t1", "name": "read", "partialJson": args},
            ]))
        };
        assert_eq!(enc.core_step("s1", &call(""), 5), Step::Reshaped);
        assert!(matches!(
            enc.core_step("s1", &call("{\"p"), 6),
            Step::Delta(5, _)
        ));
    }

    #[test]
    fn empty_blocks_and_tool_arguments_do_not_reshape() {
        // The phone skips an empty text or thinking block, so one appearing is
        // not news; neither are tool arguments, which stream constantly.
        let enc = DeltaEncoder::new();
        let with = |text: &str, args: &str| {
            blocks(json!([
                {"type": "thinking", "thinking": "Hm"},
                {"type": "text", "text": text},
                {"type": "toolCall", "id": "t1", "partialJson": args},
            ]))
        };
        assert_eq!(enc.core_step("s1", &with("", ""), 1), Step::Opened);
        // The text block exists but is empty: same layout as before.
        assert!(matches!(
            enc.core_step("s1", &with("", "{"), 2),
            Step::Delta(1, _)
        ));
        // Its first characters are a layout change.
        assert_eq!(enc.core_step("s1", &with("A", "{"), 3), Step::Reshaped);
    }

    #[test]
    fn a_second_thought_after_a_tool_call_is_a_new_block() {
        // thinking, text, tool, thinking: the order the phone must keep.
        let enc = DeltaEncoder::new();
        let turn = |second: &str| {
            blocks(json!([
                {"type": "thinking", "thinking": "First"},
                {"type": "text", "text": "Reading."},
                {"type": "toolCall", "id": "t1", "name": "read"},
                {"type": "thinking", "thinking": second},
            ]))
        };
        assert_eq!(enc.core_step("s1", &turn(""), 1), Step::Opened);
        assert_eq!(enc.core_step("s1", &turn("N"), 2), Step::Reshaped);
        let Step::Delta(2, delta) = enc.core_step("s1", &turn("Next"), 3) else {
            panic!("the second thought grew");
        };
        assert!(
            delta.contains(r#""th":{"a":"ext"}"#),
            "thinking delta carries only the new words: {delta}"
        );
    }

    #[test]
    fn a_rewritten_thought_keeps_its_shared_prefix() {
        let enc = DeltaEncoder::new();
        let thought = |t: &str| blocks(json!([{"type": "thinking", "thinking": t}]));
        assert_eq!(
            enc.core_step("s1", &thought("hello world  "), 1),
            Step::Opened
        );
        let Step::Delta(1, delta) = enc.core_step("s1", &thought("hello world"), 2) else {
            panic!("same block, normalised tail");
        };
        assert!(delta.contains(r#""th":{"k":11,"a":""}"#), "{delta}");
    }

    #[test]
    fn a_signature_only_thought_is_redacted_reasoning_not_a_thought() {
        // The phone draws it as its own "reasoning hidden" part, so it is a
        // different block from a thought with text.
        let redacted =
            blocks(json!([{"type": "thinking", "thinking": "", "thinkingSignature": "sig"}]));
        let thought = blocks(json!([{"type": "thinking", "thinking": "x"}]));
        assert_ne!(redacted.shape, thought.shape);
        let empty = blocks(json!([{"type": "thinking", "thinking": ""}]));
        assert!(empty.shape.is_empty(), "an empty thought has no part yet");
    }

    #[test]
    fn message_end_prunes_that_message_only() {
        let enc = DeltaEncoder::new();
        assert_eq!(enc.core_delta("s1", "m1", "a", None, 1), None);
        assert_eq!(enc.core_delta("s1", "m2", "b", None, 2), None);
        enc.prune_message("s1", "m1");
        // m1's state is gone: its next update is a full frame again.
        assert_eq!(enc.core_delta("s1", "m1", "a fresh", None, 3), None);
        // m2 is untouched: still delta-eligible.
        let (base, _) = enc.core_delta("s1", "m2", "b more", None, 4).unwrap();
        assert_eq!(base, 2);
        // m1 was re-tracked above, so the session survives m2's pruning; only
        // when its LAST tracked message goes does the session entry disappear.
        enc.prune_message("s1", "m2");
        enc.prune_message("s1", "m1");
        assert!(
            enc.inner
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .sessions
                .is_empty()
        );
    }

    #[test]
    fn rewrite_becomes_a_suffix_replacement() {
        let enc = DeltaEncoder::new();
        assert_eq!(enc.core_delta("s1", "m1", "original draft", None, 1), None);
        // A full rewrite shares no prefix: keep 0, then append everything. The
        // frame is still emitted; `encode_event` drops it if it is not smaller
        // than the canonical frame it would replace.
        let (base, delta) = enc
            .core_delta("s1", "m1", "rewritten text", None, 2)
            .unwrap();
        assert_eq!(base, 1);
        assert_eq!(
            &*delta,
            r#"{"type":"md","id":"m1","k":0,"a":"rewritten text"}"#
        );
        // The rewritten text is the new base, so the next append is a plain one.
        let (base, delta) = enc
            .core_delta("s1", "m1", "rewritten text, extended", None, 3)
            .unwrap();
        assert_eq!(base, 2);
        assert_eq!(&*delta, r#"{"type":"md","id":"m1","a":", extended"}"#);
    }

    #[test]
    fn tail_normalisation_keeps_the_shared_prefix() {
        // THE CASE THAT MOTIVATED SUFFIX REPLACEMENT: omp normalises a block's
        // tail when it finalises, so the text stops prefix-extending near the
        // end. Append-only diffing gave up here and re-sent a full snapshot —
        // 5 of 33 updates on a 600-word turn, about 12 KB. Now only the
        // divergent tail travels.
        let enc = DeltaEncoder::new();
        assert_eq!(
            enc.core_delta("s1", "m1", "hello world  \n\n", None, 1),
            None
        );
        let (base, delta) = enc.core_delta("s1", "m1", "hello world", None, 2).unwrap();
        assert_eq!(base, 1);
        // 11 UTF-16 units of "hello world" survive; the trailing whitespace does not.
        assert_eq!(&*delta, r#"{"type":"md","id":"m1","k":11,"a":""}"#);
    }

    #[test]
    fn keep_index_counts_utf16_units_for_the_browser() {
        // `k` is consumed by JS `String.prototype.slice`, which counts UTF-16
        // code units. An emoji is TWO of them, so a byte offset or a scalar
        // count would cut it in half on the client.
        let enc = DeltaEncoder::new();
        assert_eq!(enc.core_delta("s1", "m1", "hi 😀 there", None, 1), None);
        let (_, delta) = enc.core_delta("s1", "m1", "hi 😀 THERE", None, 2).unwrap();
        // "hi " (3) + emoji (2) + " " (1) = 6 units kept.
        assert_eq!(&*delta, r#"{"type":"md","id":"m1","k":6,"a":"THERE"}"#);
    }

    #[test]
    fn turn_end_prunes_the_whole_session() {
        let enc = DeltaEncoder::new();
        assert_eq!(enc.core_delta("s1", "m1", "one", None, 1), None);
        assert_eq!(enc.core_delta("s2", "m9", "two", None, 2), None);
        enc.prune_session("s1");
        // s1 is fully reset...
        assert_eq!(enc.core_delta("s1", "m1", "one again", None, 3), None);
        // ...while s2 keeps its delta state.
        assert!(enc.core_delta("s2", "m9", "two more", None, 4).is_some());
    }

    #[test]
    fn per_session_state_is_bounded() {
        let enc = DeltaEncoder::new();
        // Beyond the cap, every new message evicts the oldest, so a session
        // that never ends cannot grow its map forever.
        for i in 0..(MAX_MESSAGES_PER_SESSION + 8) {
            let id = format!("m{i}");
            assert_eq!(enc.core_delta("s1", &id, "x", None, i as u64), None);
        }
        let inner = enc.inner.lock().unwrap_or_else(|p| p.into_inner());
        assert_eq!(
            inner.sessions["s1"].messages.len(),
            MAX_MESSAGES_PER_SESSION
        );
        assert_eq!(inner.total, MAX_MESSAGES_PER_SESSION);
        // The oldest message was evicted: it no longer deltas.
        drop(inner);
        assert_eq!(enc.core_delta("s1", "m0", "x more", None, 99), None);
    }

    #[test]
    fn global_state_is_bounded() {
        let enc = DeltaEncoder::new();
        // More distinct sessions than the global cap: eviction is wholesale
        // per stalest session, so total tracked entries never exceed the cap.
        let n = MAX_TOTAL_MESSAGES + 512;
        for i in 0..n {
            let sess = format!("s{i}");
            assert_eq!(enc.core_delta(&sess, "m0", "x", None, i as u64), None);
        }
        let inner = enc.inner.lock().unwrap_or_else(|p| p.into_inner());
        assert_eq!(inner.total, MAX_TOTAL_MESSAGES);
        assert!(inner.sessions.len() <= MAX_TOTAL_MESSAGES);
    }

    #[test]
    fn delta_only_applies_to_assistant_updates() {
        assert!(assistant_update_parts(&update("m1", "x")).is_some());
        let user = json!({"type": "message_update", "message": {"role": "user", "id": "m1", "content": "x"}});
        assert!(assistant_update_parts(&user).is_none());
        let no_content =
            json!({"type": "message_update", "message": {"role": "assistant", "id": "m1"}});
        assert!(assistant_update_parts(&no_content).is_none());
        // Non-string content shapes (object/absent) fall back to full frames.
        let obj_content = json!({"type": "message_update", "message": {"role": "assistant", "id": "m1", "content": {"type": "text", "text": "x"}}});
        assert!(assistant_update_parts(&obj_content).is_none());
    }

    #[test]
    fn collapse_keys_follow_event_type() {
        // Full-roster snapshots are supersedable per session.
        assert_eq!(collapse_for("live_agents"), Collapse::Agents);
        // One-shot frames must NEVER collapse (conflation would lose them).
        for t in [
            "message_start",
            "message_end",
            "agent_start",
            "agent_end",
            "turn_end",
            "thinking",
            "tool_use",
            "tool_result",
            "notice",
            "error",
            "entries",
            "bash_result",
            "partial",
            "poll",
            "",
        ] {
            assert_eq!(
                collapse_for(t),
                Collapse::None,
                "type {t:?} must not collapse"
            );
        }
        // message_update conflates per message id; anything without an id (or
        // a non-update) does not.
        assert_eq!(
            update_collapse(&update("m1", "x"), 0),
            Collapse::Update(Arc::from("m1#0"))
        );
        assert_eq!(
            update_collapse(
                &json!({"type": "message_update", "message": {"role": "user", "content": "x"}}),
                0
            ),
            Collapse::None
        );
        assert_eq!(
            update_collapse(&json!({"type": "message_end", "message": {"id": "m1"}}), 0),
            Collapse::None
        );
    }

    #[test]
    fn a_message_boundary_ends_the_update_chain() {
        // Two messages that identify themselves with neither `responseId` nor
        // `id` share the `live` chain. A boundary between them must keep their
        // updates from collapsing into one slot, or the second message's frame
        // would be delivered ahead of the first one's `message_end`.
        let enc = DeltaEncoder::new();
        let live =
            json!({"type": "message_update", "message": {"role": "assistant", "content": "x"}});
        let first = update_collapse(&live, enc.epoch("s1", "message_update"));
        assert_eq!(
            update_collapse(&live, enc.epoch("s1", "message_update")),
            first,
            "inside a message: one slot"
        );
        // A boundary on an unrelated session must NOT bump s1's epoch, or s1's
        // live delta chain and queue conflation would break mid-message.
        enc.epoch("s2", "message_end");
        enc.epoch("s2", "message_start");
        assert_eq!(
            update_collapse(&live, enc.epoch("s1", "message_update")),
            first,
            "another session's boundary leaves s1's chain intact"
        );
        enc.epoch("s1", "message_end");
        enc.epoch("s1", "message_start");
        assert_ne!(
            update_collapse(&live, enc.epoch("s1", "message_update")),
            first,
            "across s1's own boundary: two slots"
        );
    }
}
