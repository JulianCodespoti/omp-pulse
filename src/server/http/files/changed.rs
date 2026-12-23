//! The result files a turn's own commands left in the chat's folder.
//!
//! A chart or a report is usually written by a script the agent ran, and
//! nothing in the transcript says so. What is known is when each command ran.
//! A result file whose last change falls inside one of those runs is most
//! likely that command's.
//!
//! INVARIANT: most likely is not certain, so what speaks against it wins.
//! Another chat at work in the same folder makes every file of that time
//! anybody's, and then only one that the turn's commands name is reported.
//! `named` tells the phone which of the two it is.

use crate::sessions::{
    index::mtime_ms,
    jsonl::{self, CallRun},
};
use serde::Serialize;
use std::collections::VecDeque;
use std::path::Path;
use std::time::{Duration, Instant};

/// Calls one request may ask about. The phone sends the last of a longer turn.
pub(super) const MAX_CALLS: usize = 200;
const LIMITS: Limits = Limits {
    depth: 8,
    entries: 50_000,
    files: 24,
    time: Duration::from_millis(1_500),
};
/// A file system can round a time down to the second. Never up, so a file
/// changed after a command ended is not that command's.
const ROUNDING_MS: i64 = 1_000;
/// omp writes to a chat's file at least this often while a command of it runs:
/// at its start, and a minute later when it goes on in the background.
const QUIET_MS: i64 = 90_000;
/// Chats looked at in the folder that holds this one's file, and how many of
/// them are opened: those written to since the turn began.
const MAX_CHATS: usize = 2_000;
const MAX_CHATS_READ: usize = 32;
/// Lines read back in each. One that has written more since is as good as busy.
const CHAT_LINES: usize = 200;

/// Results a reader opens, as `web/src/domain/file-kind.ts` knows them. Not
/// source code, and not Markdown: an agent's notes are edits.
const RESULTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "pdf", "docx", "xlsx", "csv", "tsv",
    "stl", "mp4", "webm", "mov", "html", "htm", "doc", "xls", "ppt", "pptx", "odt", "ods", "rtf",
    "epub", "zip", "3mf", "step", "stp", "mp3", "wav", "m4a", "ogg", "flac", "tar", "gz", "tgz",
    "7z",
];
/// Folders that tools fill: a file there is a by-product of a build, a test
/// run or an installation. Hidden folders are left out as well.
const BY_PRODUCTS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    "vendor",
    "venv",
    "__pycache__",
    "site-packages",
    "coverage",
    "htmlcov",
    "test-results",
    "playwright-report",
    "Pods",
    "DerivedData",
];

pub(super) struct Limits {
    pub depth: usize,
    pub entries: usize,
    pub files: usize,
    pub time: Duration,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub(super) struct Changed {
    /// Relative to the chat's folder, with `/` between its parts.
    pub path: String,
    pub size: u64,
    pub mtime: i64,
    /// A command of the turn names the file, or the end of a short output does.
    pub named: bool,
}

/// The result files in `cwd` that changed while one of `calls` ran, newest
/// first. `calls` are tool calls of the turn that `reply` ends, and the times
/// are the transcript's own: the phone's clock is another.
pub(super) fn during(session: &Path, cwd: &Path, reply: &str, calls: &[&str]) -> Vec<Changed> {
    let runs = jsonl::read_turn_work(session, reply)
        .map(|turn| jsonl::call_runs(&turn.entries, calls))
        .unwrap_or_default();
    let (Some(first), Some(last)) = (
        runs.iter().map(|run| run.started_ms).min(),
        runs.iter().map(|run| run.ended_ms).max(),
    ) else {
        return Vec::new();
    };
    let mut files = walk(cwd, &runs, &LIMITS);
    if files.iter().any(|file| !file.named) && others_at_work(session, first, last) {
        files.retain(|file| file.named);
    }
    files
}

/// Whether another chat of this folder was at work between `from` and `to`.
/// omp keeps the chats of one project folder side by side.
fn others_at_work(session: &Path, from: i64, to: i64) -> bool {
    let Some(chats) = session.parent().and_then(|dir| std::fs::read_dir(dir).ok()) else {
        return false;
    };
    let (mut seen, mut read) = (0, 0);
    for chat in chats.flatten() {
        let path = chat.path();
        if path.extension().is_none_or(|ext| ext != "jsonl") || path == session {
            continue;
        }
        seen += 1;
        let written = chat.metadata().map_or(0, |meta| mtime_ms(&meta) as i64);
        if seen <= MAX_CHATS && written < from - QUIET_MS {
            continue;
        }
        read += 1;
        // Too many to look at each: then nobody can say there is none.
        if seen > MAX_CHATS || read > MAX_CHATS_READ || wrote_between(&path, from - QUIET_MS, to) {
            return true;
        }
    }
    false
}

/// Whether the last line that `chat` got before `to` is from after `from`.
fn wrote_between(chat: &Path, from: i64, to: i64) -> bool {
    let page = jsonl::read_backward(chat, None, CHAT_LINES);
    let mut newest_first = page.entries.iter().rev().filter_map(jsonl::entry_ms);
    match newest_first.find(|at| *at <= to) {
        Some(at) => at >= from,
        // Everything read is newer. The rest is unknown, if there is any.
        None => page.next_before.is_some(),
    }
}

fn is_result(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| RESULTS.iter().any(|known| known.eq_ignore_ascii_case(ext)))
}

/// Level by level, so that a limit cuts off the deepest folders and not
/// whichever came last. Links are never followed: a folder in the project can
/// be a link out of it.
pub(super) fn walk(cwd: &Path, runs: &[CallRun], limits: &Limits) -> Vec<Changed> {
    let Ok(root) = cwd.canonicalize() else {
        return Vec::new();
    };
    let until = Instant::now() + limits.time;
    let mut found: Vec<Changed> = Vec::new();
    let mut folders = VecDeque::from([(root.clone(), 1)]);
    let mut entries = 0;
    'walk: while let Some((folder, depth)) = folders.pop_front() {
        let Ok(listing) = std::fs::read_dir(&folder) else {
            continue;
        };
        for entry in listing.flatten() {
            entries += 1;
            if entries > limits.entries || Instant::now() >= until {
                break 'walk;
            }
            let (Ok(kind), name) = (entry.file_type(), entry.file_name()) else {
                continue;
            };
            let Some(name) = name.to_str().filter(|name| !name.starts_with('.')) else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() {
                if depth < limits.depth && !BY_PRODUCTS.contains(&name) {
                    folders.push_back((path, depth + 1));
                }
                continue;
            }
            if !kind.is_file() || !is_result(&path) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let mtime = mtime_ms(&meta) as i64;
            let ran =
                |run: &&CallRun| run.started_ms - ROUNDING_MS <= mtime && mtime <= run.ended_ms;
            if !runs.iter().any(|run| ran(&run)) {
                continue;
            }
            let Some(relative) = relative(&path, &root) else {
                continue;
            };
            found.push(Changed {
                named: runs.iter().filter(ran).any(|run| run.words.contains(name)),
                path: relative,
                size: meta.len(),
                mtime,
            });
        }
    }
    found.sort_by(|a, b| b.mtime.cmp(&a.mtime).then_with(|| a.path.cmp(&b.path)));
    found.truncate(limits.files);
    found
}

fn relative(path: &Path, root: &Path) -> Option<String> {
    let parts: Option<Vec<&str>> = path
        .strip_prefix(root)
        .ok()?
        .components()
        .map(|part| part.as_os_str().to_str())
        .collect();
    Some(parts?.join("/"))
}
