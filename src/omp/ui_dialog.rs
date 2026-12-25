//! Store blocking omp dialogs and validate phone answers before either an
//! RPC child or a desktop link sees them.
//!
//! WHY: omp resolves a dialog only from the field its method reads
//! (rpc-mode.ts `RpcExtensionUIContext`): `confirm` reads `confirmed`,
//! `select`/`input`/`editor` read `value`, `ask` reads `answers`, and
//! `form` reads `data`. The phone used to reply
//! `{value: text}` to everything, so every confirm and every tool approval came
//! back as a denial (a select must even match an option label exactly). This
//! module is the single place that knows each method's reply, and it checks a
//! phone answer against the request that is still pending before anything
//! reaches omp: it throws on a malformed `ask` or `form` answer, which would
//! fail the agent's tool call instead of answering it.
//!
//! Two answer paths share it:
//! - structured (`reply_frame`): the chat's dialog sheet sends exactly what the
//!   method needs, keyed by the request id;
//! - plain text (`text_reply`): the answer sheet and quick-reply chips type one
//!   answer per question, as they do for a laptop pane. A structured `ask`
//!   takes every answer in ONE reply, so per-question text answers are held
//!   here until the last one arrives.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{Map, Value, json};

use super::form_dialog;
use crate::sessions::jsonl::ask_form::Form;

/// Methods that block the agent until the phone answers. Every other method
/// (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`,
/// `open_url`) is fire-and-forget, and `cancel` closes an earlier request.
pub const BLOCKING_METHODS: [&str; 6] = [
    "select",
    "confirm",
    "input",
    "editor",
    "ask",
    form_dialog::METHOD,
];

/// True for a request the agent is blocked on until a reply arrives.
pub fn is_blocking(method: Option<&str>) -> bool {
    method.is_some_and(|m| BLOCKING_METHODS.contains(&m))
}

/// Reservations remain replayable until real closure, but cannot consume the
/// next typed answer. Never remove them merely to route another question.
pub fn text_answer_target(pending: &[Value]) -> Option<&Value> {
    pending
        .iter()
        .find(|request| request.get("pulseDelivery").is_none())
}

/// Upper bound on one typed value. An editor reply carries a whole document,
/// so this is generous; it only stops a runaway client from wedging the pipe.
const MAX_VALUE_BYTES: usize = 256 * 1024;

/// A plain-text answer is one line from a quick-reply chip or the answer
/// sheet, never a document.
const MAX_TEXT_ANSWER_CHARS: usize = 500;

/// The rules for a plain-text answer: non-empty, bounded, no control
/// characters (the chips and the answer sheet send one line; a structured
/// reply is checked against its dialog instead).
pub fn validate_answer_text(text: &str) -> Result<(), &'static str> {
    let n = text.chars().count();
    if n == 0 {
        return Err("answer text required");
    }
    if n > MAX_TEXT_ANSWER_CHARS {
        return Err("answer too long (500 characters)");
    }
    if text.chars().any(|c| c.is_control()) {
        return Err("answer must be plain text");
    }
    Ok(())
}

/// How many plain-text answers the phone has given each session's current
/// `ask` (session -> (tool call id, count)). omp's `ask` walks its questions
/// in one call and records nothing until the last is answered, so this ledger
/// is the only record of which question the answer sheet is on. A new call id
/// resets it. Answers given in the terminal are not seen here; the endpoint's
/// index guard keeps a stale sheet from misapplying one.
static ASK_ANSWERS: std::sync::LazyLock<Mutex<HashMap<String, (String, usize)>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// Answers delivered so far to `call_id` in `session`.
pub fn ask_answers_delivered(session: &str, call_id: &str) -> usize {
    let ledger = ASK_ANSWERS.lock().unwrap_or_else(|p| p.into_inner());
    match ledger.get(session) {
        Some((id, n)) if id == call_id => *n,
        _ => 0,
    }
}

/// What was answered of the questions that are still open, for the daemon that
/// goes on with them.
#[derive(Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct Answers {
    delivered: HashMap<String, (String, usize)>,
    partial: HashMap<String, Vec<Value>>,
}

pub fn answers() -> Answers {
    Answers {
        delivered: ASK_ANSWERS
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone(),
        partial: ASK_PARTIAL
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .unwrap_or_default(),
    }
}

pub fn take_answers(from: Answers) {
    ASK_ANSWERS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .extend(from.delivered);
    ASK_PARTIAL
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get_or_insert_default()
        .extend(from.partial);
}

/// Record one delivered answer to `call_id` in `session`.
pub fn record_ask_answer(session: &str, call_id: &str) {
    let mut ledger = ASK_ANSWERS.lock().unwrap_or_else(|p| p.into_inner());
    let entry = ledger
        .entry(session.to_string())
        .or_insert_with(|| (call_id.to_string(), 0));
    if entry.0 != call_id {
        *entry = (call_id.to_string(), 0);
    }
    entry.1 += 1;
}

/// A phone-visible question and the original form's field map, retained until
/// settlement. Both owners answer through this record; the HTML never becomes
/// part of a live or replayed phone request.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub(super) struct PendingDialog {
    payload: Value,
    form: Option<Form>,
    received_at_ms: u64,
    pub(super) delivery: Option<DialogDelivery>,
    pub(super) scope: Option<String>,
    pub(super) ask_call: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(super) enum DialogDelivery {
    Sending,
    Handoff,
    Uncertain,
}

impl DialogDelivery {
    pub(super) fn wire(self) -> &'static str {
        match self {
            Self::Sending => "sending",
            Self::Handoff => "handoff",
            Self::Uncertain => "uncertain",
        }
    }
}

/// Form validation can refuse a submission before it reserved a pipe write.
/// The phone may correct that answer, unlike one of uncertain delivery.
#[derive(Debug)]
pub(crate) enum ChildAnswerError {
    Invalid(String),
    Undelivered(String),
}

impl PendingDialog {
    /// Parse a blocking dialog that can be offered to the phone.
    pub(super) fn open(frame: &Value, now_ms: u64) -> Option<Self> {
        let id = request_id(frame).ok()?;
        let method = frame.get("method").and_then(Value::as_str);
        let (payload, form) = match method {
            Some(form_dialog::METHOD) => {
                let (payload, form) = form_dialog::open(frame, id)?;
                (payload, Some(form))
            }
            _ if is_blocking(method) => (frame.clone(), None),
            _ => return None,
        };
        Some(Self {
            payload,
            form,
            received_at_ms: now_ms,
            delivery: None,
            scope: None,
            ask_call: None,
        })
    }

    pub(super) fn payload(&self) -> &Value {
        &self.payload
    }

    pub(super) fn payload_mut(&mut self) -> &mut Value {
        &mut self.payload
    }

    pub(super) fn id(&self) -> &str {
        self.payload["id"].as_str().unwrap_or_default()
    }

    pub(super) fn waiting(&self) -> bool {
        self.delivery.is_none()
    }

    /// Native `ask` predates form requests and can settle without a call stamp.
    /// A projected form still needs its exact call or scope, not any ask end.
    pub(super) fn is_legacy_ask(&self) -> bool {
        self.form.is_none() && self.payload["method"] == "ask"
    }

    /// Replay the phone's question with the time left on omp's original
    /// deadline. A reservation stays replayable until omp proves closure.
    pub(super) fn replay(&self, now_ms: u64) -> Value {
        let mut payload = self.payload.clone();
        if let Some(timeout) = payload.get("timeout").and_then(Value::as_u64) {
            payload["timeout"] =
                json!(timeout.saturating_sub(now_ms.saturating_sub(self.received_at_ms)));
        }
        if let Some(delivery) = self.delivery {
            payload["pulseDelivery"] = json!(delivery.wire());
        }
        payload
    }

    /// Convert a reply already checked against the sheet to the owner's
    /// protocol. Plain dialogs and cancellations use the same frame unchanged.
    pub(super) fn owner_response<'a>(&self, reply: &'a Value) -> Result<Cow<'a, Value>, String> {
        match &self.form {
            Some(form) if reply.get("cancelled").and_then(Value::as_bool) != Some(true) => {
                form_dialog::submit(form, reply).map(Cow::Owned)
            }
            _ => Ok(Cow::Borrowed(reply)),
        }
    }
}

/// The most a notification says for a question (an inbox record keeps 1024).
const NOTICE_MAX_BYTES: usize = 1000;

/// What a `needs_input` notification says, and the answers it offers. It asks
/// with the reason for the question, and offers an answer only when it says
/// everything there is to know: "Approve" beside a question that was cut off
/// is an answer to something the person never read.
pub fn notice(request: &Value) -> Option<(String, Option<Value>)> {
    let question = question_text(request)?;
    let notice = super::ask_words::notice(request, &question, NOTICE_MAX_BYTES);
    let is_ask = request.get("method").and_then(Value::as_str) == Some("ask");
    let actions = quick_actions(request).filter(|_| !is_ask || notice.is_whole);
    Some((notice.text, actions))
}

/// What a request asks: the question itself, never the
/// method name. `ask` carries its text per question; the first one leads.
/// Every other method leads with its LAST blank-line-separated paragraph:
/// omp's field-by-field ask sends `${context}\n\n${question}` as the title,
/// so notifications used to open with the form's context paragraphs and
/// bury the question being asked.
pub fn question_text(request: &Value) -> Option<String> {
    let ask = request.get("method").and_then(Value::as_str) == Some("ask");
    let text = if ask {
        request
            .pointer("/questions/0/question")
            .and_then(Value::as_str)
    } else {
        ["title", "message", "prompt"]
            .iter()
            .filter_map(|k| request.get(*k).and_then(Value::as_str))
            .find(|s| !s.trim().is_empty())
    };
    let text = text.map(str::trim);
    let text = if ask { text } else { text.map(last_paragraph) };
    text.filter(|s| !s.is_empty()).map(str::to_owned)
}

/// Compact quick-action metadata attached to `needs_input` notifications so
/// Android (and watches) can approve/deny or pick an option in one tap from the
/// notification shade without cold-starting the WebView.
///
/// Shape:
/// - `requestId`: exact string dialog id
/// - `actions`: up to 3 `{label, response}` choices where `response` is already
///   validated for `POST /api/panes/answer`
/// - `replyInput`: true when free-text inline `RemoteInput` can answer directly
///   (`input` or single-question free-text `ask`), paired with `replyKind`
///   (`"input"` or `"ask"`) and optional `questionId`.
fn quick_actions(request: &Value) -> Option<Value> {
    let id = request_id(request).ok()?;
    let method = request.get("method").and_then(Value::as_str)?;
    let clip_label = |label: &str| -> String {
        let trimmed = label.trim();
        if trimmed.chars().count() <= 24 {
            trimmed.to_string()
        } else {
            let mut out: String = trimmed.chars().take(23).collect();
            out.push('…');
            out
        }
    };
    let qa = match method {
        "confirm" => json!({
            "requestId": id,
            "actions": [
                { "label": "Approve", "response": { "confirmed": true } },
                { "label": "Deny", "response": { "confirmed": false } },
            ],
        }),
        "select" => {
            let opts = select_options(request);
            if opts.is_empty() || opts.len() > 3 {
                return None;
            }
            let actions: Vec<Value> = opts
                .into_iter()
                .map(|opt| json!({ "label": clip_label(opt), "response": { "value": opt } }))
                .collect();
            json!({ "requestId": id, "actions": actions })
        }
        "input" => json!({
            "requestId": id,
            "replyInput": true,
            "replyKind": "input",
        }),
        "ask" => {
            let questions = ask_questions(request).ok()?;
            if questions.len() != 1 {
                return None;
            }
            let q = &questions[0];
            if q.multi {
                return None;
            }
            // A button with half its answer on it is not one to press unseen.
            if q.labels
                .iter()
                .any(|label| clip_label(label) != label.trim())
            {
                return None;
            }
            if !q.labels.is_empty() && q.labels.len() <= 3 {
                let actions: Vec<Value> = q
                    .labels
                    .iter()
                    .map(|opt| {
                        json!({
                            "label": clip_label(opt),
                            "response": {
                                "answers": [{ "id": q.id, "selectedOptions": [opt] }]
                            }
                        })
                    })
                    .collect();
                json!({ "requestId": id, "actions": actions })
            } else if q.labels.is_empty() {
                json!({
                    "requestId": id,
                    "replyInput": true,
                    "replyKind": "ask",
                    "questionId": q.id,
                })
            } else {
                return None;
            }
        }
        _ => return None,
    };
    // Keep push records compact so they stay far below MAX_RECORD_BYTES.
    (serde_json::to_vec(&qa).ok()?.len() <= 1536).then_some(qa)
}

/// The text after the last blank line (a line that is empty or whitespace).
fn last_paragraph(text: &str) -> &str {
    let mut start = 0;
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        at += line.len();
        if line.trim().is_empty() {
            start = at;
        }
    }
    text[start..].trim()
}

fn request_id(request: &Value) -> Result<&str, String> {
    request
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "dialog has no answerable id".to_string())
}

fn frame(id: &str, fields: Value) -> Value {
    let mut out = Map::new();
    out.insert("type".into(), json!("extension_ui_response"));
    out.insert("id".into(), json!(id));
    if let Value::Object(fields) = fields {
        out.extend(fields);
    }
    Value::Object(out)
}

fn select_options(request: &Value) -> Vec<&str> {
    request
        .get("options")
        .and_then(Value::as_array)
        .map(|opts| opts.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

fn checked_value(value: Option<&Value>) -> Result<&str, String> {
    let value = value
        .and_then(Value::as_str)
        .ok_or_else(|| "answer text required".to_string())?;
    checked_len(value)
}

fn checked_len(value: &str) -> Result<&str, String> {
    if value.len() > MAX_VALUE_BYTES {
        return Err("answer is too long".into());
    }
    Ok(value)
}

/// One question of an `ask` request: its id and option labels.
struct AskQuestion<'a> {
    id: &'a str,
    labels: Vec<&'a str>,
    multi: bool,
    required: bool,
    allow_custom: bool,
    preserve_text: bool,
}

fn ask_questions(request: &Value) -> Result<Vec<AskQuestion<'_>>, String> {
    let questions = request
        .get("questions")
        .and_then(Value::as_array)
        .filter(|q| !q.is_empty())
        .ok_or_else(|| "question has no parts to answer".to_string())?;
    questions
        .iter()
        .map(|q| {
            let id = q
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| "question has no id".to_string())?;
            let labels: Vec<_> = q
                .get("options")
                .and_then(Value::as_array)
                .map(|opts| {
                    opts.iter()
                        .filter(|o| o.get("disabled").and_then(Value::as_bool) != Some(true))
                        .filter_map(|o| o.get("label").and_then(Value::as_str))
                        .collect()
                })
                .unwrap_or_default();
            let multi = q.get("multi").and_then(Value::as_bool).unwrap_or(false);
            let form = q.get("form");
            let required = form
                .and_then(|form| form.get("required"))
                .and_then(Value::as_bool)
                .unwrap_or(!multi);
            let allow_custom = form
                .and_then(|form| form.get("allowCustom"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let preserve_text = form.is_some() && allow_custom && labels.is_empty();
            Ok(AskQuestion {
                id,
                labels,
                multi,
                required,
                allow_custom,
                preserve_text,
            })
        })
        .collect()
}

/// One validated answer in omp's shape: labels that exist on the question,
/// no duplicates, free text trimmed (blank → absent), and a single-select
/// question carrying at most one of the two (omp rejects anything else).
fn ask_answer(
    question: &AskQuestion<'_>,
    selected: &[&str],
    custom: Option<&str>,
) -> Result<Value, String> {
    let mut picked: Vec<&str> = Vec::with_capacity(selected.len());
    for label in selected {
        if !question.labels.contains(label) {
            return Err(format!("\"{label}\" is not one of the options"));
        }
        if picked.contains(label) {
            return Err(format!("\"{label}\" was picked twice"));
        }
        picked.push(label);
    }
    let custom = if question.preserve_text {
        custom.filter(|s| !s.is_empty())
    } else {
        custom.map(str::trim).filter(|s| !s.is_empty())
    };
    if custom.is_some() && !question.allow_custom {
        return Err("pick one of the offered options".into());
    }
    if let Some(custom) = custom
        && custom.len() > MAX_VALUE_BYTES
    {
        return Err("answer is too long".into());
    }
    if !question.multi && picked.len() + usize::from(custom.is_some()) > 1 {
        return Err("this question takes one answer".into());
    }
    if question.required && picked.is_empty() && custom.is_none_or(|s| s.trim().is_empty()) {
        return Err("this question needs an answer".into());
    }
    let mut answer = json!({ "id": question.id, "selectedOptions": picked });
    if let Some(custom) = custom {
        answer["customInput"] = json!(custom);
    }
    Ok(answer)
}

/// The reply frame for a structured answer to `request`. `response` holds
/// exactly the method's field: `{confirmed}` (confirm), `{value}` (select,
/// input, editor), `{answers: [{id, selectedOptions, customInput?}]}` (ask,
/// every question in order), or `{cancelled: true}` for any method.
pub fn reply_frame(request: &Value, response: &Value) -> Result<Value, String> {
    let id = request_id(request)?;
    if response.get("cancelled").and_then(Value::as_bool) == Some(true) {
        return Ok(frame(id, json!({ "cancelled": true })));
    }
    match request.get("method").and_then(Value::as_str) {
        Some("confirm") => {
            let confirmed = response
                .get("confirmed")
                .and_then(Value::as_bool)
                .ok_or_else(|| "answer Yes or No".to_string())?;
            Ok(frame(id, json!({ "confirmed": confirmed })))
        }
        Some("select") => {
            let value = checked_value(response.get("value"))?;
            if !select_options(request).contains(&value) {
                return Err("pick one of the offered options".into());
            }
            Ok(frame(id, json!({ "value": value })))
        }
        Some("input" | "editor") => {
            let value = checked_value(response.get("value"))?;
            Ok(frame(id, json!({ "value": value })))
        }
        Some("ask") => {
            let questions = ask_questions(request)?;
            let answers = response
                .get("answers")
                .and_then(Value::as_array)
                .filter(|a| a.len() == questions.len())
                .ok_or_else(|| "every question needs an answer".to_string())?;
            let answers = questions
                .iter()
                .zip(answers)
                .map(|(question, answer)| {
                    if answer.get("id").and_then(Value::as_str) != Some(question.id) {
                        return Err("answers do not match the questions".to_string());
                    }
                    let selected: Vec<&str> = match answer.get("selectedOptions") {
                        None | Some(Value::Null) => Vec::new(),
                        Some(Value::Array(labels)) => labels
                            .iter()
                            .map(|l| l.as_str().ok_or_else(|| "option must be text".to_string()))
                            .collect::<Result<_, _>>()?,
                        Some(_) => return Err("selected options must be a list".into()),
                    };
                    let custom = match answer.get("customInput") {
                        None | Some(Value::Null) => None,
                        Some(Value::String(s)) => Some(s.as_str()),
                        Some(_) => return Err("written answer must be text".into()),
                    };
                    ask_answer(question, &selected, custom)
                })
                .collect::<Result<Vec<_>, _>>()?;
            Ok(frame(id, json!({ "answers": answers })))
        }
        _ => Err("this dialog does not take an answer".into()),
    }
}

/// Outcome of one plain-text answer.
#[derive(Debug, PartialEq)]
pub enum TextReply {
    /// Send this frame to the child now.
    Send(Value),
    /// One question of a multi-question `ask` was recorded; the reply goes
    /// out with the last one.
    Held { answered: usize, total: usize },
}

/// Per-question answers to a structured `ask` collected from the text path,
/// keyed by request id (omp snowflakes never repeat). Bounded: an entry only
/// outlives its dialog when the dialog was cancelled mid-way, and a full map
/// drops those leftovers.
static ASK_PARTIAL: Mutex<Option<HashMap<String, Vec<Value>>>> = Mutex::new(None);
const ASK_PARTIAL_CAP: usize = 16;

/// Drop any held per-question answers for `id` (a structured answer or a
/// dismissal supersedes them).
pub fn forget_partial(id: &str) {
    let mut guard = ASK_PARTIAL.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(map) = guard.as_mut() {
        map.remove(id);
    }
}

const YES: [&str; 8] = [
    "yes", "y", "approve", "allow", "ok", "confirm", "true", "accept",
];
const NO: [&str; 6] = ["no", "n", "deny", "reject", "false", "decline"];

/// Reply to `request` from one typed answer (`text`) or one tapped option
/// (`option`, an index into the offered options). Text matches an option label
/// case-insensitively, so "approve" picks omp's "Approve"; for a confirm, the
/// usual yes/no words answer it. An `ask` takes the answer for its next
/// unanswered question (see `TextReply::Held`).
pub fn text_reply(request: &Value, text: &str, option: Option<usize>) -> Result<TextReply, String> {
    let id = request_id(request)?;
    let typed = text.trim();
    let pick = |labels: &[&str]| -> Option<String> {
        if let Some(i) = option {
            return labels.get(i).map(|l| (*l).to_string());
        }
        labels
            .iter()
            .find(|l| **l == typed)
            .or_else(|| labels.iter().find(|l| l.trim().eq_ignore_ascii_case(typed)))
            .map(|l| (*l).to_string())
    };
    match request.get("method").and_then(Value::as_str) {
        Some("confirm") => {
            let word = typed.to_ascii_lowercase();
            let confirmed = match option {
                Some(0) => true,
                Some(1) => false,
                Some(_) => return Err("answer Yes or No".into()),
                None if YES.contains(&word.as_str()) => true,
                None if NO.contains(&word.as_str()) => false,
                None => return Err("answer Yes or No".into()),
            };
            Ok(TextReply::Send(frame(
                id,
                json!({ "confirmed": confirmed }),
            )))
        }
        Some("select") => {
            let value = pick(&select_options(request))
                .ok_or_else(|| "pick one of the offered options".to_string())?;
            Ok(TextReply::Send(frame(id, json!({ "value": value }))))
        }
        Some("input" | "editor") => {
            let value = checked_len(text)?;
            Ok(TextReply::Send(frame(id, json!({ "value": value }))))
        }
        Some("ask") => {
            let questions = ask_questions(request)?;
            let mut guard = ASK_PARTIAL.lock().unwrap_or_else(|p| p.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            if !map.contains_key(id) && map.len() >= ASK_PARTIAL_CAP {
                map.clear();
            }
            let held = map.entry(id.to_string()).or_default();
            let question = questions
                .get(held.len())
                .ok_or_else(|| "every question is already answered".to_string())?;
            let answer = match pick(&question.labels) {
                Some(label) => ask_answer(question, &[label.as_str()], None)?,
                None if option.is_some() => return Err("pick one of the offered options".into()),
                None => ask_answer(question, &[], Some(text))?,
            };
            held.push(answer);
            if held.len() < questions.len() {
                return Ok(TextReply::Held {
                    answered: held.len(),
                    total: questions.len(),
                });
            }
            // The owner can refuse the last answer (for example a number
            // outside a form's range). Keep earlier answers for the retry.
            let reply = frame(id, json!({ "answers": held.as_slice() }));
            held.pop();
            Ok(TextReply::Send(reply))
        }
        _ => Err("this dialog does not take an answer".into()),
    }
}

/// Reply for a raw `extension_ui_response` a client sent over the socket: it
/// must name a request still pending for that session and carry the method's
/// field (see `reply_frame`); anything else is dropped by the caller.
pub fn socket_reply(pending: &[Value], frame: &Value) -> Result<Value, String> {
    let id = frame
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "response has no id".to_string())?;
    let request = pending
        .iter()
        .find(|r| r.get("id").and_then(Value::as_str) == Some(id))
        .ok_or_else(|| "no such pending dialog".to_string())?;
    reply_frame(request, frame)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_text_answer_is_one_bounded_line() {
        assert!(validate_answer_text("1").is_ok());
        assert!(validate_answer_text("use the mock, then re-run src/foo.rs; don't wait").is_ok());
        assert!(validate_answer_text("").is_err());
        assert!(validate_answer_text("   ").is_ok());
        assert!(validate_answer_text(&"x".repeat(500)).is_ok());
        assert!(validate_answer_text(&"x".repeat(501)).is_err());
        assert!(validate_answer_text("1\n").is_err());
        assert!(validate_answer_text("\u{1b}").is_err());
    }

    #[test]
    fn the_ask_ledger_counts_per_call_and_restarts_for_a_new_call() {
        let session = "/tmp/ui-dialog-ledger.jsonl";
        assert_eq!(ask_answers_delivered(session, "call-1"), 0);
        record_ask_answer(session, "call-1");
        record_ask_answer(session, "call-1");
        assert_eq!(ask_answers_delivered(session, "call-1"), 2);
        assert_eq!(ask_answers_delivered(session, "call-2"), 0);
        record_ask_answer(session, "call-2");
        assert_eq!(ask_answers_delivered(session, "call-2"), 1);
        assert_eq!(ask_answers_delivered(session, "call-1"), 0);
    }

    #[test]
    fn typed_answers_skip_all_reserved_phases_without_forgetting_them() {
        for phase in ["sending", "handoff", "uncertain"] {
            let pending = vec![
                json!({"id":"old","method":"select","options":["Approve"],"pulseDelivery":phase}),
                json!({"id":"new","method":"select","options":["Fast","Careful"]}),
            ];
            let target = text_answer_target(&pending).unwrap();
            assert_eq!(target["id"], "new");
            let TextReply::Send(frame) = text_reply(target, "Careful", Some(1)).unwrap() else {
                panic!("a generic select sends its response immediately");
            };
            assert_eq!(frame["id"], "new");
            assert_eq!(frame["value"], "Careful");
            assert_eq!(pending[0]["pulseDelivery"], phase);
            assert!(text_answer_target(&pending[..1]).is_none());
        }
    }

    fn ask_request(id: &str) -> Value {
        json!({
            "type": "extension_ui_request", "id": id, "method": "ask",
            "questions": [
                {"id": "db", "question": "Which database?", "options": [{"label": "Postgres"}, {"label": "SQLite"}], "recommended": 1},
                {"id": "extras", "question": "Extras?", "multi": true, "options": [{"label": "Auth"}, {"label": "Cache"}]}
            ]
        })
    }

    #[test]
    fn each_method_gets_the_field_omp_reads() {
        let confirm =
            json!({"id": "c1", "method": "confirm", "title": "Run it?", "message": "rm -rf build"});
        assert_eq!(
            reply_frame(&confirm, &json!({"confirmed": true})).unwrap(),
            json!({"type": "extension_ui_response", "id": "c1", "confirmed": true})
        );
        assert!(
            reply_frame(&confirm, &json!({"value": "Yes"})).is_err(),
            "a value is a denial to omp"
        );

        let select = json!({"id": "s1", "method": "select", "title": "Allow?", "options": ["Approve", "Deny"]});
        assert_eq!(
            reply_frame(&select, &json!({"value": "Approve"})).unwrap(),
            json!({"type": "extension_ui_response", "id": "s1", "value": "Approve"})
        );
        assert!(
            reply_frame(&select, &json!({"value": "approve"})).is_err(),
            "select needs the exact label"
        );

        for method in ["input", "editor"] {
            let req = json!({"id": "t1", "method": method, "title": "Name"});
            assert_eq!(
                reply_frame(&req, &json!({"value": "line 1\nline 2"})).unwrap(),
                json!({"type": "extension_ui_response", "id": "t1", "value": "line 1\nline 2"})
            );
        }

        for req in [confirm, select, ask_request("a0")] {
            let out = reply_frame(&req, &json!({"cancelled": true})).unwrap();
            assert_eq!(out["cancelled"], json!(true));
            assert_eq!(out["id"], req["id"]);
        }
        assert!(
            reply_frame(
                &json!({"id": "n", "method": "notify"}),
                &json!({"value": "x"})
            )
            .is_err()
        );
    }

    #[test]
    fn ask_answers_are_checked_against_the_questions() {
        let req = ask_request("a1");
        let ok = reply_frame(&req, &json!({"answers": [
            {"id": "db", "selectedOptions": ["SQLite"]},
            {"id": "extras", "selectedOptions": ["Auth", "Cache"], "customInput": "  rate limits "}
        ]}))
        .unwrap();
        assert_eq!(
            ok,
            json!({"type": "extension_ui_response", "id": "a1", "answers": [
                {"id": "db", "selectedOptions": ["SQLite"]},
                {"id": "extras", "selectedOptions": ["Auth", "Cache"], "customInput": "rate limits"}
            ]})
        );
        // Free text alone answers a single-select question; blank text is no answer.
        let typed = reply_frame(
            &req,
            &json!({"answers": [
                {"id": "db", "selectedOptions": [], "customInput": "MySQL"},
                {"id": "extras", "selectedOptions": [], "customInput": "   "}
            ]}),
        )
        .unwrap();
        assert_eq!(
            typed["answers"][1],
            json!({"id": "extras", "selectedOptions": []})
        );

        for bad in [
            json!({"answers": [{"id": "db", "selectedOptions": []}, {"id": "extras", "selectedOptions": []}]}),
            json!({"answers": [{"id": "db", "selectedOptions": ["SQLite"]}]}),
            json!({"answers": [{"id": "extras", "selectedOptions": []}, {"id": "db", "selectedOptions": []}]}),
            json!({"answers": [{"id": "db", "selectedOptions": ["MySQL"]}, {"id": "extras", "selectedOptions": []}]}),
            json!({"answers": [{"id": "db", "selectedOptions": ["SQLite", "Postgres"]}, {"id": "extras", "selectedOptions": []}]}),
            json!({"answers": [{"id": "db", "selectedOptions": ["SQLite"], "customInput": "both"}, {"id": "extras", "selectedOptions": []}]}),
            json!({"answers": [{"id": "db", "selectedOptions": []}, {"id": "extras", "selectedOptions": ["Auth", "Auth"]}]}),
        ] {
            assert!(reply_frame(&req, &bad).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn typed_answers_map_onto_the_method() {
        let confirm = json!({"id": "c2", "method": "confirm", "title": "Go?", "message": ""});
        assert_eq!(
            text_reply(&confirm, "Yes", None).unwrap(),
            TextReply::Send(
                json!({"type": "extension_ui_response", "id": "c2", "confirmed": true})
            )
        );
        assert_eq!(
            text_reply(&confirm, "deny", None).unwrap(),
            TextReply::Send(
                json!({"type": "extension_ui_response", "id": "c2", "confirmed": false})
            )
        );
        assert!(text_reply(&confirm, "maybe", None).is_err());

        let select = json!({"id": "s2", "method": "select", "title": "Allow?", "options": ["Approve", "Deny"]});
        assert_eq!(
            text_reply(&select, "approve", None).unwrap(),
            TextReply::Send(
                json!({"type": "extension_ui_response", "id": "s2", "value": "Approve"})
            )
        );
        assert_eq!(
            text_reply(&select, "", Some(1)).unwrap(),
            TextReply::Send(json!({"type": "extension_ui_response", "id": "s2", "value": "Deny"}))
        );
        assert!(text_reply(&select, "sure", None).is_err());
    }

    #[test]
    fn typed_ask_answers_are_held_until_the_last_question() {
        let req = ask_request("a3");
        assert_eq!(
            text_reply(&req, "", Some(1)).unwrap(),
            TextReply::Held {
                answered: 1,
                total: 2
            }
        );
        assert_eq!(
            text_reply(&req, "faster builds", None).unwrap(),
            TextReply::Send(
                json!({"type": "extension_ui_response", "id": "a3", "answers": [
                    {"id": "db", "selectedOptions": ["SQLite"]},
                    {"id": "extras", "selectedOptions": [], "customInput": "faster builds"}
                ]})
            )
        );
        // A form can reject the final field before dispatch. A correction
        // must preserve the earlier question and replace only the last one.
        assert_eq!(
            text_reply(&req, "limits instead", None).unwrap(),
            TextReply::Send(
                json!({"type": "extension_ui_response", "id": "a3", "answers": [
                    {"id": "db", "selectedOptions": ["SQLite"]},
                    {"id": "extras", "selectedOptions": [], "customInput": "limits instead"}
                ]})
            )
        );
        forget_partial("a3");
        // A structured answer or a dismissal discards held answers.
        let req = ask_request("a4");
        assert!(matches!(
            text_reply(&req, "Postgres", None).unwrap(),
            TextReply::Held { .. }
        ));
        forget_partial("a4");
        assert_eq!(
            text_reply(&req, "Postgres", None).unwrap(),
            TextReply::Held {
                answered: 1,
                total: 2
            }
        );
    }

    #[test]
    fn socket_replies_must_name_a_pending_dialog() {
        let pending = vec![json!({"id": "c5", "method": "confirm", "title": "Go?"})];
        assert!(
            socket_reply(
                &pending,
                &json!({"type": "extension_ui_response", "id": "c5", "confirmed": false})
            )
            .is_ok()
        );
        assert!(
            socket_reply(
                &pending,
                &json!({"type": "extension_ui_response", "id": "other", "confirmed": true})
            )
            .is_err()
        );
    }

    #[test]
    fn replay_spends_the_time_already_waited() {
        let stored = PendingDialog::open(
            &json!({"id": "s6", "method": "select", "options": [], "timeout": 30_000}),
            1_000,
        )
        .unwrap();
        let replay = stored.replay(11_000);
        assert_eq!(replay["timeout"], json!(20_000));
        assert!(replay.get("pulseReceivedAtMs").is_none());
        assert_eq!(stored.replay(99_000)["timeout"], json!(0));
        let untimed = PendingDialog::open(&json!({"id": "e", "method": "editor"}), 5)
            .unwrap()
            .replay(9);
        assert_eq!(untimed, json!({"id": "e", "method": "editor"}));
    }

    #[test]
    fn push_text_is_the_question_not_the_method() {
        assert_eq!(
            question_text(&json!({"method": "confirm", "title": "Delete branch?", "message": "x"}))
                .as_deref(),
            Some("Delete branch?")
        );
        assert_eq!(
            question_text(&ask_request("p")).as_deref(),
            Some("Which database?")
        );
        assert_eq!(
            question_text(&json!({"method": "input", "title": "  "})),
            None
        );
    }

    #[test]
    fn push_text_leads_with_the_field_question_not_the_form_context() {
        assert_eq!(
            question_text(&json!({
                "method": "select",
                "title": "Deploy plan\nstaging first\n\n  \nWhich region?"
            }))
            .as_deref(),
            Some("Which region?")
        );
        assert_eq!(
            question_text(&json!({"method": "input", "title": "Only one paragraph\nof two lines"}))
                .as_deref(),
            Some("Only one paragraph\nof two lines")
        );
    }
}
