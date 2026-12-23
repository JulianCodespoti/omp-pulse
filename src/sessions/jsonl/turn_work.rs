//! What one turn did: its tool calls and how they ended, without what they
//! printed, read or wrote.
//!
//! A chat opens on the last page of its file, and an agent's turn is often ten
//! pages long. The phone says under a finished reply which checks the turn ran,
//! and from its last page alone it would have said "No checks ran" of a turn
//! that ran them all an hour earlier.

use super::{iso_utc_ms, read_backward};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

const PAGE: usize = 200;
/// Lines read back from the end of the file, at most. The longest turns on
/// record take about half of it; past it the turn is reported as cut.
const MAX_LINES: usize = 6_000;
/// A command is shown, so it is kept far longer than any other argument.
const COMMAND_BYTES: usize = 4_096;
const ARGUMENT_BYTES: usize = 512;
/// What is kept of an output: how a command was cut short is only said at its
/// end. A page already cut the output of one that succeeded to its first 2 KiB.
const OUTPUT_TAIL_BYTES: usize = 240;

pub struct TurnWork {
    /// The user's message and what followed it up to the reply, oldest first,
    /// then the endings of commands it left running in the background.
    pub entries: Vec<Value>,
    /// False when the user's message lies further back than is read.
    pub whole: bool,
}

/// The turn that ends with the entry `reply`, or None when the file has no
/// such entry within reach. Turns that a tree move left behind are not in it.
pub fn read_turn_work(path: &Path, reply: &str) -> Option<TurnWork> {
    let mut before = None;
    let mut read = 0;
    let mut late = Vec::new();
    let mut entries = Vec::new();
    let mut whole = false;
    // The entry the walk is looking for; None takes the next line whatever it is.
    let mut next = Some(reply.to_owned());
    let mut found = false;
    'file: while read < MAX_LINES {
        let page = read_backward(path, before, PAGE);
        read += page.entries.len();
        for entry in page.entries.into_iter().rev() {
            let id = entry.get("id").and_then(Value::as_str);
            if !found && is_custom(&entry, "job_result") {
                late.push(entry);
                continue;
            }
            if next.as_deref().is_some_and(|next| id != Some(next)) {
                continue;
            }
            found = true;
            let first = match entry.get("parentId") {
                Some(Value::String(parent)) => {
                    next = Some(parent.clone());
                    false
                }
                Some(_) => true,
                // Older files have no parents: every line follows the one before it.
                None => {
                    next = None;
                    false
                }
            };
            whole = first || starts_turn(&entry);
            entries.extend(brief(&entry));
            if whole {
                break 'file;
            }
        }
        before = page.next_before;
        if before.is_none() {
            // The file begins with this turn, unless its line was never reached.
            whole = found && next.is_none();
            break;
        }
    }
    if !found {
        return None;
    }
    entries.reverse();
    let calls: HashSet<String> = entries
        .iter()
        .flat_map(calls_of)
        .map(str::to_owned)
        .collect();
    entries.extend(
        late.iter()
            .rev()
            .filter(|entry| call_id(entry).is_some_and(|id| calls.contains(id)))
            .filter_map(brief),
    );
    Some(TurnWork { entries, whole })
}

/// When a call ran, on this computer's clock (epoch ms), and the words it left
/// in the chat: its command and the end of its output, if that was short.
pub struct CallRun {
    pub started_ms: i64,
    pub ended_ms: i64,
    pub words: String,
}

/// The finished runs of `calls` within a turn's entries. A call whose start or
/// end the file does not hold, or that still runs, is left out.
pub fn call_runs(entries: &[Value], calls: &[&str]) -> Vec<CallRun> {
    let mut started: HashMap<&str, i64> = HashMap::new();
    let mut ended: HashMap<&str, (i64, String)> = HashMap::new();
    let mut commands: HashMap<&str, String> = HashMap::new();
    for entry in entries {
        for call in content(entry).filter(|part| part_type(part) == Some("toolCall")) {
            if let (Some(id), Some(arguments)) = (
                call.get("id").and_then(Value::as_str),
                call.get("arguments"),
            ) {
                commands.insert(id, arguments.to_string());
            }
        }
        let Some(id) = call_id(entry).filter(|id| calls.contains(id)) else {
            continue;
        };
        if is_custom(entry, "tool_execution_start") {
            if let Some(at) = ms(entry.pointer("/data/startedAt")) {
                started.insert(id, at);
            }
            continue;
        }
        let result = entry.pointer("/data/result").or(entry.get("message"));
        if let (Some(result), Some(at)) = (result, entry_ms(entry)) {
            // "Now in the background" is not its end.
            if result
                .pointer("/details/async/state")
                .and_then(Value::as_str)
                == Some("running")
            {
                continue;
            }
            ended.insert(id, (at, text(result)));
        }
    }
    calls
        .iter()
        .filter_map(|id| {
            let (ended_ms, output) = ended.remove(id)?;
            Some(CallRun {
                started_ms: *started.get(id)?,
                ended_ms,
                words: format!("{} {output}", commands.remove(id).unwrap_or_default()),
            })
        })
        .collect()
}

/// When omp wrote an entry down (epoch ms).
pub fn entry_ms(entry: &Value) -> Option<i64> {
    ms(entry.get("timestamp"))
}

fn ms(at: Option<&Value>) -> Option<i64> {
    match at? {
        Value::String(text) => iso_utc_ms(text).map(|ms| ms as i64),
        value => value.as_i64(),
    }
}

fn is_custom(entry: &Value, kind: &str) -> bool {
    entry.get("type").and_then(Value::as_str) == Some("custom")
        && entry.get("customType").and_then(Value::as_str) == Some(kind)
}

/// As the phone groups them: a request made in a voice call is the user's too.
fn starts_turn(entry: &Value) -> bool {
    entry.pointer("/message/role").and_then(Value::as_str) == Some("user")
        || (entry.get("type").and_then(Value::as_str) == Some("custom_message")
            && entry.get("customType").and_then(Value::as_str) == Some("live-delegation"))
}

fn part_type(part: &Value) -> Option<&str> {
    part.get("type").and_then(Value::as_str)
}

fn content(entry: &Value) -> impl Iterator<Item = &Value> {
    entry
        .pointer("/message/content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn calls_of(entry: &Value) -> impl Iterator<Item = &str> {
    content(entry)
        .filter(|part| part_type(part) == Some("toolCall"))
        .filter_map(|part| part.get("id").and_then(Value::as_str))
}

/// The call that an entry starts, ends or ends late.
fn call_id(entry: &Value) -> Option<&str> {
    entry
        .pointer("/message/toolCallId")
        .or(entry.pointer("/data/toolCallId"))
        .and_then(Value::as_str)
}

fn text(result: &Value) -> String {
    match result.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect(),
        _ => String::new(),
    }
}

fn clip(text: &str, most: usize) -> &str {
    let mut end = most.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn tail(text: &str, most: usize) -> &str {
    let mut from = text.len().saturating_sub(most);
    while !text.is_char_boundary(from) {
        from += 1;
    }
    &text[from..]
}

fn pick(from: Option<&Value>, keys: &[&str]) -> Map<String, Value> {
    keys.iter()
        .filter_map(|key| Some(((*key).to_owned(), from?.get(key)?.clone())))
        .collect()
}

/// A result without its output, which `/api/tool-output` has.
fn brief_result(result: &Value) -> Map<String, Value> {
    let mut details = pick(
        result.get("details"),
        &[
            "exitCode",
            "timedOut",
            "cancelled",
            "async",
            "commands",
            "path",
            "resolvedPath",
        ],
    );
    if let Some(files) = result
        .pointer("/details/perFileResults")
        .and_then(Value::as_array)
    {
        let files: Vec<Value> = files
            .iter()
            .map(|file| Value::Object(pick(Some(file), &["path", "isError", "errorText"])))
            .collect();
        details.insert("perFileResults".into(), Value::Array(files));
    }
    let output = text(result);
    let mut brief = pick(Some(result), &["role", "toolCallId", "toolName", "isError"]);
    brief.insert(
        "content".into(),
        json!([{ "type": "text", "text": tail(&output, OUTPUT_TAIL_BYTES) }]),
    );
    if output.len() > OUTPUT_TAIL_BYTES || result.get("outputTruncated").is_some() {
        brief.insert("outputTruncated".into(), Value::Bool(true));
    }
    brief.insert("details".into(), Value::Object(details));
    brief
}

/// What an entry adds to the account of its turn, or None.
fn brief(entry: &Value) -> Option<Value> {
    let mut kept = pick(
        Some(entry),
        &["type", "customType", "id", "parentId", "timestamp"],
    );
    if is_custom(entry, "tool_execution_start") {
        let data = pick(entry.get("data"), &["toolCallId", "startedAt"]);
        kept.insert("data".into(), Value::Object(data));
        return Some(Value::Object(kept));
    }
    if is_custom(entry, "job_result") {
        let mut data = pick(entry.get("data"), &["toolCallId", "toolName"]);
        let result = entry.pointer("/data/result")?;
        data.insert("result".into(), Value::Object(brief_result(result)));
        kept.insert("data".into(), Value::Object(data));
        return Some(Value::Object(kept));
    }
    if starts_turn(entry) {
        if let Some(message) = entry.get("message") {
            let mut message = pick(Some(message), &["role", "timestamp"]);
            message.insert("content".into(), json!([]));
            kept.insert("message".into(), Value::Object(message));
        }
        return Some(Value::Object(kept));
    }
    let message = entry.get("message")?;
    match message.get("role").and_then(Value::as_str) {
        Some("toolResult") => {
            kept.insert("message".into(), Value::Object(brief_result(message)));
        }
        Some("assistant") => {
            let calls: Vec<Value> = content(entry)
                .filter(|part| part_type(part) == Some("toolCall"))
                .map(|call| {
                    let mut kept = pick(Some(call), &["type", "id", "name", "intent"]);
                    let arguments = call.get("arguments").and_then(Value::as_object);
                    let arguments: Map<String, Value> = arguments
                        .into_iter()
                        .flatten()
                        .filter_map(|(key, value)| {
                            let shown = matches!(key.as_str(), "command" | "code");
                            let most = if shown { COMMAND_BYTES } else { ARGUMENT_BYTES };
                            let value = match value {
                                Value::String(text) => Value::from(clip(text, most)),
                                Value::Array(_) | Value::Object(_) => return None,
                                value => value.clone(),
                            };
                            Some((key.clone(), value))
                        })
                        .collect();
                    kept.insert("arguments".into(), Value::Object(arguments));
                    Value::Object(kept)
                })
                .collect();
            if calls.is_empty() {
                return None;
            }
            let mut message = pick(Some(message), &["role", "timestamp"]);
            message.insert("content".into(), Value::Array(calls));
            kept.insert("message".into(), Value::Object(message));
        }
        _ => return None,
    }
    Some(Value::Object(kept))
}
