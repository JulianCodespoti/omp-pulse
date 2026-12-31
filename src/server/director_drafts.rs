//! The messages Director drafted, and what the person did with each.
//!
//! What became of a draft is read from the chat it was for, not reported by
//! whoever sent it: a draft sent with the button, by Director, pasted on the
//! computer or typed again is the same line in that chat's file. So the record
//! cannot flatter Director, and nothing has to run while nobody is asking.

use super::director_memory::plain;
use crate::sessions::jsonl::StoryTurn;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{self, BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::SystemTime;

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

// One ledger per daemon, under the same lock as id allocation and settlement.
// The file remains authoritative across restarts and restores.
static LEDGER: LazyLock<Mutex<Ledger>> = LazyLock::new(|| Mutex::new(Ledger::default()));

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
    /// They no longer want this suggestion. Independent of what was sent.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dismissed: bool,
    /// It can still be sent. Worked out by `review`, never in the file.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub open: bool,
}

/// A dismissal can race a review. Separate rows keep either write from undoing the other.
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Row {
    Drafted(Draft),
    Settled { id: String, outcome: Outcome },
    Visibility { id: String, dismissed: bool },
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

#[derive(Default)]
struct Ledger {
    path: PathBuf,
    stamp: Option<(u64, SystemTime)>,
    complete: bool,
    total: usize,
    recent: VecDeque<Draft>,
}

impl Ledger {
    fn apply(&mut self, row: Row) {
        match row {
            Row::Drafted(draft) => {
                self.total += 1;
                if self.recent.len() == RECENT {
                    self.recent.pop_front();
                }
                self.recent.push_back(draft);
            }
            Row::Settled { id, outcome } => {
                // A settlement never brings an older draft back into the window.
                if let Some(draft) = self.recent.iter_mut().rev().find(|draft| draft.id == id) {
                    draft.outcome = Some(outcome);
                }
            }
            Row::Visibility { id, dismissed } => {
                if let Some(draft) = self.recent.iter_mut().rev().find(|draft| draft.id == id) {
                    draft.dismissed = dismissed;
                }
            }
        }
    }

    fn load(&mut self, path: PathBuf) -> io::Result<()> {
        let meta = match fs::metadata(&path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                *self = Self {
                    path,
                    complete: true,
                    ..Self::default()
                };
                return Ok(());
            }
            Err(error) => return Err(error),
        };
        let stamp = meta.modified().ok().map(|time| (meta.len(), time));
        if self.path == path && stamp.is_some() && self.stamp == stamp {
            return Ok(());
        }
        // Only our own writes are known appends. A larger replacement can
        // change the very first draft, so replay unknown changes from scratch.
        let mut input = BufReader::new(fs::File::open(&path)?);
        let mut next = Self {
            path,
            stamp,
            complete: true,
            ..Self::default()
        };
        let mut line = String::new();
        loop {
            line.clear();
            if input.read_line(&mut line)? == 0 {
                break;
            }
            next.complete = line.ends_with('\n');
            if let Ok(row) = serde_json::from_str(&line) {
                next.apply(row);
            }
        }
        *self = next;
        Ok(())
    }

    fn append(&mut self, row: Row) -> Result<(), String> {
        if !self.complete {
            return Err(
                "The last draft record is incomplete. Check drafts.jsonl before saving.".into(),
            );
        }
        // Never publish an uncommitted outcome. A partial write or unexpected
        // length forces a fresh read next time rather than guessing the next id.
        let before = self.stamp.take().map_or(0, |(len, _)| len);
        let written = super::director_memory::append(&self.path, &row)?;
        self.apply(row);
        if let Ok(meta) = fs::metadata(&self.path)
            && meta.len() == before + written
        {
            self.stamp = meta.modified().ok().map(|time| (meta.len(), time));
        }
        Ok(())
    }
}

fn read(state_dir: &Path) -> Vec<Draft> {
    let mut ledger = LEDGER.lock().unwrap_or_else(PoisonError::into_inner);
    if ledger.load(file(state_dir)).is_err() {
        return Vec::new();
    }
    // Only durable rows are cached. Re-evaluate open drafts against the
    // clock and chat outside the lock, even when the file hasn't changed.
    ledger.recent.iter().cloned().collect()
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
    let mut ledger = LEDGER.lock().unwrap_or_else(PoisonError::into_inner);
    ledger
        .load(file(state_dir))
        .map_err(|error| format!("Drafts could not be read: {error}"))?;
    let draft = Draft {
        id: format!("d{}", ledger.total + 1),
        at: crate::telemetry::now_ms(),
        session,
        title,
        text: text.to_owned(),
        rules,
        asked_at,
        outcome: None,
        dismissed: false,
        open: false,
    };
    ledger.append(Row::Drafted(draft.clone()))?;
    Ok(draft)
}

/// Hide or restore exactly the suggestion the person saw. Undo never makes a
/// draft sendable: freshness, newer drafts and the actual chat still decide.
///
/// # Errors
/// Returns an error if the record changed or the choice could not be saved.
pub fn set_dismissed(state_dir: &Path, id: &str, at: u64, dismissed: bool) -> Result<(), String> {
    let mut ledger = LEDGER.lock().unwrap_or_else(PoisonError::into_inner);
    ledger
        .load(file(state_dir))
        .map_err(|error| format!("Drafts could not be read: {error}"))?;
    let draft = ledger
        .recent
        .iter()
        .rev()
        .find(|draft| draft.id == id && draft.at == at)
        .ok_or("Draft not found. Refresh and try again.")?;
    if draft.dismissed == dismissed {
        return Ok(());
    }
    ledger.append(Row::Visibility {
        id: id.to_owned(),
        dismissed,
    })
}

/// The recent drafts, newest first, with what came of each. `story` reads a
/// chat; one is read only while a draft for it is not settled. `None`: it is on a
/// computer that has not answered, so what came of the draft is not known.
/// Also return the computers whose stories could still change the answer.
pub fn review(
    state_dir: &Path,
    now: u64,
    mut story: impl FnMut(&str) -> Option<Vec<StoryTurn>>,
) -> (Vec<Draft>, Score, HashSet<String>) {
    let mut drafts = read(state_dir);
    let mut refresh = HashSet::new();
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
        } else if let Some((id, _)) = super::computers::elsewhere(&draft.session) {
            refresh.insert(id.to_owned());
        }
        drafts[at].outcome = Some(outcome);
        drafts[at].open = open && !drafts[at].dismissed;
    }
    if !settled.is_empty() {
        let mut ledger = LEDGER.lock().unwrap_or_else(PoisonError::into_inner);
        if ledger.load(file(state_dir)).is_ok() {
            for row in settled {
                // Not saved, it is worked out again next time. Don't append
                // anything else after a potentially torn write.
                if ledger.append(row).is_err() {
                    break;
                }
            }
        }
    }
    let score = score(&drafts);
    drafts.reverse();
    (drafts, score, refresh)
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
            let (drafts, score, _) = review(&self.0, now, |_| Some(turns.to_vec()));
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
    fn the_window_counts_older_drafts_but_only_scores_recent_ones() {
        let dir = Dir::new("window");
        let path = file(&dir.0);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let row = |id| {
            let session = format!("/chat/{id}");
            json_line(serde_json::json!({
                "id":format!("d{id}"), "at":id, "session": session,
                "title":"fixture", "text":"Send it"
            }))
        };
        fn json_line(row: serde_json::Value) -> String {
            format!("{row}\n")
        }
        let mut text: String = (1..=RECENT + 1).map(row).collect();
        text.push_str("not json\n");
        for id in [1, 2] {
            text.push_str(&json_line(serde_json::json!({
                "id":format!("d{id}"), "outcome":{"fate":"sent"}
            })));
        }
        fs::write(&path, &text).unwrap();
        let (drafts, score, _) = review(&dir.0, 100, |_| None);
        assert_eq!(drafts.len(), RECENT);
        assert_eq!(drafts.last().unwrap().id, "d2");
        assert_eq!(score, Score { asked: 1, first: 1 });
        let added = add(&dir.0, "/next".into(), String::new(), "Go", vec![], None).unwrap();
        assert_eq!(added.id, format!("d{}", RECENT + 2));
        let (drafts, score, _) = review(&dir.0, 101, |_| None);
        assert_eq!(score, Score::default());
        assert_eq!(drafts[0].id, added.id);
        assert_eq!(drafts.last().unwrap().id, "d3");

        // An external restore must replace the projection, even if the file grew.
        fs::write(&path, row(7) + &"\n".repeat(text.len() + 1000)).unwrap();
        let restored = review(&dir.0, 102, |_| None).0;
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].id, "d7");
        fs::remove_file(path).unwrap();
        assert!(review(&dir.0, 103, |_| None).0.is_empty());
    }

    #[test]
    fn a_torn_row_can_finish_without_being_lost_or_counted_twice() {
        let dir = Dir::new("partial");
        let path = file(&dir.0);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let line = r#"{"id":"d1","at":20,"session":"chat","title":"","text":"Hello"}"#;
        fs::write(&path, &line[..20]).unwrap();
        assert!(review(&dir.0, 30, |_| None).0.is_empty());
        assert!(
            add(
                &dir.0,
                "chat".into(),
                String::new(),
                "Another",
                vec![],
                None
            )
            .is_err()
        );
        fs::write(&path, format!("{line}\n")).unwrap();
        assert_eq!(review(&dir.0, 40, |_| None).0.len(), 1);
        assert_eq!(review(&dir.0, 50, |_| None).0[0].text, "Hello");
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
            dismissed: false,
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
    fn only_unresolved_remote_chats_need_another_read_of_their_computer() {
        let dir = Dir::new("refresh");
        assert!(review(&dir.0, 400, |_| panic!("empty")).2.is_empty());
        let dir = dir.with(&[
            (100, "/local", "Here"),
            (100, "pulse://desk/a", "Prove it"),
            (100, "pulse://desk/b", "Prove it"),
            (100, "pulse://other/c", "Proof"),
        ]);
        let review_at = |desk: Option<Vec<StoryTurn>>| {
            review(&dir.0, 400, |path| match path {
                "/local" => Some(vec![]),
                "pulse://other/c" => Some(vec![turn(200, "Proof", "Done"), turn(300, "Next", "")]),
                _ => desk.clone(),
            })
            .2
        };
        let only_desk = HashSet::from(["desk".to_owned()]);
        assert_eq!(review_at(None), only_desk);
        // Sent is not settled: the reply and follow-up are still to come.
        assert_eq!(review_at(Some(vec![turn(200, "Prove it", "")])), only_desk);
        assert!(
            review_at(Some(vec![
                turn(200, "Prove it", "Done"),
                turn(300, "Next", "")
            ]))
            .is_empty()
        );
        assert!(review_at(None).is_empty());
    }

    #[test]
    fn a_settled_draft_is_kept_and_its_chat_not_read_again() {
        let dir = Dir::new("settled").with(&[(100, "/a", "Prove it")]);
        let turns = [
            turn(200, "Prove it", "Here are the numbers."),
            turn(300, "Great, ship it", ""),
        ];
        assert_eq!(dir.fates(400, &turns).1, Score { asked: 1, first: 1 });
        let (drafts, _, _) = review(&dir.0, 500, |_| panic!("read again"));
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
    fn dismiss_and_undo_only_change_the_offer_not_the_evidence() {
        let dir = Dir::new("dismiss").with(&[(100, "/a", "Ship it"), (110, "/b", "Test it")]);
        let see = || {
            review(&dir.0, 300, |path| {
                Some(if path == "/a" {
                    vec![turn(150, "Already done", "OK")]
                } else {
                    vec![]
                })
            })
        };
        let (before, score, _) = see();
        assert!(before.iter().all(|d| d.open));
        assert!(set_dismissed(&dir.0, "d1", 111, true).is_err());
        assert!(set_dismissed(&dir.0, "d3", 100, true).is_err());
        for dismissed in [true, true, false, false, true] {
            set_dismissed(&dir.0, "d1", 100, dismissed).unwrap();
            let (after, actual, _) = see();
            assert_eq!(actual, score);
            assert_eq!(after[1].outcome, before[1].outcome);
            assert_eq!(after[1].dismissed, dismissed);
            assert_ne!(after[1].open, dismissed);
            assert!(after[0].open);
        }
        set_dismissed(&dir.0, "d2", 110, true).unwrap();
        assert!(!see().0[0].open);
        let next = add(&dir.0, "/a".into(), String::new(), "New", vec![], None).unwrap();
        assert_eq!(next.id, "d3");
        assert!(see().0[0].open);
        set_dismissed(&dir.0, "d1", 100, false).unwrap();
        let (after, _, _) = see();
        assert!(!after[2].open, "undo cannot revive a superseded draft");
        assert!(after[0].open);
    }

    #[test]
    fn a_draft_nobody_sends_stops_waiting() {
        let dir = Dir::new("unused").with(&[(100, "/a", "Prove it")]);
        assert_eq!(dir.fates(200, &[]).0, [Fate::Waiting]);
        let (fates, score) = dir.fates(200 + UNUSED_AFTER_MS, &[]);
        assert_eq!((fates, score), (vec![Fate::Unused], Score::default()));
    }
}
