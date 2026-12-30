//! `/api/search`: bounded, byte-addressable full-text search over session files.
//!
//! The newest sessions are always searched directly. For older sessions omp's
//! `transcripts.db` archive can nominate more files from its ordinary `files`
//! and `messages` tables (the content behind FTS5). We skip overflow rows and
//! read checkpointed pages only, not the WAL; unindexed/uncertain history
//! remains outside the bounded search. Archived text never supplies a hit or
//! an offset: both come from the original JSONL.

use super::*;
use crate::server::director_talk::same_project;
use crate::sessions::jsonl;
use crate::sessions::sqlite_read::{Database, Field};
use crate::types::SessionInfo;
use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::Response,
};
use regex::{Regex, RegexBuilder};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    fs,
    sync::Arc,
};

/// Search caps (contract 9): the work is bounded so one phone query never
/// walks the whole store (~3365 session files, 3.2 GB on this machine).
/// Files scanned: the newest sessions plus at most `SEARCH_ARCHIVE_FILES`
/// older archive candidates. Bytes per file: only the newest
/// `SEARCH_TAIL_BYTES` (the whole file when smaller).
/// `limit` defaults to 50 and caps at 200.
///
/// omp's index stores no entry id or JSONL offset. A candidate cannot
/// broaden path/project access or skip the exact substring match.
const SEARCH_DEFAULT_LIMIT: usize = 50;
const SEARCH_MAX_LIMIT: usize = 200;
const SEARCH_MAX_FILES: usize = 200;
const SEARCH_ARCHIVE_FILES: usize = 50;
const ARCHIVE_READ_BYTES: u64 = 16 * 1024 * 1024;
const ARCHIVE_FILE_ROWS: usize = 8_192;
const ARCHIVE_MESSAGE_ROWS: usize = 32_768;
/// 512 KiB per file ≈ the last ~10k words of a session. Measured on this
/// machine (874 listed sessions, 3.2 GB store): worst-case zero-hit search
/// over 200 files costs ~1 s (see the `bench_search_real_store` numbers in
/// the report); a typical hit in the newest sessions costs tens of ms.
const SEARCH_TAIL_BYTES: u64 = 512 * 1024;
/// Matching text is truncated to at most this many chars (the contract's
/// `<=200`); an ellipsis signals truncation, so a real truncation yields
/// 198 chars and an untouched short message stays verbatim.
const SEARCH_LINE_MAX: usize = 200;

/// What a message must hold to be found: the query as it was typed, or each of
/// its words, wherever they stand.
struct Needle(Vec<Regex>);

impl Needle {
    fn new(query: &str, by_word: bool) -> Result<Self, regex::Error> {
        let mut parts = vec![query];
        if by_word {
            let words = query.split_whitespace();
            let words = words.map(|word| word.trim_matches(['"', '\'', ',', '.', ':', '?', '!']));
            let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
            // "it" and "to" are in every message, and tell nothing.
            let telling = words.iter().filter(|word| word.chars().count() > 2);
            let telling: Vec<&str> = telling.copied().collect();
            parts = match (telling.is_empty(), words.is_empty()) {
                (false, _) => telling,
                (true, false) => words,
                (true, true) => parts,
            };
            // The longest is the rarest: most messages fail on it at once.
            parts.sort_by_key(|word| std::cmp::Reverse(word.len()));
        }
        let parts = parts.into_iter().map(|part| {
            RegexBuilder::new(&regex::escape(part))
                .case_insensitive(true)
                .build()
        });
        parts.collect::<Result<_, _>>().map(Self)
    }

    /// Where the rarest part stands, if all of them are there.
    fn find<'t>(&self, text: &'t str) -> Option<regex::Match<'t>> {
        let (rarest, others) = self.0.split_first()?;
        let found = rarest.find(text)?;
        others
            .iter()
            .all(|part| part.is_match(text))
            .then_some(found)
    }
}

/// How much of what is found is told.
#[derive(Clone, Copy)]
struct Room {
    limit: usize,
    /// Of one chat: otherwise the newest says it thirty times, and the one that
    /// decided it is never reached.
    each: usize,
}

/// Full-text search across session JSONL files: case-insensitive substring
/// match on user/assistant message text only (tool entries and non-text
/// content blocks are skipped as noise), newest sessions and newest lines
/// first, stopping as soon as `limit` hits are found. `words=1` finds messages
/// with every word of the query instead of the phrase, and `each` caps the hits
/// of one session. A hit is `{path, title, line, role, at, offset}` with `line`
/// ≤ 200 chars and `offset` the byte offset of the matching message's line in the
/// file. `project` is a directory, or the name of one with its worktrees. The reply
/// also carries `scannedFiles` and `truncated` ([`search_truncated`]).
pub(super) async fn search(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(needle) = q
        .get("q")
        .map(|query| query.trim())
        .filter(|query| !query.is_empty())
    else {
        return err_status(StatusCode::BAD_REQUEST, "q required");
    };
    let by_word = q.get("words").is_some_and(|value| value == "1");
    let Ok(needle) = Needle::new(needle, by_word) else {
        return err_status(StatusCode::BAD_REQUEST, "search query too long");
    };
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(SEARCH_DEFAULT_LIMIT)
        .clamp(1, SEARCH_MAX_LIMIT);
    let each = q.get("each").and_then(|each| each.parse().ok());
    let each = each.unwrap_or(limit).clamp(1, limit);

    // The scan reads up to SEARCH_MAX_FILES transcript tails (~1 s worst case
    // measured on the desktop, slower under proot). On a runtime worker — the
    // phone has two — it stalled every socket and request scheduled there for
    // the whole scan, once per keystroke-debounced query. Same blocking-pool
    // rule as history reads (`off_runtime`).
    let sessions_root = state.cfg.sessions_root.clone();
    let archive_db = crate::paths::omp_transcript_db(&state.cfg.home);
    let project = q.get("project").filter(|value| !value.is_empty()).cloned();
    // Dropping the HTTP future on disconnect doesn't stop spawn_blocking.
    // Only this request owns the receiver; identical searches on other phones
    // and Director's library scans must keep going.
    let (request, _lifetime) = tokio::sync::oneshot::channel::<()>();
    let Some((hits, scanned, truncated)) = off_runtime(move || {
        search_sessions(
            &sessions_root,
            archive_db.as_deref(),
            project.as_deref(),
            &needle,
            Room { limit, each },
            &|| request.is_closed(),
        )
    })
    .await
    else {
        return err_status(StatusCode::INTERNAL_SERVER_ERROR, "search failed");
    };
    ok(json!({ "ok": true, "hits": hits, "scannedFiles": scanned, "truncated": truncated }))
}

fn search_sessions(
    root: &FsPath,
    archive_db: Option<&FsPath>,
    project: Option<&str>,
    needle: &Needle,
    room: Room,
    cancelled: &dyn Fn() -> bool,
) -> (Vec<Value>, usize, bool) {
    scan_sessions(
        root,
        archive_db,
        |cwd| project.is_none_or(|name| in_project(cwd, name)),
        needle,
        room,
        cancelled,
    )
}

/// The brief groups worktrees by display name. A source for a learned page
/// must come from its exact folder, even before choosing archive candidates.
pub(super) fn search_history(
    root: &FsPath,
    archive_db: Option<&FsPath>,
    folder: &str,
    phrase: &Regex,
    limit: usize,
) -> (Vec<Value>, usize, bool) {
    scan_sessions(
        root,
        archive_db,
        |cwd| crate::server::library::same_project(cwd, folder),
        &Needle(vec![phrase.clone()]),
        Room { limit, each: limit },
        &|| false,
    )
}

fn scan_sessions(
    root: &FsPath,
    archive_db: Option<&FsPath>,
    in_scope: impl Fn(&str) -> bool,
    needle: &Needle,
    Room { limit, each }: Room,
    cancelled: &dyn Fn() -> bool,
) -> (Vec<Value>, usize, bool) {
    let mut hits = Vec::new();
    if cancelled() {
        return (hits, 0, true);
    }
    let mut sessions = jsonl::list_sessions(root);
    sessions.retain(|session| in_scope(&session.cwd));
    let total = sessions.len();
    let mut scanned = 0;
    let mut window_cut = false;
    let (recent, older) = sessions.split_at(total.min(SEARCH_MAX_FILES));
    for session in recent {
        let budget = limit - hits.len();
        if budget == 0 || cancelled() {
            break;
        }
        window_cut |= search_file(
            &session.path,
            &session.title,
            needle,
            &mut hits,
            budget.min(each),
        );
        scanned += 1;
    }
    if hits.len() < limit
        && !older.is_empty()
        && !cancelled()
        && let Some(candidates) =
            archive_db.and_then(|db| archive_candidates(db, older, needle, cancelled))
    {
        for index in candidates {
            let budget = limit - hits.len();
            if budget == 0 || cancelled() {
                break;
            }
            let session = &older[index];
            window_cut |= search_file(
                &session.path,
                &session.title,
                needle,
                &mut hits,
                budget.min(each),
            );
            scanned += 1;
        }
    }
    let truncated = search_truncated(hits.len() >= limit, total, scanned, window_cut);
    (hits, scanned, truncated)
}

/// Director knows a project by its name. A search in "shop" found nothing, because
/// no directory is called that, and was told as "nobody has said so".
fn in_project(cwd: &str, project: &str) -> bool {
    if project.contains(['/', '\\']) {
        return cwd == project;
    }
    let name = cwd.trim_end_matches(['/', '\\']);
    let name = name.rsplit(['/', '\\']).next().unwrap_or(name);
    same_project(name, project)
}

/// Match the archived text as a hint, but only open paths in the validated
/// terminal-session listing. A stale row, deleted file or bad page cannot
/// create a hit, even if the database says it matches.
fn archive_candidates(
    db_path: &FsPath,
    sessions: &[SessionInfo],
    needle: &Needle,
    cancelled: &dyn Fn() -> bool,
) -> Option<Vec<usize>> {
    let needle = needle.0.first()?;
    let before = fs::metadata(db_path).ok()?;
    if !before.is_file() {
        return None;
    }
    let mut file = fs::File::open(db_path).ok()?;
    let mut db = Database::open(&mut file, ARCHIVE_READ_BYTES)?;
    let older_paths: HashMap<&str, usize> = sessions
        .iter()
        .enumerate()
        .map(|(index, session)| (session.path.as_str(), index))
        .collect();
    let mut targets = HashMap::new();
    db.visit_table("files", true, ARCHIVE_FILE_ROWS, |rowid, fields| {
        if let [_, Field::Text(path), Field::Text(id), ..] = fields
            && let Some(&index) = older_paths.get(*path)
            && sessions[index].id == *id
        {
            targets.insert(rowid, index);
        }
        !cancelled()
    });
    if targets.is_empty() || cancelled() {
        return None;
    }
    // omp joins content blocks with newlines; Pulse joins them with spaces.
    // Relax the hint at those seams, without re-copying each indexed row.
    let source = needle.as_str();
    let relaxed = source
        .contains(' ')
        .then(|| {
            RegexBuilder::new(&source.replace(' ', "[ \\n]"))
                .case_insensitive(true)
                .build()
                .ok()
        })
        .flatten();
    let hint = relaxed.as_ref().unwrap_or(needle);
    let mut candidates = HashSet::new();
    db.visit_table("messages", true, ARCHIVE_MESSAGE_ROWS, |_, fields| {
        if let [
            _,
            Field::Integer(file_id),
            Field::Text("user" | "assistant"),
            _,
            Field::Text(text),
            ..,
        ] = fields
            && let Ok(file_id) = u64::try_from(*file_id)
            && let Some(&index) = targets.get(&file_id)
            && !candidates.contains(&index)
            && hint.is_match(text)
        {
            candidates.insert(index);
        }
        candidates.len() < SEARCH_ARCHIVE_FILES && !cancelled()
    });
    let after = file.metadata().ok()?;
    if before.len() != after.len() || before.modified().ok()? != after.modified().ok()? {
        return None;
    }
    let mut candidates: Vec<_> = candidates.into_iter().collect();
    candidates.sort_unstable();
    Some(candidates)
}

/// Whether the search caps, not the absence of matches, ended the scan: some
/// sessions were never opened, or a scanned one had older text outside its
/// tail window. "No messages match" alone then claimed older discussions do
/// not exist. A full result (`limit` hits) is complete as asked, so it is
/// never reported truncated.
fn search_truncated(full: bool, total: usize, scanned: usize, window_cut: bool) -> bool {
    !full && (scanned < total || window_cut)
}

/// Scan the captured tail newest first. The byte offset comes from the line
/// iterator, not from a second forward pass over all lines in the window.
fn search_file(
    path: &str,
    title: &str,
    needle: &Needle,
    hits: &mut Vec<Value>,
    budget: usize,
) -> bool {
    let Ok(tail) = jsonl::RecentLines::read(FsPath::new(path), SEARCH_TAIL_BYTES) else {
        return false;
    };
    let stop = hits.len().saturating_add(budget);
    for (offset, line) in tail.newest_first() {
        if hits.len() >= stop {
            break;
        }
        let Ok(entry) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if entry.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let Some(message) = entry.get("message") else {
            continue;
        };
        let Some(role @ ("user" | "assistant")) = message.get("role").and_then(Value::as_str)
        else {
            continue;
        };
        let Some(text) = message_text(message.get("content")) else {
            continue;
        };
        let Some(matched) = needle.find(&text) else {
            continue;
        };
        let mut hit = json!({
            "path": path,
            "title": title,
            "line": search_snippet(&text, matched),
            "role": role,
            "at": entry.get("timestamp"),
            "offset": offset,
        });
        // The entry's own id lets the phone open the chat AT this message.
        if let Some(id) = entry.get("id").and_then(Value::as_str) {
            hit["entryId"] = json!(id);
        }
        hits.push(hit);
    }
    tail.truncated()
}

/// Concatenate textual content from a message `content` value: the `text`
/// field of each `type:"text"` block, or the whole string when content is a
/// plain string. None when there is no textual content (image-only,
/// tool-only, thinking-only messages), mirroring `jsonl`'s snippet extractor.
pub(super) fn message_text(content: Option<&Value>) -> Option<Cow<'_, str>> {
    match content? {
        Value::String(text) => (!text.is_empty()).then_some(Cow::Borrowed(text)),
        Value::Array(blocks) => {
            let mut text = blocks
                .iter()
                .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .filter(|text| !text.is_empty());
            let first = text.next()?;
            let Some(second) = text.next() else {
                return Some(Cow::Borrowed(first));
            };
            let mut joined = String::with_capacity(first.len() + second.len() + 1);
            joined.push_str(first);
            joined.push(' ');
            joined.push_str(second);
            for part in text {
                joined.push(' ');
                joined.push_str(part);
            }
            Some(Cow::Owned(joined))
        }
        _ => None,
    }
}

/// Match previews used to show only the start of a long answer, so the phone
/// would find a result but not the phrase it matched. Keep the query in view
/// and reserve room for the leading ellipsis and surrounding words.
pub(super) fn search_snippet(text: &str, matched: regex::Match<'_>) -> String {
    let match_chars = matched.as_str().chars().take(SEARCH_LINE_MAX).count();
    let context = SEARCH_LINE_MAX.saturating_sub(match_chars + 4).min(80);
    let start = text[..matched.start()]
        .char_indices()
        .rev()
        .nth(context)
        .map_or(0, |(at, ch)| at + ch.len_utf8());
    let mut snippet = truncate_search_line(&text[start..]);
    if start != 0 {
        snippet.insert(0, '…');
    }
    snippet
}

/// Render a matching message as one searchable line: whitespace collapsed,
/// then truncated to `SEARCH_LINE_MAX` chars on a UTF-8 boundary, with an
/// ellipsis appended only when truncation actually happened (≤ 200 chars).
/// A separator space is deferred until the next non-space char, so runs of
/// whitespace AND leading/trailing whitespace collapse away. Chars are
/// counted as we push (never re-counted), so this is O(n).
fn truncate_search_line(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(SEARCH_LINE_MAX * 4));
    let mut pending_space = false;
    let mut chars = 0usize;
    for ch in text.chars() {
        if ch.is_whitespace() {
            // A separator belongs between words; a pending one is dropped if
            // the text ends here (or the next char is more whitespace).
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            if chars >= SEARCH_LINE_MAX - 3 {
                out.push('…');
                return out;
            }
            out.push(' ');
            chars += 1;
            pending_space = false;
        }
        if chars >= SEARCH_LINE_MAX - 3 {
            out.push('…');
            return out;
        }
        out.push(ch);
        chars += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn needle(query: &str) -> Needle {
        Needle::new(query, false).unwrap()
    }

    const ALL: Room = Room {
        limit: 50,
        each: 50,
    };

    #[test]
    fn dropping_a_search_stops_before_the_next_file_but_not_another_request() {
        let dir = crate::paths::testenv::scratch("search-disconnect");
        let files = dir.join("project");
        fs::create_dir_all(&files).unwrap();
        for id in ["first", "second", "third"] {
            let header = json!({"type":"session","id":id,"title":id,"cwd":"/work/pulse"});
            fs::write(files.join(format!("{id}.jsonl")), format!("{header}\n")).unwrap();
        }
        let query = needle("no match");
        let run = |cancelled: &dyn Fn() -> bool| {
            let (_, scanned, cut) = search_sessions(&dir, None, None, &query, ALL, cancelled);
            (scanned, cut)
        };
        let (request, lifetime) = tokio::sync::oneshot::channel::<()>();
        let lifetime = std::cell::Cell::new(Some(lifetime));
        let checks = std::cell::Cell::new(0);
        assert_eq!(
            run(&|| {
                if checks.get() == 2 {
                    drop(lifetime.take());
                }
                checks.set(checks.get() + 1);
                request.is_closed()
            }),
            (1, true)
        );
        assert_eq!(run(&|| request.is_closed()), (0, true));
        assert_eq!(run(&|| false), (3, false));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn search_only_opens_terminal_sessions_in_the_exact_project() {
        let dir = crate::paths::testenv::scratch("search-project-origin");
        let files = dir.join("project");
        std::fs::create_dir_all(&files).unwrap();
        for (id, cwd, origin) in [
            ("normal", "/work/pulse", None),
            ("chrome", "/work/pulse", Some("chrome")),
            ("outside", "/other/pulse", None),
        ] {
            let header = json!({"type":"session","id":id,"title":id,"cwd":cwd,"origin":origin});
            let message = json!({"type":"message","id":"hit","message":{"role":"user","content":"find this needle"}});
            std::fs::write(
                files.join(format!("{id}.jsonl")),
                format!("{header}\n{message}\n"),
            )
            .unwrap();
        }
        let query = needle("needle");
        let (hits, scanned, truncated) =
            search_sessions(&dir, None, Some("/work/pulse"), &query, ALL, &|| false);
        assert_eq!(scanned, 1);
        assert!(!truncated);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["title"], "normal");
        assert_eq!(hits[0]["entryId"], "hit");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_search_by_words_reaches_every_chat_of_a_project_by_its_name() {
        let dir = crate::paths::testenv::scratch("search-words");
        let files = dir.join("project");
        std::fs::create_dir_all(&files).unwrap();
        for (id, cwd) in [
            ("main", "/work/shop"),
            ("tree", "/work/trees/shop-1a2b"),
            ("other", "/work/shopping"),
        ] {
            let mut lines = json!({"type":"session","id":id,"title":id,"cwd":cwd}).to_string();
            for text in [
                "The voice calls are in",
                "Merged, with calls by VOICE",
                "Merged: voice, calls",
            ] {
                let line = json!({"type":"message","message":{"role":"assistant","content":text}});
                lines.push_str(&format!("\n{line}"));
            }
            std::fs::write(files.join(format!("{id}.jsonl")), lines + "\n").unwrap();
        }
        let phrase = Regex::new("voice calls").unwrap();
        assert_eq!(search_history(&dir, None, "shop", &phrase, 24).1, 0);
        let (evidence, scanned, _) = search_history(&dir, None, "/work/shop", &phrase, 24);
        assert_eq!((scanned, evidence.len()), (1, 1));
        assert_eq!(evidence[0]["title"], "main");
        let found = |query: &str, by_word, each| {
            let query = Needle::new(query, by_word).unwrap();
            let room = Room { limit: 50, each };
            let (hits, ..) = search_sessions(&dir, None, Some("shop"), &query, room, &|| false);
            let mut titles: Vec<String> = hits
                .iter()
                .map(|hit| hit["title"].as_str().unwrap().to_owned())
                .collect();
            titles.sort();
            titles
        };
        assert_eq!(found("is merged, \"voice calls\"", true, 50).len(), 4);
        assert_eq!(found("merged voice calls", true, 1), ["main", "tree"]);
        assert!(found("merged voice calls", false, 50).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checkpointed_archive_nominates_older_files_but_only_jsonl_can_return_a_hit() {
        use crate::sessions::sqlite_read::fixture::{
            Value as Column, cell, empty_db, leaf, record,
        };
        use std::fs::{FileTimes, OpenOptions};
        use std::time::{Duration, UNIX_EPOCH};

        let dir = crate::paths::testenv::scratch("search-checkpointed-archive");
        let root = dir.join("sessions");
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        let txt = |text: &str| Column::Text(text.into());
        let int = Column::Integer;
        let write = |id: &str, mtime: u64, content: Value| {
            let path = project.join(format!("{id}.jsonl"));
            let header = format!("{}\n", json!({"type":"session","id":id,"cwd":"/work"}));
            let message =
                json!({"type":"message","id":"anchor","message":{"role":"user","content":content}});
            fs::write(&path, format!("{header}{message}\n")).unwrap();
            OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_times(FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(mtime)))
                .unwrap();
            (path, header.len())
        };
        for n in 0..SEARCH_MAX_FILES {
            write(&format!("recent-{n}"), 4_000, json!("newer and unrelated"));
        }
        let (old, offset) = write(
            "old",
            3_000,
            json!([
                {"type":"text","text":"Chapter"},
                {"type":"text","text":"marker"}
            ]),
        );
        let (stale, _) = write("stale", 2_000, json!("rewritten"));
        write("not-indexed", 1_000, json!("Chapter marker"));
        let db_path = dir.join("transcripts.db");
        let mut db = empty_db(3);
        let table = |root_page, name| {
            cell(
                root_page as u64,
                record(vec![
                    txt("table"),
                    txt(name),
                    txt(name),
                    int(root_page),
                    txt("x"),
                ]),
            )
        };
        leaf(&mut db, 1, vec![table(2, "files"), table(3, "messages")]);
        let indexed = |rowid, path: &FsPath, id| {
            cell(
                rowid,
                record(vec![
                    int(0),
                    txt(&path.to_string_lossy()),
                    txt(id),
                    txt("/work"),
                    int(1),
                    int(1),
                ]),
            )
        };
        leaf(
            &mut db,
            2,
            vec![indexed(1, &old, "old"), indexed(2, &stale, "stale")],
        );
        let message = |rowid, file_id, text| {
            cell(
                rowid,
                record(vec![int(0), int(file_id), txt("user"), int(0), txt(text)]),
            )
        };
        leaf(
            &mut db,
            3,
            vec![
                message(1, 1, "Chapter\nmarker"),
                message(2, 2, "CHAPTER MARKER"),
            ],
        );
        fs::write(&db_path, db).unwrap();

        let query = needle("chapter marker");
        let (hits, scanned, truncated) =
            search_sessions(&root, Some(&db_path), Some("/work"), &query, ALL, &|| false);
        assert_eq!(scanned, SEARCH_MAX_FILES + 2);
        assert!(truncated, "the unindexed file was not searched");
        assert_eq!(hits.len(), 1, "an old index row alone is not a result");
        assert_eq!(hits[0]["path"], old.to_string_lossy().as_ref());
        assert_eq!(hits[0]["entryId"], "anchor");
        assert_eq!(hits[0]["offset"].as_u64(), Some(offset as u64));

        fs::write(&db_path, b"truncated checkpoint").unwrap();
        let (hits, scanned, truncated) =
            search_sessions(&root, Some(&db_path), Some("/work"), &query, ALL, &|| false);
        assert!(hits.is_empty());
        assert_eq!(scanned, SEARCH_MAX_FILES);
        assert!(truncated);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn search_preview_shows_a_late_unicode_match_and_ignores_an_uncommitted_line() {
        let dir = crate::paths::testenv::scratch("search-preview");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("search-session.jsonl");
        let header = "{\"type\":\"session\",\"id\":\"session\",\"cwd\":\"/work\"}\n";
        let text = format!("{}Needlé {}", "before ".repeat(200), "after ".repeat(200));
        let message =
            json!({"type":"message","id":"anchor","message":{"role":"assistant","content":text}});
        let incomplete = json!({"type":"message","id":"uncommitted","message":{"role":"user","content":"needlé"}});
        std::fs::write(&path, format!("{header}{message}\n{incomplete}")).unwrap();
        let mut hits = Vec::new();
        assert!(!search_file(
            &path.to_string_lossy(),
            "fixture",
            &needle("NEEDLÉ"),
            &mut hits,
            10
        ));
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["entryId"], "anchor");
        assert_eq!(hits[0]["offset"].as_u64(), Some(header.len() as u64));
        let snippet = hits[0]["line"].as_str().unwrap();
        assert!(snippet.starts_with('…'));
        assert!(snippet.contains("Needlé"));
        assert!(snippet.chars().count() <= SEARCH_LINE_MAX);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn search_skips_tool_noise_and_matches_case_insensitively() {
        // A scratch session file mixing noise (tool entries, tool-role
        // messages, unparseable lines) with real user/assistant text: only the
        // human messages match, case-insensitively, newest line first, with
        // absolute byte offsets.
        let dir = crate::paths::testenv::scratch("search-noise");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("search-session.jsonl");
        let lines = [
            r#"{"type":"session","session":{"id":"s1","title":"demo","cwd":"/tmp"}}"#,
            r#"{"type":"tool","tool":"bash","input":{"command":"grep FOO"}}"#,
            r#"{"type":"message","message":{"role":"tool","content":"tool result FOO"}}"#,
            r#"{"type":"message","id":"u1","message":{"role":"user","content":[{"type":"text","text":"Where is foo?"}]}}"#,
            r#"{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"text","text":"Foo lives in bar."},{"type":"toolCall","id":"t1","name":"read"}]}}"#,
            r#"{"type":"message","message":{"role":"assistant","content":"plain FOO tail"}}"#,
        ];
        let joined = lines.join("\n") + "\n";
        std::fs::write(&path, &joined).unwrap();
        let mut hits = Vec::new();
        let cut = search_file(
            &path.to_string_lossy(),
            "demo",
            &needle("foo"),
            &mut hits,
            10,
        );
        assert!(!cut, "a file inside the window is searched whole");
        assert_eq!(
            hits.len(),
            3,
            "tool entries and tool-role messages are noise"
        );
        // Newest first within the file (the bottom of the file is newest).
        assert_eq!(hits[0]["role"], "assistant");
        assert!(hits[0]["line"].as_str().unwrap().contains("plain FOO tail"));
        assert_eq!(hits[1]["role"], "assistant");
        assert_eq!(hits[2]["role"], "user");
        // Offsets point at the matching message LINE's first byte (not the
        // substring's position inside it).
        let line_offsets: Vec<u64> = {
            let mut v = Vec::new();
            let mut o = 0u64;
            for l in joined.split_inclusive('\n') {
                v.push(o);
                o += l.len() as u64;
            }
            v
        };
        assert_eq!(hits[0]["offset"].as_u64(), Some(line_offsets[5])); // plain FOO tail
        assert_eq!(hits[1]["offset"].as_u64(), Some(line_offsets[4])); // Foo lives in bar
        assert_eq!(hits[2]["offset"].as_u64(), Some(line_offsets[3])); // Where is foo
        // The needle's case in the file does not matter.
        assert!(hits[2]["line"].as_str().unwrap().contains("Where is foo?"));
        // Each hit names its entry, so the chat can open at that message; an
        // entry without an id simply has none.
        assert_eq!(hits[2]["entryId"], "u1");
        assert_eq!(hits[1]["entryId"], "a1");
        assert!(hits[0].get("entryId").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_honors_budget_and_no_match() {
        let dir = crate::paths::testenv::scratch("search-budget");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("search-budget.jsonl");
        let lines = [
            r#"{"type":"message","message":{"role":"user","content":"alpha needle one"}}"#,
            r#"{"type":"message","message":{"role":"user","content":"alpha needle two"}}"#,
            r#"{"type":"message","message":{"role":"user","content":"alpha needle three"}}"#,
        ];
        std::fs::write(&path, lines.join("\n") + "\n").unwrap();
        let mut hits = Vec::new();
        search_file(
            &path.to_string_lossy(),
            "b",
            &needle("needle"),
            &mut hits,
            2,
        );
        assert_eq!(hits.len(), 2, "budget caps hits");
        assert!(hits[0]["line"].as_str().unwrap().contains("three"));
        assert!(hits[1]["line"].as_str().unwrap().contains("two"));
        let mut none = Vec::new();
        search_file(
            &path.to_string_lossy(),
            "b",
            &needle("absent"),
            &mut none,
            10,
        );
        assert!(none.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_reports_text_outside_the_tail_window() {
        let dir = crate::paths::testenv::scratch("search-window");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("search-window.jsonl");
        let old = r#"{"type":"message","message":{"role":"user","content":"ancient needle"}}"#;
        let filler = format!(
            r#"{{"type":"message","message":{{"role":"user","content":"{}"}}}}"#,
            "x".repeat(SEARCH_TAIL_BYTES as usize)
        );
        let recent = r#"{"type":"message","message":{"role":"user","content":"recent needle"}}"#;
        std::fs::write(&path, format!("{old}\n{filler}\n{recent}\n")).unwrap();
        let mut hits = Vec::new();
        let cut = search_file(
            &path.to_string_lossy(),
            "w",
            &needle("needle"),
            &mut hits,
            10,
        );
        let tail = jsonl::RecentLines::read(&path, SEARCH_TAIL_BYTES).unwrap();
        assert_eq!(tail.bytes_read(), SEARCH_TAIL_BYTES);
        assert!(cut, "the oldest text lay outside the window");
        assert_eq!(
            hits.len(),
            1,
            "only the recent message is inside the window"
        );
        assert!(hits[0]["line"].as_str().unwrap().contains("recent"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_is_truncated_only_when_a_cap_hid_sessions_or_text() {
        // Every session scanned whole: an empty result is the truth.
        assert!(!search_truncated(false, 12, 12, false));
        // The file cap left older sessions unopened.
        assert!(search_truncated(false, 3365, SEARCH_MAX_FILES, false));
        // A scanned session had older text outside its tail window.
        assert!(search_truncated(false, 12, 12, true));
        // A full page of hits is complete as asked, whatever was left.
        assert!(!search_truncated(true, 3365, 40, true));
    }

    #[test]
    fn search_line_truncates_at_200_chars_with_ellipsis() {
        let long = "word ".repeat(80); // 400 chars
        let line = truncate_search_line(&long);
        assert!(line.chars().count() <= SEARCH_LINE_MAX);
        assert!(line.ends_with('…'), "truncation is signalled");
        // Short text stays verbatim (no ellipsis).
        assert_eq!(truncate_search_line("short"), "short");
    }

    #[test]
    fn search_line_collapses_whitespace() {
        assert_eq!(truncate_search_line("a\n\tb   c"), "a b c");
        assert_eq!(
            truncate_search_line("  leading and trailing  "),
            "leading and trailing"
        );
    }

    #[test]
    fn message_text_takes_text_blocks_only() {
        let v: Value = serde_json::from_str(
            r#"{"content":[{"type":"text","text":"hello"},{"type":"toolCall","id":"x"},{"type":"text","text":"world"}]}"#,
        )
        .unwrap();
        assert_eq!(message_text(v.get("content")).unwrap(), "hello world");
        let s: Value = serde_json::from_str(r#"{"content":"plain"}"#).unwrap();
        assert_eq!(message_text(s.get("content")).unwrap(), "plain");
        let none: Value =
            serde_json::from_str(r#"{"content":[{"type":"toolCall","id":"x"}]}"#).unwrap();
        assert!(message_text(none.get("content")).is_none());
    }
}
