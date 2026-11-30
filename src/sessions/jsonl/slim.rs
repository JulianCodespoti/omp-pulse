//! What the phone is never sent: fields omp records or reports for itself.
//!
//! Measured on a 25-step tool run (docs/internals/performance.md): a bash
//! result carries `details.trace`, omp's own execution trace with nanosecond
//! timings for every command, about 3 KB per call, and the same result reaches
//! the phone as `tool_execution_end`, as the toolResult `message_start` and as
//! its `message_end`. `get_state` answers with the whole system prompt
//! (27 KB), the tool-schema dump (22 KB) and the model's provider
//! compatibility table (4 KB) beside the dozen fields the phone reads, and
//! the phone asks for it three times when a chat opens.
//!
//! The phone reads none of these (`web/src` has no reference to `trace`,
//! `systemPrompt`, `dumpTools` or `compat`), so the wire copy drops them. Only
//! the wire copy: the session file, the daemon's own caches and everything
//! that reads an event before it is encoded see what omp wrote.

use serde_json::Value;

/// Drops `details.trace` from `owner`, the object that carries a tool's
/// `details` (a toolResult message, a tool's `result` or `partialResult`).
fn drop_trace(owner: &mut Value) {
    if let Some(details) = owner.get_mut("details").and_then(Value::as_object_mut) {
        details.remove("trace");
    }
}

/// A session-file entry as the phone reads it.
pub fn slim_entry(entry: &mut Value) {
    if let Some(message) = entry.get_mut("message") {
        drop_trace(message);
    }
}

/// A live event as the phone reads it. Returns whether anything was removed,
/// so a caller can keep the original when there was nothing to drop.
pub fn slim_event(event: &mut Value) -> bool {
    let mut touched = false;
    for key in ["message", "result", "partialResult"] {
        if let Some(owner) = event.get_mut(key)
            && owner
                .get("details")
                .and_then(|details| details.get("trace"))
                .is_some()
        {
            drop_trace(owner);
            touched = true;
        }
    }
    touched
}

/// A `get_state` answer as the phone reads it. Accepts the bare state and the
/// `{ok, data}` envelope the desktop bridge returns.
pub fn slim_state(reply: &mut Value) {
    let state = if reply.get("data").is_some_and(Value::is_object) {
        reply.get_mut("data")
    } else {
        Some(reply)
    };
    let Some(fields) = state.and_then(Value::as_object_mut) else {
        return;
    };
    fields.remove("systemPrompt");
    fields.remove("dumpTools");
    if let Some(model) = fields.get_mut("model").and_then(Value::as_object_mut) {
        model.remove("compat");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_tool_results_trace_is_dropped_and_its_output_is_kept() {
        let mut entry = json!({"type": "message", "message": {
            "role": "toolResult",
            "content": [{"type": "text", "text": "abc  -\n"}],
            "details": {"timeoutSeconds": 300, "trace": {"history": [1, 2, 3]}}}});
        slim_entry(&mut entry);
        assert_eq!(entry["message"]["content"][0]["text"], "abc  -\n");
        assert_eq!(entry["message"]["details"]["timeoutSeconds"], 300);
        assert!(entry["message"]["details"].get("trace").is_none());
    }

    #[test]
    fn details_the_phone_reads_survive() {
        // Edits, search hits, todos and agents arrive through `details`.
        let mut entry = json!({"message": {"details": {"diff": "+x", "trace": {}}}});
        slim_entry(&mut entry);
        assert_eq!(entry["message"]["details"]["diff"], "+x");
    }

    #[test]
    fn an_event_reports_whether_it_had_a_trace() {
        let mut end = json!({"type": "tool_execution_end",
            "result": {"content": [], "details": {"trace": {"a": 1}}}});
        assert!(slim_event(&mut end));
        assert!(end["result"]["details"].get("trace").is_none());
        let mut plain = json!({"type": "tool_execution_end", "result": {"details": {}}});
        assert!(!slim_event(&mut plain));
        let mut other = json!({"type": "turn_start"});
        assert!(!slim_event(&mut other));
    }

    #[test]
    fn state_loses_the_dumps_but_not_what_the_phone_reads() {
        let mut state = json!({
            "sessionFile": "/s.jsonl", "contextUsage": {"percent": 3}, "queuedMessages": [],
            "systemPrompt": ["x"], "dumpTools": [{"name": "bash"}],
            "model": {"id": "m", "provider": "p", "contextWindow": 1000, "compat": {"big": true}}});
        slim_state(&mut state);
        assert!(state.get("systemPrompt").is_none() && state.get("dumpTools").is_none());
        assert!(state["model"].get("compat").is_none());
        assert_eq!(state["model"]["contextWindow"], 1000);
        assert_eq!(state["contextUsage"]["percent"], 3);
        assert_eq!(state["sessionFile"], "/s.jsonl");
    }

    #[test]
    fn the_bridges_envelope_is_trimmed_inside() {
        let mut reply =
            json!({"ok": true, "data": {"systemPrompt": ["x"], "model": {"compat": {}}}});
        slim_state(&mut reply);
        assert_eq!(reply["ok"], true);
        assert!(reply["data"].get("systemPrompt").is_none());
        assert!(reply["data"]["model"].get("compat").is_none());
    }
}
