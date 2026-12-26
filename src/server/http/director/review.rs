//! Weekly rule review: a bounded sample of recent user messages, with one-use
//! references for checking quotes. Only a person can schedule it or adopt a rule.

use super::knowledge;
use crate::server::director_jobs::{self as jobs, Book, Job, Schedule, Watch, Wish, look::Look};
use crate::server::director_memory::{self as memory, Kind, Scope, Wording};
use crate::sessions::jsonl;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

const WEEK: u64 = 7 * 86_400_000;
const MESSAGES: usize = 200;
const BYTES: usize = 20_000;
const CHATS: usize = 100;
const READ_BYTES: u64 = 256 * 1024 * 1024;

pub(super) fn enable(book: &mut Book, now: u64) -> Result<Job, String> {
    // Repeating setup after a lost response must neither duplicate a job nor
    // unpause one the person has deliberately stopped.
    if let Some(job) = book.kept().find(|job| job.watch == Watch::Review) {
        return Ok(job.clone());
    }
    let task = "Review my recent messages for lasting instructions, possible repeats, \
        incorrect recall and changes to approved rules. Propose only; never apply.";
    book.create(
        Wish {
            title: Some("Weekly rule review".into()),
            task: Some(task.into()),
            schedule: Some(Schedule {
                days: vec![1],
                at: vec!["09:00".into()],
                ..Schedule::default()
            }),
            watch: Some(Watch::Review),
            acts: Some(false),
        },
        String::new(),
        now,
    )
}

fn inside(root: &Path, path: &Path) -> Option<PathBuf> {
    let path = crate::paths::canonicalize_plain(path).ok()?;
    (path.starts_with(root)
        && !jsonl::is_job_run(&path)
        && path.extension()? == "jsonl"
        && path.is_file())
    .then_some(path)
}

// Reject obvious secrets, dumps, pasted code and clipped messages. This is a
// noise filter, not a guarantee that free text contains no personal details.
fn candidate(turn: &jsonl::StoryTurn) -> Option<String> {
    if turn.generated || turn.request.len() > 1_600 || turn.request.lines().count() > 10 {
        return None;
    }
    let own = memory::own_words(&turn.request);
    let text = own.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = text.to_ascii_lowercase();
    let skip = [
        "```",
        "characters cut ...]",
        "-----begin",
        "password",
        "bearer ",
        "api key",
        "apikey",
        "api_key",
        "token=",
        "token:",
        "secret",
        "sk-",
        "ghp_",
        "https://",
        "http://",
        "<system",
        "@",
    ];
    if text.split_whitespace().count() < 3
        || skip.iter().any(|s| lower.contains(s))
        || text.split_whitespace().any(|w| w.len() > 64)
    {
        return None;
    }
    Some(text)
}

// An edited user message can keep its timestamp. A proposal must still be
// about the text that was sampled, not a newer sentence at the same time.
#[derive(Serialize, Deserialize)]
struct Evidence {
    path: PathBuf,
    at: u64,
    digest: [u8; 32],
}

impl Evidence {
    fn matches(&self, turn: &jsonl::StoryTurn) -> bool {
        turn.at.and_then(|at| u64::try_from(at).ok()) == Some(self.at)
            && candidate(turn).is_some_and(|text| Sha256::digest(text).as_slice() == self.digest)
    }
}

/// No model call on an empty week. Clamp catch-up after long absences: surfacing
/// a months-old decision as this week's instruction is worse than missing it.
pub(super) fn collect(dir: &Path, root: &Path, looked: Option<u64>, now: u64) -> Option<Look> {
    let since = looked.unwrap_or(0).max(now.saturating_sub(WEEK));
    let root = crate::paths::canonicalize_plain(root).ok()?;
    let mut paths: Vec<_> = jsonl::latest_director_session(&root).into_iter().collect();
    paths.extend(
        jsonl::list_sessions(&root)
            .into_iter()
            .take_while(|row| row.mtime >= since as f64)
            .take(CHATS + 1)
            .map(|row| PathBuf::from(row.path)),
    );
    let mut partial = paths.len() > CHATS;
    let mut bytes = READ_BYTES;
    let mut sample = Vec::new();
    for (chat, path) in paths.into_iter().take(CHATS).enumerate() {
        let Some(path) = inside(&root, &path) else {
            partial = true;
            continue;
        };
        let len = path.metadata().map_or(u64::MAX, |meta| meta.len());
        if len > bytes {
            partial = true;
            continue;
        }
        bytes -= len;
        let mut turns = jsonl::read_story(&path);
        while let Some(turn) = turns.pop() {
            let Some(at) = turn.at.and_then(|ms| u64::try_from(ms).ok()) else {
                continue;
            };
            if at <= since || at > now {
                continue;
            }
            if let Some(text) = candidate(&turn) {
                sample.push((at, chat, path.clone(), text));
                if sample.len() > MESSAGES * 2 {
                    partial = true;
                    break;
                }
            }
        }
        if sample.len() > MESSAGES * 2 {
            break;
        }
    }
    sample.sort_by_key(|item| std::cmp::Reverse(item.0));
    let mut seen = BTreeMap::new();
    let mut messages = Vec::new();
    // Include the JSON array brackets, commas and escaping in the limit.
    let mut remaining = BYTES - 1;
    for (at, chat, path, text) in sample {
        let id = format!("m{}", messages.len() + 1);
        let row = json!({"message":id, "chat":chat, "text":text});
        let len = row.to_string().len() + 1;
        if len > remaining || messages.len() >= MESSAGES {
            partial = true;
            break;
        }
        remaining -= len;
        let digest = Sha256::digest(&text).into();
        seen.insert(
            id,
            serde_json::to_string(&Evidence { path, at, digest }).ok()?,
        );
        messages.push(row);
    }
    if partial {
        seen.insert("partial".into(), String::new());
    }
    if messages.is_empty() {
        return Some(Look { seen, news: None });
    }
    let known = memory::read(dir).ok()?;
    let mut rules = Vec::new();
    for rule in known.rules().into_iter().filter(|rule| rule.applies()) {
        seen.insert(rule.id.clone(), rule.seq.to_string());
        rules.push(json!({"id":rule.id,"text":rule.text,"when":rule.when,"scope":rule.scope,"trigger":rule.trigger}));
    }
    Some(Look {
        seen,
        news: Some(json!({"rules":rules,"messages":messages}).to_string()),
    })
}

#[derive(Deserialize)]
pub(super) struct Findings {
    suggestions: Vec<Proposal>,
    repeats: Vec<String>,
    wrong: Vec<String>,
    checks: Vec<Conflict>,
}

#[derive(Deserialize)]
struct Proposal {
    message: String,
    quote: String,
    text: String,
    when: Option<String>,
    why: Option<String>,
}

#[derive(Deserialize)]
struct Conflict {
    id: String,
    message: String,
    quote: String,
}

pub(super) fn empty(job: &mut Job, now: u64, partial: bool) {
    let checks = job.last_review.take().map(|r| r.checks).unwrap_or_default();
    job.last_review = Some(jobs::Review {
        at: now,
        partial,
        checks,
        ..jobs::Review::default()
    });
}

/// The model cannot supply paths, use a quote from another turn, change the
/// version being challenged, or write free text into the notification.
pub(super) fn record(
    dir: &Path,
    root: &Path,
    job: &mut Job,
    findings: Findings,
) -> Result<(), String> {
    let run = job.running.as_mut().ok_or("The review ended.")?;
    if run.report.is_some() {
        return Err("Already reviewed.".into());
    }
    let root = crate::paths::canonicalize_plain(root).map_err(|_| "No sessions root.")?;
    let message = |id: &str| -> Option<Evidence> {
        if !id.starts_with('m') {
            return None;
        }
        let mut evidence: Evidence = serde_json::from_str(run.seen.get(id)?).ok()?;
        evidence.path = inside(&root, &evidence.path)?;
        Some(evidence)
    };
    let count = |ids: Vec<String>| {
        ids.into_iter()
            .filter(|id| id.starts_with('m') && run.seen.contains_key(id))
            .collect::<BTreeSet<_>>()
            .len()
    };
    let mut score = jobs::Review {
        at: run.started,
        messages: run.seen.keys().filter(|id| id.starts_with('m')).count(),
        partial: run.seen.contains_key("partial"),
        repeats: count(findings.repeats),
        wrong: count(findings.wrong),
        ..jobs::Review::default()
    };
    let known = memory::read(dir)?;
    if let Some(previous) = &job.last_review {
        score.checks.extend(
            previous
                .checks
                .iter()
                .filter(|flag| {
                    known
                        .rule(&flag.id)
                        .is_some_and(|rule| rule.applies() && rule.seq == flag.seq)
                })
                .cloned(),
        );
    }
    for check in findings.checks.into_iter().take(5) {
        let Some(rule) = known.rule(&check.id) else {
            continue;
        };
        if !rule.applies()
            || run.seen.get(&rule.id) != Some(&rule.seq.to_string())
            || score.checks.iter().any(|other| other.id == rule.id)
            || check.quote.len() > 600
        {
            continue;
        }
        let Some(source) = message(&check.message) else {
            continue;
        };
        if jsonl::read_story(&source.path)
            .iter()
            .any(|turn| source.matches(turn) && memory::heard(&check.quote, &turn.request))
        {
            score.new_checks += 1;
            score.checks.push(jobs::Check {
                id: rule.id.clone(),
                seq: rule.seq,
                quote: check.quote,
            });
        }
    }
    for item in findings.suggestions.into_iter().take(3) {
        let Some(source) = message(&item.message) else {
            continue;
        };
        let proposal = Wording {
            kind: Some(Kind::You),
            scope: Some(Scope::All),
            text: Some(item.text),
            when: item.when,
            why: item.why,
            quote: Some(item.quote),
            ..Wording::default()
        };
        let path = source.path.to_string_lossy();
        let turns = jsonl::read_story(&source.path);
        let wrote = |turn: &jsonl::StoryTurn| source.matches(turn);
        if knowledge::suggest(dir, &path, &turns, wrote, proposal).is_ok() {
            score.suggestions += 1;
        }
    }
    run.report = Some(jobs::Report {
        text: format!(
            "Weekly review: {} messages sampled, {} proposals, {} possible conflicts. Open Rules to review. Nothing applied.",
            score.messages, score.suggestions, score.new_checks
        ),
        ..jobs::Report::default()
    });
    job.last_review = Some(score);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::director_memory::{Author, Change, Source, State};
    use std::fs;

    #[test]
    fn a_review_has_only_recent_human_evidence_and_never_applies_suggestions() {
        let dir = std::env::temp_dir().join(format!("pulse-review-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let root = dir.join("sessions");
        let chat = root.join("project");
        fs::create_dir_all(&chat).unwrap();
        let now = crate::telemetry::now_ms();
        let entry = |ms: u64, role: &str, text: &str, generated: bool| {
            let timestamp = jiff::Timestamp::from_millisecond(ms as i64)
                .unwrap()
                .to_string();
            json!({"type":"message", "timestamp": timestamp, "message": {"role":role,"content":text,"synthetic":generated}})
        };
        let rows = [
            json!({"type":"session","id":"chat", "cwd":chat}),
            entry(now - WEEK, "user", "Too old to show", false),
            entry(
                now - 5000,
                "user",
                "[Discussing reply from Sample]\n> An agent's quotation\nAlways verify the result",
                false,
            ),
            json!({"type":"message", "message":{"role":"toolResult", "toolName":"ask", "details":{
                "answers":[{"question":"For this build?","answer":"Always deploy after testing"}]}}}),
            entry(now - 4000, "assistant", "An unrelated reply", false),
            entry(now - 3000, "user", "My password is private", false),
            entry(now - 2000, "user", "Queued by another agent", true),
            entry(now - 1000, "user", "Do not remember that again", false),
        ];
        let lines = rows.iter().map(|v| format!("{v}\n")).collect::<String>();
        fs::write(chat.join("chat.jsonl"), lines).unwrap();
        let make = |text: &str| Wording {
            text: Some(text.into()),
            ..Wording::default()
        };
        memory::change(
            &dir,
            Author::You,
            None,
            Change::New(State::Active, make("Current rule"), Source::default()),
        )
        .unwrap();
        memory::change(
            &dir,
            Author::Director,
            None,
            Change::New(State::Suggested, make("Old proposal"), Source::default()),
        )
        .unwrap();
        let look = collect(&dir, &root, None, now).unwrap();
        let news = look.news.unwrap();
        assert!(news.contains("Current rule") && news.contains("Always verify the result"));
        for not in [
            "Too old",
            "quotation",
            "Always deploy",
            "unrelated",
            "password",
            "Queued",
            "project",
            "Old proposal",
        ] {
            assert!(!news.contains(not));
        }
        assert!(collect(&dir, &root, Some(now), now).unwrap().news.is_none());
        let mut book = Book::default();
        let mut job = enable(&mut book, now).unwrap();
        assert_eq!(enable(&mut book, now).unwrap().id, job.id);
        assert!(job.next > now && !job.acts && book.kept().count() == 1);
        let source: Evidence = serde_json::from_str(&look.seen["m1"]).unwrap();
        let mut edited = jsonl::read_story(&source.path).pop().unwrap();
        assert!(source.matches(&edited));
        edited.request.push_str(" except in this project");
        assert!(!source.matches(&edited));
        job.begin("run".into(), look.seen.clone(), now);
        let findings = || {
            serde_json::from_value(json!({
                "suggestions":[
                    {"message":"m1","quote":"Always verify the result","text":"Wrong message"},
                    {"message":"m2","quote":"An unrelated reply","text":"Not their words"},
                    {"message":"m2","quote":"Always verify the result","text":"Verify the result"}],
                "checks":[{"id":"r1","message":"m1","quote":"Do not remember that"},
                    {"id":"r2","message":"m1","quote":"Do not remember that"}],
                "repeats":["m1","m1","m77"],"wrong":["r1","partial"]
            }))
            .unwrap()
        };
        record(&dir, &root, &mut job, findings()).unwrap();
        assert!(record(&dir, &root, &mut job, findings()).is_err());
        let score = job.last_review.as_ref().unwrap();
        assert_eq!(
            (
                score.messages,
                score.repeats,
                score.wrong,
                score.suggestions
            ),
            (2, 1, 0, 1)
        );
        assert_eq!(score.checks.len(), 1);
        assert_eq!(score.checks[0].seq, 1);
        let known = memory::read(&dir).unwrap();
        assert_eq!(known.rules().len(), 3);
        assert_eq!(known.rule("r1").unwrap().text, "Current rule");
        let suggested = known.rule("r3").unwrap();
        assert_eq!(suggested.state, State::Suggested);
        assert_eq!(suggested.scope, Scope::All);
        assert_eq!(suggested.text, "Verify the result");
        assert_eq!(score.new_checks, 1);
        empty(&mut job, now + 1, false);
        assert_eq!(job.last_review.as_ref().unwrap().checks.len(), 1);
        job.begin("again".into(), look.seen.clone(), now + 2);
        record(&dir, &root, &mut job, findings()).unwrap();
        let updated = job.last_review.as_ref().unwrap();
        assert_eq!(
            (
                updated.new_checks,
                updated.checks.len(),
                updated.suggestions
            ),
            (0, 1, 0)
        );
        // Confirmation supersedes the exact version examined, even if it
        // leaves the wording intact. A late result must not reopen it.
        memory::change(
            &dir,
            Author::You,
            Some(1),
            Change::Keep("r1".into(), Wording::default()),
        )
        .unwrap();
        job.begin("late".into(), look.seen, now + 3);
        record(&dir, &root, &mut job, findings()).unwrap();
        assert!(job.last_review.as_ref().unwrap().checks.is_empty());
        let _ = fs::remove_dir_all(dir);
    }
}
