//! Rebuilding the streaming assistant message from the owner's deltas.
//!
//! omp's `message_update` carries the WHOLE accumulating message, twice (as
//! `message` and as `assistantMessageEvent.partial`), on every token. Measured
//! on a 400-word reply (~1.1 MiB across 33 updates) that was ~50x the reply
//! over loopback, parsed afresh by the daemon for each token. The owner
//! therefore sends one snapshot per message and then only what changed
//! (`message_delta`); this module keeps the current assistant message per link
//! and applies the patches, so the event published to the router is
//! byte-for-byte the one omp emitted.
//!
//! A delta is only ever applied to the exact message state it was computed
//! against, which `linkSeq` proves: a snapshot opens the chain at its own
//! `linkSeq` and every delta must carry the next number. Anything else
//! (a gap, a delta with no snapshot behind it, a patch that does not fit, a
//! message grown past the frame bound) discards the state and asks the owner
//! for a fresh snapshot, so a lost or misapplied delta costs one frame and
//! never a corrupted message on the phone.

use serde_json::{Map, Value, json};

/// The most message state one link may hold: the socket's own frame bound.
/// A snapshot can never be larger, so only a runaway chain of deltas reaches
/// it, and the answer to that is a fresh snapshot.
pub(super) const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

/// Patches nest as deep as the message does; this only stops a hostile owner
/// from recursing the daemon off its stack.
const MAX_PATCH_DEPTH: usize = 32;

/// What the daemon asks of the owner (daemon-to-owner frames of the link).
pub(super) fn watch_frame(watching: bool) -> String {
    json!({"type": "watch", "watching": watching}).to_string()
}

pub(super) const RESYNC_FRAME: &str = r#"{"type":"resync"}"#;

/// The assistant message a link is streaming, as of the last frame applied.
#[derive(Debug, Clone)]
pub(super) struct Base {
    seq: u64,
    message: Value,
    /// Snapshot size plus everything appended since: an upper bound on the
    /// message, enough to keep a misbehaving owner from growing it forever.
    weight: usize,
}

impl Base {
    pub(super) fn new(seq: u64, message: Value) -> Self {
        let weight = weight(&message);
        Self {
            seq,
            message,
            weight,
        }
    }
}

/// Why a delta could not be applied.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Refused {
    /// No snapshot opened the chain, or a frame between was lost.
    Gap,
    /// The patch names something the daemon does not know or that is not there.
    Patch,
    /// The message outgrew [`MAX_MESSAGE_BYTES`].
    TooLarge,
}

/// Apply the delta frame `frame` to `base` and return the `message_update`
/// event it stands for.
///
/// On `Err` the base is unusable and the caller must drop it.
pub(super) fn rebuild(base: &mut Option<Base>, mut frame: Value) -> Result<Value, Refused> {
    let seq = frame
        .get("linkSeq")
        .and_then(Value::as_u64)
        .ok_or(Refused::Gap)?;
    let current = base.as_mut().ok_or(Refused::Gap)?;
    if current.seq.checked_add(1) != Some(seq) {
        return Err(Refused::Gap);
    }
    let patch = frame.get("patch").ok_or(Refused::Patch)?;
    current.weight = current
        .weight
        .saturating_add(apply(&mut current.message, patch, 0)?);
    if current.weight > MAX_MESSAGE_BYTES {
        return Err(Refused::TooLarge);
    }
    current.seq = seq;

    let partial_is_message = frame.get("partial").and_then(Value::as_bool) == Some(true);
    let Some(Value::Object(mut event)) = frame.get_mut("event").map(Value::take) else {
        return Err(Refused::Patch);
    };
    if partial_is_message {
        // omp hands the same object to `message` and to `partial`; the owner
        // sends it once.
        match event.get_mut("assistantMessageEvent") {
            Some(Value::Object(inner)) => {
                inner.insert("partial".to_string(), current.message.clone());
            }
            _ => return Err(Refused::Patch),
        }
    }
    event.insert("message".to_string(), current.message.clone());
    Ok(Value::Object(event))
}

/// The bytes a value occupies, to the precision a bound needs.
fn weight(value: &Value) -> usize {
    match value {
        Value::String(text) => text.len(),
        Value::Array(items) => items.iter().map(weight).sum::<usize>() + items.len(),
        Value::Object(fields) => fields.iter().map(|(k, v)| k.len() + weight(v)).sum(),
        _ => 8,
    }
}

/// Apply one patch node to `target`; returns the bytes it added.
///
/// Nodes: `{"=": v}` replaces; `{"+": s}` appends to a string; an object
/// edit is `{"o": {key: node}, "x": [key]}` (change keys, delete keys); an
/// array edit is `{"a": {index: node}, "n": length}` (change or push at
/// `index`, then truncate to `length`). Anything else is refused.
fn apply(target: &mut Value, node: &Value, depth: usize) -> Result<usize, Refused> {
    let Value::Object(node) = node else {
        return Err(Refused::Patch);
    };
    if depth > MAX_PATCH_DEPTH {
        return Err(Refused::Patch);
    }
    if let Some(value) = node.get("=") {
        if node.len() != 1 {
            return Err(Refused::Patch);
        }
        *target = value.clone();
        return Ok(weight(value));
    }
    if let Some(tail) = node.get("+") {
        if node.len() != 1 {
            return Err(Refused::Patch);
        }
        let (Value::String(text), Value::String(tail)) = (target, tail) else {
            return Err(Refused::Patch);
        };
        text.push_str(tail);
        return Ok(tail.len());
    }
    if node.contains_key("o") || node.contains_key("x") {
        if node.keys().any(|key| key != "o" && key != "x") {
            return Err(Refused::Patch);
        }
        let Value::Object(fields) = target else {
            return Err(Refused::Patch);
        };
        return edit_object(fields, node, depth);
    }
    if node.contains_key("a") || node.contains_key("n") {
        if node.keys().any(|key| key != "a" && key != "n") {
            return Err(Refused::Patch);
        }
        let Value::Array(items) = target else {
            return Err(Refused::Patch);
        };
        return edit_array(items, node, depth);
    }
    Err(Refused::Patch)
}

fn edit_object(
    fields: &mut Map<String, Value>,
    node: &Map<String, Value>,
    depth: usize,
) -> Result<usize, Refused> {
    let mut added = 0usize;
    if let Some(changes) = node.get("o") {
        let Value::Object(changes) = changes else {
            return Err(Refused::Patch);
        };
        for (key, change) in changes {
            added = added.saturating_add(match fields.get_mut(key) {
                Some(existing) => apply(existing, change, depth + 1)?,
                None => {
                    let Some(value) = change
                        .get("=")
                        .filter(|_| change.as_object().is_some_and(|c| c.len() == 1))
                    else {
                        return Err(Refused::Patch);
                    };
                    fields.insert(key.clone(), value.clone());
                    key.len() + weight(value)
                }
            });
        }
    }
    if let Some(removed) = node.get("x") {
        let Value::Array(removed) = removed else {
            return Err(Refused::Patch);
        };
        for key in removed {
            let Value::String(key) = key else {
                return Err(Refused::Patch);
            };
            fields.remove(key);
        }
    }
    Ok(added)
}

fn edit_array(
    items: &mut Vec<Value>,
    node: &Map<String, Value>,
    depth: usize,
) -> Result<usize, Refused> {
    let mut added = 0usize;
    if let Some(changes) = node.get("a") {
        let Value::Object(changes) = changes else {
            return Err(Refused::Patch);
        };
        // Indices are object keys, so they arrive in text order ("10" before
        // "9"); a push must come after the element before it exists.
        let mut indexed = changes
            .iter()
            .map(|(index, change)| {
                index
                    .parse::<usize>()
                    .map(|index| (index, change))
                    .map_err(|_| Refused::Patch)
            })
            .collect::<Result<Vec<_>, _>>()?;
        indexed.sort_unstable_by_key(|(index, _)| *index);
        for (index, change) in indexed {
            added = added.saturating_add(if let Some(existing) = items.get_mut(index) {
                apply(existing, change, depth + 1)?
            } else if index == items.len() {
                let Some(value) = change
                    .get("=")
                    .filter(|_| change.as_object().is_some_and(|c| c.len() == 1))
                else {
                    return Err(Refused::Patch);
                };
                items.push(value.clone());
                weight(value) + 1
            } else {
                return Err(Refused::Patch);
            });
        }
    }
    if let Some(length) = node.get("n") {
        let length = length
            .as_u64()
            .and_then(|length| usize::try_from(length).ok())
            .filter(|length| *length <= items.len())
            .ok_or(Refused::Patch)?;
        items.truncate(length);
    }
    Ok(added)
}

/// The `message_update` that stands for a `message_mark`: the owner is not
/// streaming tokens (nobody watches), but the listing still labels a turn
/// "writing" or "thinking" from the update's event type.
pub(super) fn mark_event(frame: &Value) -> Option<Value> {
    let kind = frame
        .get("assistantMessageEvent")
        .and_then(|event| event.get("type"))
        .and_then(Value::as_str)?;
    Some(json!({
        "type": "message_update",
        "message": {"role": "assistant", "content": []},
        "assistantMessageEvent": {"type": kind},
    }))
}
