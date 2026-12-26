//! The messages Director drafted, and what the person did with each.
//!
//! What became of a draft is read from the chat it was for, not reported by
//! whoever sent it: a draft sent with the button, by Director, pasted on the
//! computer or typed again is the same line in that chat's file. So the record
//! cannot flatter Director, and nothing has to run while nobody is asking.

use super::director_memory::plain;
use crate::sessions::jsonl::StoryTurn;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

/// Drafts looked at. Older ones are history nobody opens.
const RECENT: usize = 60;
const DRAFT_CHARS: usize = 12_000;
const REPLY_CHARS: usize = 1_200;
const NEXT_CHARS: usize = 600;
/// A draft nobody sent in this time is not going to be sent.
const UNUSED_AFTER_MS: u64 = 7 * 24 * 60 * 60 * 1000;
/// Shared words (of all words in either text) from which a sent message is the
/// draft with changes, not another message.
const REWORDED: f64 = 0.5;

static WRITES: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Fate {
    /// Nothing has been sent to that chat since.
    Waiting,
    /// Sent word for word.
    Sent,
    /// Sent with changes.
    Reworded,
    /// Something else was sent instead.
    Other,
    /// Director had to write another one first.
    Redrafted,
    Unused,
}

/// What came of a draft.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub fate: Fate,
    /// What was sent, when it was not the draft itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<i64>,
    /// How the agent's turn ended, and what the person said to that.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reply: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub next: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub id: String,
    pub at: u64,
    pub session: String,
    pub title: String,
    pub text: String,
    /// The rules Director says it followed.
    #[serde(default)]
    pub rules: Vec<String>,
    /// When the person last wrote to Director before this. Two drafts with the
    /// same time are Director's second thoughts, not a correction.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asked_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<Outcome>,
    /// It can still be sent. Worked out by `review`, never in the file.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub open: bool,
}

/// A line of the file: a draft, or later what came of it.
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Row {
    Drafted(Draft),
    Settled { id: String, outcome: Outcome },
}

/// How often the first draft was the message that went out.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Score {
    /// Times Director was asked for a message and one was sent.
    pub asked: usize,
    /// Of those, sent as first written, without a word from the person.
    pub first: usize,
}

pub fn file(state_dir: &Path) -> PathBuf {
    state_dir.join("director").join("drafts.jsonl")
}

fn read(state_dir: &Path) -> Vec<Draft> {
    let Ok(text) = fs::read_to_string(file(state_dir)) else {
        return Vec::new();
    };
    let mut drafts: Vec<Draft> = Vec::new();
    for line in text.lines() {
        match serde_json::from_str(line) {
            Ok(Row::Drafted(draft)) => drafts.push(draft),
            Ok(Row::Settled { id, outcome }) => {
                if let Some(draft) = drafts.iter_mut().rev().find(|draft| draft.id == id) {
                    draft.outcome = Some(outcome);
                }
            }
            Err(_) => {}
        }
    }
    drafts
}

/// Record a draft before the person sees it.
///
/// # Errors
///
/// A sentence saying why it was not recorded.
pub fn add(
    state_dir: &Path,
    session: String,
    title: String,
    text: &str,
    rules: Vec<String>,
    asked_at: Option<i64>,
) -> Result<Draft, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("The message is empty.".into());
    }
    if text.chars().count() > DRAFT_CHARS {
        return Err(format!(
            "The message is longer than {DRAFT_CHARS} characters."
        ));
    }
    let _one_at_a_time = WRITES.lock().unwrap_or_else(PoisonError::into_inner);
    let draft = Draft {
        id: format!("d{}", read(state_dir).len() + 1),
        at: crate::telemetry::now_ms(),
        session,
        title,
        text: text.to_owned(),
        rules,
        asked_at,
        outcome: None,
        open: false,
    };
    super::director_memory::append(&file(state_dir), &Row::Drafted(draft.clone()))?;
    Ok(draft)
}

/// The recent drafts, newest first, with what came of each. `story` reads a
/// chat; one is read only while a draft for it is not settled. `None`: it is on a
/// computer that has not answered, so what came of the draft is not known.
pub fn review(
    state_dir: &Path,
    now: u64,
    mut story: impl FnMut(&str) -> Option<Vec<StoryTurn>>,
) -> (Vec<Draft>, Score) {
    let mut drafts = read(state_dir);
    let older = drafts.len().saturating_sub(RECENT);
    drafts.drain(..older);
    let mut chats: HashMap<String, Option<Vec<StoryTurn>>> = HashMap::new();
    let mut settled = Vec::new();
    for at in 0..drafts.len() {
        let draft = &drafts[at];
        let until = drafts[at + 1..]
            .iter()
            .find(|later| later.session == draft.session)
            .map(|later| later.at);
        // A question in that chat took the Send button from a draft that was still
        // wanted. So one that something else was sent instead of stays open, until a
        // newer one replaces it or it is too old, and what came of it is not final.
        let fresh = until.is_none() && now.saturating_sub(draft.at) <= UNUSED_AFTER_MS;
        if let Some(outcome) = &draft.outcome
            && !(fresh && outcome.fate == Fate::Other)
        {
            continue;
        }
        let turns = chats
            .entry(draft.session.clone())
            .or_insert_with(|| story(&draft.session));
        let (outcome, done) = came_of(draft, until, turns.as_deref().unwrap_or_default(), now);
        let done = done && turns.is_some();
        let open = fresh && matches!(outcome.fate, Fate::Waiting | Fate::Other);
        if done && !open {
            settled.push(Row::Settled {
                id: draft.id.clone(),
                outcome: outcome.clone(),
            });
        }
        drafts[at].outcome = Some(outcome);
        drafts[at].open = open;
    }
    if !settled.is_empty() {
        let _one_at_a_time = WRITES.lock().unwrap_or_else(PoisonError::into_inner);
        for row in settled {
            // Not saved, it is worked out again next time.
            let _ = super::director_memory::append(&file(state_dir), &row);
        }
    }
    let score = score(&drafts);
    drafts.reverse();
    (drafts, score)
}

/// What came of `draft`, and whether that is all there will be to say.
fn came_of(draft: &Draft, until: Option<u64>, turns: &[StoryTurn], now: u64) -> (Outcome, bool) {
    let fate = |fate| Outcome {
        fate,
        sent: None,
        sent_at: None,
        reply: String::new(),
        next: String::new(),
    };
    let drafted = plain(&draft.text);
    let between = |at: i64| {
        u64::try_from(at).is_ok_and(|at| at >= draft.at && until.is_none_or(|until| at < until))
    };
    let same = |turn: &StoryTurn| {
        let wrote = plain(&turn.request);
        if drafted == wrote {
            Fate::Sent
        } else if overlap(&drafted, &wrote) >= REWORDED {
            Fate::Reworded
        } else {
            Fate::Other
        }
    };
    // The draft can follow something else that they wrote there first.
    let since = || (0..turns.len()).filter(|&at| turns[at].at.is_some_and(between));
    let sent = since().map(|at| (at, same(&turns[at])));
    let sent = sent.reduce(|first, later| match first.1 {
        Fate::Other if later.1 != Fate::Other => later,
        _ => first,
    });
    let Some((at, same)) = sent else {
        return if until.is_some() {
            (fate(Fate::Redrafted), true)
        } else if now.saturating_sub(draft.at) > UNUSED_AFTER_MS {
            (fate(Fate::Unused), true)
        } else {
            (fate(Fate::Waiting), false)
        };
    };
    let turn = &turns[at];
    let next = turns.get(at + 1);
    let outcome = Outcome {
        fate: same,
        sent: (same != Fate::Sent).then(|| end(&turn.request, REPLY_CHARS)),
        sent_at: turn.at,
        reply: end(&turn.reply, REPLY_CHARS),
        next: next.map_or_else(String::new, |next| end(&next.request, NEXT_CHARS)),
    };
    (outcome, next.is_some())
}

fn end(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_owned();
    }
    let kept: String = text.chars().skip(count - max).collect();
    format!("... {kept}")
}

fn overlap(a: &str, b: &str) -> f64 {
    let a: HashSet<&str> = a.split(' ').collect();
    let b: HashSet<&str> = b.split(' ').collect();
    let shared = a.intersection(&b).count();
    let all = a.union(&b).count();
    if all == 0 {
        return 0.0;
    }
    shared as f64 / all as f64
}

fn score(drafts: &[Draft]) -> Score {
    let mut score = Score::default();
    // The chats a message is being worked out for, and what each was last asked at.
    let mut open: HashMap<&str, Option<i64>> = HashMap::new();
    let mut corrected: HashSet<&str> = HashSet::new();
    for draft in drafts {
        let session = draft.session.as_str();
        if open
            .insert(session, draft.asked_at)
            .is_some_and(|before| before.is_none() || before != draft.asked_at)
        {
            corrected.insert(session);
        }
        match draft.outcome.as_ref().map(|outcome| outcome.fate) {
            Some(fate @ (Fate::Sent | Fate::Reworded | Fate::Other)) => {
                score.asked += 1;
                if !corrected.remove(session) && fate == Fate::Sent {
                    score.first += 1;
                }
                open.remove(session);
            }
            Some(Fate::Unused) => {
                open.remove(session);
                corrected.remove(session);
            }
            _ => {}
        }
    }
    score
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(at: i64, request: &str, reply: &str) -> StoryTurn {
        StoryTurn {
            at: Some(at),
            request: request.into(),
            reply: reply.into(),
            ..StoryTurn::default()
        }
    }

    struct Dir(PathBuf);
    impl Dir {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("pulse-drafts-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            Self(dir)
        }
        /// Drafts at given times, which `add` takes from the clock.
        fn with(self, rows: &[(u64, &str, &str)]) -> Self {
            for (at, session, text) in rows {
                let draft = add(
                    &self.0,
                    (*session).into(),
                    String::new(),
                    text,
                    Vec::new(),
                    None,
                );
                let mut draft = draft.unwrap();
                draft.at = *at;
                // The newest row of an id does not replace the draft, so the
                // file is written again with the times wanted.
                let mut drafts = read(&self.0);
                *drafts.last_mut().unwrap() = draft;
                fs::remove_file(file(&self.0)).unwrap();
                for draft in drafts {
                    super::super::director_memory::append(&file(&self.0), &Row::Drafted(draft))
                        .unwrap();
                }
            }
            self
        }
        fn fates(&self, now: u64, turns: &[StoryTurn]) -> (Vec<Fate>, Score) {
            let (drafts, score) = review(&self.0, now, |_| Some(turns.to_vec()));
            let fates = drafts.iter().rev();
            (
                fates.map(|d| d.outcome.as_ref().unwrap().fate).collect(),
                score,
            )
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn the_chat_says_what_became_of_each_draft() {
        let dir = Dir::new("fates").with(&[
            (100, "/a", "Do these five steps"),
            (200, "/a", "Make it fast, and prove it."),
            (400, "/a", "Check it on an unseen client before you go on"),
            (600, "/a", "Stop here"),
            (800, "/a", "Carry on"),
        ]);
        let turns = [
            turn(50, "Earlier", "Done."),
            turn(300, "Make it fast and prove it", "It is 40x faster."),
            turn(
                500,
                "Check it on two unseen clients before you go on",
                "Both hold.",
            ),
            turn(700, "Now the tablet", "On it."),
        ];
        let (fates, score) = dir.fates(900, &turns);
        assert_eq!(
            fates,
            [
                Fate::Redrafted,
                Fate::Sent,
                Fate::Reworded,
                Fate::Other,
                Fate::Waiting
            ]
        );
        // Three messages went out; none was the first draft as written.
        assert_eq!(score, Score { asked: 3, first: 0 });
    }

    #[test]
    fn a_second_thought_is_not_a_correction() {
        let draft = |at, asked_at, fate| Draft {
            id: String::new(),
            at,
            session: "/a".into(),
            title: String::new(),
            text: String::new(),
            rules: Vec::new(),
            asked_at,
            outcome: Some(Outcome {
                fate,
                sent: None,
                sent_at: None,
                reply: String::new(),
                next: String::new(),
            }),
            open: false,
        };
        let after = |second| {
            score(&[
                draft(10, Some(1), Fate::Redrafted),
                draft(20, second, Fate::Sent),
                draft(30, Some(25), Fate::Sent),
            ])
        };
        assert_eq!(after(Some(1)), Score { asked: 2, first: 2 });
        assert_eq!(after(Some(15)), Score { asked: 2, first: 1 });
    }

    #[test]
    fn a_settled_draft_is_kept_and_its_chat_not_read_again() {
        let dir = Dir::new("settled").with(&[(100, "/a", "Prove it")]);
        let turns = [
            turn(200, "Prove it", "Here are the numbers."),
            turn(300, "Great, ship it", ""),
        ];
        assert_eq!(dir.fates(400, &turns).1, Score { asked: 1, first: 1 });
        let (drafts, _) = review(&dir.0, 500, |_| panic!("read again"));
        let outcome = drafts[0].outcome.as_ref().unwrap();
        assert_eq!(outcome.reply, "Here are the numbers.");
        assert_eq!(outcome.next, "Great, ship it");
    }

    #[test]
    fn another_message_does_not_take_a_draft_away() {
        let dir = Dir::new("open").with(&[(100, "/a", "Prove it on unseen data")]);
        let asked = turn(200, "Is this live?", "Yes.");
        let thanked = turn(300, "Thanks", "");
        let turns = [asked, thanked, turn(400, "Prove it on unseen data", "")];
        let look = |now, turns: &[StoryTurn]| {
            let draft = review(&dir.0, now, |_| Some(turns.to_vec())).0.remove(0);
            let outcome = draft.outcome.unwrap();
            (outcome.fate, draft.open, outcome.sent)
        };
        let instead = Some("Is this live?".to_owned());
        let stands = (Fate::Other, true, instead.clone());
        assert_eq!(look(350, &turns[..2]), stands);
        // Sent after all, it is not offered again.
        assert_eq!(look(450, &turns), (Fate::Sent, false, None));
        // A record from when that was final.
        let row = r#"{"id":"d1","outcome":{"fate":"other","sent":"Is this live?"}}"#;
        super::super::director_memory::append(
            &file(&dir.0),
            &serde_json::from_str::<Row>(row).unwrap(),
        )
        .unwrap();
        assert_eq!(look(350, &turns[..2]), stands);
        let late = 101 + UNUSED_AFTER_MS;
        assert_eq!(look(late, &turns[..2]), (Fate::Other, false, instead));
    }

    #[test]
    fn a_draft_nobody_sends_stops_waiting() {
        let dir = Dir::new("unused").with(&[(100, "/a", "Prove it")]);
        assert_eq!(dir.fates(200, &[]).0, [Fate::Waiting]);
        let (fates, score) = dir.fates(200 + UNUSED_AFTER_MS, &[]);
        assert_eq!((fates, score), (vec![Fate::Unused], Score::default()));
    }
}
