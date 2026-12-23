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
//! `systemPrompt`, `dumpTools` or `compat`), so the wire copy drops them, all
//! but how each command of a trace ended ([`kept_from_trace`]). Only the wire
//! copy: the session file, the daemon's own caches and everything
//! that reads an event before it is encoded see what omp wrote.

use serde_json::{Map, Value, json};

/// Keys under `details` that omp records for its own TUI/diagnostics and that
/// `web/src` never reads. Stripped from wire copies only (never from disk).
pub const UNREAD_DETAILS_KEYS: &[&str] =
    &["trace", "displayContent", "cells", "newText", "oldText"];

/// Max UTF-8 bytes of a settled non-error `toolResult`'s text content shipped
/// eagerly in `/api/history`. Outputs longer than this carry a preview plus
/// `outputTruncated: true` + `outputBytes` and are hydrated on demand when the
/// user taps a chip to open `ToolSheet` (`GET /api/tool-output`).
pub const TOOL_RESULT_PREVIEW_BYTES: usize = 2048;

/// Most commands of one call whose endings are sent.
const MAX_TRACED_COMMANDS: usize = 64;
/// Enough of a command to tell it from its neighbours: one can carry a whole
/// file as a heredoc.
const TRACED_COMMAND_BYTES: usize = 400;

/// What a result's execution trace says and the rest of the result does not,
/// as fields of its `details`.
///
/// - `exitCode`: omp's bash writes one only on a failure. The status of a clean
///   run is only in the trace, and the phone read "Exit status unknown".
/// - `commands`: how each command of a script ended, as `[text, status]`, with
///   a null status for one that `&&` or `||` passed over. The call itself ends
///   like its last command: `cargo test | tail` passes whatever the tests did,
///   and the phone could not say whether they had.
pub fn kept_from_trace(details: &Map<String, Value>) -> Vec<(&'static str, Value)> {
    let Some(trace) = details.get("trace") else {
        return Vec::new();
    };
    // A command that went on in the background has none yet.
    let Some(status) = trace.get("status").and_then(Value::as_i64) else {
        return Vec::new();
    };
    let mut kept = Vec::new();
    if !details.contains_key("exitCode") {
        kept.push(("exitCode", Value::from(status)));
    }
    let commands = traced_commands(trace);
    if commands.len() > 1 || commands.iter().any(|(_, ended)| *ended != Some(status)) {
        kept.push(("commands", json!(commands)));
    }
    kept
}

/// The programs a traced script names itself, in its order. What a script it
/// calls runs in turn is that script's own business.
fn traced_commands(trace: &Value) -> Vec<(&str, Option<i64>)> {
    let script = trace
        .get("script")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut commands = Vec::new();
    for unit in trace
        .get("units")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(at) = unit.get("at").and_then(Value::as_u64) else {
            continue;
        };
        if unit.get("callout").is_some() || unit.get("runner").is_some() {
            continue;
        }
        for node in unit
            .get("nodes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if commands.len() == MAX_TRACED_COMMANDS {
                return commands;
            }
            let number = |key: &str| node.get(key).and_then(Value::as_i64);
            // `cd`, `echo` and the like run inside the shell and prove nothing.
            if node.get("k").and_then(Value::as_str) != Some("simple")
                || node.get("res").and_then(Value::as_str) == Some("intrinsic")
            {
                continue;
            }
            let ended = match (number("st"), node.get("state").and_then(Value::as_str)) {
                // In a loop, one bad round is a failure whatever the last one did.
                (Some(0), _) if number("fails").is_some_and(|fails| fails > 0) => Some(1),
                (Some(status), _) => Some(status),
                (None, Some("skipped")) => None,
                // Cut off while it ran.
                _ => continue,
            };
            let edge = |key: &str| {
                node.get(key)
                    .and_then(Value::as_u64)
                    .and_then(|edge| usize::try_from(at + edge).ok())
            };
            let (Some(from), Some(to)) = (edge("lo"), edge("hi")) else {
                continue;
            };
            let Some(text) = script.get(from..to) else {
                continue;
            };
            commands.push((
                &text[..snap_char_boundary(text, TRACED_COMMAND_BYTES)],
                ended,
            ));
        }
    }
    commands
}

fn snap_char_boundary(s: &str, max_bytes: usize) -> usize {
    let mut end = max_bytes.min(s.len());
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    end
}

/// Truncate large settled `toolResult` text outputs on the wire copy while
/// keeping errors, structured `details` (diffs/edits/progress), images, and
/// ask/task/todo results intact.
fn truncate_tool_result_content(message: &mut Value) {
    let Some(obj) = message.as_object_mut() else {
        return;
    };
    if obj.get("role").and_then(Value::as_str) != Some("toolResult") {
        return;
    }
    if obj.get("isError").and_then(Value::as_bool) == Some(true) {
        return;
    }
    if matches!(
        obj.get("toolName").and_then(Value::as_str),
        Some("ask" | "task" | "todo" | "todo_write")
    ) {
        return;
    }
    let Some(content) = obj.get_mut("content") else {
        return;
    };
    let mut total_bytes = 0usize;
    match content {
        Value::String(s) => {
            total_bytes = s.len();
            if total_bytes <= TOOL_RESULT_PREVIEW_BYTES {
                return;
            }
            let cut = snap_char_boundary(s, TOOL_RESULT_PREVIEW_BYTES);
            s.truncate(cut);
        }
        Value::Array(items) => {
            for item in items.iter() {
                if item.get("type").and_then(Value::as_str) == Some("text")
                    && let Some(text) = item.get("text").and_then(Value::as_str)
                {
                    total_bytes += text.len();
                }
            }
            if total_bytes <= TOOL_RESULT_PREVIEW_BYTES {
                return;
            }
            let mut remaining = TOOL_RESULT_PREVIEW_BYTES;
            let mut trimmed = Vec::with_capacity(items.len());
            for mut item in std::mem::take(items) {
                if item.get("type").and_then(Value::as_str) == Some("text") {
                    if remaining == 0 {
                        continue;
                    }
                    if let Some(Value::String(text)) = item.get_mut("text") {
                        if text.len() > remaining {
                            let cut = snap_char_boundary(text, remaining);
                            text.truncate(cut);
                            remaining = 0;
                        } else {
                            remaining -= text.len();
                        }
                    }
                }
                trimmed.push(item);
            }
            *items = trimmed;
        }
        _ => return,
    }
    obj.insert("outputTruncated".to_string(), Value::Bool(true));
    obj.insert("outputBytes".to_string(), Value::from(total_bytes));
}

/// Drops unread omp-only `details.*` fields from `owner` (a toolResult message,
/// a tool's `result`, or `partialResult`). Returns whether anything was dropped.
fn drop_unread_details(owner: &mut Value) -> bool {
    let Some(details) = owner.get_mut("details").and_then(Value::as_object_mut) else {
        return false;
    };
    let mut touched = false;
    for (key, value) in kept_from_trace(details) {
        details.insert(key.to_string(), value);
        touched = true;
    }
    for key in UNREAD_DETAILS_KEYS {
        if details.remove(*key).is_some() {
            touched = true;
        }
    }
    touched
}

/// Strips high-entropy `thinkingSignature` blobs from assistant content blocks.
/// The phone only tests `!thinking && Boolean(thinkingSignature)` to mark a
/// provider-redacted thinking block (`web/src/domain/messages.ts`), so a block
/// with visible `thinking` text needs no signature and a redacted block needs
/// only a 1-byte marker `"1"`.
pub fn slim_thinking_signatures(message: &mut Value) -> bool {
    let Some(content) = message.get_mut("content").and_then(Value::as_array_mut) else {
        return false;
    };
    let mut touched = false;
    for block in content {
        let Some(obj) = block.as_object_mut() else {
            continue;
        };
        if obj.get("type").and_then(Value::as_str) != Some("thinking") {
            continue;
        }
        let has_sig = obj
            .get("thinkingSignature")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty());
        if !has_sig {
            continue;
        }
        let has_text = obj
            .get("thinking")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty());
        if has_text {
            obj.remove("thinkingSignature");
            touched = true;
        } else if obj.get("thinkingSignature").and_then(Value::as_str) != Some("1") {
            obj.insert(
                "thinkingSignature".to_string(),
                Value::String("1".to_string()),
            );
            touched = true;
        }
    }
    touched
}

/// A session-file entry as the phone reads it.
pub fn slim_entry(entry: &mut Value) {
    let kind = entry.get("type").and_then(Value::as_str);
    if kind == Some("model_usage") {
        // An offered next reply is UI, not transcript text. Never forward the
        // prediction prompt or unrelated side requests. The client checks
        // the active leaf and the last assistant ID against its branch.
        // Earlier omp versions journalled successful replies without `offered`.
        let prediction = (entry.get("purpose").and_then(Value::as_str)
            == Some("composer-prediction")
            && entry.get("stopReason").and_then(Value::as_str) == Some("stop")
            && entry
                .get("activeLeafId")
                .is_none_or(|id| id.as_str().is_some_and(|id| !id.is_empty()))
            && entry
                .pointer("/completion/offered")
                .is_none_or(|offered| offered == true))
        .then(|| {
            entry
                .pointer("/completion/reply")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty() && text.len() <= 4000)
                .map(str::to_owned)
        })
        .flatten();
        if let Some(obj) = entry.as_object_mut() {
            obj.retain(|k, _| matches!(k.as_str(), "type" | "id" | "parentId" | "activeLeafId"));
            if let Some(text) = prediction {
                obj.insert("composerPrediction".into(), Value::String(text));
            }
        }
        return;
    }
    if kind == Some("custom")
        && entry.get("customType").and_then(Value::as_str) == Some("tool_execution_start")
    {
        if let Some(obj) = entry.as_object_mut() {
            obj.remove("runtime");
            if let Some(args) = obj
                .get_mut("data")
                .and_then(Value::as_object_mut)
                .and_then(|d| d.get_mut("args"))
                .and_then(Value::as_object_mut)
            {
                // Keep small identifying args (path, command, i) for live-tail fallback,
                // drop large duplicated payloads (e.g. full file contents on `write`).
                args.retain(|_, v| !matches!(v, Value::String(s) if s.len() > 512));
            }
        }
        return;
    }
    if kind == Some("custom")
        && entry.get("customType").and_then(Value::as_str) == Some("job_result")
    {
        slim_job_result(entry);
        return;
    }
    if let Some(message) = entry.get_mut("message") {
        if let Some(obj) = message.as_object_mut() {
            obj.remove("providerPayload");
        }
        drop_unread_details(message);
        slim_thinking_signatures(message);
        truncate_tool_result_content(message);
    }
}

/// omp's record of how a command ended that it had put in the background: a
/// second result for the call, slimmed like the first.
fn slim_job_result(entry: &mut Value) {
    let Some(data) = entry.get_mut("data").and_then(Value::as_object_mut) else {
        return;
    };
    let name = data.get("toolName").cloned().unwrap_or_default();
    let Some(result) = data.get_mut("result") else {
        return;
    };
    drop_unread_details(result);
    if let Some(fields) = result.as_object_mut() {
        fields.insert("role".into(), Value::from("toolResult"));
        fields.insert("toolName".into(), name);
    }
    truncate_tool_result_content(result);
}

/// A live event as the phone reads it. Returns whether anything was removed,
/// so a caller can keep the original when there was nothing to drop.
pub fn slim_event(event: &mut Value) -> bool {
    let mut touched = false;
    for key in ["message", "result", "partialResult"] {
        if let Some(owner) = event.get_mut(key) {
            if drop_unread_details(owner) {
                touched = true;
            }
            if key == "message" && slim_thinking_signatures(owner) {
                touched = true;
            }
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
    fn composer_prediction_exports_only_a_bounded_successful_offer() {
        let offer = json!({"type":"model_usage","id":"id","parentId":"reply",
            "purpose":"composer-prediction","stopReason":"stop","provider":"local",
            "completion":{"reply":"Show me the diff","prompt":"not for the phone","offered":true}});
        for key in ["offered", "legacy"] {
            let mut item = offer.clone();
            if key == "legacy" {
                item["completion"]
                    .as_object_mut()
                    .unwrap()
                    .remove("offered");
            }
            slim_entry(&mut item);
            assert_eq!(
                item,
                json!({"type":"model_usage","id":"id","parentId":"reply","composerPrediction":"Show me the diff"})
            );
        }
        for (pointer, value) in [
            ("/purpose", json!("precise-prediction")),
            ("/stopReason", json!("aborted")),
            ("/completion/offered", json!(false)),
            ("/completion/offered", json!("true")),
            ("/completion/reply", json!("x".repeat(4001))),
            ("/completion/reply", json!({"data":"bogus"})),
        ] {
            let mut item = offer.clone();
            *item.pointer_mut(pointer).unwrap() = value;
            slim_entry(&mut item);
            assert_eq!(
                item,
                json!({"type":"model_usage","id":"id","parentId":"reply"})
            );
        }
        for marker in [json!(null), json!(false), json!("")] {
            let mut item = offer.clone();
            item["activeLeafId"] = marker.clone();
            slim_entry(&mut item);
            assert_eq!(
                item,
                json!({"type":"model_usage","id":"id","parentId":"reply","activeLeafId":marker})
            );
        }
    }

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
        assert!(
            entry["message"]["details"].get("exitCode").is_none(),
            "a trace without a status adds none"
        );
    }

    /// omp's trace of `cargo test 2>&1 | tail -3 && npm run lint; echo ok`, as it records one.
    fn piped_trace(status: Value) -> Value {
        json!({"v": 1, "status": status,
        "script": "cargo test 2>&1 | tail -3 && npm run lint; echo ok",
        "units": [
            {"at": 0, "line": 1, "nodes": [
                {"k": "and_or", "lo": 0, "hi": 41, "state": "fail"},
                {"k": "simple", "lo": 0, "hi": 15, "state": "fail", "st": 101, "runs": 1, "fails": 1, "res": "external"},
                {"k": "word", "lo": 0, "hi": 5, "state": "skipped"},
                {"k": "simple", "lo": 18, "hi": 25, "state": "ok", "st": 0, "runs": 1, "res": "native"},
                {"k": "simple", "lo": 29, "hi": 41, "state": "skipped"},
            ]},
            {"at": 43, "line": 1, "nodes": [{"k": "simple", "lo": 0, "hi": 7, "state": "ok", "st": 0, "res": "intrinsic"}]},
            {"callout": true, "nodes": [{"k": "simple", "lo": 0, "hi": 4, "state": "ok", "st": 0}]},
        ]})
    }

    #[test]
    fn how_each_command_of_a_script_ended_outlives_its_trace() {
        let ended = json!([
            ["cargo test 2>&1", 101],
            ["tail -3", 0],
            ["npm run lint", null]
        ]);
        let mut entry = json!({"type": "message", "message": {"role": "toolResult", "toolName": "bash",
            "content": [], "details": {"trace": piped_trace(json!(0))}}});
        slim_entry(&mut entry);
        assert_eq!(
            entry["message"]["details"],
            json!({"exitCode": 0, "commands": ended})
        );

        // The second result, for a command that had gone on in the background.
        let mut late = json!({"type": "custom", "customType": "job_result", "data": {"toolCallId": "c", "toolName": "bash",
            "result": {"content": [{"type": "text", "text": "x".repeat(5000)}], "details": {"trace": piped_trace(json!(0))}}}});
        slim_entry(&mut late);
        let result = &late["data"]["result"];
        assert_eq!(result["details"]["commands"], ended);
        assert_eq!(result["outputBytes"], 5000);

        // Still running: nothing has ended, and one command alone ends as the call does.
        let mut running = json!({"message": {"details": {"trace": piped_trace(Value::Null)}}});
        slim_entry(&mut running);
        assert_eq!(running["message"]["details"], json!({}));
        let mut alone = json!({"message": {"details": {"trace": {"status": 0, "script": "npm test",
            "units": [{"at": 0, "nodes": [{"k": "simple", "lo": 0, "hi": 8, "state": "ok", "st": 0}]}]}}}});
        slim_entry(&mut alone);
        assert_eq!(alone["message"]["details"], json!({"exitCode": 0}));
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

    #[test]
    fn thinking_signatures_are_dropped_for_visible_thoughts_and_compacted_for_redacted() {
        let mut entry = json!({
            "type": "message",
            "message": {
                "role": "assistant",
                "providerPayload": {"huge": true},
                "content": [
                    {"type": "thinking", "thinking": "visible", "thinkingSignature": "AAAA_LONG_CRYPTO_BLOB"},
                    {"type": "thinking", "thinking": "", "thinkingSignature": "BBBB_LONG_CRYPTO_BLOB"}
                ]
            }
        });
        slim_entry(&mut entry);
        assert!(entry["message"].get("providerPayload").is_none());
        assert!(
            entry["message"]["content"][0]
                .get("thinkingSignature")
                .is_none()
        );
        assert_eq!(entry["message"]["content"][1]["thinkingSignature"], "1");
    }

    #[test]
    fn unread_details_model_usage_and_tool_start_bloat_are_trimmed() {
        let mut tr = json!({
            "type": "message",
            "message": {
                "role": "toolResult",
                "details": {"diff": "+x", "trace": {}, "displayContent": "big", "cells": [1], "newText": "a", "oldText": "b"}
            }
        });
        slim_entry(&mut tr);
        assert_eq!(tr["message"]["details"]["diff"], "+x");
        for k in UNREAD_DETAILS_KEYS {
            assert!(
                tr["message"]["details"].get(*k).is_none(),
                "expected {k} dropped"
            );
        }

        let mut mu = json!({
            "type": "model_usage", "id": "m1", "parentId": "p1", "activeLeafId": "p1",
            "provider": "anthropic", "usage": {"input": 1000}, "runtime": {"pid": 1}
        });
        slim_entry(&mut mu);
        assert_eq!(
            mu,
            json!({"type": "model_usage", "id": "m1", "parentId": "p1", "activeLeafId": "p1"})
        );

        let big = "x".repeat(600);
        let mut start = json!({
            "type": "custom", "customType": "tool_execution_start", "runtime": {"pid": 1},
            "data": {"toolCallId": "c1", "startedAt": "2026-11-30T00:00:00Z", "args": {"path": "a.ts", "content": big}}
        });
        slim_entry(&mut start);
        assert!(start.get("runtime").is_none());
        assert_eq!(start["data"]["args"]["path"], "a.ts");
        assert!(start["data"]["args"].get("content").is_none());
    }

    #[test]
    fn large_settled_tool_outputs_keep_preview_and_mark_truncation_while_errors_stay_full() {
        let body = "a".repeat(TOOL_RESULT_PREVIEW_BYTES + 500);
        let mut ok_entry = json!({
            "type": "message",
            "message": {
                "role": "toolResult",
                "toolName": "bash",
                "toolCallId": "c1",
                "content": [{"type": "text", "text": body}]
            }
        });
        slim_entry(&mut ok_entry);
        assert_eq!(ok_entry["message"]["outputTruncated"], true);
        assert_eq!(
            ok_entry["message"]["outputBytes"],
            TOOL_RESULT_PREVIEW_BYTES + 500
        );
        assert_eq!(
            ok_entry["message"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .len(),
            TOOL_RESULT_PREVIEW_BYTES
        );

        let mut err_entry = json!({
            "type": "message",
            "message": {
                "role": "toolResult",
                "toolName": "bash",
                "toolCallId": "c2",
                "isError": true,
                "content": [{"type": "text", "text": body}]
            }
        });
        slim_entry(&mut err_entry);
        assert!(err_entry["message"].get("outputTruncated").is_none());
        assert_eq!(
            err_entry["message"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .len(),
            TOOL_RESULT_PREVIEW_BYTES + 500
        );
    }

    #[test]
    fn a_clean_run_keeps_its_status_from_the_trace() {
        let mut entry = json!({"message": {"role": "toolResult",
            "details": {"trace": {"status": 0, "history": [1]}}}});
        slim_entry(&mut entry);
        assert_eq!(entry["message"]["details"]["exitCode"], 0);
        assert!(entry["message"]["details"].get("trace").is_none());
        let mut failed = json!({"message": {"role": "toolResult",
            "details": {"exitCode": 2, "trace": {"status": 1}}}});
        slim_entry(&mut failed);
        assert_eq!(
            failed["message"]["details"]["exitCode"], 2,
            "a recorded exit code wins"
        );
    }
}
