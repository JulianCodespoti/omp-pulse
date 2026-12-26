//! Optional idle consolidation. A run sees one project's completed examples
//! and a handful of pages, with opaque references. It has no general tools.
//! Validate the whole returned batch against the original examples again
//! before publishing anything. Never put model text in a job log or push.

use crate::server::director_brief::Chat;
use crate::server::director_jobs::{Book, Job, Running, Schedule, Watch, Wish, look::Look};
use crate::server::library::{self, Action, Actor, Author, Edit, Mode, Source};
use crate::sessions::jsonl;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const WEEK: u64 = 7 * 86_400_000;
const MAX_FILE: u64 = 32 * 1024 * 1024;
const MAX_BRIEF: usize = 20_000;
const INVALID: &str = "No changes made. Check the examples and try again.";

pub(super) fn enable(book: &mut Book, now: u64) -> Result<Job, String> {
    if let Some(job) = book.kept().find(|job| job.watch == Watch::Dream) {
        return Ok(job.clone());
    }
    book.create(Wish {
        title: Some("Review learned knowledge".into()),
        task: Some("When idle, check a sample of completed work against this project's pages. Save only verified, reusable lessons. Never change rules or run commands.".into()),
        schedule: Some(Schedule { at: vec!["03:00".into()], ..Schedule::default() }),
        watch: Some(Watch::Dream), acts: Some(false)
    },String::new(),now)
}

#[derive(Serialize, Deserialize)]
struct Example {
    path: PathBuf,
    at: u64,
    digest: [u8; 32],
}

fn inside(root: &Path, path: &Path) -> Option<PathBuf> {
    let p = crate::paths::canonicalize_plain(path).ok()?;
    let meta = p.metadata().ok()?;
    (p.starts_with(root)
        && p.extension()? == "jsonl"
        && !jsonl::is_director_session(&p)
        && meta.is_file()
        && meta.len() <= MAX_FILE
        && !jsonl::parse_header(&p).is_chrome())
    .then_some(p)
}

fn example(turn: &jsonl::StoryTurn) -> Option<(u64, Value)> {
    let at = u64::try_from(turn.reply_at?).ok()?;
    if !turn.stopped
        || turn.incomplete
        || turn.generated
        || turn.request.trim().is_empty()
        || turn.request.len() > 1600
        || turn.reply.trim().is_empty()
        || turn.reply.len() > 4000
        || library::sensitive(&turn.request)
        || library::sensitive(&turn.reply)
    {
        return None;
    }
    let mut bytes = turn.reply.len();
    for said in turn.report.iter().chain(&turn.answers) {
        bytes += said.text.len();
        if bytes > 4000
            || library::sensitive(&said.text)
            || said.text.contains("characters cut ...]")
        {
            return None;
        }
    }
    let mut value = json!({"request":turn.request,"result":turn.reply,"calls":turn.tool_calls,"errors":turn.tool_errors});
    // An async wake-up can replace the substantive answer with just “Done”.
    // Include the earlier report and any answers in the same evidence digest.
    if let Some(report) = &turn.report {
        value["earlierReport"] = json!(&report.text);
    }
    if !turn.answers.is_empty() {
        value["answers"] = json!(
            turn.answers
                .iter()
                .map(|answer| &answer.text)
                .collect::<Vec<_>>()
        );
    }
    Some((at, value))
}

fn examples_from(path: &Path) -> Vec<(u64, Value)> {
    jsonl::with_story(path, |story| {
        // An error or a call without words leaves the previous reply in place.
        // Check the live fold too, both when sampling and before committing.
        if story.standing != jsonl::Standing::Ended
            || !story.jobs.is_empty()
            || !story.open.is_empty()
        {
            return Vec::new();
        }
        story
            .turns
            .iter()
            .rev()
            .take(12)
            .filter_map(example)
            .collect()
    })
}

fn digest(value: &Value) -> [u8; 32] {
    Sha256::digest(value.to_string().as_bytes()).into()
}

pub(super) fn collect(
    dir: &Path,
    root: &Path,
    job: &Job,
    chats: &[Chat],
    now: u64,
) -> Option<Look> {
    let setting = library::mode(dir).ok()?;
    let empty = || {
        Some(Look {
            seen: BTreeMap::new(),
            news: None,
        })
    };
    if setting.mode != Mode::Use {
        return empty();
    }
    // Don't compete with an active agent or analyse an unfinished exchange.
    if chats
        .iter()
        .any(|c| c.running || c.waits_for_itself || c.agents > 0)
    {
        return None;
    }
    let root = crate::paths::canonicalize_plain(root).ok()?;
    let since = job.looked.unwrap_or_default().max(now.saturating_sub(WEEK));
    let mut seen = BTreeMap::new();
    let mut examples = Vec::new();
    let mut project = None;
    let mut bytes = 0;
    let mut budget = MAX_FILE * 3;
    for chat in chats
        .iter()
        .filter(|c| !c.live() && !c.unseen && c.active_at > since)
        .take(24)
    {
        let Some(path) = inside(&root, Path::new(&chat.path)) else {
            continue;
        };
        let Some(cwd) = jsonl::parse_header(&path).cwd.filter(|s| !s.is_empty()) else {
            continue;
        };
        let cwd = library::project_key(cwd);
        if project.as_ref().is_some_and(|p| p != &cwd) {
            continue;
        }
        let size = path.metadata().ok()?.len();
        if size > budget {
            continue;
        }
        budget -= size;
        for (at, mut value) in examples_from(&path) {
            if at <= since || at > now || bytes + value.to_string().len() > 11_000 {
                continue;
            }
            project.get_or_insert_with(|| cwd.clone());
            let id = format!("e{}", examples.len() + 1);
            let proof = Example {
                path: path.clone(),
                at,
                digest: digest(&value),
            };
            seen.insert(id.clone(), serde_json::to_string(&proof).ok()?);
            value["ref"] = json!(id);
            bytes += value.to_string().len();
            examples.push(value);
            if examples.len() >= 8 {
                break;
            }
        }
        if examples.len() >= 8 {
            break;
        }
    }
    let Some(project) = project else {
        return empty();
    };
    let book = library::load(dir).ok()?;
    let index = book.index(now);
    let mut pages = index
        .latest
        .values()
        .copied()
        .filter(|p| p.project.as_ref() == Some(&project) && index.active.contains(&p.revision))
        .collect::<Vec<_>>();
    pages.sort_unstable_by_key(|p| std::cmp::Reverse(p.revision));
    let mut brief = json!({"examples":examples,"pages":[]});
    for p in pages.iter().take(12) {
        let value = json!({"id":p.id,"revision":p.revision,"title":p.title,"text":p.text,"protected":p.locked});
        if brief.to_string().len() + value.to_string().len() + 1 > MAX_BRIEF {
            continue;
        }
        brief["pages"].as_array_mut()?.push(value);
        seen.insert(format!("p{}", p.id), p.revision.to_string());
    }
    seen.insert("project".into(), project);
    seen.insert("mode".into(), setting.revision.to_string());
    Some(Look {
        seen,
        news: Some(brief.to_string()),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    changes: Vec<Value>,
}

struct Change {
    action: Action,
    example: String,
    edit: Edit,
}

fn checked_change(mut raw: Value) -> Option<Change> {
    // Deserialize the edit separately. With serde(flatten) a model's extra
    // scope or permission fields were silently ignored instead of rejected.
    let map = raw.as_object_mut()?;
    let action = serde_json::from_value(map.remove("action")?).ok()?;
    let example = map.remove("example")?.as_str()?.to_owned();
    let edit = serde_json::from_value(raw).ok()?;
    Some(Change {
        action,
        example,
        edit,
    })
}

/// A changed source or a race with a person rejects the batch. Not even a
/// valid first edit should be applied twice on a failed second edit.
pub(super) fn record(
    dir: &Path,
    root: &Path,
    run: &Running,
    raw: &str,
    now: u64,
) -> Result<String, String> {
    if raw.len() > 16_384 {
        return Err(INVALID.into());
    }
    let batch: Batch = serde_json::from_str(raw).map_err(|_| INVALID)?;
    if batch.changes.len() > 3 {
        return Err(INVALID.into());
    }
    let project = run.seen.get("project").ok_or(INVALID)?;
    let root = crate::paths::canonicalize_plain(root).map_err(|_| INVALID)?;
    let mut checked = Vec::new();
    for raw in batch.changes {
        let change = checked_change(raw).ok_or(INVALID)?;
        let edit = &change.edit;
        if let Some(id) = edit.id
            && run
                .seen
                .get(&format!("p{id}"))
                .and_then(|s| s.parse::<u64>().ok())
                != edit.revision
        {
            return Err(INVALID.into());
        }
        if edit.based_on.iter().flatten().any(|revision| {
            !run.seen.iter().any(|(k, v)| {
                k.strip_prefix('p')
                    .is_some_and(|id| id.parse::<u64>().is_ok())
                    && v == &revision.to_string()
            })
        }) {
            return Err(INVALID.into());
        }
        if !matches!(change.action, Action::Save | Action::Retire)
            || !change.example.starts_with('e')
        {
            return Err(INVALID.into());
        }
        let proof: Example = serde_json::from_str(run.seen.get(&change.example).ok_or(INVALID)?)
            .map_err(|_| INVALID)?;
        let path = inside(&root, &proof.path).ok_or(INVALID)?;
        if jsonl::parse_header(&path)
            .cwd
            .map(library::project_key)
            .as_ref()
            != Some(project)
            || !examples_from(&path)
                .into_iter()
                .any(|(at, v)| at == proof.at && digest(&v) == proof.digest)
        {
            return Err(INVALID.into());
        }
        let actor = Actor {
            author: Author::Dream,
            project: Some(project.clone()),
            source: Some(Source {
                session: path.to_string_lossy().into_owned(),
                ..Source::default()
            }),
        };
        checked.push((actor, change));
    }
    let count = checked.len();
    if count > 0 {
        library::write(dir, |book| {
            let setting = library::mode(dir)?;
            if setting.mode != Mode::Use
                || run.seen.get("mode") != Some(&setting.revision.to_string())
            {
                return Err(INVALID.into());
            }
            for (actor, change) in checked {
                book.apply(&actor, change.action, change.edit, now)?;
            }
            Ok(())
        })?;
    }
    Ok(format!(
        "Knowledge review complete. Changes saved: {count}."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::library::ModeChange;
    use std::fs;

    #[test]
    fn a_wake_up_does_not_hide_the_report_or_turn_a_failure_into_a_success() {
        let dir = std::env::temp_dir().join(format!("pulse-idle-wake-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sample.jsonl");
        let sample = |answer: &str, stop: &str, last: &str, synthetic: bool| {
            let messages = [
                json!({"role":"user","content":"Test a clean build","synthetic":synthetic}),
                json!({"role":"toolResult","toolName":"ask","details":{"answers":[{"question":"Which build?","answer":answer}]}}),
                json!({"role":"assistant","content":"Built with no warnings","stopReason":"stop"}),
                json!({"role":"assistant","content":last,"stopReason":stop}),
                json!({"role":"user","content":"Another task"}),
                json!({"role":"assistant","content":"All done","stopReason":"stop"}),
            ];
            let lines = messages.iter().enumerate().map(|(i,m)| {
                let entry = json!({"type":"message","timestamp":"2026-12-15T01:00:00.000Z","id":i.to_string(),"message":m});
                format!("{entry}\n")
            }).collect::<String>();
            fs::write(&file, lines).unwrap();
            examples_from(&file)
        };
        let good = sample("Release", "stop", "Done", false);
        assert_eq!(good.len(), 2);
        assert_eq!(good[1].1["earlierReport"], "Built with no warnings");
        assert_eq!(good[1].1["answers"][0], "Which build? → Release");
        assert_ne!(
            digest(&good[1].1),
            digest(&sample("Debug", "stop", "Done", false)[1].1)
        );
        assert_eq!(sample("token=fixture", "stop", "Done", false).len(), 1);
        assert_eq!(sample("Release", "stop", "Done", true).len(), 1);
        assert_eq!(sample("Release", "error", "", false).len(), 1);
        assert_eq!(sample("Release", "length", "Partial", false).len(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_an_idle_opt_in_can_publish_a_bounded_all_or_nothing_batch() {
        let root = std::env::temp_dir().join(format!(
            "pulse-idle-review-{}-{}",
            std::process::id(),
            crate::telemetry::now_ms()
        ));
        let sessions = root.join("sessions");
        let dir = root.join("state");
        fs::create_dir_all(&sessions).unwrap();
        let sessions = crate::paths::canonicalize_plain(&sessions).unwrap();
        let file = sessions.join("example.jsonl");
        let stamp = "2026-12-15T01:00:00.000Z";
        let now = 1_797_300_000_000;
        let raw = format!(
            "{}\n{}\n{}\n",
            json!({"type":"session","cwd":root,"version":3,"id":"fixture","timestamp":stamp}),
            json!({"type":"message","id":"a","timestamp":stamp,"message":{"role":"user","content":"Use a clean build first"}}),
            json!({"type":"message","id":"b","parentId":"a","timestamp":"2026-12-15T01:01:00.000Z","message":{"role":"assistant","content":[{"type":"text","text":"The build passed"}]}})
        );
        fs::write(&file, &raw).unwrap();
        let mut jobs = Book::default();
        let mut job = enable(&mut jobs, now).unwrap();
        assert_eq!(enable(&mut jobs, now).unwrap().id, job.id);
        let mut chats = vec![Chat {
            path: file.to_string_lossy().into_owned(),
            active_at: now,
            ..Chat::default()
        }];
        let look = |job: &Job, chats: &[Chat]| collect(&dir, &sessions, job, chats, now);
        assert!(look(&job, &chats).unwrap().news.is_none());
        library::set_mode(
            &dir,
            ModeChange {
                mode: Mode::Use,
                revision: 0,
            },
        )
        .unwrap();
        chats[0].running = true;
        assert!(look(&job, &chats).is_none());
        chats[0].running = false;
        let chat = &chats[0];
        for busy in [
            Chat {
                waits_for_itself: true,
                ..chat.clone()
            },
            Chat {
                agents: 1,
                ..chat.clone()
            },
        ] {
            assert!(look(&job, &[busy]).is_none());
        }
        for unfinished in [
            Chat {
                awaiting: true,
                ..chat.clone()
            },
            Chat {
                cut_off: true,
                ..chat.clone()
            },
            Chat {
                approval: "edit".into(),
                ..chat.clone()
            },
            Chat {
                unseen: true,
                ..chat.clone()
            },
        ] {
            assert!(look(&job, &[unfinished]).unwrap().news.is_none());
        }
        let packet = look(&job, &chats).unwrap();
        let news = packet.news.unwrap();
        assert!(news.contains("clean build"));
        assert!(!news.contains("example.jsonl"));
        job.begin("private".into(), packet.seen, now);
        let run = job.running.as_ref().unwrap();
        let valid = json!({"action":"save","example":"e1","title":"Checks/clean","text":"Verify on a clean build first."});
        let save = |changes: Value| {
            record(
                &dir,
                &sessions,
                run,
                &json!({"changes":changes}).to_string(),
                now,
            )
        };
        assert!(save(json!([valid, valid])).is_err());
        assert!(
            save(json!([{ "action":"save","example":"e3","title":"Another","text":"No proof" }]))
                .is_err()
        );
        assert!(save(json!([{"action":"save","example":"e1","shared":true,"title":"Leaks","text":"Bad scope"}])).is_err());
        assert!(library::load(&dir).unwrap().index(now).latest.is_empty());
        let waiting = json!({"type":"message","id":"c","parentId":"b","message":{"role":"assistant","content":[{"type":"toolCall","id":"t","name":"read"}]}});
        fs::write(&file, format!("{raw}{waiting}\n")).unwrap();
        assert!(
            save(json!([valid])).is_err(),
            "work resumed since the sample"
        );
        fs::write(&file, &raw).unwrap();
        assert!(save(json!([valid])).unwrap().ends_with("1."));
        let another = json!({"action":"save","example":"e1","title":"Checks/test","text":"Run another check."});
        fs::write(
            &file,
            raw.replace("The build passed", "An unrelated edited reply"),
        )
        .unwrap();
        assert!(save(json!([another])).is_err());
        fs::write(&file, raw).unwrap();
        library::set_mode(
            &dir,
            ModeChange {
                mode: Mode::Off,
                revision: 1,
            },
        )
        .unwrap();
        library::set_mode(
            &dir,
            ModeChange {
                mode: Mode::Use,
                revision: 2,
            },
        )
        .unwrap();
        assert!(save(json!([another])).is_err());
        assert_eq!(library::load(&dir).unwrap().index(now).latest.len(), 1);
        fs::remove_dir_all(root).unwrap();
    }
}
