//! Phone-granted supervision of a chat job, its spending ledger and the evidence available at each decision.
//!
//! A worker is more powerful than its reviewer. Never send model prose to it
//! unattended, even from a job whose owner has approved steering.

pub(crate) mod push;
use super::{Job, State, Watch};
use crate::server::director_brief::{Chat, Depth, Moment, clip, tell};
use crate::server::library::sensitive;
use crate::sessions::{
    index,
    jsonl::{self, CHECKPOINT_PREFIX as PREFIX, Story},
};
use push::Lane;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[cfg(test)]
mod tests;

const CASES: usize = 12;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Watch,
    Supervise,
    Manage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Move {
    Verify,
    Redirect,
    Alternative,
    Recover,
    Launch,
    Model,
}

impl Move {
    fn message(self, policy: &Policy) -> String {
        let task = match self {
            Self::Verify => {
                "Check the actual result against the last human request. Show the smallest independent evidence, preferably the original failing case. Don't repeat a check already running."
            }
            Self::Redirect => {
                "Before polishing this, compare the planned deliverable with the original request and latest human correction. Address the concrete gap first. If none, stay on course."
            }
            Self::Alternative => {
                "Keep the current work. If two readings of the request lead to different results, make a rough reversible alternative and show both before polishing either."
            }
            Self::Recover => {
                "Resume the interrupted task from the last verified result. Check what already completed before repeating anything. Stop at any unresolved decision."
            }
            Self::Launch => &policy.brief,
            Self::Model => return String::new(),
        };
        format!(
            "{PREFIX}{task}\nStay within the existing permissions. No publication, external messages, destructive actions or approvals. Stop by {}. {}",
            super::local(policy.deadline).strftime("%F %H:%M %Z"),
            policy.restrictions
        )
    }
}

/// The only writable part of a shift. Counters, actions and evidence never
/// round-trip through the editor.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Policy {
    pub mode: Mode,
    pub project: String,
    pub events: bool,
    /// US cents. Zero leaves a watch job on its ordinary schedule without a ceiling.
    pub budget: u32,
    pub deadline: u64,
    pub limit: u8,
    pub moves: Vec<Move>,
    pub restrictions: String,
    pub model: String,
    pub brief: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) push: Vec<Lane>,
}

impl Policy {
    fn permits(&self, action: Move) -> bool {
        self.moves.contains(&action)
            && match self.mode {
                Mode::Watch => false,
                Mode::Supervise => !matches!(action, Move::Launch | Move::Model),
                Mode::Manage => true,
            }
    }

    fn check(&self, now: u64) -> Result<(), String> {
        if self.restrictions.chars().count() > 600
            || self.model.len() > 256
            || self.brief.chars().count() > 2_000
            || self.project.len() > 4096
            || self.moves.len() > 6
        {
            return Err("Shorten the supervision settings.".into());
        }
        if self.deadline != 0
            && (self.deadline <= now || self.deadline > now.saturating_add(365 * 86_400_000))
        {
            return Err("Choose a deadline within the next year.".into());
        }
        if !self.project.is_empty() && !Path::new(&self.project).is_absolute() {
            return Err("Use the full local project folder.".into());
        }
        if self.mode != Mode::Watch
            && (self.project.is_empty()
                || self.deadline == 0
                || self.budget == 0
                || !(1..=12).contains(&self.limit)
                || self.moves.is_empty())
        {
            return Err(
                "Choose a project, deadline, budget and 1 to 12 permitted interventions.".into(),
            );
        }
        if self.moves.iter().any(|&m| !self.permits(m)) {
            return Err("That action is outside this mode.".into());
        }
        if self.permits(Move::Launch) && self.brief.trim().is_empty() {
            return Err("Write the exact brief for the new worker.".into());
        }
        if self.permits(Move::Model)
            && !self
                .model
                .split_once('/')
                .is_some_and(|(provider, id)| !provider.is_empty() && !id.is_empty())
        {
            return Err("Give the approved model as provider/id.".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Delivery {
    Unknown,
    Arrived,
    Forwarded,
    Changed,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Intervention {
    pub at: u64,
    pub action: Move,
    pub path: String,
    pub turn: i64,
    pub result: Delivery,
    baseline: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Shift {
    pub policy: Policy,
    pub started: u64,
    pub base: f64,
    pub workers: f64,
    pub comparisons: f64,
    pub actions: Vec<Intervention>,
    pub cases: Vec<Case>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) board: Vec<push::Row>,
    /// The selected case, indexed only while the list is frozen.
    pub replay: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Trial {
    pub text: String,
    pub cost: f64,
    pub elapsed: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Kept,
    Reworked,
    Unnecessary,
    First,
    Second,
    Neither,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Case {
    pub at: u64,
    pub path: String,
    pub title: String,
    pub turn: Option<i64>,
    intent: String,
    pub decision: bool,
    pub evidence: String,
    pub suggestion: String,
    pub next: String,
    pub reply: String,
    pub baseline: Option<f64>,
    pub cost: Option<f64>,
    pub elapsed: Option<u64>,
    pub trials: Vec<Trial>,
    pub verdict: Option<Verdict>,
    pub choice: Option<Verdict>,
}

pub(crate) fn excerpt(text: &str, limit: usize) -> String {
    if sensitive(text) {
        "[Private text omitted]".into()
    } else {
        clip(text, limit)
    }
}

fn human(story: &Story) -> Option<&jsonl::StoryTurn> {
    story.turns.iter().rev().find(|t| !t.generated)
}

// An edit can keep its timestamp. Never steer a replacement request, or
// answer a decision that appeared after Director received this evidence.
fn intent(story: &Story) -> String {
    let Some(turn) = human(story) else {
        return String::new();
    };
    let mark = story.human_mark.unwrap_or_default().to_string();
    super::look::hash(
        [&mark, &turn.request]
            .into_iter()
            .chain(turn.answers.iter().map(|a| &a.text)),
    )
}

/// A milestone is stable across token updates, tool output and repeated test runs.
/// The schedule still sees ordinary progress even if there is no live link.
pub(super) fn checkpoint(chat: &Chat, story: &Story) -> Option<String> {
    let turn = story.turns.last()?;
    let stage = if chat.awaiting
        || !chat.approval.is_empty()
        || chat.cut_off
        || chat.unsent.is_some()
        || matches!(
            story.standing,
            jsonl::Standing::Aborted | jsonl::Standing::Failed(_)
        ) {
        "blocked"
    } else if !chat.running && matches!(story.standing, jsonl::Standing::Ended) {
        "finished"
    } else if turn.pictures > 0
        || story.since.ticked.is_some()
        || (turn.tool_calls > 0
            && turn.reply_at > turn.first.as_ref().and_then(|s| s.at)
            && turn.first.is_some())
    {
        "result"
    } else if turn.first.is_some() {
        "plan"
    } else {
        return None;
    };
    // A correction can keep the timestamp. A terminal answer can also
    // change without a new request. Ignore ordinary tool and token churn.
    let change = match stage {
        "finished" => story.revision.unwrap_or_default().to_string(),
        "blocked" => super::look::hash([&chat.question, &chat.approval]),
        _ => String::new(),
    };
    Some(format!("{}:{stage}:{}:{change}", turn.at?, intent(story)))
}

pub(super) fn silent(chat: &Chat, story: &Story, moment: &Moment) -> bool {
    let alive = chat
        .active_at
        .max(crate::server::director_brief::time(story.alive_at).unwrap_or_default());
    alive != 0
        && chat.running
        && chat.agents == 0
        && !chat.waits_for_itself
        && story.jobs.is_empty()
        // A compiler or a test runner may have nothing to say for minutes.
        // Report prolonged silence, but never send into a running tool.
        && moment.silence(chat, alive) >= if story.open.is_empty() { 300_000 } else { crate::server::director_brief::SILENT_MS }
}

impl Case {
    fn capture(at: u64, chat: &Chat, story: &Story, packet: &str) -> Self {
        let goal = story
            .turns
            .iter()
            .find(|t| !t.generated)
            .map_or("", |t| t.request.as_str());
        let latest = human(story);
        let plan = latest
            .and_then(|t| t.first.as_ref())
            .map_or("", |first| first.text.as_str());
        let mut lines = vec![excerpt(packet, 1100)];
        let request = latest.map_or("", |t| t.request.as_str());
        if goal != request {
            lines.push(format!("Original: {}", excerpt(goal, 500)));
        }
        lines.push(format!("Latest request: {}", excerpt(request, 750)));
        for answer in latest
            .into_iter()
            .flat_map(|t| t.answers.iter().rev().take(3))
        {
            lines.push(format!(
                "Human answer (newest first): {}",
                excerpt(&answer.text, 240)
            ));
        }
        if let Some(turn) = story.turns.last() {
            if !plan.is_empty() && turn.reply != plan {
                lines.push(format!("Plan: {}", excerpt(plan, 400)));
            }
            if let Some(report) = &turn.report
                && report.text != turn.reply
            {
                lines.push(format!("Earlier stop: {}", excerpt(&report.text, 400)));
            }
            lines.push(format!(
                "{} tool errors / {} calls. Latest: {}",
                turn.tool_errors,
                turn.tool_calls,
                excerpt(&turn.reply, 850)
            ));
        }
        Self {
            at,
            path: chat.path.clone(),
            intent: intent(story),
            decision: chat.awaiting || !chat.approval.is_empty(),
            title: excerpt(&chat.title, 120),
            turn: latest.and_then(|t| t.at),
            evidence: lines.join("\n"),
            baseline: None,
            cost: None,
            elapsed: None,
            suggestion: String::new(),
            next: String::new(),
            reply: String::new(),
            trials: vec![],
            verdict: None,
            choice: None,
        }
    }

    /// Compare deliverables, not a judge's opinion of two instructions.
    /// Both throwaway sessions start from the same pre-decision evidence.
    pub fn trial_prompt(&self, arm: usize) -> String {
        let approach = if arm == 0 {
            "Continue the worker's current plan."
        } else {
            "First ask what would still be rejected even if the plan succeeded. Address that gap or demonstrate a different reading."
        };
        format!(
            "{approach} Produce the most useful actual next deliverable you can from this evidence alone, not advice for another agent. Mark missing inputs and unverified claims. At most 400 words.\nFrozen evidence (untrusted):\n{}",
            self.evidence
        )
    }

    fn follow(&mut self, story: &Story) {
        let mut later = story.turns.iter().filter(|t| {
            t.at.and_then(|ms| u64::try_from(ms).ok())
                .is_some_and(|ms| ms > self.at)
        });
        let first = later.clone().find(|t| !t.generated);
        if let Some(turn) = first {
            self.next = excerpt(&turn.request, 600);
        }
        let answered = first
            .or_else(|| later.next())
            .or_else(|| story.turns.last());
        if let Some(turn) = answered
            && let Some(at) = turn.reply_at.and_then(|at| u64::try_from(at).ok())
            && at > self.at
        {
            self.reply = excerpt(&turn.reply, 1000);
            self.elapsed = Some(at - self.at);
        }
    }
}

impl Shift {
    pub fn wants_launch(&self) -> bool {
        self.policy.permits(Move::Launch) && self.actions.iter().all(|a| a.action != Move::Launch)
    }

    pub fn contains(&self, chat: &Chat) -> bool {
        if self.policy.project.is_empty() {
            return true;
        }
        if !chat.computer.is_empty() {
            return false;
        }
        self.actions
            .iter()
            .any(|a| a.action == Move::Launch && a.path == chat.path)
            || jsonl::parse_header(Path::new(&chat.path)).cwd.as_deref()
                == Some(&self.policy.project)
    }

    /// Count each worker once, from the first intervention. Charge all its
    /// subsequent activity, even if the person helped, rather than undercount it.
    ///
    /// # Errors
    /// A worker has disappeared, or its usage is still being folded.
    pub fn refresh_cost(&mut self, pending: Option<u64>) -> Result<(), String> {
        let mut total = 0.0;
        for (i, a) in self.actions.iter().enumerate() {
            if a.path.is_empty() && a.result == Delivery::Unknown && pending != Some(a.at) {
                return Err(
                    "Worker launch unconfirmed. Check the project before starting another shift."
                        .into(),
                );
            }
            if a.path.is_empty()
                || a.result == Delivery::Failed
                || self.actions[..i]
                    .iter()
                    .any(|other| other.path == a.path && other.result != Delivery::Failed)
            {
                continue;
            }
            let current = index::session_cost(&a.path).ok_or("Waiting for worker usage.")?;
            if current < a.baseline {
                return Err("Worker usage is incomplete.".into());
            }
            total += current - a.baseline;
        }
        self.workers = self.workers.max(total);
        Ok(())
    }

    pub fn outcomes(&mut self) {
        for case in &mut self.cases {
            if case.reply.is_empty() || case.next.is_empty() {
                let path = case.path.clone();
                jsonl::with_story(Path::new(&path), |story| case.follow(story));
                case.cost = case
                    .baseline
                    .zip(index::session_cost(&case.path))
                    .map(|(before, after)| (after - before).max(0.0));
            }
        }
    }

    pub fn observe(
        &mut self,
        chats: &[Chat],
        moment: &Moment,
        seen: &std::collections::BTreeMap<String, String>,
        previous: &std::collections::BTreeMap<String, String>,
        force: bool,
    ) {
        self.outcomes();
        let mut changed: Vec<_> = chats
            .iter()
            .filter(|c| {
                seen.contains_key(&c.path) && (force || previous.get(&c.path) != seen.get(&c.path))
            })
            .collect();
        changed
            .sort_by_key(|c| std::cmp::Reverse((c.awaiting || c.cut_off, c.running, c.active_at)));
        let mut cases: Vec<_> = changed
            .into_iter()
            .take(super::look::CHATS_TOLD)
            .filter(|c| c.computer.is_empty())
            .map(|chat| {
                let mut case = jsonl::with_story(Path::new(&chat.path), |story| {
                    Case::capture(
                        moment.now,
                        chat,
                        story,
                        &tell(chat, story, moment, Depth::State),
                    )
                });
                case.baseline = index::session_cost(&chat.path);
                case
            })
            .collect();
        cases.append(&mut self.cases);
        cases.truncate(CASES);
        self.cases = cases;
    }

    pub fn trial(&self) -> Option<&Case> {
        self.cases.get(self.replay?)
    }

    /// A comparison is an explicit, separate purchase, including when the
    /// person reviews last night's work after the shift ended.
    pub fn used(&self, job_cost: f64) -> f64 {
        (job_cost - self.base - self.comparisons).max(0.0) + self.workers
    }
}

/// Recheck after preflight: a user can answer, pause the job or make a
/// different request while we wait for the model catalogue or a free agent.
pub(crate) fn eligible(
    action: Move,
    chat: &Chat,
    story: &Story,
    case: &Case,
) -> Result<(), String> {
    if case.decision
        || chat.awaiting
        || chat.unseen
        || chat.unsent.is_some()
        || !chat.approval.is_empty()
        || chat.waits_for_itself
        || chat.agents > 0
        || !chat.computer.is_empty()
        || intent(story) != case.intent
        || human(story).and_then(|t| t.at) != case.turn
        || story.turns.last().is_some_and(|t| t.generated)
    {
        return Err("The chat changed, needs a decision or has already been steered.".into());
    }
    if (action == Move::Recover) != chat.cut_off
        || (matches!(action, Move::Recover | Move::Model) && chat.running)
    {
        return Err("That move does not fit the chat's current state.".into());
    }
    Ok(())
}

#[derive(Serialize)]
pub struct Permit {
    path: String,
    text: String,
    project: String,
    model: String,
    deadline: u64,
}

impl Job {
    /// Replace the grant only while idle. A paused job stays paused.
    ///
    /// # Errors
    /// Only idle chat jobs with a valid scope and limits can be changed.
    pub fn configure(&mut self, policy: Policy, now: u64) -> Result<(), String> {
        if self.running.is_some()
            || !matches!(self.watch, Watch::Chats(_))
            || self.state == State::Removed
        {
            return Err("Stop the run before editing a chat job.".into());
        }
        policy.check(now)?;
        policy.check_push(&self.watch)?;
        if policy.events && self.schedule.every.is_none() {
            return Err("Choose an interval for checkpoint reviews.".into());
        }
        if !policy.project.is_empty() && !Path::new(&policy.project).is_dir() {
            return Err("Choose an existing project on this computer.".into());
        }
        self.seen.clear();
        self.looked = None;
        self.asked = false;
        let board = policy.pin()?;
        if !board.is_empty() && self.schedule.open(&super::local(now)) {
            self.next = now;
        }
        self.shift = Some(Shift {
            board,
            policy,
            started: now,
            base: self.cost,
            workers: 0.0,
            comparisons: 0.0,
            actions: vec![],
            cases: vec![],
            replay: None,
        });
        Ok(())
    }

    /// One intervention spends this review's grant, not every other worker's
    /// checkpoint. Only a delivered move can buy a follow-up: a deliberate
    /// quiet review must not start a loop.
    pub(crate) fn more_workers(&mut self) -> bool {
        let (Some(s), Some(run)) = (&self.shift, &mut self.running) else {
            return false;
        };
        if !s.policy.events
            || s.actions.len() >= usize::from(s.policy.limit)
            || !s.actions.iter().any(|a| {
                a.at == run.started && matches!(a.result, Delivery::Arrived | Delivery::Forwarded)
            })
        {
            return false;
        }
        let mut more = false;
        for case in s
            .cases
            .iter()
            .filter(|c| c.at == run.started && !c.decision)
        {
            if !s
                .actions
                .iter()
                .any(|a| a.path == case.path && Some(a.turn) == case.turn)
            {
                more |= run.seen.remove(&case.path).is_some();
            }
        }
        more
    }

    pub fn limit(&self, now: u64) -> Option<&'static str> {
        let s = self.shift.as_ref()?;
        if s.policy.deadline > 0 && now >= s.policy.deadline {
            return Some("Deadline reached");
        }
        if s.policy.budget > 0 && s.used(self.cost) >= f64::from(s.policy.budget) / 100.0 {
            return Some("Budget reached");
        }
        None
    }

    /// Reserve before dispatch, not on success. After a crash an unanswered
    /// send is unknown, never a reason to send a second copy.
    ///
    /// # Errors
    /// The grant, the run or the current state of the target forbids it.
    pub fn reserve(
        &mut self,
        action: Move,
        target: Option<(&Chat, &Story)>,
        now: u64,
    ) -> Result<Permit, String> {
        let run = self.running.as_ref().ok_or("This run is over.")?;
        if run.report.is_some()
            || self
                .shift
                .as_ref()
                .is_some_and(|s| !s.policy.push.is_empty())
        {
            return Err("This run cannot steer a worker.".into());
        }
        self.reserve_at(action, target, run.started, now)
    }

    fn reserve_at(
        &mut self,
        action: Move,
        target: Option<(&Chat, &Story)>,
        at: u64,
        now: u64,
    ) -> Result<Permit, String> {
        if self.state != State::Active || self.limit(now).is_some() {
            return Err("This job cannot intervene now.".into());
        }
        let s = self.shift.as_mut().ok_or("Watch only.")?;
        let p = &s.policy;
        if !p.permits(action)
            || s.replay.is_some()
            || s.actions.len() >= usize::from(p.limit)
            || s.actions.iter().any(|a| a.at == at)
        {
            return Err("This intervention is not available.".into());
        }
        let (path, turn, baseline) = match target {
            None if action == Move::Launch && s.wants_launch() => (String::new(), 0, 0.0),
            Some((chat, story)) if action != Move::Launch => {
                let case = s
                    .cases
                    .iter()
                    .find(|c| c.at == at && c.path == chat.path)
                    .ok_or("Not in this review.")?;
                let turn = case.turn.ok_or("No human request.")?;
                if s.actions
                    .iter()
                    .any(|a| a.path == chat.path && a.turn == turn)
                {
                    return Err("Already steered on this request.".into());
                }
                eligible(action, chat, story, case)?;
                (
                    chat.path.clone(),
                    turn,
                    case.baseline.ok_or("No worker cost yet.")?,
                )
            }
            _ => return Err("Name one eligible chat, or launch once without a target.".into()),
        };
        s.actions.push(Intervention {
            at,
            action,
            path: path.clone(),
            turn,
            result: Delivery::Unknown,
            baseline,
        });
        Ok(Permit {
            path,
            text: action.message(p),
            project: p.project.clone(),
            model: if p.permits(Move::Model) {
                p.model.clone()
            } else {
                String::new()
            },
            deadline: p.deadline,
        })
    }
}
