//! The look before a run, which asks no model: has anything that the job
//! watches changed since the last one, and what does a run need to know of it?
//!
//! Each thing gets a mark that is the same as long as there is nothing new to
//! see. What a run is told is enough to answer "all is well" in one go, because
//! most looks end there; it can open the rest itself.

use super::{Job, Watch, local};
use crate::sessions::jsonl::StoryTurn;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, UNIX_EPOCH};

const MINUTE: u64 = 60_000;
/// A chat at work that gives no sign of life for so long is news once.
const SILENT_MS: u64 = 30 * MINUTE;
const CHATS_TOLD: usize = 10;
const FILES_TOLD: usize = 40;
/// Files looked at under one folder. More is a disk, not something to watch.
const FILES_SEEN: usize = 20_000;
const PAGE_BYTES: u64 = 2 * 1024 * 1024;
const PAGE_CHARS: usize = 3_000;
const PAGE_TIMEOUT: Duration = Duration::from_secs(20);

/// A chat as the listing has it.
#[derive(Debug, Clone, Default)]
pub struct Chat {
    pub path: String,
    pub title: String,
    pub project: String,
    pub running: bool,
    pub awaiting: bool,
    /// What it asks, when it does.
    pub question: String,
    /// Its turn ended with the daemon or its agent, not by itself.
    pub cut_off: bool,
    pub active_at: u64,
    pub doing: String,
}

pub struct Look {
    pub seen: BTreeMap<String, String>,
    /// What changed, for a run to read. `None`: nothing did.
    pub news: Option<String>,
}

/// Look at what `job` watches. `force`: a person asked for it now, so what was
/// seen before counts as new as well. Blocks: it reads files and pages.
pub fn look(
    job: &Job,
    chats: &[Chat],
    force: bool,
    now: u64,
    story: impl FnMut(&str) -> Vec<StoryTurn>,
) -> Look {
    match &job.watch {
        Watch::Time => Look {
            seen: BTreeMap::new(),
            news: Some(String::new()),
        },
        Watch::Chats(named) => look_at_chats(job, named, chats, force, now, story),
        Watch::Files(paths) => compare(job, paths, force, |path| files(path, job.looked)),
        Watch::Pages(pages) => compare(job, pages, force, page),
    }
}

/// Look at each of `things`, which `read` turns into a mark and a description.
fn compare(
    job: &Job,
    things: &[String],
    force: bool,
    read: impl Fn(&str) -> (String, String),
) -> Look {
    let mut seen = BTreeMap::new();
    let mut news = Vec::new();
    for thing in things {
        let (mark, said) = read(thing);
        if force || job.seen.get(thing) != Some(&mark) {
            news.push(format!("## {thing}\n{said}"));
        }
        seen.insert(thing.clone(), mark);
    }
    Look {
        seen,
        news: (!news.is_empty()).then(|| news.join("\n\n")),
    }
}

fn look_at_chats(
    job: &Job,
    named: &[String],
    chats: &[Chat],
    force: bool,
    now: u64,
    mut story: impl FnMut(&str) -> Vec<StoryTurn>,
) -> Look {
    let before = now.saturating_sub(u64::from(job.schedule.spacing()) * MINUTE);
    let since = job.looked.unwrap_or(before);
    let mut seen = BTreeMap::new();
    let (mut changed, mut same) = (Vec::new(), Vec::new());
    for chat in chats {
        let wanted = if named.is_empty() {
            chat.running || chat.awaiting || chat.active_at > since
        } else {
            named.contains(&chat.path)
        };
        if !wanted {
            continue;
        }
        let mark = mark(chat, now);
        if force || job.seen.get(&chat.path) != Some(&mark) {
            changed.push(chat);
        } else {
            same.push(chat.title.as_str());
        }
        seen.insert(chat.path.clone(), mark);
    }
    if changed.is_empty() {
        return Look { seen, news: None };
    }
    changed.sort_by_key(|chat| {
        std::cmp::Reverse((chat.awaiting || chat.cut_off, chat.running, chat.active_at))
    });
    let mut news: Vec<String> = changed
        .iter()
        .take(CHATS_TOLD)
        .map(|chat| told(chat, &story(&chat.path), now))
        .collect();
    if let Some(more) = changed.get(CHATS_TOLD..).filter(|more| !more.is_empty()) {
        let more: Vec<_> = more.iter().map(|chat| line(chat)).collect();
        news.push(format!("Changed as well:\n{}", more.join("\n")));
    }
    if !same.is_empty() {
        news.push(format!(
            "Nothing new since you last looked: {}.",
            same.join(", ")
        ));
    }
    Look {
        seen,
        news: Some(news.join("\n\n")),
    }
}

fn mark(chat: &Chat, now: u64) -> String {
    let silent = chat.running && now.saturating_sub(chat.active_at) > SILENT_MS;
    let flags = [
        (chat.awaiting, "?"),
        (chat.cut_off, "!"),
        (silent, " silent"),
    ];
    let flags = flags.iter().filter(|(is, _)| *is).map(|(_, flag)| *flag);
    format!("{}{}", chat.active_at, flags.collect::<String>())
}

fn line(chat: &Chat) -> String {
    let project = match chat.project.as_str() {
        "" => String::new(),
        project => format!(" ({project})"),
    };
    format!("{}{project}\npath: {}", chat.title, chat.path)
}

fn ago(at: u64, now: u64) -> String {
    match now.saturating_sub(at) / MINUTE {
        0 => "just now".to_owned(),
        minutes @ 1..120 => format!("{minutes} min ago"),
        minutes => format!("{} h ago", minutes / 60),
    }
}

/// One chat: what it is for, what was asked last, and how it stands.
fn told(chat: &Chat, story: &[StoryTurn], now: u64) -> String {
    let mut stands = vec![if chat.running { "at work" } else { "stopped" }.to_owned()];
    if chat.awaiting {
        stands.push("waiting for an answer".to_owned());
    }
    if chat.cut_off {
        stands.push("cut off before it was done".to_owned());
    }
    stands.push(format!("last sign of life {}", ago(chat.active_at, now)));
    if chat.running && !chat.doing.is_empty() {
        stands.push(format!("now: {}", clip(&chat.doing, 80)));
    }
    let mut said = vec![format!("## {}\n{}", line(chat), stands.join(", "))];
    if !chat.question.is_empty() {
        said.push(format!("It asks: {}", clip(&chat.question, 600)));
    }
    let time = |at: Option<i64>| {
        let at = at.and_then(|at| u64::try_from(at).ok());
        at.map_or_else(String::new, |at| {
            format!(" ({}, {})", local(at).strftime("%H:%M"), ago(at, now))
        })
    };
    if let [first, _, ..] = story {
        said.push(format!("It began with: {}", clip(&first.request, 500)));
    }
    if let Some(turn) = story.last() {
        said.push(format!(
            "They last wrote{}: {}",
            time(turn.at),
            clip(&turn.request, 900)
        ));
        let work = match (turn.tool_calls, turn.tool_errors) {
            (0, _) => String::new(),
            (calls, 0) => format!(" after {calls} tool calls"),
            (calls, failed) => format!(" after {calls} tool calls, {failed} failed"),
        };
        said.push(match turn.reply.as_str() {
            "" => format!("It has said nothing since{work}."),
            reply => format!(
                "It last said{}{work}: {}",
                time(turn.reply_at),
                clip(reply, 1_500)
            ),
        });
    }
    said.join("\n")
}

/// On one line, with the start and the end of a long text: a reply says what it
/// needs in its last words.
fn clip(text: &str, max: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let count = text.chars().count();
    if count <= max {
        return text;
    }
    let head = max / 3;
    let start: String = text.chars().take(head).collect();
    let end: String = text.chars().skip(count - (max - head)).collect();
    format!("{start} […] {end}")
}

fn hash(parts: impl IntoIterator<Item = impl AsRef<[u8]>>) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part.as_ref());
        hasher.update([0]);
    }
    let digest = hasher.finalize();
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// A file or a folder: a mark over what is in it, and what changed `since`.
fn files(path: &str, since: Option<u64>) -> (String, String) {
    let root = PathBuf::from(path);
    if !root.exists() {
        return ("missing".to_owned(), "It is not there.".to_owned());
    }
    let mut found: Vec<(String, u64, u64)> = ignore::WalkBuilder::new(&root)
        .build()
        .flatten()
        .filter_map(|entry| {
            let about = entry.metadata().ok().filter(std::fs::Metadata::is_file)?;
            let changed = about.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
            let changed = u64::try_from(changed.as_millis()).unwrap_or(0);
            let name = entry.path().strip_prefix(&root).unwrap_or(Path::new(""));
            Some((name.to_string_lossy().into_owned(), changed, about.len()))
        })
        .take(FILES_SEEN)
        .collect();
    found.sort();
    let mark = hash(
        found
            .iter()
            .map(|(name, changed, len)| format!("{name}\n{changed}\n{len}")),
    );
    let Some(since) = since else {
        return (mark, format!("The first look. {} files.", found.len()));
    };
    let mut new: Vec<_> = found.iter().filter(|file| file.1 > since).collect();
    if root.is_file() {
        return (mark, "It changed since you last looked.".to_owned());
    }
    if new.is_empty() {
        return (mark, "Files were removed or renamed.".to_owned());
    }
    new.sort_by_key(|file| std::cmp::Reverse(file.1));
    let count = new.len();
    let names: Vec<_> = new
        .iter()
        .take(FILES_TOLD)
        .map(|file| file.0.as_str())
        .collect();
    let more = count.saturating_sub(FILES_TOLD);
    let more = if more > 0 {
        format!("\nand {more} more")
    } else {
        String::new()
    };
    (
        mark,
        format!("{count} files changed:\n{}{more}", names.join("\n")),
    )
}

/// A web page: a mark over its words, so that a new script version or a token in
/// a tag is not taken for news.
fn page(url: &str) -> (String, String) {
    match fetch(url) {
        Ok((status, text)) => {
            let mark = format!("{status} {}", hash([&text]));
            let said = clip(&text, PAGE_CHARS);
            (mark, format!("It answers {status}. It says now: {said}"))
        }
        Err(error) => (
            "unreachable".to_owned(),
            format!("It cannot be reached: {error}"),
        ),
    }
}

fn fetch(url: &str) -> Result<(u16, String), String> {
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(PAGE_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .new_agent();
    let mut response = agent.get(url).call().map_err(|error| error.to_string())?;
    let body = response.body_mut().with_config().limit(PAGE_BYTES);
    let body = body.read_to_vec().map_err(|error| error.to_string())?;
    let text = words(&String::from_utf8_lossy(&body));
    Ok((response.status().as_u16(), text))
}

fn words(page: &str) -> String {
    static MARKUP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)<script\b.*?</script>|<style\b.*?</style>|<!--.*?-->|<[a-z/!][^>]*>")
            .expect("a fixed pattern")
    });
    let text = MARKUP.replace_all(page, " ");
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Watch {
    /// # Errors
    ///
    /// A sentence saying what cannot be watched.
    pub fn checked(self) -> Result<Self, String> {
        match &self {
            Self::Files(paths) => {
                if paths.is_empty() {
                    return Err("Name the files or folders to watch.".into());
                }
                if let Some(path) = paths.iter().find(|path| !Path::new(path).is_absolute()) {
                    return Err(format!("Give the whole path of {path}."));
                }
            }
            Self::Pages(pages) => {
                if pages.is_empty() {
                    return Err("Name the web pages to watch.".into());
                }
                let web =
                    |page: &&String| !page.starts_with("https://") && !page.starts_with("http://");
                if let Some(page) = pages.iter().find(web) {
                    return Err(format!("{page} is not a web address."));
                }
            }
            Self::Chats(_) | Self::Time => {}
        }
        Ok(self)
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Book, Schedule, Wish};
    use super::*;

    const NOW: u64 = 1_798_000_000_000;

    fn job(watch: Watch) -> Job {
        let wish = Wish {
            title: Some("Check".into()),
            task: Some("Look".into()),
            schedule: Some(Schedule {
                every: Some(30),
                ..Schedule::default()
            }),
            watch: Some(watch),
            acts: None,
        };
        Book::default().create(wish, String::new(), NOW).unwrap()
    }

    fn chat(path: &str, minutes: u64) -> Chat {
        Chat {
            path: path.into(),
            title: format!("Chat {path}"),
            active_at: NOW - minutes * MINUTE,
            ..Chat::default()
        }
    }

    fn see(job: &mut Job, chats: &[Chat], now: u64) -> Option<String> {
        let look = look(job, chats, false, now, |_| Vec::new());
        job.seen = look.seen;
        job.looked = Some(now);
        look.news
    }

    #[test]
    fn a_chat_is_news_when_it_moved_and_not_again() {
        let mut job = job(Watch::Chats(Vec::new()));
        let working = |minutes| Chat {
            running: true,
            ..chat("a", minutes)
        };
        let old = chat("old", 300);
        // The first look goes back as far as the next one will.
        let news = see(&mut job, &[working(1), chat("b", 10), old.clone()], NOW).unwrap();
        assert!(news.contains("Chat a") && news.contains("Chat b") && !news.contains("Chat old"));
        // Nothing moved since, and what stopped before the last look is over.
        assert_eq!(
            see(&mut job, &[working(1), chat("b", 10), old], NOW + MINUTE),
            None
        );
        // It went on. The other one is only named.
        let asks = Chat {
            awaiting: true,
            question: "Ship it?".into(),
            ..chat("c", 1)
        };
        let news = see(&mut job, &[working(0), asks.clone()], NOW + 2 * MINUTE).unwrap();
        assert!(news.contains("## Chat a") && news.contains("It asks: Ship it?"));
        let news = see(&mut job, &[working(0), asks.clone()], NOW + 3 * MINUTE);
        assert_eq!(news, None, "a question is told once");
        // An agent that has gone silent is news once as well.
        let later = NOW + SILENT_MS + 5 * MINUTE;
        let news = see(&mut job, &[working(0), asks.clone()], later).unwrap();
        assert!(news.contains("## Chat a"));
        assert!(news.contains("Nothing new since you last looked: Chat c."));
        assert_eq!(see(&mut job, &[working(0), asks], later + MINUTE), None);
    }

    #[test]
    fn no_chats_is_nothing_to_look_at_even_when_asked() {
        let job = job(Watch::Chats(Vec::new()));
        let old = [chat("old", 300)];
        assert!(look(&job, &old, true, NOW, |_| Vec::new()).news.is_none());
        assert!(look(&job, &[], true, NOW, |_| Vec::new()).news.is_none());
    }

    #[test]
    fn a_named_chat_is_watched_however_long_it_rests() {
        let mut job = job(Watch::Chats(vec!["old".into()]));
        let other = Chat {
            running: true,
            ..chat("a", 0)
        };
        let chats = [other, chat("old", 300)];
        let news = see(&mut job, &chats, NOW).unwrap();
        assert!(news.contains("Chat old") && !news.contains("Chat a"));
        assert_eq!(see(&mut job, &chats, NOW + MINUTE), None);
    }

    #[test]
    fn a_run_is_told_the_goal_the_last_request_and_the_end_of_the_reply() {
        let turn = |request: &str, reply: &str| StoryTurn {
            at: Some(i64::try_from(NOW - 9 * MINUTE).unwrap()),
            request: request.into(),
            reply: reply.into(),
            tool_calls: 34,
            tool_errors: 2,
            ..StoryTurn::default()
        };
        let long = format!("Started. {} Shall I deploy?", "work ".repeat(900));
        let story = [turn("Make it fast", "On it"), turn("Go on", &long)];
        let said = told(&chat("a", 3), &story, NOW);
        assert!(said.contains("It began with: Make it fast"));
        assert!(said.contains("9 min ago): Go on"));
        assert!(said.contains("34 tool calls, 2 failed"));
        assert!(said.ends_with("Shall I deploy?"));
        assert!(said.len() < 2_200);
    }

    #[test]
    fn a_folder_is_news_when_a_file_in_it_changed() {
        let dir = std::env::temp_dir().join(format!("pulse-look-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), "one").unwrap();
        let mut job = job(Watch::Files(vec![dir.to_string_lossy().into_owned()]));
        assert!(see(&mut job, &[], NOW).unwrap().contains("1 files"));
        job.looked = Some(1);
        assert_eq!(see(&mut job, &[], 1), None);
        std::fs::write(dir.join("b.txt"), "two").unwrap();
        let news = see(&mut job, &[], 1).unwrap();
        assert!(news.contains("b.txt"));
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(see(&mut job, &[], 1).unwrap().contains("not there"));
    }

    #[test]
    fn only_the_words_of_a_page_count() {
        let page = |version: &str| {
            format!(
                "<html><script src=app.js?v={version}>var a=1</script><style>p{{}}</style>\
                 <body data-token='{version}'><!-- {version} --><p>Price:\n <b>$40</b></p></body>"
            )
        };
        assert_eq!(words(&page("1")), "Price: $40");
        assert_eq!(words(&page("1")), words(&page("2")));
        assert_eq!(
            words(r#"{"open": 3, "a < b": 1}"#),
            r#"{"open": 3, "a < b": 1}"#
        );
    }
}
