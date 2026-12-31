//! What a chat has been about: each thing the user asked and what the agent
//! said at the end of that turn, without the work in between.
//!
//! Director used to read a chat through its last 40 transcript lines, with
//! every request cut to 240 characters. In a long autonomous run that is one
//! turn's tool calls: the goal, the corrections and the end of the last reply
//! were all missing, and its advice was wrong for that reason.

use super::resume::FoldCache;
use super::{iso_utc_ms, stable_revision, user_turn_text};
use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};
use std::borrow::Cow;
use std::collections::{BTreeMap, VecDeque};
use std::path::Path;

/// Turns kept word for word (up to the limits below). Older ones keep their
/// openings, which is what says how the goal moved.
const FULL_TURNS: usize = 60;
const REQUEST_CHARS: usize = 8_000;
const REPLY_CHARS: usize = 14_000;
const OLD_REQUEST_CHARS: usize = 1_200;
const OLD_REPLY_CHARS: usize = 400;
/// What an agent says between its steps is a sentence or two. The newer half of it
/// is kept whole, and of the older one the longest.
const SAID_KEPT: usize = 128;
const SAID_CHARS: usize = 800;
/// A turn can stop many times, and its story keeps only the last and the longest.
const STOP_CHARS: usize = 4_000;
const ANSWERS_KEPT: usize = 4;
const DEEDS_KEPT: usize = 6;
const JOBS_KEPT: usize = 16;
const CALLS_KEPT: usize = 5;
const QUESTION_CHARS: usize = 160;
/// Chats whose folds are kept: the ones at work and those of the last days.
const CHATS_KEPT: usize = 32;

/// One request and how the agent's work on it ended.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoryTurn {
    /// When the user sent it (epoch ms).
    pub at: Option<i64>,
    pub request: String,
    /// An agent can queue a visible user turn too. Useful in a story, not
    /// evidence for a personal rule. Old omp files carry no attribution.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub generated: bool,
    /// The last thing the agent said in this turn; empty when it said nothing.
    pub reply: String,
    pub reply_at: Option<i64>,
    /// The longest thing that it stopped with earlier in this turn. A reminder or
    /// a job that ends wakes an agent that has reported already, and it says
    /// "Nothing has changed, I'm stopping here": in one turn of eight that stood
    /// where the report and its question were.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<Said>,
    /// What they answered to the questions that the agent put on their screen in
    /// this turn, newest last. It is their word as much as the request is.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub answers: Vec<Said>,
    /// The first thing the agent said in this turn: how it took the request and
    /// what it is going to do. What it says later is about one step.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first: Option<Said>,
    /// Pictures that it showed.
    #[serde(skip_serializing_if = "is_zero")]
    pub pictures: u32,
    /// Whether it stopped with `reply`.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) stopped: bool,
    /// Unlike `stopped`, follows even an empty wake-up. A failure after a
    /// visible success must not turn the earlier reply into training evidence.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) incomplete: bool,
    pub tool_calls: u32,
    pub tool_errors: u32,
}

fn is_zero(count: &u32) -> bool {
    *count == 0
}

/// Something the agent said, and when (epoch ms).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Said {
    pub at: Option<i64>,
    pub text: String,
    /// It stopped with this. It may have gone on by itself since.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ended: bool,
}

/// A tool call without a result yet.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct OpenCall {
    pub(crate) id: u64,
    pub tool: String,
    /// What the agent says that it is for, or its command.
    pub what: String,
    pub at: Option<i64>,
    /// What it puts out into the world if it succeeds (`deeds.rs`).
    pub deeds: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Since {
    pub calls: u32,
    /// The newest of them, newest last.
    pub newest: VecDeque<Said>,
    /// What it ticked off on its own list. Only that is told of the list: the rest
    /// of it says what the agent meant to do hours ago.
    pub ticked: Option<Said>,
}

/// How a chat stands in its file, whoever may be running it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Standing {
    /// Nothing was asked yet, or the last word is not the agent's.
    #[default]
    Unanswered,
    /// The agent is in the middle of something.
    Working,
    Ended,
    /// Somebody stopped it, or its process went away.
    Aborted,
    Failed(String),
}

/// The model of a chat and how it is used, by the last change of each in its file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RunsOn {
    /// `provider/id`.
    pub model: String,
    pub thinking: String,
    /// It chooses the level itself; `thinking` is the one it chose last.
    pub auto: bool,
    /// The service tier by family of models (`openai`, `anthropic`, `google`).
    pub tiers: BTreeMap<String, String>,
}

impl RunsOn {
    fn changed(&mut self, line: &[u8]) {
        let Ok(entry) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        let text = |key: &str| entry[key].as_str().unwrap_or_default().trim().to_owned();
        match entry["type"].as_str() {
            Some("model_change") if !text("model").is_empty() => self.model = text("model"),
            Some("thinking_level_change") => {
                self.thinking = text("thinkingLevel");
                self.auto = entry["configured"] == "auto";
            }
            Some("service_tier_change") => {
                let tiers = entry["serviceTier"].as_object();
                let tiers = tiers.into_iter().flatten();
                self.tiers = tiers
                    .filter_map(|(family, tier)| Some((family.clone(), tier.as_str()?.to_owned())))
                    .collect();
            }
            _ => {}
        }
    }

    /// How fast this model is asked to answer, where that is not as usual.
    fn speed(&self) -> Option<&str> {
        let about = |words: &[&str]| words.iter().any(|word| self.model.contains(word));
        let family = if about(&["openai", "codex", "gpt-"]) {
            "openai"
        } else if about(&["anthropic", "claude"]) {
            "anthropic"
        } else {
            "google"
        };
        match self.tiers.get(family)?.as_str() {
            "priority" => Some("fast"),
            "ultrafast" => Some("ultrafast"),
            "flex" => Some("slow"),
            _ => None,
        }
    }

    /// "claude-opus-5-6, thinking xhigh, fast".
    pub fn told(&self) -> Option<String> {
        let model = self
            .model
            .rsplit_once('/')
            .map_or(&*self.model, |(_, id)| id);
        let mut told = model.to_owned();
        if !self.thinking.is_empty() {
            let level = match self.auto {
                true => format!(", thinking auto ({} now)", self.thinking),
                false => format!(", thinking {}", self.thinking),
            };
            told.push_str(&level);
        }
        if let Some(speed) = self.speed() {
            told.push_str(", ");
            told.push_str(speed);
        }
        (!model.is_empty()).then_some(told)
    }
}

/// It is sent as it is to the computer that Director lives on, when that is another
/// one (`src/server/computers.rs`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Story {
    // Only the local supervisor can consume receipts. The display gist has
    // lost arguments and a remote story is not evidence for a local action.
    #[serde(skip)]
    pub(crate) check: Option<Check>,
    #[serde(skip)]
    pub(crate) pending_check: Option<(u64, String, i64)>,
    #[serde(skip)]
    pub(crate) revision: Option<u64>,
    #[serde(skip)]
    pub(crate) human_mark: Option<u64>,
    pub turns: Vec<StoryTurn>,
    /// What the agent said, in short and newest last. Not only in the last turn:
    /// right after "continue" it has said nothing yet.
    pub said: VecDeque<Said>,
    pub open: Vec<OpenCall>,
    /// The calls that run on beside its steps, newest last, each under the id of its
    /// job. omp answers such a call at once, so its answer is no result.
    pub jobs: Vec<OpenCall>,
    /// What it has done since it last said anything. An agent that has found what it
    /// looked for goes on without a word, and its last words are then of a step that
    /// is long over.
    pub since: Since,
    /// The merges, releases and deploys that it ran without an error, newest last.
    pub deeds: VecDeque<Said>,
    pub standing: Standing,
    /// When its agent was last ended as a process, by a signal or by closing it.
    pub ended_at: Option<i64>,
    /// When anything was last written by it or for it.
    pub alive_at: Option<i64>,
    /// The model that is meant to answer and the one that does, when the first
    /// could not be reached. The settings go on naming the first.
    pub stand_in: Option<(String, String)>,
    pub runs: RunsOn,
    /// For each turn, hashes of the ids of its entries: where a later request
    /// that goes back to an earlier point (an edited message) hangs on. Of use only
    /// where the file is.
    #[serde(skip)]
    pub(crate) entries: Vec<Vec<u64>>,
}

/// The fields that decide what a line is. The rest of the line is skipped, not
/// built: tool results are most of a file's bytes and none of its story.
#[derive(Deserialize)]
struct Head<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Cow<'a, str>,
    #[serde(borrow, default)]
    id: Option<Cow<'a, str>>,
    #[serde(borrow, default, rename = "parentId")]
    parent: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    timestamp: Option<Cow<'a, str>>,
    #[serde(borrow, default, rename = "customType")]
    custom: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    message: Option<MessageHead<'a>>,
}

#[derive(Deserialize)]
struct MessageHead<'a> {
    #[serde(borrow, default)]
    role: Option<Cow<'a, str>>,
    #[serde(default, rename = "isError")]
    is_error: Option<bool>,
    #[serde(borrow, default, rename = "toolCallId")]
    call: Option<Cow<'a, str>>,
    #[serde(borrow, default, rename = "toolName")]
    tool: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    details: Option<&'a RawValue>,
}

/// What omp says of the jobs of an agent: that one was started, or how they stand.
#[derive(Deserialize)]
struct Jobs {
    #[serde(default, rename = "async")]
    started: Option<Job>,
    #[serde(default)]
    jobs: Vec<Job>,
}

#[derive(Deserialize)]
struct Job {
    #[serde(alias = "id", alias = "jobId")]
    job: String,
    #[serde(alias = "state")]
    status: String,
}

#[derive(Clone, Debug)]
pub(crate) struct Check {
    command: String,
    pub(crate) started: i64,
    pub(crate) finished: i64,
    pub(crate) passed: bool,
}

impl Check {
    pub(crate) fn matches(&self, command: &str) -> bool {
        self.command == command
    }
}

// A concurrent edit, a background job or a working-directory override
// would all make a successful exit ambiguous. Keep only one short command.
fn foreground(parts: Option<&Vec<Value>>, at: Option<i64>) -> Option<(u64, String, i64)> {
    let call = parts?
        .iter()
        .find(|p| p["type"] == "toolCall" && p["name"] == "bash")?;
    let id = call["id"].as_str().filter(|id| !id.is_empty())?;
    let args = call["arguments"].as_object()?;
    if args
        .keys()
        .any(|key| !matches!(key.as_str(), "command" | "timeout" | "i" | "description"))
    {
        return None;
    }
    let command = args.get("command")?.as_str()?;
    (command.len() <= 200).then_some((stable_revision(id.as_bytes()), command.into(), at?))
}

impl Story {
    fn line(&mut self, line: &[u8]) {
        // The resumable fold includes the newline. The conditional send's
        // reply_leaf and the transcript page hash only the JSON bytes.
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        let Ok(head) = serde_json::from_slice::<Head>(line) else {
            return;
        };
        let id = head.id.as_deref().map(|id| stable_revision(id.as_bytes()));
        let message = head.message.as_ref();
        let role = message.and_then(|m| m.role.as_deref());
        match (&*head.kind, role) {
            ("message", Some("user")) | ("custom_message", _) => {
                let Ok(mut entry) = serde_json::from_slice::<Value>(line) else {
                    return;
                };
                if let Some(request) = user_turn_text(&entry) {
                    self.check = None;
                    self.pending_check = None;
                    self.revision = None;
                    self.request(&entry, &request);
                    if self.turns.last().is_some_and(|t| !t.generated) {
                        self.human_mark = Some(stable_revision(line));
                    }
                } else if head.custom.as_deref() == Some("async-result") {
                    let at = written(&entry);
                    if let Ok(jobs) = serde_json::from_value(entry["details"].take()) {
                        self.settle(jobs, at, line);
                    }
                }
            }
            ("message", Some("assistant")) => {
                if let Ok(entry) = serde_json::from_slice::<Value>(line) {
                    self.reply(&entry);
                    self.revision =
                        (self.standing == Standing::Ended).then(|| stable_revision(line));
                }
            }
            // omp writes it when it is told to go, before the turn that it leaves.
            ("custom", _) if head.custom.as_deref() == Some("session_exit") => {
                self.ended_at = head.timestamp.as_deref().and_then(ms);
            }
            ("message", Some("toolResult")) => {
                let failed = message.and_then(|m| m.is_error) == Some(true);
                let asked = message.and_then(|m| m.tool.as_deref()) == Some("ask");
                if let Some(turn) = self.turns.last_mut() {
                    if failed {
                        turn.tool_errors += 1;
                    } else if asked && let Ok(entry) = serde_json::from_slice::<Value>(line) {
                        turn.answered(&entry);
                    }
                }
                let at = head.timestamp.as_deref().and_then(ms);
                let details = message.and_then(|m| m.details).map(RawValue::get);
                let details = details.filter(|d| d.contains("\"async\"") || d.contains("\"jobs\""));
                let jobs = details.and_then(|details| serde_json::from_str::<Jobs>(details).ok());
                let call = message.and_then(|m| m.call.as_deref());
                let call = call.map(|call| stable_revision(call.as_bytes()));
                let back = self.open.iter().position(|open| Some(open.id) == call);
                let call = back.map(|back| self.open.remove(back));
                let wrong = std::cell::LazyCell::new(|| wrong(line));
                self.check = self
                    .pending_check
                    .take()
                    .and_then(|(id, command, started)| {
                        let m = message?;
                        let finished = at?;
                        if call.as_ref()?.id != id
                            || m.tool.as_deref()? != "bash"
                            || details.is_some()
                            || finished < started
                            || !self.jobs.is_empty()
                        {
                            return None;
                        }
                        Some(Check {
                            command,
                            started,
                            finished,
                            passed: !m.is_error? && !*wrong,
                        })
                    });
                let words = self.said.back().and_then(|said| said.at);
                if let Some(call) = call.as_ref().filter(|call| call.at > words) {
                    self.since.made(call);
                }
                let started = jobs.as_ref().and_then(|jobs| jobs.started.as_ref());
                match (call, started) {
                    (Some(mut call), Some(job)) => {
                        call.id = stable_revision(job.job.as_bytes());
                        if self.jobs.len() == JOBS_KEPT {
                            self.jobs.remove(0);
                        }
                        self.jobs.push(call);
                    }
                    (Some(call), None) if !failed && !call.deeds.is_empty() && !*wrong => {
                        self.did(call.deeds, at);
                    }
                    _ => {}
                }
                if let Some(jobs) = jobs {
                    self.settle(jobs, at, line);
                }
                self.alive_at = head.timestamp.as_deref().and_then(ms).or(self.alive_at);
            }
            ("model_change", _) => {
                self.stand_in = None;
                self.runs.changed(line);
            }
            ("thinking_level_change" | "service_tier_change", _) => self.runs.changed(line),
            ("custom", _) if head.custom.as_deref() == Some(STAND_IN) => {
                if let Ok(entry) = serde_json::from_slice::<Value>(line) {
                    self.fell_back(&entry);
                }
            }
            // Another process has it now. What the last one was running is gone.
            ("custom", _) if head.custom.as_deref() == Some("session_activation") => {
                self.pending_check = None;
                self.open.clear();
                self.jobs.clear();
            }
            _ => {}
        }
        // A change of model comes before the edited message that it is for, and
        // hangs where that will: counted with the last turn, it kept the first one.
        let said = message.is_some() || head.kind == "custom_message";
        let onto = head.parent.as_deref().filter(|_| !said);
        let at = onto.and_then(|parent| self.turn_of(parent));
        let at = at.or(self.entries.len().checked_sub(1));
        if let (Some(id), Some(at)) = (id, at) {
            self.entries[at].push(id);
        }
    }

    /// The turn that has this entry.
    fn turn_of(&self, id: &str) -> Option<usize> {
        let id = stable_revision(id.as_bytes());
        let newest = self.entries.last()?;
        if newest.last() == Some(&id) {
            return Some(self.entries.len() - 1);
        }
        self.entries.iter().rposition(|ids| ids.contains(&id))
    }

    fn did(&mut self, deeds: Vec<String>, at: Option<i64>) {
        for deed in deeds {
            // Tried again until it worked.
            self.deeds.retain(|done| done.text != deed);
            if self.deeds.len() == DEEDS_KEPT {
                self.deeds.pop_front();
            }
            self.deeds.push_back(Said {
                at,
                text: deed,
                ended: false,
            });
        }
    }

    /// Only a job that has completed has done what it was for: "it merged" was said
    /// of one that still waited for the checks before the merge.
    fn settle(&mut self, jobs: Jobs, at: Option<i64>, line: &[u8]) {
        for told in jobs.jobs.iter().filter(|told| told.status != "running") {
            let id = stable_revision(told.job.as_bytes());
            if let Some(over) = self.jobs.iter().position(|job| job.id == id) {
                let job = self.jobs.remove(over);
                if told.status == "completed" && !job.deeds.is_empty() && !wrong(line) {
                    self.did(job.deeds, at);
                }
            }
        }
    }

    /// Written by Pulse's extension beside the `model_change` that omp writes.
    fn fell_back(&mut self, entry: &Value) {
        let model = |key: &str| {
            let model = entry.pointer(&format!("/data/{key}"))?.as_str()?;
            let model = model.rsplit('/').next().unwrap_or(model);
            Some(model.split(':').next().unwrap_or(model).to_owned())
        };
        if entry.pointer("/data/type").and_then(Value::as_str) == Some("retry_fallback_applied")
            && let (Some(from), Some(to)) = (model("from"), model("to"))
        {
            self.stand_in = Some((from, to));
        }
    }

    fn request(&mut self, entry: &Value, text: &str) {
        // An edited message hangs on an earlier entry: what came after that
        // one is no longer part of the chat.
        let onto = entry.get("parentId").and_then(Value::as_str);
        if let Some(at) = onto.and_then(|parent| self.turn_of(parent))
            && at + 1 < self.turns.len()
        {
            self.turns.truncate(at + 1);
            self.entries.truncate(at + 1);
            self.said.clear();
            self.open.clear();
        }
        if self.standing != Standing::Working {
            self.standing = Standing::Unanswered;
        }
        self.alive_at = written(entry).or(self.alive_at);
        self.since = Since::default();
        self.entries.push(Vec::new());
        self.turns.push(StoryTurn {
            generated: text.trim_start().starts_with(super::CHECKPOINT_PREFIX)
                || entry["type"] != "message"
                || entry["message"]["synthetic"] == true
                || [&entry["message"]["attribution"], &entry["attribution"]]
                    .iter()
                    .any(|value| !value.is_null() && value.as_str() != Some("user")),
            at: written(entry),
            request: clip(text.trim(), REQUEST_CHARS),
            ..StoryTurn::default()
        });
        if let Some(old) = self.turns.len().checked_sub(FULL_TURNS + 1)
            && old > 0
        {
            let old = &mut self.turns[old];
            old.request = clip(&old.request, OLD_REQUEST_CHARS);
            old.reply = clip(&old.reply, OLD_REPLY_CHARS);
            if let Some(report) = &mut old.report {
                report.text = clip(&report.text, OLD_REPLY_CHARS);
            }
            for answer in &mut old.answers {
                answer.text = clip(&answer.text, OLD_REPLY_CHARS);
            }
        }
    }

    fn reply(&mut self, entry: &Value) {
        let at = written(entry);
        self.alive_at = at.or(self.alive_at);
        let content = entry.pointer("/message/content");
        let parts = content.and_then(Value::as_array);
        let calls = parts.into_iter().flatten().filter(|part| {
            matches!(
                part.get("type").and_then(Value::as_str),
                Some("toolCall" | "tool_use")
            )
        });
        let calls: Vec<OpenCall> = calls.map(|call| open_call(call, at)).collect();
        let stop = entry.pointer("/message/stopReason").and_then(Value::as_str);
        self.standing = match stop {
            Some("aborted") => Standing::Aborted,
            Some("error") => {
                let why = entry.pointer("/message/errorMessage");
                let why = why.and_then(Value::as_str).unwrap_or_default();
                Standing::Failed(clip(why.trim(), SAID_CHARS))
            }
            _ if calls.is_empty() => Standing::Ended,
            _ => Standing::Working,
        };
        let Some(turn) = self.turns.last_mut() else {
            return;
        };
        if calls.is_empty() {
            self.pending_check = None;
            if self.standing != Standing::Ended {
                self.check = None;
            }
        } else {
            self.check = None;
            self.pending_check = if calls.len() == 1 && self.open.is_empty() && self.jobs.is_empty()
            {
                foreground(parts, at)
            } else {
                None
            };
        }
        let count = u32::try_from(calls.len()).unwrap_or(u32::MAX);
        turn.tool_calls = turn.tool_calls.saturating_add(count);
        let text = super::concat_text_blocks(content).unwrap_or_default();
        let text = text.trim();
        turn.incomplete = text.is_empty() || !matches!(stop, None | Some("stop" | "end_turn"));
        // What it says is about the calls that it says it with.
        if text.is_empty() {
            self.since.tick(parts, at);
        } else {
            self.since = Since::default();
        }
        // One that ends has nothing running, whatever became of the results.
        if self.standing == Standing::Working {
            self.open.extend(calls);
        } else {
            self.open.clear();
        }
        if text.is_empty() {
            return;
        }
        if self.said.len() == SAID_KEPT {
            // "Running the tests" goes, and what they showed stays.
            let old = self.said.iter().take(SAID_KEPT / 2);
            let least = old.enumerate().min_by_key(|(_, said)| said.text.len());
            self.said.remove(least.map_or(0, |(at, _)| at));
        }
        let ended = self.standing != Standing::Working;
        self.said.push_back(Said {
            at,
            text: clip(text, if ended { STOP_CHARS } else { SAID_CHARS }),
            ended,
        });
        turn.pictures = turn.pictures.saturating_add(pictures(text));
        if turn.first.is_none() {
            turn.first = self.said.back().cloned();
        }
        // Woken by a reminder, it often works on for a while without a word.
        let stopped = std::mem::replace(&mut turn.stopped, self.standing == Standing::Ended);
        let before = Said {
            at: std::mem::replace(&mut turn.reply_at, at),
            text: std::mem::replace(&mut turn.reply, clip(text, REPLY_CHARS)),
            ended: true,
        };
        let report = turn.report.take().into_iter();
        turn.report = report
            .chain(stopped.then_some(before))
            .max_by_key(|report| report.text.len());
    }
}

impl Since {
    /// A call has come back. What still waits its turn behind another has not been
    /// done: "photographing the finished stand" stood behind the wait for the print.
    fn made(&mut self, call: &OpenCall) {
        let text = match call.tool.as_str() {
            "wait" | "todo" => return,
            "bash" | "eval" => call.what.clone(),
            tool => format!("{tool} {}", call.what).trim().to_owned(),
        };
        if self.newest.len() == CALLS_KEPT {
            self.newest.pop_front();
        }
        self.newest.push_back(Said {
            at: call.at,
            text,
            ended: false,
        });
        self.calls = self.calls.saturating_add(1);
    }

    fn tick(&mut self, parts: Option<&Vec<Value>>, at: Option<i64>) {
        let done = parts.into_iter().flatten().filter_map(|part| {
            let list = part.get("arguments").filter(|_| part["name"] == "todo")?;
            (list["op"] == "done").then_some(&list["task"])
        });
        let tasks = done.flat_map(|task| match task {
            Value::Array(tasks) => tasks.iter().collect(),
            task => vec![task],
        });
        let tasks: Vec<&str> = tasks.filter_map(Value::as_str).collect();
        if !tasks.is_empty() {
            self.ticked = Some(Said {
                at,
                text: clip(&tasks.join("; "), SAID_CHARS),
                ended: false,
            });
        }
    }
}

impl StoryTurn {
    fn answered(&mut self, entry: &Value) {
        let asked = entry.pointer("/message/details/answers");
        let asked = asked.and_then(Value::as_array).into_iter().flatten();
        let answers = asked.filter_map(|asked| {
            let text = |key: &str| asked.get(key).and_then(Value::as_str).unwrap_or_default();
            let answer = text("answer").trim();
            let question = clip(text("question").trim(), QUESTION_CHARS);
            (!answer.is_empty()).then(|| format!("{question} → {}", clip(answer, SAID_CHARS)))
        });
        let text = answers.collect::<Vec<_>>().join("; ");
        if text.is_empty() {
            return;
        }
        if self.answers.len() == ANSWERS_KEPT {
            self.answers.remove(0);
        }
        self.answers.push(Said {
            at: written(entry),
            text,
            ended: false,
        });
    }
}

/// The entry with which Pulse's extension notes that omp answers with another
/// model than the one chosen.
const STAND_IN: &str = "omp-pulse-model-fallback";

/// Whether the output in a line says that a command failed. Asked only of the few
/// calls that ship something.
fn wrong(line: &[u8]) -> bool {
    let entry = serde_json::from_slice::<Value>(line).unwrap_or_default();
    if let Some(details) = entry.pointer("/message/details")
        && ["/exitCode", "/trace/status"]
            .iter()
            .any(|key| details.pointer(key).is_some_and(|value| value != 0))
    {
        return true;
    }
    let output = entry.pointer("/message/content").or(entry.get("content"));
    super::concat_text_blocks(output).is_some_and(|output| super::deeds::went_wrong(&output))
}

fn open_call(call: &Value, at: Option<i64>) -> OpenCall {
    let word = |key: &str| {
        let args = call.get("arguments").or_else(|| call.get("input"))?;
        let word = args.get(key)?.as_str()?.trim();
        (!word.is_empty()).then_some(word)
    };
    let words = |keys: &[&str]| keys.iter().find_map(|key| word(key));
    let name = words(&["i", "title", "description"]).map(Cow::Borrowed);
    let command = word("command");
    // A bare command can be a page of script.
    let gist = || command.map(|script| Cow::Owned(super::deeds::gist(script)));
    let what = name.or_else(gist).filter(|what| !what.is_empty());
    let what = what.or_else(|| words(&["command", "path", "pattern"]).map(Cow::Borrowed));
    let what = what.unwrap_or_default();
    let text = |key: &str| call.get(key).and_then(Value::as_str).unwrap_or_default();
    let deeds = command.map(super::deeds::deeds);
    OpenCall {
        id: stable_revision(text("id").as_bytes()),
        tool: text("name").to_owned(),
        what: clip(what.lines().next().unwrap_or_default(), SAID_CHARS),
        at,
        deeds: deeds.unwrap_or_default(),
    }
}

/// Pictures in a message, written in either of the two ways that Pulse draws.
fn pictures(text: &str) -> u32 {
    let shown = text.matches("![").count() + text.matches("<img").count();
    u32::try_from(shown).unwrap_or(u32::MAX)
}

fn ms(stamp: &str) -> Option<i64> {
    iso_utc_ms(stamp).map(|ms| ms as i64)
}

fn written(entry: &Value) -> Option<i64> {
    ms(entry.get("timestamp")?.as_str()?)
}

/// At most `max` characters: a third from the start and the rest from the
/// end, where a reply says what it concluded and what it needs.
fn clip(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_owned();
    }
    let head = max / 3;
    let start: String = text.chars().take(head).collect();
    let end: String = text.chars().skip(count - (max - head)).collect();
    format!("{start}\n[... {} characters cut ...]\n{end}", count - max)
}

/// Read the story of a chat without copying it. A missing file has an empty one.
pub fn with_story<R>(path: &Path, read: impl FnOnce(&Story) -> R) -> R {
    static FOLDS: FoldCache<Story> = FoldCache::new(CHATS_KEPT);
    FOLDS.with(path, |fold| {
        let Ok(tail) = fold.advance(path, |story, line, _| story.line(line)) else {
            return read(&Story::default());
        };
        let Some(tail) = tail else {
            return read(&fold.state);
        };
        // Still being written, so it is not folded: read into a copy.
        let mut story = fold.state.clone();
        story.line(&tail);
        read(&story)
    })
}

/// The turns of a chat, oldest first.
pub fn read_story(path: &Path) -> Vec<StoryTurn> {
    with_story(path, |story| story.turns.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::jsonl::tests::scratch;

    fn user(id: &str, parent: &str, text: &str) -> String {
        serde_json::json!({"type":"message","id":id,"parentId":parent,"timestamp":"2026-12-16T01:00:00.000Z",
            "message":{"role":"user","content":[{"type":"text","text":text}]}})
        .to_string()
    }

    fn agent(id: &str, parent: &str, text: &str) -> String {
        serde_json::json!({"type":"message","id":id,"parentId":parent,"timestamp":"2026-12-16T01:02:00.000Z",
            "message":{"role":"assistant","content":[{"type":"text","text":text},{"type":"toolCall","name":"bash"}]}})
        .to_string()
    }

    #[test]
    fn a_director_checkpoint_is_never_a_human_correction() {
        let words = format!(
            "{}Check the original failure.",
            super::super::CHECKPOINT_PREFIX
        );
        let story = told(
            "checkpoint-attribution",
            &[user("a", "", "Fix the export"), user("b", "a", &words)],
        );
        assert!(!story.turns[0].generated);
        assert!(story.turns[1].generated);
    }

    #[test]
    fn a_turn_is_the_request_and_the_last_thing_said() {
        let failed = serde_json::json!({"type":"message","id":"r","parentId":"b",
            "message":{"role":"toolResult","isError":true,"content":[{"type":"text","text":"no"}]}});
        let path = scratch(
            "story-turns",
            &[
                user("a", "", "Make it 100x faster"),
                agent("b", "a", "Looking."),
                failed.to_string(),
                agent("c", "r", "It is 40x faster. Shall I go on?"),
                user("d", "c", "Prove it"),
            ]
            .join("\n"),
        );
        let story = read_story(&path);
        assert_eq!(story.len(), 2);
        assert_eq!(story[0].request, "Make it 100x faster");
        assert_eq!(story[0].reply, "It is 40x faster. Shall I go on?");
        assert_eq!((story[0].tool_calls, story[0].tool_errors), (2, 1));
        assert!(story[0].reply_at > story[0].at);
        // The last line has no newline yet and still counts.
        assert_eq!(
            (story[1].request.as_str(), story[1].reply.as_str()),
            ("Prove it", "")
        );
        let _ = std::fs::remove_file(&path);
    }

    fn told(name: &str, lines: &[String]) -> Story {
        let path = scratch(name, &lines.join("\n"));
        let story = with_story(&path, Story::clone);
        let _ = std::fs::remove_file(&path);
        story
    }

    /// An assistant message at a minute of the hour that has calls or ends its turn.
    fn step(minute: u32, text: &str, calls: &[(&str, &str)]) -> String {
        let mut content = vec![serde_json::json!({"type":"text","text":text})];
        content.extend(calls.iter().map(|(id, tool)| {
            serde_json::json!({"type":"toolCall","id":id,"name":tool,"arguments":{"command":"make test"}})
        }));
        let stop = if calls.is_empty() { "stop" } else { "toolUse" };
        serde_json::json!({"type":"message","id":format!("m{minute}"),
            "timestamp":format!("2026-12-16T01:{minute:02}:00.000Z"),
            "message":{"role":"assistant","stopReason":stop,"content":content}})
        .to_string()
    }

    #[test]
    fn a_folded_reply_can_be_addressed_by_a_conditional_send() {
        let path = scratch(
            "story-leaf",
            &format!("{}\n{}\n", user("a", "", "Fix"), step(4, "Done", &[])),
        );
        let revision = with_story(&path, |s| s.revision.unwrap());
        assert_eq!(
            super::super::reply_leaf(&path, revision).as_deref(),
            Some("m4")
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn proof_needs_a_single_matching_foreground_result_and_expires_on_another_call() {
        let mut story = Story::default();
        let begin = step(2, "Running tests", &[("c1", "bash")]);
        let result = serde_json::json!({"type":"message","timestamp":"2026-12-16T01:03:00.000Z",
            "message":{"role":"toolResult","toolName":"bash","toolCallId":"c1","isError":false,"content":[]}});
        for edit in [
            serde_json::json!({"toolCallId":"other"}),
            serde_json::json!({"isError":null}),
            serde_json::json!({"details":{"async":{"id":"still running"}}}),
        ] {
            let mut sample = story.clone();
            sample.line(user("a", "", "Fix").as_bytes());
            sample.line(begin.as_bytes());
            let mut bad = result.clone();
            bad["message"]
                .as_object_mut()
                .unwrap()
                .extend(edit.as_object().unwrap().clone());
            sample.line(bad.to_string().as_bytes());
            assert!(sample.check.is_none());
        }
        for details in [
            serde_json::json!({"trace":{"status":2}}),
            serde_json::json!({"exitCode":1}),
        ] {
            let mut sample = story.clone();
            sample.line(user("a", "", "Fix").as_bytes());
            sample.line(begin.as_bytes());
            let mut bad = result.clone();
            bad["message"]["details"] = details;
            sample.line(bad.to_string().as_bytes());
            assert!(!sample.check.unwrap().passed);
        }
        story.line(user("a", "", "Fix").as_bytes());
        story.line(begin.as_bytes());
        story.line(result.to_string().as_bytes());
        story.line(step(4, "Done", &[]).as_bytes());
        let check = story.check.as_ref().unwrap();
        assert!(check.passed && check.matches("make test") && !check.matches("make test-all"));
        story.line(step(5, "Updating code", &[("c2", "edit")]).as_bytes());
        assert!(story.check.is_none());
    }

    #[test]
    fn a_report_survives_what_is_said_when_something_wakes_the_agent_after_it() {
        let wake = serde_json::json!({"type":"custom_message","customType":"async-result",
            "timestamp":"2026-12-16T01:06:00.000Z","content":"A job ended","display":false});
        let story = told(
            "story-report",
            &[
                user("a", "", "Make it faster"),
                step(2, "Looking at it.", &[("c1", "bash")]),
                step(5, "It is 24x faster, not live yet. Can it go live?", &[]),
                wake.to_string(),
                step(6, "", &[("c2", "bash")]),
                step(7, "That was the old build. Stopping here.", &[]),
            ],
        );
        let turn = &story.turns[0];
        assert_eq!(turn.reply, "That was the old build. Stopping here.");
        let report = turn.report.as_ref().unwrap();
        assert_eq!(
            report.text,
            "It is 24x faster, not live yet. Can it go live?"
        );
        assert!(report.at < turn.reply_at);
        let ended: Vec<bool> = story.said.iter().map(|said| said.ended).collect();
        assert_eq!(ended, [false, true, true]);
        assert_eq!(story.standing, Standing::Ended);
    }

    #[test]
    fn of_a_long_run_the_remarks_with_something_in_them_stay() {
        let mut lines = vec![user("a", "", "Keep going")];
        lines.push(step(
            1,
            "The first 18 reviews all replayed.",
            &[("c", "bash")],
        ));
        let calls = [("c", "bash")];
        lines.extend((0..200).map(|n| step(2, &format!("Step {n}."), &calls)));
        let story = told("story-long-run", &lines);
        assert_eq!(story.said.len(), SAID_KEPT);
        assert_eq!(story.said[0].text, "The first 18 reviews all replayed.");
        assert_eq!(story.said[SAID_KEPT - 1].text, "Step 199.");
        assert_eq!(story.said[SAID_KEPT / 2].text, "Step 136.");
    }

    #[test]
    fn what_went_live_is_known_though_the_agent_does_not_say_it() {
        let ship = |id: &str, failed: bool, output: &str| {
            let call = serde_json::json!({"type":"message","timestamp":"2026-12-16T01:03:00.000Z",
                "message":{"role":"assistant","stopReason":"toolUse","content":[{"type":"toolCall",
                    "id":id,"name":"bash","arguments":{"command":"gh pr merge 7 && ./deploy.sh"}}]}});
            let back = serde_json::json!({"type":"message","timestamp":"2026-12-16T01:04:00.000Z",
                "message":{"role":"toolResult","toolCallId":id,"isError":failed,
                    "content":[{"type":"text","text":output}]}});
            [call.to_string(), back.to_string()]
        };
        let tried = |output: &str, failures: &[bool]| {
            let mut lines = vec![user("a", "", "Ship it")];
            for (n, failed) in failures.iter().enumerate() {
                lines.extend(ship(&format!("c{n}"), *failed, output));
            }
            let story = told("story-deeds", &lines);
            let deeds = story.deeds.iter().map(|deed| deed.text.clone());
            deeds.collect::<Vec<_>>()
        };
        assert!(tried("", &[true]).is_empty());
        assert!(tried("Merge main first\nEXIT 1", &[false]).is_empty());
        let shipped = tried("live\nEXIT 0", &[true, false, false]);
        assert_eq!(shipped, ["gh pr merge 7", "deploy.sh"]);
    }

    #[test]
    fn a_job_that_runs_on_has_not_merged_anything_yet() {
        let line = |mut entry: Value| {
            entry["timestamp"] = "2026-12-16T01:04:00.000Z".into();
            entry.to_string()
        };
        let mut lines = vec![
            user("a", "", "Ship it"),
            line(
                serde_json::json!({"type":"message","message":{"role":"assistant",
                "stopReason":"toolUse","content":[{"type":"toolCall","id":"c1","name":"bash",
                    "arguments":{"command":"make check && gh pr merge 7"}}]}}),
            ),
            line(
                serde_json::json!({"type":"message","message":{"role":"toolResult",
                "toolName":"bash","toolCallId":"c1","content":[],
                "details":{"async":{"state":"running","jobId":"make-1","type":"bash"}}}}),
            ),
        ];
        let story = told("story-jobs", &lines);
        assert!(story.deeds.is_empty() && story.open.is_empty());
        assert_eq!(story.jobs[0].what, "make check, gh pr merge 7");
        // Both ways in which an agent hears of its jobs.
        let waited = |status: &str| {
            line(
                serde_json::json!({"type":"message","message":{"role":"toolResult",
                "toolName":"wait","toolCallId":"c2","content":[],
                "details":{"op":"wait","jobs":[{"id":"make-1","status":status}]}}}),
            )
        };
        let told_of = |status: &str| {
            line(
                serde_json::json!({"type":"custom_message","customType":"async-result",
                "content":"","display":false,"details":{"jobs":[{"jobId":"make-1","status":status}]}}),
            )
        };
        lines.push(waited("running"));
        assert_eq!(told("story-jobs", &lines).jobs.len(), 1);
        for (last, deeds) in [
            (waited("completed"), 1),
            (told_of("completed"), 1),
            (waited("failed"), 0),
            (told_of("cancelled"), 0),
        ] {
            let story = told("story-jobs", &[lines.as_slice(), &[last]].concat());
            assert_eq!((story.jobs.len(), story.deeds.len()), (0, deeds));
        }
    }

    #[test]
    fn what_it_does_without_a_word_is_newer_than_its_last_words() {
        let quiet = |minute: u32, name: &str, arguments: Value| {
            serde_json::json!({"type":"message",
                "timestamp":format!("2026-12-16T01:{minute:02}:00.000Z"),
                "message":{"role":"assistant","stopReason":"toolUse","content":[
                    {"type":"toolCall","id":format!("q{minute}"),"name":name,"arguments":arguments}]}})
            .to_string()
        };
        let back = |call: &str| {
            serde_json::json!({"type":"message","timestamp":"2026-12-16T01:06:00.000Z",
                "message":{"role":"toolResult","toolName":"bash","toolCallId":call,"content":[]}})
            .to_string()
        };
        let mut lines = vec![
            user("a", "", "Compare them"),
            step(1, "Running the comparison again.", &[("c1", "bash")]),
            quiet(2, "wait", serde_json::json!({})),
            quiet(
                3,
                "todo",
                serde_json::json!({"op":"done","task":["Compare the two"]}),
            ),
            quiet(
                4,
                "bash",
                serde_json::json!({"command":"cd x; sed -n 1,9p socket.ts"}),
            ),
            quiet(5, "read", serde_json::json!({"path":"notes.md"})),
            back("c1"),
            back("q4"),
            back("q5"),
            // It stands behind another, or runs.
            quiet(6, "bash", serde_json::json!({"command":"photograph it"})),
        ];
        let since = told("story-since", &lines).since;
        assert_eq!(since.calls, 2);
        let newest: Vec<&str> = since.newest.iter().map(|call| call.text.as_str()).collect();
        assert_eq!(newest, ["sed -n 1,9p socket.ts", "read notes.md"]);
        assert_eq!(since.ticked.unwrap().text, "Compare the two");
        lines.push(step(7, "It came from the socket.", &[("c2", "bash")]));
        assert_eq!(told("story-since", &lines).since.calls, 0);
    }

    #[test]
    fn what_they_answered_on_their_screen_is_their_word_as_well() {
        let answered = |minute: u32, details: Value| {
            serde_json::json!({"type":"message","timestamp":format!("2026-12-16T01:{minute:02}:00.000Z"),
                "message":{"role":"toolResult","toolName":"ask","toolCallId":"c1","content":[],
                    "details":details}})
            .to_string()
        };
        let story = told(
            "story-answers",
            &[
                user("a", "", "Tune the phone"),
                step(1, "I need two things from you.", &[("c1", "ask")]),
                answered(
                    2,
                    serde_json::json!({"answers":[
                        {"name":"who","question":"Who uses it?","answer":"My mother"},
                        {"name":"notes","question":"Anything else?","answer":""},
                    ]}),
                ),
                step(3, "Paired.", &[("c2", "bash")]),
                answered(4, serde_json::json!({})),
            ],
        );
        let turn = &story.turns[0];
        let answers: Vec<&str> = turn.answers.iter().map(|said| said.text.as_str()).collect();
        assert_eq!(answers, ["Who uses it? → My mother"]);
        assert!(turn.answers[0].at > turn.at);
        let first = turn.first.as_ref().map(|said| said.text.as_str());
        assert_eq!(first, Some("I need two things from you."));
    }

    #[test]
    fn what_an_agent_is_in_the_middle_of_is_what_has_not_come_back() {
        let mut lines = vec![
            user("a", "", "Run the tests"),
            step(1, "Running both.", &[("c1", "bash"), ("c2", "wait")]),
            serde_json::json!({"type":"message","timestamp":"2026-12-16T01:09:00.000Z",
                "message":{"role":"toolResult","toolCallId":"c1","content":[]}})
            .to_string(),
        ];
        let story = told("story-open", &lines);
        assert_eq!(story.standing, Standing::Working);
        assert_eq!(story.open.len(), 1);
        assert_eq!(
            (story.open[0].tool.as_str(), story.open[0].what.as_str()),
            ("wait", "make test")
        );
        assert_eq!(
            story.alive_at,
            iso_utc_ms("2026-12-16T01:09:00.000Z").map(|at| at as i64)
        );
        // The process that ran it is gone.
        lines.push(r#"{"type":"custom","customType":"session_activation"}"#.to_owned());
        assert!(told("story-open", &lines).open.is_empty());
    }

    #[test]
    fn a_failure_and_the_model_that_stands_in_are_known() {
        let mut lines = vec![
            user("a", "", "Go on"),
            r#"{"type":"message","message":{"role":"assistant","stopReason":"error","errorMessage":"Connection lost","content":[]}}"#.to_owned(),
            r#"{"type":"model_change","model":"b/small:high"}"#.to_owned(),
            r#"{"type":"custom","customType":"omp-pulse-model-fallback","data":{"type":"retry_fallback_applied","from":"a/big:high","to":"b/small:high"}}"#.to_owned(),
        ];
        let story = told("story-failed", &lines);
        assert_eq!(story.standing, Standing::Failed("Connection lost".into()));
        assert_eq!(story.stand_in, Some(("big".into(), "small".into())));
        lines.push(r#"{"type":"model_change","model":"a/big:high"}"#.to_owned());
        assert_eq!(told("story-failed", &lines).stand_in, None);
    }

    #[test]
    fn what_a_chat_runs_on_is_the_last_of_each_change() {
        let mut lines = vec![
            user("a", "", "Go on"),
            r#"{"type":"model_change","model":"anthropic/claude-opus-5-6"}"#.to_owned(),
            r#"{"type":"thinking_level_change","thinkingLevel":"high","configured":"auto"}"#
                .to_owned(),
        ];
        let runs = |lines: &[String]| told("story-runs", lines).runs.told();
        assert_eq!(runs(&lines[..1]), None);
        assert_eq!(
            runs(&lines).as_deref(),
            Some("claude-opus-5-6, thinking auto (high now)")
        );
        lines.extend(
            [
                r#"{"type":"model_change","model":"openai-codex/gpt-6.3-astra"}"#,
                r#"{"type":"thinking_level_change","thinkingLevel":"xhigh","configured":"xhigh"}"#,
                r#"{"type":"service_tier_change","serviceTier":{"openai":"priority"}}"#,
            ]
            .map(str::to_owned),
        );
        assert_eq!(
            runs(&lines).as_deref(),
            Some("gpt-6.3-astra, thinking xhigh, fast")
        );
        // The tier is of one family: another model does not answer faster for it.
        lines.push(r#"{"type":"model_change","model":"anthropic/claude-opus-5-6"}"#.to_owned());
        assert_eq!(
            runs(&lines).as_deref(),
            Some("claude-opus-5-6, thinking xhigh")
        );
        lines.push(r#"{"type":"service_tier_change","serviceTier":null}"#.to_owned());
        assert!(told("story-runs", &lines).runs.tiers.is_empty());
    }

    #[test]
    fn pictures_count_however_they_are_written() {
        let text = "::: details\n<img src=\"a.png\" alt=\"Before\">\n<img src=\"b.png\">\n:::\n![After](c.png)";
        let story = told(
            "story-pictures",
            &[user("a", "", "Show me"), step(1, text, &[])],
        );
        assert_eq!(story.turns[0].pictures, 3);
    }

    #[test]
    fn an_edited_message_replaces_what_followed_the_first_one() {
        let path = scratch(
            "story-branch",
            &[
                user("a", "", "Start"),
                agent("b", "a", "Started."),
                user("c", "b", "Use JSON"),
                agent("d", "c", "Used JSON."),
                user("g", "b", "Use YAML"),
                agent("h", "g", "Used YAML."),
                r#"{"type":"model_change","id":"m","parentId":"b"}"#.to_owned(),
                user("e", "m", "Find the best format"),
                agent("f", "e", "TOML."),
            ]
            .join("\n"),
        );
        let requests: Vec<_> = read_story(&path)
            .into_iter()
            .map(|turn| turn.request)
            .collect();
        assert_eq!(requests, ["Start", "Find the best format"]);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_long_reply_keeps_its_end() {
        let text = format!("{}What do you want next?", "word ".repeat(9_000));
        let path = scratch(
            "story-long",
            &[user("a", "", "Go"), agent("b", "a", &text)].join("\n"),
        );
        let reply = &read_story(&path)[0].reply;
        assert!(reply.chars().count() < REPLY_CHARS + 60);
        assert!(reply.ends_with("What do you want next?"));
        assert!(reply.contains("characters cut"));
        let _ = std::fs::remove_file(&path);
    }
}
