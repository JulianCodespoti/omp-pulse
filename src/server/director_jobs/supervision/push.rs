//! A phone-approved set of checks on existing workers, with one optional integration barrier.
//! Work stays in the original chats. Only their tool receipts count, never claims in prose.

use super::*;
use crate::server::director_brief::time;
use crate::server::director_jobs::{ChatReport, Report, local};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Lane {
    pub path: String,
    pub check: String,
    #[serde(default)]
    pub integration: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", content = "proof", rename_all = "lowercase")]
pub(crate) enum Progress {
    Pending,
    Working,
    Waiting,
    Sent,
    Passed(u64),
    Failed,
    Drift,
    Missing,
    Decision,
    Stalled,
    Changed,
    Unknown,
    Interrupted,
    Review,
    Unavailable,
}

impl Progress {
    fn reason(self) -> &'static str {
        match self {
            Self::Pending => "Not checked yet",
            Self::Working => "Working",
            Self::Waiting => "Waiting for the other checks",
            Self::Sent => "Checkpoint sent",
            Self::Passed(_) => "Check passed",
            Self::Failed => "Check failed",
            Self::Drift => "Ran a different command",
            Self::Missing => "No current check result",
            Self::Decision => "Needs a decision",
            Self::Stalled => "No recent activity. Check whether the worker is stuck.",
            Self::Changed => "The request changed",
            Self::Unknown => "Delivery not confirmed",
            Self::Interrupted => "Work stopped unexpectedly",
            Self::Review => "Check the last reply",
            Self::Unavailable => "Cannot verify the worker",
        }
    }

    fn action(self) -> Option<Move> {
        match self {
            Self::Missing | Self::Failed => Some(Move::Verify),
            Self::Drift => Some(Move::Redirect),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Row {
    path: String,
    title: String,
    intent: String,
    turn: i64,
    #[serde(flatten)]
    progress: Progress,
}

impl Policy {
    pub(super) fn check_push(&self, watch: &Watch) -> Result<(), String> {
        if self.push.is_empty() {
            return Ok(());
        }
        let lanes = &self.push;
        if self.mode != Mode::Supervise
            || !self.events
            || !(2..=10).contains(&lanes.len())
            || self
                .moves
                .iter()
                .any(|m| !matches!(m, Move::Verify | Move::Redirect))
            || lanes.iter().filter(|l| l.integration).count() > 1
            || !matches!(watch, Watch::Chats(paths) if paths.iter().eq(lanes.iter().map(|l| &l.path)))
        {
            return Err("Choose 2 to 10 named chats, at most one integration check and only Verify or Redirect.".into());
        }
        for (i, lane) in lanes.iter().enumerate() {
            let command = &lane.check;
            if lanes[..i].iter().any(|l| l.path == lane.path)
                || lane.path.is_empty()
                || lane.path.len() > 4096
                || command.is_empty()
                || command.trim() != command
                || command.len() > 200
                || sensitive(command)
                || !command
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b" _./:-".contains(&c))
            {
                return Err("Choose each chat once. Use a short test command without secrets, quotes or shell operators.".into());
            }
        }
        Ok(())
    }

    // The endpoint has checked these against the local coding chat listing.
    // Pin now rather than at the first timer tick: even a sleeping shift must
    // not transfer its authority to a replacement request.
    pub(super) fn pin(&self) -> Result<Vec<Row>, String> {
        self.push
            .iter()
            .map(|lane| {
                let path = Path::new(&lane.path);
                if jsonl::parse_header(path).cwd.as_deref() != Some(&self.project) {
                    return Err("Choose workers in the same local project.".into());
                }
                jsonl::with_story(path, |story| {
                    let turn = human(story)
                        .and_then(|t| t.at)
                        .ok_or("Each worker needs a human request.")?;
                    Ok(Row {
                        path: lane.path.clone(),
                        title: String::new(),
                        intent: intent(story),
                        turn,
                        progress: Progress::Pending,
                    })
                })
            })
            .collect()
    }
}

/// A successful integration run that *started* before either input finished
/// could have tested old code. Even a tie is not proof of ordering.
pub(super) fn integration(current: Progress, inputs: impl Iterator<Item = Progress>) -> Progress {
    use Progress::*;
    if !matches!(current, Missing | Failed | Drift | Passed(_)) {
        return current;
    }
    let mut latest = 0;
    for input in inputs {
        let Passed(at) = input else {
            return Waiting;
        };
        latest = latest.max(at);
    }
    if matches!(current, Passed(at) if at <= latest) {
        Missing
    } else {
        current
    }
}

fn progress(
    chat: &Chat,
    story: &Story,
    moment: &Moment,
    row: &Row,
    lane: &Lane,
    action: Option<&Intervention>,
) -> Progress {
    use Progress::*;
    let Some(last) = story.turns.last() else {
        return Unavailable;
    };
    if intent(story) != row.intent || human(story).and_then(|t| t.at) != Some(row.turn) {
        return Changed;
    }
    if chat.awaiting || !chat.approval.is_empty() || !chat.question.is_empty() {
        return Decision;
    }
    if chat.unseen || chat.unsent.is_some() {
        return Unavailable;
    }
    if chat.cut_off
        || matches!(
            story.standing,
            jsonl::Standing::Aborted | jsonl::Standing::Failed(_)
        )
    {
        return Interrupted;
    }
    if let Some(a) = action {
        if !matches!(a.result, Delivery::Arrived | Delivery::Forwarded) {
            return Unknown;
        }
        if !last.generated {
            return if moment.now.saturating_sub(a.at) < 15_000 {
                Sent
            } else {
                Unknown
            };
        }
        if !last.request.starts_with(PREFIX) || time(last.at).is_none_or(|t| t < a.at) {
            return Review;
        }
    } else if last.generated {
        return Review;
    }
    if silent(chat, story, moment) {
        return Stalled;
    }
    if chat.running || chat.agents > 0 || chat.waits_for_itself || !story.jobs.is_empty() {
        return Working;
    }
    if story.standing != jsonl::Standing::Ended || last.incomplete || !story.open.is_empty() {
        // A tool result can be flushed just before the live state changes.
        return if time(story.alive_at).is_some_and(|at| moment.now.saturating_sub(at) < 15_000) {
            Working
        } else {
            Interrupted
        };
    }
    if last.reply.contains('?') || last.report.as_ref().is_some_and(|r| r.text.contains('?')) {
        return Decision;
    }
    let Some(check) = &story.check else {
        return Missing;
    };
    if !check.matches(&lane.check) {
        return Drift;
    }
    if !check.passed {
        return Failed;
    }
    let proof = if lane.integration {
        check.started
    } else {
        check.finished
    };
    if last.at.is_none_or(|at| at > check.started)
        || last.reply_at.is_none_or(|at| at < check.finished)
    {
        return Review;
    }
    time(Some(proof))
        .filter(|at| *at <= moment.now)
        .map_or(Review, Passed)
}

#[derive(Debug, PartialEq)]
pub(crate) struct Send {
    pub path: String,
    pub text: String,
    pub revision: u64,
    pub inputs: Vec<(String, u64)>,
}

impl Shift {
    fn scan(&mut self, chats: &[Chat], moment: &Moment) -> Vec<Option<u64>> {
        let mut revisions = vec![None; self.board.len()];
        for (i, (row, lane)) in self.board.iter_mut().zip(&self.policy.push).enumerate() {
            let Some(chat) = chats
                .iter()
                .find(|c| c.path == row.path && c.computer.is_empty())
            else {
                row.progress = Progress::Unavailable;
                continue;
            };
            row.title = excerpt(&chat.title, 100);
            let path = Path::new(&row.path);
            if jsonl::parse_header(path).cwd.as_deref() != Some(&self.policy.project) {
                row.progress = Progress::Unavailable;
                continue;
            }
            let action = self.actions.iter().find(|a| a.path == row.path);
            row.progress = jsonl::with_story(path, |story| {
                revisions[i] = story.revision;
                let state = progress(chat, story, moment, row, lane, action);
                if (state.action().is_some() || matches!(state, Progress::Passed(_)))
                    && story
                        .revision
                        .and_then(|revision| jsonl::reply_leaf(path, revision))
                        .is_none()
                {
                    return Progress::Review;
                }
                state
            });
        }
        if let Some(i) = self.policy.push.iter().position(|l| l.integration) {
            let inputs = self
                .board
                .iter()
                .enumerate()
                .filter(|(j, _)| *j != i)
                .map(|(_, r)| r.progress);
            self.board[i].progress = integration(self.board[i].progress, inputs);
        }
        revisions
    }

    fn capture_row(&mut self, i: usize, chat: &Chat, story: &Story, moment: &Moment) {
        let row = &self.board[i];
        let packet = format!(
            "{}: {}. Required: {}",
            chat.heading(),
            row.progress.reason(),
            self.policy.push[i].check
        );
        let mut case = Case::capture(moment.now, chat, story, &packet);
        case.baseline = index::session_cost(&chat.path);
        self.cases.insert(0, case);
        self.cases.truncate(CASES);
    }

    pub(crate) fn report(&self, reason: &str) -> Report {
        let mut report = Report {
            text: reason.into(),
            ..Report::default()
        };
        for row in &self.board {
            if !matches!(
                row.progress,
                Progress::Passed(_) | Progress::Waiting | Progress::Working | Progress::Sent
            ) {
                report.chats.push(ChatReport {
                    path: row.path.clone(),
                    title: row.title.clone(),
                    why: row.progress.reason().into(),
                    ..ChatReport::default()
                });
            }
        }
        report
    }
}

impl Job {
    pub(crate) fn local_push(&self) -> bool {
        self.shift
            .as_ref()
            .is_some_and(|s| !s.policy.push.is_empty() && s.replay.is_none())
    }

    /// Work on a private snapshot. The scheduler commits it only if neither
    /// the grant nor the evidence changed over preflight. One new action at most.
    pub(crate) fn advance(
        &mut self,
        chats: &[Chat],
        moment: &Moment,
    ) -> Result<Option<Send>, String> {
        use Progress::*;
        let now = moment.now;
        let shift = self.shift.as_mut().ok_or("Missing shift.")?;
        if shift.board.len() != shift.policy.push.len()
            || shift.board.is_empty()
            || !Path::new(&shift.policy.project).is_dir()
        {
            return Err("Check the project and workers.".into());
        }
        let prior = shift.board.clone();
        let revisions = shift.scan(chats, moment);
        if prior != shift.board {
            shift.outcomes();
        }
        shift.refresh_cost(None)?;
        let mut ready = None;
        for (i, old) in prior.iter().enumerate() {
            let row = &shift.board[i];
            let Some(chat) = chats.iter().find(|c| c.path == row.path) else {
                continue;
            };
            let action = row.progress.action().filter(|&action| {
                shift.policy.permits(action)
                    && shift.actions.len() < usize::from(shift.policy.limit)
                    && !shift.actions.iter().any(|a| a.path == row.path)
                    && ready.is_none()
            });
            if old == row && action.is_none() {
                continue;
            }
            jsonl::with_story(Path::new(&chat.path), |story| {
                shift.capture_row(i, chat, story, moment);
            });
            if let Some(action) = action {
                ready = Some((i, action, chat));
            }
        }
        if let Some(reason) = self.limit(now) {
            return Err(reason.into());
        }
        if let Some((i, action, chat)) = ready {
            let shift = self.shift.as_ref().ok_or("Missing shift.")?;
            let lane = &shift.policy.push[i];
            let command = lane.check.clone();
            let revision = revisions[i].ok_or("The worker changed.")?;
            let mut inputs = Vec::new();
            if lane.integration {
                for (j, row) in shift.board.iter().enumerate().filter(|(j, _)| *j != i) {
                    inputs.push((row.path.clone(), revisions[j].ok_or("An input changed.")?));
                }
            }
            let request = jsonl::with_story(Path::new(&chat.path), |story| {
                let s = self.shift.as_ref().ok_or("Missing shift.")?;
                if story.revision != Some(revision)
                    || intent(story) != s.board[i].intent
                    || !s.contains(chat)
                    || !self.schedule.open(&local(now))
                    || chat.running
                {
                    return Err("The worker changed.".into());
                }
                self.reserve_at(action, Some((chat, story)), now, now)
            })?
            .text;
            let handoff = if inputs.is_empty() {
                ""
            } else {
                "The prerequisite checks passed. "
            };
            let text = format!(
                "{request}\n{handoff}Within the approved task, fix outstanding failures and finish with this foreground check on its own: {command}"
            );
            return Ok(Some(Send {
                path: chat.path.clone(),
                text,
                revision,
                inputs,
            }));
        }
        if let Some(s) = &self.shift {
            if s.board.iter().all(|r| matches!(r.progress, Passed(_))) {
                self.pause("All checks passed");
            } else if !s.board.iter().any(|r| matches!(r.progress, Working | Sent))
                || s.board.iter().any(|r| {
                    matches!(
                        r.progress,
                        Decision | Stalled | Unknown | Changed | Unavailable | Interrupted
                    )
                })
            {
                self.pause("Check the workers before continuing");
            }
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Progress::*;

    #[test]
    fn no_prose_proof_no_approval_and_no_retargeting_even_at_the_same_time() {
        let lane = Lane {
            path: "worker".into(),
            check: "make test".into(),
            integration: false,
        };
        let mut story = Story {
            turns: vec![jsonl::StoryTurn {
                request: "Fix it".into(),
                at: Some(1),
                reply: "make test passed".into(),
                ..Default::default()
            }],
            standing: jsonl::Standing::Ended,
            ..Default::default()
        };
        let row = Row {
            path: lane.path.clone(),
            title: String::new(),
            intent: intent(&story),
            turn: 1,
            progress: Pending,
        };
        let check = |story: &Story, chat: &Chat| {
            progress(chat, story, &Moment::default(), &row, &lane, None)
        };
        let idle = Chat::default();
        assert_eq!(check(&story, &idle), Missing);
        assert_eq!(
            check(
                &story,
                &Chat {
                    approval: "bash".into(),
                    ..Default::default()
                }
            ),
            Decision
        );
        assert_eq!(
            check(
                &story,
                &Chat {
                    agents: 1,
                    ..Default::default()
                }
            ),
            Working
        );
        assert_eq!(
            check(
                &story,
                &Chat {
                    cut_off: true,
                    ..Default::default()
                }
            ),
            Interrupted
        );
        story.turns[0].reply = "Can I deploy?".into();
        assert_eq!(check(&story, &idle), Decision);
        story.turns[0].request = "Do something else".into();
        assert_eq!(check(&story, &idle), Changed);
        for state in [
            Waiting,
            Working,
            Decision,
            Stalled,
            Unknown,
            Review,
            Passed(1),
            Unavailable,
            Changed,
            Interrupted,
        ] {
            assert_eq!(state.action(), None);
        }
    }
}
