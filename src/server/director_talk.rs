//! What was said about something, in all of the chats.
//!
//! A chat that stopped with "say merge it" goes on asking when the person has had
//! another chat do it, and Director passed that on as something to answer. It then
//! searched for "merge it", found nobody who had said just that, and took it for
//! open. Here a chat's question is held against what others on the project have
//! written since, and a search finds what holds the words, wherever they stand, with
//! what the person answered to it.

use super::director_brief::{Chat, Moment, clip, last_word, time};
use crate::sessions::jsonl::{Standing, Story};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

const RAN: &str = "it ran without an error";
const PARAGRAPH: usize = 40;
const QUOTE: usize = 320;
const DEEDS: usize = 2;
/// What a search tells: so many chats, and of each so many of the newest places.
const FOUND: usize = 8;
const PLACES: usize = 3;
/// It keeps the stories that the note is written from in memory: more would push
/// them out.
const SEARCHED: usize = 30;

/// A paragraph that somebody wrote in a chat.
struct Remark<'a> {
    chat: &'a Chat,
    at: u64,
    how: &'static str,
    text: String,
    /// What the person wrote under it.
    answer: Option<(u64, String)>,
    words: HashSet<String>,
}

/// What the chats on a project have written and done since one of them stopped with
/// a question.
#[derive(Default)]
pub struct Elsewhere<'a> {
    remarks: Vec<Remark<'a>>,
    deeds: Vec<(&'a Chat, u64, String)>,
}

/// What a chat that has stopped leaves open, and since when: what it asks of the
/// person, or what they asked of it if it did not get to the end of that.
fn open_in(chat: &Chat, story: &Story) -> Option<(String, u64)> {
    let turn = story.turns.last();
    let turn = turn.filter(|_| chat.repository && !chat.live())?;
    if story.standing != Standing::Ended {
        return Some((turn.request.clone(), time(turn.at)?));
    }
    let asks = |line: &&str| line.contains('?') || lands(line);
    let asked: Vec<&str> = last_word(turn).lines().filter(asks).collect();
    let at = time(turn.reply_at)?;
    (!asked.is_empty()).then(|| (asked.join("\n"), at))
}

/// Whether a text is about putting something out into the world.
fn lands(text: &str) -> bool {
    static LANDS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)\b(merg|push|deploy|releas|publish|ship|install|pull request|go(es)? live)",
        )
        .expect("a literal pattern")
    });
    LANDS.is_match(text)
}

/// The words that say what a text is about. Which of them are rare is counted, so
/// no list of common ones is needed.
fn words(text: &str) -> HashSet<String> {
    static WORD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"[#/]?[\p{L}\p{N}][\p{L}\p{N}_-]{2,}").expect("a literal pattern")
    });
    let found = WORD.find_iter(text).map(|word| {
        let word = word.as_str().to_lowercase();
        // "Removal" is about what was to be removed.
        let endings = ["ing", "al", "ed", "es", "s", "e"].iter();
        let mut stems = endings.filter_map(|ending| word.strip_suffix(ending));
        let stem = stems.find(|stem| stem.chars().count() > 3);
        stem.map_or_else(|| word.clone(), str::to_owned)
    });
    found.collect()
}

/// A worktree is named after its repository.
pub fn same_project(a: &str, b: &str) -> bool {
    let of = |a: &str, b: &str| {
        a.strip_prefix(b)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('-'))
    };
    of(a, b) || of(b, a)
}

impl<'a> Elsewhere<'a> {
    pub fn new(
        chats: &[&'a Chat],
        story: &mut impl FnMut(&'a str, &mut dyn FnMut(&Story)),
    ) -> Self {
        let mut asked: Vec<(&str, u64)> = Vec::new();
        for chat in chats {
            story(&chat.path, &mut |story| {
                asked.extend(open_in(chat, story).map(|(_, at)| (chat.project.as_str(), at)));
            });
        }
        let mut found = Self::default();
        for chat in chats {
            let asked = asked
                .iter()
                .filter(|(project, _)| same_project(project, &chat.project));
            if let Some(since) = asked.map(|(_, at)| *at).min() {
                story(&chat.path, &mut |story| found.add(chat, story, since));
            }
        }
        found.deeds.sort_by_key(|(_, at, _)| *at);
        found
    }

    fn add(&mut self, chat: &'a Chat, story: &Story, since: u64) {
        for (at, how, text, answer) in texts(story).into_iter().filter(|text| text.0 > since) {
            if how == RAN {
                self.deeds.push((chat, at, clip(text, 60)));
                continue;
            }
            for text in text.lines().filter(|line| line.len() >= PARAGRAPH) {
                self.remarks.push(Remark {
                    chat,
                    at,
                    how,
                    text: clip(text, QUOTE),
                    answer: answer.map(|(at, text)| (at, clip(text, 200))),
                    words: words(text),
                });
            }
        }
    }

    /// What the others did and said about what this chat asks for, after it asked.
    pub fn settled(&self, chat: &Chat, story: &Story, moment: &Moment) -> Option<String> {
        let (asked, since) = open_in(chat, story)?;
        let near = |other: &Chat, at| {
            at > since
                && other.path != chat.path
                && other.repository
                && same_project(&other.project, &chat.project)
        };
        let mut told = Vec::new();
        if let Some(remark) = self.about(&chat.title, &asked, &near) {
            let answer = remark
                .answer
                .as_ref()
                .map(|(at, text)| format!(", and they answered ({}): «{text}»", moment.when(*at)));
            told.push(format!(
                "in \"{}\" {} ({}): «{}»{}",
                remark.chat.title,
                remark.how,
                moment.when(remark.at),
                remark.text,
                answer.unwrap_or_default()
            ));
        }
        let deeds = self
            .deeds
            .iter()
            .filter(|(other, at, _)| lands(&asked) && near(other, *at));
        let deeds = deeds.map(|(other, at, what)| {
            format!("\"{}\" ran «{what}» ({})", other.title, moment.when(*at))
        });
        told.extend(deeds.take(DEEDS));
        (!told.is_empty()).then(|| {
            format!(
                "Since then, on the same project, which may have settled it: {}",
                told.join("; ")
            )
        })
    }

    /// The paragraph that is most about what a chat of this name asks, if one is.
    fn about(
        &self,
        name: &str,
        asked: &str,
        near: &dyn Fn(&Chat, u64) -> bool,
    ) -> Option<&Remark<'a>> {
        // Every chat asks for a merge. What it is called says of what.
        let mut ask: HashMap<String, f64> = HashMap::new();
        ask.extend(words(asked).into_iter().map(|word| (word, 1.0)));
        ask.extend(words(name).into_iter().map(|word| (word, 2.0)));
        let others = self.remarks.iter();
        let others: Vec<&Remark> = others
            .filter(|remark| near(remark.chat, remark.at))
            .collect();
        let mut held: HashMap<&str, usize> = HashMap::new();
        for word in others.iter().flat_map(|remark| &remark.words) {
            *held.entry(word).or_default() += 1;
        }
        let rare = |word: &String| {
            let held = held.get(word.as_str()).copied().unwrap_or(1);
            ((1 + others.len()) as f64 / held as f64).ln()
        };
        let long = |parts: f64| parts.sqrt().max(f64::MIN_POSITIVE);
        let ask_long = long(
            ask.iter()
                .map(|(word, times)| (rare(word) * times).powi(2))
                .sum(),
        );
        let likeness = |remark: &Remark| {
            let both = remark
                .words
                .iter()
                .filter_map(|word| Some((word, ask.get(word)?)));
            let (count, sum) = both.fold((0, 0.0), |(count, sum), (word, times)| {
                (count + 1, sum + rare(word).powi(2) * times)
            });
            let own = long(remark.words.iter().map(|word| rare(word).powi(2)).sum());
            (count, sum / own / ask_long)
        };
        // From 0 to 1. A little less, and every report is about every question.
        let alike = others.iter().map(|remark| (likeness(remark), *remark));
        let ((shared, near), remark) = alike.max_by(|a, b| a.0.1.total_cmp(&b.0.1))?;
        let about = (shared >= 4 && near >= 0.3) || (shared >= 10 && near >= 0.2);
        about.then_some(remark)
    }
}

/// Where the chats speak of something: the newest places that hold all of the words,
/// or the most of them, and what the person answered there. Empty if there are none.
pub fn find<'a>(
    chats: &'a [Chat],
    query: &str,
    project: Option<&str>,
    moment: &Moment,
    mut story: impl FnMut(&'a str, &mut dyn FnMut(&Story)),
) -> String {
    let query = query.to_lowercase();
    let given = query.split_whitespace();
    let given = given.map(|word| word.trim_matches(['"', '\'', ',', '.', ':', '?', '!']));
    let given: Vec<&str> = given.filter(|word| !word.is_empty()).collect();
    // "it" and "to" are in every message, and tell nothing.
    let telling = given
        .iter()
        .copied()
        .filter(|word| word.chars().count() > 2);
    let telling: Vec<&str> = telling.collect();
    let query = if telling.is_empty() { given } else { telling };
    let held = |text: &str| {
        let text = text.to_lowercase();
        query.iter().filter(|word| text.contains(*word)).count()
    };
    let mut most = query.len().div_ceil(2).max(1);
    let mut found: Vec<(&Chat, Vec<(u64, String)>)> = Vec::new();
    let mut chats: Vec<&Chat> = chats
        .iter()
        .filter(|chat| project.is_none_or(|project| same_project(&chat.project, project)))
        .collect();
    chats.sort_by_key(|chat| std::cmp::Reverse(chat.active_at));
    for chat in chats.into_iter().take(SEARCHED) {
        story(&chat.path, &mut |story| {
            let mut places = Vec::new();
            for (at, how, text, answer) in texts(story) {
                let holds = held(text);
                if holds < most {
                    continue;
                }
                if holds > most {
                    most = holds;
                    places.clear();
                    found.clear();
                }
                let line = text
                    .lines()
                    .max_by_key(|line| (held(line), line.len().min(QUOTE)));
                let answer = answer.map(|(at, text)| {
                    format!(
                        " They answered ({}): «{}»",
                        moment.when(at),
                        clip(text, 200)
                    )
                });
                let place = format!(
                    "  {}, {how}: «{}»{}",
                    moment.when(at),
                    clip(line.unwrap_or(text), QUOTE),
                    answer.unwrap_or_default()
                );
                places.push((at, place));
            }
            places.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
            places.truncate(PLACES);
            if !places.is_empty() {
                found.push((chat, places));
            }
        });
    }
    found.sort_by_key(|(_, places)| std::cmp::Reverse(places[0].0));
    let mut told = Vec::new();
    if most < query.len() && !found.is_empty() {
        told.push(format!(
            "Nothing holds all of these words. These hold {most} of the {}:",
            query.len()
        ));
    }
    for (chat, places) in found.into_iter().take(FOUND) {
        told.push(chat.heading().replacen("## ", "- ", 1));
        told.extend(places.into_iter().map(|(_, place)| place));
    }
    told.join("\n")
}

type Text<'s> = (u64, &'static str, &'s str, Option<(u64, &'s str)>);

/// All that was written in a chat, with who wrote it.
fn texts(story: &Story) -> Vec<Text<'_>> {
    let mut texts = Vec::new();
    // A turn can stop many times, and keeps the last and the longest itself.
    let turns = story.turns.iter();
    let ends =
        turns.flat_map(|turn| [turn.reply_at, turn.report.as_ref().and_then(|said| said.at)]);
    let ends: HashSet<Option<i64>> = ends.collect();
    let mut add = |at, how, text, answer| texts.extend(time(at).map(|at| (at, how, text, answer)));
    for (n, turn) in story.turns.iter().enumerate() {
        let answer = story.turns.get(n + 1);
        let answer = answer.and_then(|next| Some((time(next.at)?, next.request.as_str())));
        add(turn.at, "they wrote", turn.request.as_str(), None);
        for said in &turn.answers {
            add(said.at, "they answered on their screen", &said.text, None);
        }
        if let Some(report) = &turn.report {
            add(report.at, "it stopped with", &report.text, answer);
        }
        add(turn.reply_at, "it stopped with", &turn.reply, answer);
    }
    for step in story.said.iter().filter(|step| !ends.contains(&step.at)) {
        let how = if step.ended {
            "it stopped with"
        } else {
            "it said"
        };
        add(step.at, how, &step.text, None);
    }
    for deed in &story.deeds {
        add(deed.at, RAN, &deed.text, None);
    }
    texts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::jsonl::{Said, StoryTurn};

    const NOW: u64 = 1_800_000_000_000;

    fn at(minutes: u64) -> Option<i64> {
        i64::try_from(NOW - minutes * 60_000).ok()
    }

    fn chat(name: &str, project: &str) -> Chat {
        Chat {
            path: format!("/s/2026_{name}-0000.jsonl"),
            title: name.to_owned(),
            project: project.to_owned(),
            repository: true,
            ..Chat::default()
        }
    }

    fn turn(minutes: u64, request: &str, reply: &str) -> StoryTurn {
        StoryTurn {
            at: at(minutes),
            request: request.into(),
            reply: reply.into(),
            reply_at: at(minutes - 1),
            ..StoryTurn::default()
        }
    }

    fn story(turns: Vec<StoryTurn>) -> Story {
        Story {
            turns,
            standing: Standing::Ended,
            ..Story::default()
        }
    }

    fn moment() -> Moment {
        Moment {
            now: NOW,
            ..Moment::default()
        }
    }

    /// The one that asks, one that has done it, and one in a project of its own.
    fn shop() -> [(Chat, Story); 3] {
        let asks = "Built.\n**Not in this deploy:** voice calls, bulk discounts and the faster \
            basket (#22 to #27). They clash with this work in the checkout. Say \"merge it\" and I will.";
        let plan = "Three things.\nMerge the two halves: voice calls, bulk discounts and the faster \
            basket exist only on GitHub, and clash in the checkout.\nThen the reports.";
        let mut did = story(vec![
            turn(200, "What next?", plan),
            turn(
                150,
                "Do all of that",
                "Everything is in, and the reports are next.",
            ),
        ]);
        did.deeds = [Said {
            at: at(155),
            text: "gh pr merge 28".into(),
            ended: false,
        }]
        .into();
        [
            (
                chat("asks", "shop"),
                story(vec![turn(300, "Deploy it", asks)]),
            ),
            (chat("did", "shop-1a2b"), did),
            (
                chat("other", "shopping"),
                story(vec![turn(100, "Merge", plan)]),
            ),
        ]
    }

    #[test]
    fn what_another_chat_has_settled_is_told_with_the_question() {
        let mut shop = shop();
        let told = |shop: &[(Chat, Story)], of: usize| {
            let chats: Vec<&Chat> = shop.iter().map(|(chat, _)| chat).collect();
            let elsewhere = Elsewhere::new(&chats, &mut |path, read| {
                let (_, story) = shop.iter().find(|(chat, _)| chat.path == path).unwrap();
                read(story);
            });
            elsewhere.settled(&shop[of].0, &shop[of].1, &moment())
        };
        let hint = told(&shop, 0).unwrap();
        assert!(
            hint.contains("in \"did\" it stopped with") && hint.contains("«Merge the two halves")
        );
        assert!(hint.contains("«Do all of that»") && hint.contains("ran «gh pr merge 28»"));
        assert!(!hint.contains("\"other\""), "{hint}");
        // Nobody has written of it since the other one's question.
        assert_eq!(told(&shop, 2), None);
        // One that somebody stopped is told with what others say of its request.
        let mut stray = story(vec![turn(210, "Please fix the retry loop", "I'll check.")]);
        stray.standing = Standing::Aborted;
        shop[2] = (chat("stray", "shop"), stray);
        shop[1].1.turns[1].reply = "My test started a chat of yours with \"please fix the retry \
            loop\". I ended it."
            .into();
        let hint = told(&shop, 2).unwrap();
        assert!(hint.contains("My test started a chat"), "{hint}");
        shop[0].0.running = true;
        assert_eq!(told(&shop, 0), None);
    }

    #[test]
    fn a_search_finds_the_words_wherever_they_stand_and_what_was_answered() {
        let shop = shop();
        let chats: Vec<Chat> = shop.iter().map(|(chat, _)| chat.clone()).collect();
        let find = |query: &str, project: Option<&str>| {
            find(&chats, query, project, &moment(), |path, read| {
                let (_, story) = shop.iter().find(|(chat, _)| chat.path == path).unwrap();
                read(story);
            })
        };
        let told = find("Merge voice calls", Some("shop"));
        assert_eq!(told.matches("\n- ").count(), 1, "{told}");
        assert!(told.contains("They answered") && told.contains("«Do all of that»"));
        assert!(!told.contains("- other ("));
        assert!(find("gh pr merge", None).contains("it ran without an error: «gh pr merge 28»"));
        let told = find("discounts refund reports", None);
        assert!(told.starts_with("Nothing holds all of these words. These hold 2 of the 3"));
        assert_eq!(find("refunds", None), "");
    }
}
