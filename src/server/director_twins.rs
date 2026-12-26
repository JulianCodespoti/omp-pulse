//! The same job, given to two chats.
//!
//! One tap that was sent twice had two agents do the same research for an hour, and
//! both were paid for. Each chat looked right by itself: only side by side do they
//! show it. So the requests of the chats are held against each other here, by their
//! words, for the note that Director reads and before it starts or sends anything.

use super::director_brief::{Chat, Moment, clip, time};
use crate::sessions::jsonl::Story;
use std::collections::HashSet;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

/// A shorter one, such as "keep going until it is done", says nothing about the job.
const WORDS: usize = 12;
/// The start of a long one is enough.
const READ: usize = 400;
/// Two jobs from one template share half of it.
const ALIKE: f64 = 0.6;
/// Of each chat, so many requests back.
const TURNS: usize = 4;
/// What repeats each day is a routine.
const WITHIN_MS: u64 = 12 * 60 * 60_000;

/// A request by its words, three at a time.
struct Request {
    at: u64,
    words: HashSet<u64>,
}

fn words_of(text: &str) -> Option<HashSet<u64>> {
    let words = text.split(|ch: char| !ch.is_alphanumeric());
    let words = words.filter(|word| !word.is_empty()).take(READ);
    let words: Vec<String> = words.map(str::to_lowercase).collect();
    let threes = words.windows(3).map(|three| {
        let mut hash = DefaultHasher::new();
        three.hash(&mut hash);
        hash.finish()
    });
    (words.len() >= WORDS).then(|| threes.collect())
}

fn alike(a: &HashSet<u64>, b: &HashSet<u64>) -> bool {
    let both = a.intersection(b).count();
    both as f64 >= ALIKE * (a.len() + b.len() - both) as f64
}

fn requests(story: &Story, now: u64) -> Vec<Request> {
    let turns = story.turns.iter().rev().take(TURNS);
    let theirs = turns.filter(|turn| !turn.generated);
    theirs
        .filter_map(|turn| {
            let at = time(turn.at).filter(|at| now.saturating_sub(*at) < WITHIN_MS)?;
            Some(Request {
                at,
                words: words_of(&turn.request)?,
            })
        })
        .collect()
}

/// The recent requests of the chats.
pub struct Twins<'a> {
    asked: Vec<(&'a Chat, Vec<Request>)>,
}

impl<'a> Twins<'a> {
    pub fn new(
        chats: impl IntoIterator<Item = &'a Chat>,
        now: u64,
        story: &mut impl FnMut(&'a str, &mut dyn FnMut(&Story)),
    ) -> Self {
        let mut asked = Vec::new();
        for chat in chats {
            story(&chat.path, &mut |story| {
                let requests = requests(story, now);
                if !requests.is_empty() {
                    asked.push((chat, requests));
                }
            });
        }
        Self { asked }
    }

    /// That a chat has the job of another one too. Told only of what still costs
    /// something: one of the two is at work.
    pub fn told(&self, chat: &Chat, moment: &Moment) -> Option<String> {
        let (_, mine) = self.asked.iter().find(|(one, _)| one.path == chat.path)?;
        let mut others = self
            .asked
            .iter()
            .filter(|(other, _)| other.path != chat.path && (other.live() || chat.live()));
        others.find_map(|(other, theirs)| {
            let mut pairs = mine.iter().flat_map(|a| theirs.iter().map(move |b| (a, b)));
            // A copy of a chat has its requests, each with the time that it was made.
            let (_, theirs) = pairs.find(|(a, b)| a.at != b.at && alike(&a.words, &b.words))?;
            Some(format!(
                "THE SAME JOB TWICE: «{}» (id {}) was asked the same at {}, and {}",
                clip(&other.title, 80),
                other.id(),
                moment.when(theirs.at),
                state(other)
            ))
        })
    }

    /// Who has been asked `text` already, of the chats but `to`.
    pub fn of(&self, text: &str, to: Option<&str>, moment: &Moment) -> Option<String> {
        let words = words_of(text)?;
        self.asked.iter().find_map(|(chat, asked)| {
            let same = asked.iter().find(|asked| alike(&asked.words, &words))?;
            let itself = to == Some(chat.path.as_str());
            Some(format!(
                "{} was asked the same at {}, and {}.",
                match itself {
                    true => "It".to_owned(),
                    false => format!("«{}» (id {})", clip(&chat.title, 80), chat.id()),
                },
                moment.when(same.at),
                state(chat)
            ))
        })
    }
}

fn state(chat: &Chat) -> &'static str {
    match chat.live() {
        true => "is at work",
        false => "has stopped since",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::jsonl::StoryTurn;

    const NOW: u64 = 1_800_000_000_000;
    const MINUTE: u64 = 60_000;

    fn chat(name: &str, running: bool) -> Chat {
        Chat {
            path: format!("/s/2026_{name}-0000.jsonl"),
            title: name.into(),
            running,
            ..Chat::default()
        }
    }

    fn told(requests: &[(&str, u64, bool)]) -> Vec<Option<String>> {
        let chats: Vec<Chat> = requests
            .iter()
            .enumerate()
            .map(|(n, (_, _, running))| chat(&format!("c{n}"), *running))
            .collect();
        let mut story = |path: &str, read: &mut dyn FnMut(&Story)| {
            let n = chats.iter().position(|chat| chat.path == path).unwrap();
            let (request, ago, _) = requests[n];
            read(&Story {
                turns: vec![StoryTurn {
                    at: i64::try_from(NOW - ago).ok(),
                    request: request.into(),
                    ..StoryTurn::default()
                }],
                ..Story::default()
            });
        };
        let twins = Twins::new(&chats, NOW, &mut story);
        let moment = Moment {
            now: NOW,
            ..Moment::default()
        };
        chats.iter().map(|chat| twins.told(chat, &moment)).collect()
    }

    const JOB: &str = "Find out how one person can drive seven phones from one desk, and which of the apps would notice that it is not a hand";

    #[test]
    fn one_job_in_two_chats_is_told_of_both() {
        let same = format!("{JOB}!");
        let found = told(&[(JOB, 5 * MINUTE, true), (&same, 5 * MINUTE - 22, false)]);
        let first = found[0].as_deref().unwrap();
        assert!(
            first.contains("«c1»") && first.contains("has stopped since"),
            "{first}"
        );
        assert!(found[1].as_deref().unwrap().contains("«c0»"), "{found:?}");
    }

    #[test]
    fn what_only_looks_like_it_is_not() {
        // A copy of the chat, a short nudge, a template, a routine, and two that are over.
        let copy = told(&[(JOB, MINUTE, true), (JOB, MINUTE, false)]);
        assert_eq!(copy, [None, None]);
        let nudge = "keep going until all of it is done, please";
        assert_eq!(told(&[(nudge, 1, true), (nudge, 2, true)]), [None, None]);
        let template = |about: &str| {
            format!(
                "Try to break {about}. Write down what you find, fix what matters, and do not wait for me: {about}"
            )
        };
        let (a, b) = (
            template("the way that a reply is drawn while somebody scrolls through it"),
            template("the installer on a computer that has never had any of our programs"),
        );
        assert_eq!(told(&[(&a, 1, true), (&b, 2, true)]), [None, None]);
        let day = 24 * 60 * MINUTE;
        assert_eq!(told(&[(JOB, 1, true), (JOB, day, true)]), [None, None]);
        assert_eq!(told(&[(JOB, 1, false), (JOB, 2, false)]), [None, None]);
    }

    #[test]
    fn before_a_message_goes_out_everybody_is_asked_who_has_it() {
        let chats = [chat("a", true)];
        let mut story = |_: &str, read: &mut dyn FnMut(&Story)| {
            read(&Story {
                turns: vec![StoryTurn {
                    at: i64::try_from(NOW - 3 * MINUTE).ok(),
                    request: JOB.into(),
                    ..StoryTurn::default()
                }],
                ..Story::default()
            });
        };
        let twins = Twins::new(&chats, NOW, &mut story);
        let moment = Moment {
            now: NOW,
            ..Moment::default()
        };
        assert!(
            twins
                .of(JOB, None, &moment)
                .unwrap()
                .starts_with("«a» (id ")
        );
        let itself = twins.of(JOB, Some(&chats[0].path), &moment).unwrap();
        assert!(itself.starts_with("It was asked the same at"), "{itself}");
        assert_eq!(twins.of("And the other one?", None, &moment), None);
    }
}
