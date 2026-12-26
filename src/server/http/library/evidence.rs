//! Reopen a bounded, same-project chat message rather than trusting a summary.
//! An offset alone would silently point at different text after an omp rewrite.

use super::{Actor, Author, Config, Source, jsonl, library, session_under_root};
use crate::server::http::search::{message_text, search_history};
use regex::RegexBuilder;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};

const LINE_BYTES: u64 = 512 * 1024;
const EXCERPT: usize = 3_000;
const STALE: &str = "The source is unavailable or changed. Search again and verify it.";

pub(super) fn parse(link: &str) -> Result<Source, String> {
    let mut pieces = link.splitn(3, ':');
    let offset = pieces.next().and_then(|s| s.parse().ok()).ok_or(STALE)?;
    let digest = pieces
        .next()
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or(STALE)?;
    let session = pieces.next().ok_or(STALE)?;
    Ok(Source {
        session: session.to_owned(),
        offset: Some(offset),
        digest: Some(digest.to_owned()),
        entry_id: None,
    })
}

struct Message {
    digest: String,
    id: String,
    text: String,
    role: String,
    project: String,
    at: Value,
}

fn fingerprint(line: &[u8]) -> String {
    Sha256::digest(line)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn authorised(cfg: &Config, actor: &Actor, session: &str) -> Option<(std::path::PathBuf, String)> {
    let path = session_under_root(cfg, session)?;
    if jsonl::is_director_session(&path) || !path.is_file() {
        return None;
    }
    let project = library::project_key(jsonl::parse_header(&path).cwd.filter(|s| !s.is_empty())?);
    if actor.author != Author::Director && actor.project.as_ref() != Some(&project) {
        return None;
    }
    Some((path, project))
}

/// A first-turn title rewrite on Windows moved a valid source by 304 bytes.
/// Try a bounded window around the old offset, never a fuzzy text match. Reopen
/// the candidate through `message` to recheck scope and content after any race.
fn moved(cfg: &Config, actor: &Actor, source: &Source) -> Option<u64> {
    let digest = source.digest.as_ref()?;
    let offset = source.offset?;
    let (path, _) = authorised(cfg, actor, &source.session)?;
    let mut file = std::fs::File::open(path).ok()?;
    let mut at = offset.saturating_sub(LINE_BYTES + 1);
    file.seek(SeekFrom::Start(at)).ok()?;
    let mut window = Vec::new();
    file.take(3 * LINE_BYTES + 1)
        .read_to_end(&mut window)
        .ok()?;
    let mut whole = at == 0;
    for line in window.split_inclusive(|b| *b == b'\n') {
        if at > offset.saturating_add(LINE_BYTES) {
            break;
        }
        if whole
            && line.ends_with(b"\n")
            && line.len() as u64 <= LINE_BYTES
            && line.starts_with(b"{")
            && fingerprint(line) == *digest
        {
            return Some(at);
        }
        whole = true;
        at += line.len() as u64;
    }
    None
}

fn message(cfg: &Config, actor: &Actor, session: &str, offset: u64) -> Option<Message> {
    let (path, project) = authorised(cfg, actor, session)?;
    let mut file = std::fs::File::open(path).ok()?;
    if offset >= file.metadata().ok()?.len() {
        return None;
    }
    file.seek(SeekFrom::Start(offset.saturating_sub(1))).ok()?;
    let mut bytes = Vec::new();
    let mut lines = BufReader::new(file.take(LINE_BYTES + 2));
    if offset > 0 {
        lines.read_until(b'\n', &mut bytes).ok()?;
        if bytes != b"\n" {
            return None;
        }
        bytes.clear();
    }
    lines.read_until(b'\n', &mut bytes).ok()?;
    if bytes.len() as u64 > LINE_BYTES || !bytes.ends_with(b"\n") {
        return None;
    }
    let entry: Value = serde_json::from_slice(&bytes).ok()?;
    let m = &entry["message"];
    let role = m["role"].as_str()?;
    if entry["type"] != "message" || !matches!(role, "user" | "assistant") {
        return None;
    }
    let text = message_text(m.get("content"))?;
    if text.trim().is_empty() || library::sensitive(&text) {
        return None;
    }
    Some(Message {
        digest: fingerprint(&bytes),
        id: entry["id"].as_str()?.to_owned(),
        text: text.into_owned(),
        role: role.to_owned(),
        project,
        at: entry["timestamp"].clone(),
    })
}

/// A save is anchored to its initiating request when that message is in the
/// recent tail. This is provenance, not proof that the person endorsed a note.
/// Never substitute an earlier request when the latest one was sensitive.
pub(super) fn origin(cfg: &Config, actor: &Actor) -> Option<Source> {
    let session = &actor.source.as_ref()?.session;
    let path = session_under_root(cfg, session)?;
    let lines = jsonl::RecentLines::read(&path, LINE_BYTES).ok()?;
    for (offset, line) in lines.newest_first() {
        let Ok(entry) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if entry["type"] != "message" || entry["message"]["role"] != "user" {
            continue;
        }
        let m = message(cfg, actor, session, offset)?;
        if m.id != entry["id"] || m.role != "user" {
            return None;
        }
        return Some(Source {
            session: session.clone(),
            entry_id: Some(m.id),
            offset: Some(offset),
            digest: Some(m.digest),
        });
    }
    None
}

pub(super) fn search(cfg: &Config, actor: &Actor, query: &str) -> Result<Value, String> {
    if query.is_empty() {
        return Err("Name a phrase to look for in earlier chats.".into());
    }
    let project = actor
        .project
        .as_deref()
        .ok_or("Choose a project folder for chat search.")?;
    let needle = RegexBuilder::new(&regex::escape(query))
        .case_insensitive(true)
        .build()
        .map_err(|_| "Invalid query.")?;
    let db = crate::paths::omp_transcript_db(&cfg.home);
    let (hits, scanned, truncated) =
        search_history(&cfg.sessions_root, db.as_deref(), project, &needle, 24);
    let matching = |hit: &Value| {
        let session = hit["path"].as_str()?;
        let offset = hit["offset"].as_u64()?;
        if actor.source.as_ref().is_some_and(|s| s.session == session) {
            return None;
        }
        let m = message(cfg, actor, session, offset)?;
        if m.project != project || hit["entryId"] != m.id {
            return None;
        }
        let matched = needle.find(&m.text)?;
        let line = super::super::search::search_snippet(&m.text, matched);
        Some(
            json!({"evidence":format!("{offset}:{}:{session}", m.digest), "role":m.role, "at":m.at,"line":line}),
        )
    };
    let results = hits.iter().filter_map(matching).take(6).collect::<Vec<_>>();
    Ok(
        json!({"results":results,"scannedFiles":scanned,"partial":truncated || hits.len()>results.len()}),
    )
}

pub(super) fn open(cfg: &Config, actor: &Actor, source: &Source) -> Result<Value, String> {
    let Some(offset) = source.offset else {
        return Err("This note links to its originating chat, not a quoted message. Search history for the original evidence.".into());
    };
    let verified = |at| {
        message(cfg, actor, &source.session, at).filter(|m| {
            Some(&m.digest) == source.digest.as_ref()
                && source.entry_id.as_ref().is_none_or(|id| *id == m.id)
        })
    };
    let m = verified(offset)
        .or_else(|| verified(moved(cfg, actor, source)?))
        .ok_or(STALE)?;
    let text = m.text.chars().take(EXCERPT).collect::<String>();
    Ok(
        json!({"entryId":m.id,"project":m.project,"role":m.role,"at":m.at,"text":text,"partial":text.len()<m.text.len()}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_title_change_can_move_but_never_replace_the_source() {
        let root = crate::paths::testenv::scratch("knowledge-title-change");
        let mut cfg = crate::server::ws::tests::test_config();
        cfg.sessions_root = crate::paths::canonicalize_plain(&root).unwrap();
        let dir = cfg.sessions_root.join("work");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("example.jsonl");
        let actor = Actor {
            author: Author::Agent,
            project: Some("work".into()),
            source: Some(Source {
                session: path.to_string_lossy().into_owned(),
                ..Source::default()
            }),
        };
        let rewrite = |title: &str, text: &str, cwd: &str| {
            let header = json!({"type":"session","id":"one","title":title,"cwd":cwd});
            let row = json!({"type":"message","id":"m1","message":{"role":"user","content":text}});
            fs::write(&path, format!("{header}\n{row}\n")).unwrap();
        };
        rewrite("", "original", "work");
        let link = origin(&cfg, &actor).unwrap();
        rewrite("The title changed", "original", "work");
        let moved = origin(&cfg, &actor).unwrap();
        assert_ne!(link.offset, moved.offset);
        assert_eq!(open(&cfg, &actor, &link).unwrap()["text"], "original");
        rewrite("", "original", "work");
        assert!(open(&cfg, &actor, &moved).is_ok());
        rewrite("", "changed", "work");
        assert!(open(&cfg, &actor, &link).is_err());
        rewrite("", "original", "elsewhere");
        assert!(open(&cfg, &actor, &link).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
