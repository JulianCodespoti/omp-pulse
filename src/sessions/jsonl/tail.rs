//! Tail reads: the last snippet, metadata, model, turn outcome and pending `ask`,
//! found by paging backward from the end of a session file.

use super::*;
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// Tail bytes examined by `last_snippet` for the newest chat message.
const SNIPPET_WINDOW: u64 = 64 * 1024;
/// Cap the single record that a pending ask's tail window can cut.
const PENDING_ASK_MAX_RECORD: u64 = 16 * 1024 * 1024;
/// Max snippet text length before the ellipsis is appended.
const SNIPPET_MAX: usize = 160;
/// Newest entry satisfying `accept`, paging backward through `read_backward`
/// instead of a fixed byte window. A fixed 64 KiB tail read goes blind
/// whenever giant single lines (tool dumps, compaction records — tens of KB
/// each, routine in coding sessions) fill the window: real conversations
/// then reported no snippet/model and the phone rendered them as "No message
/// yet". Paging by entries bounds the scan (16 pages of 32 = 512 newest
/// entries) while capturing arbitrarily large lines whole; tool-heavy tails
/// measured 386 deep in the wild.
fn newest_matching(
    path: &Path,
    mut accept: impl FnMut(&serde_json::Map<String, Value>) -> bool,
) -> Option<Value> {
    const PAGE: usize = 32;
    const MAX_PAGES: usize = 16;
    let mut before: Option<u64> = None;
    for _ in 0..MAX_PAGES {
        let page = read_backward(path, before, PAGE);
        if page.entries.is_empty() {
            return None;
        }
        for entry in page.entries.into_iter().rev() {
            if let Some(obj) = entry.as_object()
                && accept(obj)
            {
                return Some(entry);
            }
        }
        before = Some(page.next_before?);
    }
    None
}
/// Newest chat-message snippet for the session-list inbox: scans entries
/// newest→oldest for the first entry with `type:"message"` whose
/// `message.role` is "user" or "assistant", and returns the concatenated
/// `type:"text"` content as a trimmed, whitespace-collapsed string capped at
/// 160 chars (ellipsis appended on truncation). Messages whose extracted text
/// is empty (image-only, tool-only, thinking-only) are skipped in favour of
/// older ones. Missing or unreadable files, and sessions with no matching
/// message in the bounded scan, yield None — never an error or panic.
pub fn last_snippet(path: &Path) -> Option<Snippet> {
    let hit = newest_matching(path, |obj| {
        if obj.get("type").and_then(|t| t.as_str()) != Some("message") {
            return false;
        }
        let Some(msg) = obj.get("message").and_then(|m| m.as_object()) else {
            return false;
        };
        let Some(role) = msg.get("role").and_then(|r| r.as_str()) else {
            return false;
        };
        if role != "user" && role != "assistant" {
            return false;
        }
        let Some(raw) = extract_message_text(msg.get("content")) else {
            return false;
        };
        !collapse_ws(&raw).is_empty()
    })?;
    let msg = hit.get("message")?.as_object()?;
    let role = msg.get("role")?.as_str()?;
    let raw = extract_message_text(msg.get("content"))?;
    Some(Snippet {
        role: role.to_string(),
        text: truncate_snippet(&collapse_ws(&without_block_markers(&raw))),
        gist: (role == "assistant").then(|| gist(&raw)).flatten(),
        at: entry_time_ms(&hit),
    })
}
/// Return identity metadata from one bounded tail read. The scan stops once
/// both the newest visible entry and the latest terminal outcome are known.
/// This is intentionally independent of file length: a rewrite can shrink or
/// replace a transcript without making an old read marker appear current.
pub fn session_metadata(path: &Path) -> SessionMetadata {
    let mut f = match fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return SessionMetadata::default(),
    };
    let size = match f.metadata() {
        Ok(m) => m.len(),
        Err(_) => return SessionMetadata::default(),
    };
    let start = size.saturating_sub(SNIPPET_WINDOW);
    if f.seek(SeekFrom::Start(start)).is_err() {
        return SessionMetadata::default();
    }
    let mut buf = Vec::new();
    if f.read_to_end(&mut buf).is_err() {
        return SessionMetadata::default();
    }
    let segments: Vec<&[u8]> = buf.split(|&b| b == b'\n').collect();
    let lo = if start > 0 { 1 } else { 0 };
    let mut out = SessionMetadata::default();
    let mut has_message = false;
    for line in segments[lo..].iter().rev() {
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if out.revision.is_none() && v.as_object().is_some_and(is_visible_entry) {
            out.revision = Some(stable_revision(line));
            out.latest_entry_id = visible_entry_id(&v);
            out.active_at = entry_time_ms(&v);
        }
        if !has_message
            && let Some(role) = v.as_object().and_then(role)
            && matches!(role, "user" | "assistant" | "toolResult")
        {
            has_message = true;
            out.is_answered = role == "assistant" && !calls_tool(&v);
        }
        if out.last_turn_outcome.is_none() {
            out.last_turn_outcome = turn_outcome(&v);
        }
        if out.revision.is_some() && out.last_turn_outcome.is_some() {
            break;
        }
    }
    out
}

/// Epoch ms of the newest user message within the last `window` entries: the
/// moment the current turn began, as the transcript recorded it. Used when
/// the daemon first learns of a turn mid-flight (it restarted, or the first
/// event it saw was a tool call) so the turn timer counts from the real start
/// instead of from whenever the daemon happened to notice.
pub fn last_user_message_ms(path: &Path, window: usize) -> Option<u64> {
    read_backward(path, None, window)
        .entries
        .iter()
        .rev()
        .find(|v| {
            v.get("type").and_then(Value::as_str) == Some("message")
                && v.pointer("/message/role").and_then(Value::as_str) == Some("user")
        })
        .and_then(entry_time_ms)
        .map(|ms| ms as u64)
}

/// How a turn ended, by its transcript.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnEnd {
    /// It did not.
    Open,
    Aborted,
    /// It finished or failed, or there is nothing to go on with.
    Closed,
}

/// How the transcript leaves the turn that started at `started_ms`: open when
/// its newest conversation message (user, assistant or tool result, within
/// the last `window` entries) is not an assistant message that ended the turn
/// at or after that start. A turn whose closing reply reached the file did
/// finish, even if the daemon died before it saw `agent_end`; one cut off
/// mid-tool, mid-reply or before omp wrote anything did not.
pub fn turn_end(path: &Path, started_ms: u64, window: usize) -> TurnEnd {
    let page = read_backward(path, None, window);
    let newest = page.entries.iter().rev().find(|v| {
        v.get("type").and_then(Value::as_str) == Some("message")
            && matches!(
                v.pointer("/message/role").and_then(Value::as_str),
                Some("user" | "assistant" | "toolResult")
            )
    });
    let Some(newest) = newest else {
        // Nothing readable (missing file, or no message yet): the turn's
        // prompt never landed, so there is nothing to continue.
        return TurnEnd::Closed;
    };
    let outcome = (newest.pointer("/message/role").and_then(Value::as_str) == Some("assistant"))
        .then(|| turn_outcome(newest))
        .flatten();
    // A closing reply from an EARLIER turn does not close this one. One
    // second of slack: the journal's start is the daemon's clock, the entry's
    // is omp's, and both run on this machine.
    let of_this_turn = entry_time_ms(newest).is_none_or(|at| at + 1000.0 >= started_ms as f64);
    match outcome.as_deref().filter(|_| of_this_turn) {
        None => TurnEnd::Open,
        Some("interrupted") => TurnEnd::Aborted,
        Some(_) => TurnEnd::Closed,
    }
}

/// Id and time of the newest visible entry, however much tool output follows it.
/// More than [`session_metadata`] reads can come after it, and the file then
/// looked as if it held no turn at all.
pub(super) fn newest_turn(path: &Path) -> Option<(String, f64)> {
    let tail = session_metadata(path);
    if let (Some(id), Some(at)) = (tail.latest_entry_id, tail.active_at) {
        return Some((id, at));
    }
    let entry = newest_matching(path, is_visible_entry)?;
    Some((visible_entry_id(&entry)?, entry_time_ms(&entry)?))
}

/// Whether the newest turn left something to check besides its reply: it changed
/// a file, handed work to another agent, or names a file somebody opens rather
/// than reads as code.
pub fn newest_turn_made_something(path: &Path) -> bool {
    let mut made = false;
    let stopped = newest_matching(path, |entry| {
        if role(entry) == Some("user") || is_prompt_type(entry.get("customType")) {
            return true;
        }
        made = role(entry) == Some("assistant") && makes_something(entry);
        made
    });
    // Its start is further back than was read. A turn that long has done
    // something, and one line too many on a list beats a missing one.
    made || stopped.is_none()
}

fn makes_something(entry: &serde_json::Map<String, Value>) -> bool {
    const MAKERS: &[&str] = &[
        "write",
        "edit",
        "ast_edit",
        "apply_patch",
        "generate_image",
        "task",
    ];
    const RESULTS: &[&str] = &[
        ".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".xlsx", ".docx", ".pptx",
        ".csv", ".stl", ".mp4", ".webm", ".mp3", ".wav", ".zip",
    ];
    let blocks = entry.get("message").and_then(|m| m.get("content"));
    blocks
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|block| match block["type"].as_str() {
            Some("toolCall") => block["name"].as_str().is_some_and(|name| {
                let name = name.rsplit(['.', ':', '/']).next().unwrap_or(name);
                MAKERS.contains(&name)
            }),
            Some("text") => block["text"].as_str().is_some_and(|text| {
                text.split(|c: char| {
                    c.is_whitespace() || matches!(c, '`' | '(' | ')' | '"' | '<' | '>')
                })
                .map(|word| {
                    word.trim_end_matches(['.', ',', ':', ';', '*'])
                        .to_ascii_lowercase()
                })
                .any(|word| {
                    RESULTS
                        .iter()
                        .any(|end| word.len() > end.len() && word.ends_with(end))
                })
            }),
            _ => false,
        })
}

/// Id of the newest message a person sent.
pub(super) fn newest_request(path: &Path) -> Option<String> {
    let entry = newest_matching(path, |entry| role(entry) == Some("user"))?;
    visible_entry_id(&entry)
}

fn role(entry: &serde_json::Map<String, Value>) -> Option<&str> {
    entry.get("message")?.get("role")?.as_str()
}

fn calls_tool(entry: &Value) -> bool {
    entry
        .pointer("/message/content")
        .and_then(Value::as_array)
        .is_some_and(|parts| parts.iter().any(|part| part["type"] == "toolCall"))
}

fn is_visible_entry(entry: &serde_json::Map<String, Value>) -> bool {
    // Match entries the phone can actually render; bookkeeping events must
    // not make a conversation unread when its visible transcript is unchanged.
    entry.get("type").and_then(Value::as_str) == Some("custom_message")
        && is_prompt_type(entry.get("customType"))
        || matches!(
            role(entry),
            Some("user" | "assistant" | "bashExecution" | "pythonExecution")
        )
}

fn visible_entry_id(v: &Value) -> Option<String> {
    v.get("id")
        .and_then(Value::as_str)
        .or_else(|| {
            v.get("message")
                .and_then(Value::as_object)
                .and_then(|m| m.get("id").or_else(|| m.get("responseId")))
                .and_then(Value::as_str)
        })
        .map(str::to_string)
        .filter(|id| !id.is_empty())
}

fn turn_outcome(v: &Value) -> Option<String> {
    let typ = v.get("type").and_then(Value::as_str);
    let obj = v.as_object()?;
    let raw = obj
        .get("outcome")
        .or_else(|| obj.get("status"))
        .or_else(|| obj.get("stopReason"))
        .and_then(Value::as_str)
        .or_else(|| {
            obj.get("message")
                .and_then(Value::as_object)
                .and_then(|m| m.get("stopReason"))
                .and_then(Value::as_str)
        })?;
    let raw = raw.trim().to_ascii_lowercase();
    if raw.is_empty() {
        return None;
    }
    let failed = raw.contains("error") || raw.contains("fail");
    let interrupted = !failed && (raw.contains("abort") || raw == "cancelled" || raw == "canceled");
    if !failed
        && !interrupted
        && !matches!(
            raw.as_str(),
            "stop" | "length" | "end_turn" | "completed" | "done" | "success" | "max_tokens"
        )
    {
        // A tool-use message ending is not a terminal turn outcome.
        return None;
    }
    if typ == Some("turn_end") || typ == Some("agent_end") || typ == Some("message") {
        Some(if failed {
            "failed".to_string()
        } else if interrupted {
            "interrupted".to_string()
        } else {
            "completed".to_string()
        })
    } else {
        None
    }
}
pub(super) fn stable_revision(bytes: &[u8]) -> u64 {
    // FNV-1a is deterministic, tiny, and sufficient as an identity
    // fingerprint; the full JSON line is included so same-id rewrites count.
    let mut hash = 0xcbf29ce484222325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}
/// Most recent model for a session file: newest `type:"model_change"`
/// (`model` string) or `type:"message"` with `message.model` (assistant
/// messages). The file's last write wins, so the first hit newest-first is
/// the current model. Empty model strings are skipped; unreadable files
/// yield None.
pub fn last_model(path: &Path) -> Option<String> {
    let hit = newest_matching(path, |obj| {
        let typ = obj.get("type").and_then(|t| t.as_str());
        if typ == Some("model_change") {
            return obj
                .get("model")
                .and_then(|m| m.as_str())
                .is_some_and(|m| !m.trim().is_empty());
        }
        if typ == Some("message") {
            return obj
                .get("message")
                .and_then(|m| m.as_object())
                .and_then(|m| m.get("model"))
                .and_then(|m| m.as_str())
                .is_some_and(|m| !m.trim().is_empty());
        }
        false
    })?;
    let obj = hit.as_object()?;
    let raw = if obj.get("type").and_then(|t| t.as_str()) == Some("model_change") {
        obj.get("model")?.as_str()?
    } else {
        obj.get("message")?.as_object()?.get("model")?.as_str()?
    };
    Some(raw.trim().to_string())
}
/// An unanswered `ask` tool call. `question`/`options`/`recommended` are the
/// FIRST question (what a notification names); `questions` is all of them,
/// in order. omp asks them one after another in a single call, and the file
/// records nothing until the last is answered, so the phone must know every
/// question up front: showing only the first made a second tap silently
/// answer question 2 with an option meant for question 1.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingAsk {
    pub call_id: String,
    pub question: String,
    pub options: Vec<String>,
    /// Index into `options` the agent marked as its recommendation.
    pub recommended: Option<usize>,
    pub questions: Vec<AskQuestion>,
    /// HTML metadata can name a waiting form, but isn't proof of a live dialog.
    pub form: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AskQuestion {
    pub question: String,
    pub options: Vec<String>,
    pub recommended: Option<usize>,
    pub multi: bool,
}

/// Sniff the newest `ask` within the last 64 KiB of a session. A later
/// `toolResult` with the same call id means it was answered. Only the record
/// intersecting the far edge of the window may be completed: a large form can
/// outgrow the window, but asking on an earlier turn does not make it pending.
pub fn pending_ask(path: &Path) -> Option<PendingAsk> {
    let mut f = fs::File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    let start = size.saturating_sub(SNIPPET_WINDOW);
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::with_capacity((size - start) as usize);
    f.by_ref().take(size - start).read_to_end(&mut buf).ok()?;
    let (complete, head) = if start == 0 {
        (buf.as_slice(), None)
    } else {
        let cut = buf.iter().position(|&b| b == b'\n').unwrap_or(buf.len());
        (buf.get(cut + 1..).unwrap_or_default(), Some(&buf[..cut]))
    };
    let mut answered = HashSet::new();
    for line in complete.rsplit(|&b| b == b'\n') {
        if let Some(found) = scan_ask_line(line, &mut answered) {
            return found;
        }
    }
    let head = head?;
    let line = read_cut_record(&mut f, start, head)?;
    scan_ask_line(line.window(), &mut answered).flatten()
}

fn read_cut_record(f: &mut fs::File, mut at: u64, tail: &[u8]) -> Option<WinBuf> {
    let mut record = WinBuf::new();
    record.prepend(tail);
    let mut chunk = vec![0; at.min(SNIPPET_WINDOW) as usize];
    while at > 0 {
        // One extra byte may be the separator of an exactly maximal record.
        let remaining = PENDING_ASK_MAX_RECORD + 1 - record.window().len() as u64;
        let n = at.min(remaining).min(chunk.len() as u64);
        at -= n;
        let bytes = &mut chunk[..n as usize];
        f.seek(SeekFrom::Start(at)).ok()?;
        f.read_exact(bytes).ok()?;
        if let Some(newline) = bytes.iter().rposition(|&b| b == b'\n') {
            record.prepend(&bytes[newline + 1..]);
            return Some(record);
        }
        record.prepend(bytes);
        if record.window().len() as u64 > PENDING_ASK_MAX_RECORD {
            return None;
        }
    }
    Some(record)
}

/// A result cancels the matching call; the newest ask, even an answered or
/// unreadable one, decides whether there is anything pending.
fn scan_ask_line(line: &[u8], answered: &mut HashSet<String>) -> Option<Option<PendingAsk>> {
    let v = serde_json::from_slice::<Value>(line).ok()?;
    let obj = v.as_object()?;
    match obj.get("type").and_then(Value::as_str) {
        Some("toolCall") => ask_from_call(obj, answered),
        Some("message") => {
            let msg = obj.get("message").and_then(Value::as_object)?;
            match msg.get("role").and_then(Value::as_str) {
                Some("toolResult") => {
                    if let Some(id) = msg.get("toolCallId").and_then(Value::as_str) {
                        answered.insert(id.to_owned());
                    }
                    None
                }
                Some("assistant") => msg
                    .get("content")?
                    .as_array()?
                    .iter()
                    .rev()
                    .filter_map(Value::as_object)
                    .filter(|call| call.get("type").and_then(Value::as_str) == Some("toolCall"))
                    .find_map(|call| ask_from_call(call, answered)),
                _ => None,
            }
        }
        _ => None,
    }
}

pub(super) const MAX_QUESTION: usize = 500;
pub(super) const FORM_FALLBACK_QUESTION: &str = "A form needs your answers";
const MAX_OPTION: usize = 200;
const MAX_OPTIONS: usize = 6;

pub(super) fn ask_html(arguments: &Value) -> Option<&str> {
    arguments
        .as_str()
        .or_else(|| arguments.get("html").and_then(Value::as_str))
}

/// One question as the phone shows it: trimmed, bounded, the recommendation
/// kept only while it still points at a listed option. `None` for a question
/// with no text. Shared by the `questions` array and the `html` form.
fn ask_question<'a>(
    question: &str,
    options: impl IntoIterator<Item = &'a str>,
    recommended: Option<usize>,
    multi: bool,
) -> Option<AskQuestion> {
    let question = question.trim();
    if question.is_empty() {
        return None;
    }
    let options: Vec<String> = options
        .into_iter()
        .map(|option| option.trim())
        .filter(|option| !option.is_empty())
        .take(MAX_OPTIONS)
        .map(|option| truncate_chars(option, MAX_OPTION))
        .collect();
    let recommended = recommended.filter(|&index| index < options.len());
    Some(AskQuestion {
        question: truncate_chars(question, MAX_QUESTION),
        options,
        recommended,
        multi,
    })
}

/// `None` when `call` is not an `ask` (keep scanning); `Some(result)` when it
/// is the newest ask, which decides: answered or unreadable yields `Some(None)`.
fn ask_from_call(
    call: &serde_json::Map<String, Value>,
    answered: &HashSet<String>,
) -> Option<Option<PendingAsk>> {
    if call.get("name").and_then(|n| n.as_str()) != Some("ask") {
        return None;
    }
    let id = call.get("id").and_then(|i| i.as_str()).unwrap_or("");
    if answered.contains(id) {
        return Some(None);
    }
    let arguments = call.get("arguments");
    let html = arguments.and_then(ask_html);
    let questions: Vec<AskQuestion> = if let Some(html) = html {
        let form = super::ask_form::parse(html);
        let mut fields = form
            .questions
            .iter()
            .filter_map(|field| {
                ask_question(
                    &field.question,
                    field.options.iter().map(String::as_str),
                    field.recommended,
                    field.multi,
                )
            })
            .collect::<Vec<_>>();
        if fields.is_empty() {
            fields.push(AskQuestion {
                question: truncate_chars(
                    form.fallback_question
                        .as_deref()
                        .unwrap_or(FORM_FALLBACK_QUESTION),
                    MAX_QUESTION,
                ),
                options: Vec::new(),
                recommended: None,
                multi: false,
            });
        }
        fields
    } else {
        arguments
            .and_then(|a| a.get("questions"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|q| {
                let options = q
                    .get("options")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|o| o.get("label").and_then(Value::as_str));
                ask_question(
                    q.get("question").and_then(Value::as_str)?,
                    options,
                    q.get("recommended")
                        .and_then(Value::as_u64)
                        .map(|i| i as usize),
                    q.get("multi").and_then(Value::as_bool).unwrap_or(false),
                )
            })
            .collect()
    };
    let Some(first) = questions.first().cloned() else {
        return Some(None);
    };
    Some(Some(PendingAsk {
        call_id: id.to_string(),
        question: first.question,
        options: first.options,
        recommended: first.recommended,
        questions,
        form: html.is_some(),
    }))
}

/// Truncate to `max` chars (not bytes — notification bodies and sheet rows
/// must never split a boundary).
fn truncate_chars(s: &str, max: usize) -> String {
    s.char_indices()
        .nth(max)
        .map_or(s, |(at, _)| &s[..at])
        .to_owned()
}

/// Concatenate text from a message `content` value: for each block take its
/// `text` field when the block has `type:"text"`, or take the whole string
/// when content is a plain string. None when no textual content is present
/// (missing/null/object content, or an array with no text blocks).
pub fn extract_message_text(content: Option<&Value>) -> Option<String> {
    let mut out = String::new();
    match content {
        Some(Value::Array(blocks)) => {
            for b in blocks {
                let Some(o) = b.as_object() else { continue };
                if o.get("type").and_then(|t| t.as_str()) != Some("text") {
                    continue;
                }
                if let Some(t) = o.get("text").and_then(|t| t.as_str()) {
                    out.push_str(t);
                    out.push(' ');
                }
            }
        }
        Some(Value::String(s)) => out.push_str(s),
        _ => return None,
    }
    if out.is_empty() { None } else { Some(out) }
}

/// Cap the snippet at SNIPPET_MAX chars, appending "…" when truncated.
fn truncate_snippet(s: &str) -> String {
    if s.chars().count() <= SNIPPET_MAX {
        s.to_string()
    } else {
        let mut cut: String = s.chars().take(SNIPPET_MAX).collect();
        cut.push('…');
        cut
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::jsonl::tests::scratch;

    #[test]
    fn a_turn_made_something_when_it_changed_a_file_or_names_a_result() {
        let user = r#"{"type":"message","message":{"role":"user","content":"go"}}"#;
        let says = |text: &str| {
            let content = serde_json::json!([{"type": "text", "text": text}]);
            serde_json::json!({"type": "message", "message": {"role": "assistant", "content": content}}).to_string()
        };
        let calls = |name: &str| {
            let content =
                serde_json::json!([{"type": "toolCall", "id": "1", "name": name, "arguments": {}}]);
            serde_json::json!({"type": "message", "message": {"role": "assistant", "content": content}}).to_string()
        };
        let made = |entries: &[String]| {
            let lines = std::iter::once(user.to_string()).chain(entries.iter().cloned());
            let text: String = lines.map(|line| line + "\n").collect();
            newest_turn_made_something(&scratch("turn-made", &text))
        };
        assert!(!made(&[
            calls("bash"),
            calls("read"),
            says("Yes, `main` is pushed.")
        ]));
        assert!(made(&[calls("edit"), says("Done.")]));
        assert!(made(&[
            calls("bash"),
            says("The chart is in `out/Chart.PNG`.")
        ]));
        assert!(
            !made(&[says("Pictures end in .png.")]),
            "an ending is no file"
        );
        // Only the newest turn counts.
        assert!(!made(&[
            calls("write"),
            says("Done."),
            user.to_string(),
            says("You are welcome.")
        ]));
    }

    #[test]
    fn pending_ask_finds_unanswered_ask() {
        let content = concat!(
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"hi\"}]}}\n",
            "{\"type\":\"toolCall\",\"id\":\"call_1\",\"name\":\"ask\",\"arguments\":{\"i\":\"x\",\"questions\":[{\"id\":\"q\",\"question\":\"Mock or live?\",\"options\":[{\"label\":\"Mock\"},{\"label\":\"Live\"}]}]}}\n",
        );
        let p = scratch("ask-pending", content);
        let ask = pending_ask(&p).expect("pending ask");
        assert!(!ask.form);
        assert_eq!(ask.question, "Mock or live?");
        assert_eq!(ask.options, vec!["Mock", "Live"]);
    }

    #[test]
    fn pending_ask_empty_when_answered() {
        let content = concat!(
            "{\"type\":\"toolCall\",\"id\":\"call_1\",\"name\":\"ask\",\"arguments\":{\"questions\":[{\"id\":\"q\",\"question\":\"Mock or live?\"}]}}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"toolResult\",\"toolCallId\":\"call_1\",\"toolName\":\"ask\",\"content\":[]}}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"proceeding\"}]}}\n",
        );
        let p = scratch("ask-answered", content);
        assert!(pending_ask(&p).is_none());
    }

    #[test]
    fn pending_ask_ignores_older_answered_and_non_ask_calls() {
        let content = concat!(
            "{\"type\":\"toolCall\",\"id\":\"old\",\"name\":\"ask\",\"arguments\":{\"questions\":[{\"id\":\"q\",\"question\":\"Old?\"}]}}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"toolResult\",\"toolCallId\":\"old\",\"toolName\":\"ask\",\"content\":[]}}\n",
            "{\"type\":\"toolCall\",\"id\":\"t1\",\"name\":\"read\",\"arguments\":{\"path\":\"x\"}}\n",
            "{\"type\":\"toolCall\",\"id\":\"new\",\"name\":\"ask\",\"arguments\":{\"questions\":[{\"id\":\"q2\",\"question\":\"Now?\",\"options\":[]}]}}\n",
        );
        let p = scratch("ask-newest", content);
        let ask = pending_ask(&p).expect("newest ask pending");
        assert_eq!(ask.question, "Now?");
        assert!(ask.options.is_empty());
    }

    #[test]
    fn pending_ask_empty_without_asks() {
        let p = scratch("ask-none", "{\"type\":\"message\"}\n");
        assert!(pending_ask(&p).is_none());
        assert!(pending_ask(std::path::Path::new("/nonexistent-omp-pulse-ask.jsonl")).is_none());
    }

    #[test]
    fn pending_ask_finds_ask_nested_in_assistant_message() {
        // The shape omp actually writes: the call is a content block of an
        // assistant message, and nothing answers it yet.
        let content = concat!(
            "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"thinking\",\"thinking\":\"\"},",
            "{\"type\":\"toolCall\",\"id\":\"toolu_1\",\"name\":\"ask\",\"arguments\":{\"questions\":[",
            "{\"id\":\"route\",\"question\":\"Where should it go?\",\"options\":[{\"label\":\"~/.local/bin\"},{\"label\":\"Wait\"}],\"recommended\":0},",
            "{\"id\":\"restart\",\"question\":\"Restart now?\"}]}}]}}\n",
            "{\"type\":\"custom\",\"customType\":\"tool_execution_start\"}\n",
        );
        let p = scratch("ask-nested", content);
        let ask = pending_ask(&p).expect("nested ask pending");
        assert_eq!(ask.question, "Where should it go?");
        assert_eq!(ask.options, vec!["~/.local/bin", "Wait"]);
        assert_eq!(ask.recommended, Some(0));
        assert_eq!(ask.call_id, "toolu_1");
        let texts: Vec<_> = ask.questions.iter().map(|q| q.question.as_str()).collect();
        assert_eq!(
            texts,
            ["Where should it go?", "Restart now?"],
            "every question, in order"
        );

        let answered = format!(
            "{content}{}",
            "{\"type\":\"message\",\"message\":{\"role\":\"toolResult\",\"toolCallId\":\"toolu_1\",\"toolName\":\"ask\",\"content\":[]}}\n"
        );
        let p = scratch("ask-nested-answered", &answered);
        assert!(pending_ask(&p).is_none());
    }

    #[test]
    fn an_html_ask_is_pending_with_its_questions_and_answered_by_its_result() {
        let call = concat!(
            "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":[",
            "{\"type\":\"toolCall\",\"id\":\"call_h\",\"name\":\"ask\",\"arguments\":{\"i\":\"Asking\",",
            "\"html\":\"<form><fieldset><legend>Pick a letter?</legend>",
            "<label><input type=\\\"radio\\\" name=\\\"l\\\" value=\\\"A\\\"> A</label>",
            "<label><input type=\\\"radio\\\" name=\\\"l\\\" value=\\\"B\\\" checked> B</label>",
            "</fieldset><label>Why <input type=\\\"text\\\" name=\\\"why\\\"></label></form>\"}}]}}\n",
        );
        let p = scratch("ask-html", call);
        let ask = pending_ask(&p).expect("html ask pending");
        assert!(ask.form);
        assert_eq!(ask.call_id, "call_h");
        assert_eq!(ask.question, "Pick a letter?");
        assert_eq!(ask.options, vec!["A", "B"]);
        assert_eq!(ask.recommended, Some(1));
        let texts: Vec<_> = ask.questions.iter().map(|q| q.question.as_str()).collect();
        assert_eq!(texts, ["Pick a letter?", "Why"]);

        let answered = format!(
            "{call}{}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"toolResult\",\"toolCallId\":\"call_h\",\"toolName\":\"ask\",\"content\":[]}}"
        );
        let p = scratch("ask-html-answered", &answered);
        assert!(pending_ask(&p).is_none());
    }

    #[test]
    fn a_cut_form_is_completed_but_not_a_buried_whole_record() {
        let form = |id: &str, html: &str| {
            serde_json::json!({"type":"message","message":{"role":"assistant","content":[
                {"type":"toolCall","name":"ask","id":id,"arguments":html}
            ]}})
        };
        let html = format!(
            "<form><p>Setup</p><label>Name <input name=n></label><!--{}--></form>",
            "x".repeat(200 * 1024)
        );
        let large = form("large", &html);
        let p = scratch("ask-cut-form", &format!("{large}\n"));
        let ask = pending_ask(&p).expect("pending raw HTML form");
        assert_eq!(ask.call_id, "large");
        assert_eq!(ask.question, "Name");
        assert!(ask.form);

        let result = serde_json::json!({"type":"message","message":{"role":"toolResult","toolCallId":"large"}});
        let p = scratch("ask-cut-answered", &format!("{large}\n{result}\n"));
        assert!(pending_ask(&p).is_none());

        let small = form("old", "<form><label>Earlier <input name=x></label></form>");
        let suffix = r#"{"type":"custom"}"#;
        let p = scratch(
            "ask-cut-at-newline",
            &format!(
                "{small}\n{suffix:width$}",
                width = SNIPPET_WINDOW as usize - 1
            ),
        );
        assert_eq!(pending_ask(&p).unwrap().call_id, "old");

        let filler = serde_json::json!({"type":"custom","data":"y".repeat(1024)});
        let p = scratch(
            "ask-buried",
            &format!("{small}\n{}", format!("{filler}\n").repeat(80)),
        );
        assert!(pending_ask(&p).is_none());
    }

    #[test]
    fn an_unnamed_form_uses_a_readable_caption_for_metadata_only() {
        for (name, html, question) in [
            (
                "legend",
                "<p>Intro</p><fieldset><legend> Which <b>DB</b>? </legend><input></fieldset>",
                "Which DB?",
            ),
            (
                "paragraph",
                "<p>Intro</p><pre>code</pre><p>Ready?</p><input><p>Later</p>",
                "Ready?",
            ),
            ("escaped", "<p>&lt;b&gt;x&lt;/b&gt;</p>", "<b>x</b>"),
            ("empty", "<form><input></form>", FORM_FALLBACK_QUESTION),
        ] {
            let call =
                serde_json::json!({"type":"toolCall","name":"ask","id":"f","arguments":html});
            let p = scratch(name, &format!("{call}\n"));
            let ask = pending_ask(&p).unwrap();
            assert!(ask.form);
            assert_eq!(ask.question, question);
            assert!(ask.options.is_empty());
            fs::remove_file(p).unwrap();
        }
    }

    #[test]
    fn exit_bookkeeping_does_not_make_an_old_session_active() {
        // Regression: omp appends `session_exit` to every session a SIGTERMed
        // process held; ranking by mtime then put three-week-old chats at the
        // top of the phone list. Activity must come from the last message.
        let p = scratch(
            "active-at",
            concat!(
                "{\"type\":\"message\",\"timestamp\":\"2026-09-02T23:21:49.337Z\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}\n",
                "{\"type\":\"custom\",\"customType\":\"session_exit\",\"timestamp\":\"2026-09-23T13:43:35.111Z\",\"data\":{\"reason\":\"sigterm\"}}\n",
            ),
        );
        assert_eq!(session_metadata(&p).active_at, Some(1_788_391_309_337.0));
        assert_eq!(
            last_snippet(&p).and_then(|s| s.at),
            Some(1_788_391_309_337.0)
        );
        let _ = fs::remove_file(&p);
    }

    #[test]
    fn last_snippet_finds_plain_user_text() {
        let p = scratch(
            "snippet-basic",
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"hello there\"}]}}\n",
        );
        let snippet = last_snippet(&p).expect("snippet");
        assert_eq!(snippet.role, "user");
        assert!(snippet.text.contains("hello there"), "{}", snippet.text);
    }

    #[test]
    fn last_snippet_finds_message_buried_by_giant_lines() {
        // Regression: the old fixed 64 KiB tail read went blind when giant
        // tool-dump lines filled the window, and the phone rendered real
        // conversations as "No message yet".
        let dump = "x".repeat(100_000);
        let content = format!(
            "{{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":[{{\"type\":\"text\",\"text\":\"buried hello\"}}]}}}}\n\
             {{\"type\":\"message\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"text\",\"text\":\"{dump}\"}}]}}}}\n\
             {{\"type\":\"message\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"text\",\"text\":\"{dump}\"}}]}}}}\n\
             {{\"type\":\"custom\",\"customType\":\"noise\"}}\n"
        );
        let p = scratch("snippet-buried", &content);
        let snippet = last_snippet(&p).expect("buried snippet");
        assert_eq!(snippet.role, "user");
        assert!(snippet.text.contains("buried hello"), "{}", snippet.text);
    }

    #[test]
    fn last_model_finds_change_buried_by_giant_lines() {
        let dump = "y".repeat(100_000);
        let content = format!(
            "{{\"type\":\"model_change\",\"model\":\"opencode-go/muse-spark\"}}\n\
             {{\"type\":\"message\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"text\",\"text\":\"{dump}\"}}]}}}}\n\
             {{\"type\":\"message\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"text\",\"text\":\"{dump}\"}}]}}}}\n"
        );
        let p = scratch("model-buried", &content);
        assert_eq!(last_model(&p).as_deref(), Some("opencode-go/muse-spark"));
    }

    #[test]
    fn turn_outcome_splits_abort_from_error() {
        let aborted = serde_json::json!({"type": "message", "message": {"stopReason": "aborted"}});
        assert_eq!(turn_outcome(&aborted).as_deref(), Some("interrupted"));
        let failed = serde_json::json!({"type": "message", "message": {"stopReason": "error: provider exploded"}});
        assert_eq!(turn_outcome(&failed).as_deref(), Some("failed"));
        let stopped = serde_json::json!({"type": "message", "message": {"stopReason": "stop"}});
        assert_eq!(turn_outcome(&stopped).as_deref(), Some("completed"));
    }

    #[test]
    fn last_snippet_finds_text_buried_by_tool_storm() {
        // Companion to the giant-line test: hundreds of small tool entries
        // (a busy agent turn) must not push the preview out of reach either.
        let mut content = String::from(
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"storm hello\"}]}}\n",
        );
        for i in 0..300 {
            content.push_str(&format!(
                "{{\"type\":\"message\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"text\",\"text\":\"dump {i}\"}}]}}}}\n"
            ));
        }
        let p = scratch("snippet-storm", &content);
        let snippet = last_snippet(&p).expect("storm snippet");
        assert_eq!(snippet.role, "user");
        assert!(snippet.text.contains("storm hello"), "{}", snippet.text);
    }

    #[test]
    fn turn_end_reads_the_transcript_tail() {
        // 2026-10-14T10:00:00Z: when the journaled turn started.
        let started = 1_791_972_000_000u64;
        let msg = |at: &str, role: &str, stop: &str| {
            format!(
                "{{\"type\":\"message\",\"timestamp\":\"2026-10-14T{at}Z\",\"message\":{{\"role\":\"{role}\",\"stopReason\":\"{stop}\",\"content\":[]}}}}\n"
            )
        };
        let case = |tag: &str, body: String| {
            let p = scratch(
                tag,
                &format!("{{\"type\":\"session\",\"id\":\"s\"}}\n{body}"),
            );
            let end = turn_end(&p, started, 64);
            let _ = std::fs::remove_file(&p);
            end
        };
        // Cut off before any reply, mid-tool, and while a tool ran.
        let asked = msg("10:00:00.100", "user", "");
        let calls = msg("10:00:03.000", "assistant", "toolUse");
        let result = msg("10:00:04.000", "toolResult", "");
        assert_eq!(case("user", asked.clone()), TurnEnd::Open);
        assert_eq!(case("tool-call", asked.clone() + &calls), TurnEnd::Open);
        assert_eq!(case("tool-result", calls + &result), TurnEnd::Open);
        // Its closing reply reached the file, or it was stopped.
        let stop = asked + &msg("10:00:09.000", "assistant", "stop");
        assert_eq!(case("stop", stop), TurnEnd::Closed);
        let aborted = msg("10:00:09.000", "assistant", "aborted");
        assert_eq!(case("aborted", aborted), TurnEnd::Aborted);
        // The end of an EARLIER turn is not that of this one.
        let exit = "{\"type\":\"session_exit\",\"id\":\"x\"}\n";
        for stop in ["stop", "aborted"] {
            let earlier = msg("09:58:00.000", "assistant", stop) + exit;
            assert_eq!(case("earlier", earlier), TurnEnd::Open, "{stop}");
        }
        // No prompt reached the file: nothing to continue.
        assert_eq!(case("nothing", String::new()), TurnEnd::Closed);
        let missing = Path::new("/nonexistent/s.jsonl");
        assert_eq!(turn_end(missing, started, 64), TurnEnd::Closed);
    }
}
