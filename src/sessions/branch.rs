//! Branching a conversation from its session file alone.
//!
//! "Rewind to here and send something else" is a new session holding the
//! path from the root to just before the chosen user message. omp builds it
//! with `SessionManager.createBranchedSession`, but reaching that needs an RPC
//! child on the SOURCE session, and the daemon refuses a child whenever the
//! desktop omp owns the file (a second writer would corrupt it). So rewinding
//! any conversation open on the laptop, which is most of them, failed with
//! "open in the desktop app". Branching never writes to the source, so it
//! needs no writer at all: this module reads the source and writes the new
//! file, in the same layout omp's `createBranchedSession` produces.
//!
//! `/fork` of a session the phone does not write (`fork_whole`) is the same
//! idea for omp's whole-session `SessionManager.fork`: a copy of every entry
//! under a new identity, the source untouched.
//!
//! Serving BOTH halves (`get_branch_messages` and `branch`) from the file also
//! keeps one id space. omp re-mints entry ids when it loads a session, so ids
//! read from a child could not be matched against the file and vice versa.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rand::{RngExt, rng};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::sessions::jsonl::ActiveLeafSelection;

const BUFFER: usize = 256 * 1024;

/// A user message on the current branch: what the phone offers to rewind to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchMessage {
    pub entry_id: String,
    pub text: String,
}

/// The session a rewind created, and the text of the message rewound to (the
/// editor restores it for amending, exactly like omp's `selectedText`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fork {
    pub path: PathBuf,
    pub text: String,
}

/// One entry's links. Its body stays in the file, at `offset`: holding every
/// entry parsed took several times a session's size in memory, and forking a
/// few hundred megabytes could exhaust a small computer.
struct Entry {
    id: String,
    parent: Option<String>,
    offset: u64,
    len: usize,
    is_label: bool,
    /// A later `session` or `title` line: a graph link, never a leaf target.
    is_head: bool,
    /// A message in the user role, so its text is worth reading.
    from_user: bool,
    /// Whether the entry has these keys at all, whatever they hold.
    has_parent: bool,
    has_leaf_marker: bool,
}

#[derive(Default)]
struct Parsed {
    title_slot: Option<String>,
    header: Option<Value>,
    entries: Vec<Entry>,
    by_id: HashMap<String, usize>,
    /// Every `label` entry in file order: target, and the label it sets.
    labels: Vec<(String, Option<String>)>,
    leaf: ActiveLeafSelection,
}

impl Parsed {
    /// A pre-v2 session (header `version` below 2 or absent) has no tree:
    /// omp's `migrateV1ToV2` makes every entry the child of the previous one
    /// and mints fresh ids, so the file's own ids (if any) are only labels
    /// here. The branch is written with the source's version, so omp migrates
    /// it the same way.
    fn legacy(&self) -> bool {
        self.header
            .as_ref()
            .and_then(|h| h.get("version"))
            .and_then(Value::as_u64)
            .unwrap_or(1)
            < 2
    }
}

/// The fields a tree walk needs; the deserializer skips the rest.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Links {
    #[serde(rename = "type", default)]
    kind: Value,
    #[serde(default)]
    id: Value,
    #[serde(default, deserialize_with = "present")]
    parent_id: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    active_leaf_id: Option<Value>,
    #[serde(default)]
    target_id: Value,
    #[serde(default)]
    label: Value,
    #[serde(default)]
    message: Role,
}

#[derive(Default, Deserialize)]
struct Role {
    #[serde(default)]
    role: Value,
}

impl Links {
    /// None when the line is not JSON. An entry whose fields have other shapes
    /// than omp writes (a string `message`, a repeated key) is still an entry.
    fn read(line: &[u8]) -> Option<Self> {
        serde_json::from_slice(line).ok().or_else(|| {
            let v: Value = serde_json::from_slice(line).ok()?;
            Some(Self {
                kind: v["type"].clone(),
                id: v["id"].clone(),
                parent_id: v.get("parentId").cloned(),
                active_leaf_id: v.get("activeLeafId").cloned(),
                target_id: v["targetId"].clone(),
                label: v["label"].clone(),
                message: Role {
                    role: v["message"]["role"].clone(),
                },
            })
        })
    }
}

/// Keep null apart from an absent key.
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

fn parse(mut source: impl BufRead) -> io::Result<Parsed> {
    let mut out = Parsed::default();
    let mut line = Vec::new();
    let mut next = 0;
    loop {
        line.clear();
        let read = source.read_until(b'\n', &mut line)?;
        if read == 0 {
            return Ok(out);
        }
        let offset = next;
        next += read as u64;
        if line.last() == Some(&b'\n') {
            line.pop();
        }
        // A torn trailing line (the owner is mid-write) is simply not part
        // of the tree yet.
        let Some(links) = Links::read(&line) else {
            continue;
        };
        match links.kind.as_str() {
            Some("title") if out.header.is_none() && out.entries.is_empty() => {
                out.title_slot = String::from_utf8(line.clone()).ok();
            }
            Some("session") if out.header.is_none() => {
                out.header = serde_json::from_slice(&line).ok();
            }
            kind => {
                let legacy = out.legacy();
                let index = out.entries.len();
                let id = match links.id.as_str() {
                    Some(id) if !out.by_id.contains_key(id) => id.to_string(),
                    Some(_) | None if legacy => format!("#{index}"),
                    _ => continue,
                };
                let parent = if legacy {
                    out.entries.last().map(|e| e.id.clone())
                } else {
                    let parent = links.parent_id.as_ref();
                    parent.and_then(Value::as_str).map(str::to_string)
                };
                let is_label = kind == Some("label");
                if is_label && let Some(target) = links.target_id.as_str() {
                    let label = links.label.as_str().filter(|s| !s.is_empty());
                    out.labels
                        .push((target.to_owned(), label.map(str::to_owned)));
                }
                let mut selection = json!({ "type": links.kind });
                let has_leaf_marker = links.active_leaf_id.is_some();
                if let Some(leaf) = links.active_leaf_id {
                    selection["activeLeafId"] = leaf;
                }
                out.leaf.observe(&id, &selection);
                out.by_id.insert(id.clone(), index);
                out.entries.push(Entry {
                    id,
                    parent,
                    offset,
                    len: line.len(),
                    is_label,
                    is_head: matches!(kind, Some("session" | "title")),
                    from_user: links.message.role == "user",
                    has_parent: links.parent_id.is_some(),
                    has_leaf_marker,
                });
            }
        }
    }
}

/// The entry's own line, without its newline.
fn read_raw(source: &mut (impl Read + Seek), entry: &Entry) -> io::Result<Vec<u8>> {
    let mut raw = vec![0; entry.len];
    source.seek(SeekFrom::Start(entry.offset))?;
    source.read_exact(&mut raw)?;
    Ok(raw)
}

fn read_entry(source: &mut (impl Read + Seek), entry: &Entry) -> io::Result<Value> {
    Ok(serde_json::from_slice(&read_raw(source, entry)?)?)
}

fn open(path: &Path) -> Result<(File, Parsed), String> {
    let read = || {
        let file = File::open(path)?;
        let parsed = parse(BufReader::with_capacity(BUFFER, &file))?;
        Ok((file, parsed))
    };
    read().map_err(cannot_read)
}

fn cannot_read(error: io::Error) -> String {
    format!("cannot read session: {error}")
}

/// Root-to-`leaf` path as indices into `entries`, following `parentId`.
/// A dangling parent ends the walk; a cycle cannot loop forever.
fn path_to(parsed: &Parsed, leaf: Option<&str>) -> Vec<usize> {
    let mut path = Vec::new();
    let mut cursor = leaf.and_then(|id| parsed.by_id.get(id).copied());
    while let Some(i) = cursor {
        if path.len() > parsed.entries.len() {
            break;
        }
        path.push(i);
        cursor = parsed.entries[i]
            .parent
            .as_deref()
            .and_then(|p| parsed.by_id.get(p).copied());
    }
    path.reverse();
    path
}

/// The visible text of a user message entry, or None when it is not one.
fn user_text(value: &Value) -> Option<String> {
    if value.get("type").and_then(Value::as_str) != Some("message") {
        return None;
    }
    let message = value.get("message")?;
    if message.get("role").and_then(Value::as_str) != Some("user") {
        return None;
    }
    let content = message.get("content")?;
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    Some(text)
}

/// User messages on the session's current branch, oldest first. Late usage
/// can preserve a different active leaf while retaining its initiating parent.
pub fn user_messages(path: &Path) -> Result<Vec<BranchMessage>, String> {
    let (mut file, parsed) = open(path)?;
    let leaf = if parsed.legacy() {
        // Pre-v2 entries are migrated as one linear chain; keep those synthetic
        // IDs and do not interpret a modern marker against pre-migration IDs.
        parsed.entries.last().map(|e| e.id.clone())
    } else {
        let known = |id: &str| {
            parsed
                .by_id
                .get(id)
                .is_some_and(|&i| !parsed.entries[i].is_head)
        };
        parsed.leaf.clone().resolve(known)
    };
    let mut messages = Vec::new();
    for i in path_to(&parsed, leaf.as_deref()) {
        let entry = &parsed.entries[i];
        if !entry.from_user {
            continue;
        }
        let value = read_entry(&mut file, entry).map_err(cannot_read)?;
        messages.extend(user_text(&value).map(|text| BranchMessage {
            entry_id: entry.id.clone(),
            text,
        }));
    }
    Ok(messages)
}

/// Write a new session holding everything before user message `entry_id`, in
/// the source's directory, and return its path. The source is only read.
pub fn fork_before(path: &Path, entry_id: &str) -> Result<Fork, String> {
    let (mut source, parsed) = open(path)?;
    let Some(&index) = parsed.by_id.get(entry_id) else {
        return Err("Invalid entry ID for branching".into());
    };
    let selected = &parsed.entries[index];
    let value = read_entry(&mut source, selected).map_err(cannot_read)?;
    let Some(text) = user_text(&value) else {
        return Err("Invalid entry ID for branching".into());
    };
    let source_header = parsed.header.as_ref().ok_or("session has no header")?;
    let dir = path.parent().ok_or("session has no directory")?;
    let (timestamp, id) = new_identity();

    // The header omp's createBranchedSession writes: identity is new, the
    // working context is inherited, and `parentSession` records lineage.
    let mut header = inherited_header(source_header, &timestamp, &id);
    header.insert("parentSession".into(), json!(path.to_string_lossy()));

    let file = create_session_file(dir, &timestamp, &id, "branch", |out| {
        // The fixed-width title slot is already valid for the same title; copied
        // verbatim it keeps the listing's title until omp rewrites the slot.
        if let Some(slot) = &parsed.title_slot {
            writeln!(out, "{slot}")?;
        }
        writeln!(out, "{}", Value::Object(header))?;
        append_branch_path(out, &parsed, &mut source, selected.parent.as_deref())
    })?;
    Ok(Fork { path: file, text })
}

/// omp's whole-session `/fork` (`SessionManager.fork`) for a session the
/// daemon must not write: a new session in the source's directory holding
/// EVERY entry of the source (all branches, labels and the active-leaf
/// markers, so the copy resumes exactly where the source is), plus a copy of
/// the source's artifact directory, as `copySessionArtifacts` does, because
/// kept tool results may cite `artifact://N`. Returns the new file. The source
/// is only read; a torn trailing line (the owner mid-write) is left out.
pub fn fork_whole(path: &Path) -> Result<PathBuf, String> {
    let (source, parsed) = open(path)?;
    let source_header = parsed.header.as_ref().ok_or("session has no header")?;
    let dir = path.parent().ok_or("session has no directory")?;
    let (timestamp, id) = new_identity();

    // `SessionManager.fork`'s header: lineage is the parent's session id and
    // the provider prompt-cache key carries over, so the copy keeps hitting
    // the parent's cache.
    let mut header = inherited_header(source_header, &timestamp, &id);
    let source_id = source_header.get("id").and_then(Value::as_str);
    let parent = source_id.map_or_else(|| path.to_string_lossy().into_owned(), str::to_string);
    header.insert("parentSession".into(), json!(parent));
    if let Some(key) = source_header
        .get("providerPromptCacheKey")
        .filter(|v| !v.is_null())
        .cloned()
        .or_else(|| source_id.map(|id| json!(id)))
    {
        header.insert("providerPromptCacheKey".into(), key);
    }
    let header = Value::Object(header);

    let file = create_session_file(dir, &timestamp, &id, "fork", |out| {
        (&source).seek(SeekFrom::Start(0))?;
        let mut lines = BufReader::with_capacity(BUFFER, &source);
        let mut line = Vec::new();
        let mut header_written = false;
        loop {
            line.clear();
            if lines.read_until(b'\n', &mut line)? == 0 {
                return Ok(());
            }
            let Some(links) = Links::read(&line) else {
                continue;
            };
            if !header_written && links.kind == "session" {
                writeln!(out, "{header}")?;
                header_written = true;
            } else {
                out.write_all(line.strip_suffix(b"\n").unwrap_or(&line))?;
                out.write_all(b"\n")?;
            }
        }
    })?;
    copy_artifacts(path, &file);
    Ok(file)
}

/// A fresh session identity: omp's ISO timestamp and UUIDv7 id, both from
/// the same instant.
pub(crate) fn new_identity() -> (String, String) {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    (iso_utc(now_ms), uuid_v7(now_ms))
}

/// The name omp gives a session file.
pub(crate) fn file_name(timestamp: &str, id: &str) -> String {
    format!("{}_{id}.jsonl", timestamp.replace([':', '.'], "-"))
}

/// The time in such a name, as it is in the file's header.
pub(crate) fn made_at(file: &Path) -> Option<String> {
    let (stamp, _) = file.file_name()?.to_str()?.split_once("Z_")?;
    let (date, time) = stamp.split_once('T')?;
    let [hour, minute, second, ms] = time.split('-').collect::<Vec<_>>().try_into().ok()?;
    Some(format!("{date}T{hour}:{minute}:{second}.{ms}Z"))
}

/// The header fields every derived session shares: a new identity, the
/// source's version (entries are copied in its format, so omp migrates them
/// on load), and the inherited working context.
fn inherited_header(source_header: &Value, timestamp: &str, id: &str) -> Map<String, Value> {
    let mut header = Map::new();
    header.insert("type".into(), json!("session"));
    header.insert(
        "version".into(),
        source_header.get("version").cloned().unwrap_or(json!(3)),
    );
    header.insert("id".into(), json!(id));
    header.insert("timestamp".into(), json!(timestamp));
    for key in ["cwd", "title", "titleSource", "additionalDirectories"] {
        if let Some(v) = source_header.get(key).filter(|v| !v.is_null()) {
            header.insert(key.into(), v.clone());
        }
    }
    header
}

/// Write a brand-new session file with `write`, named the way omp names its own
/// (`<file-safe timestamp>_<id>.jsonl`). Never replaces an existing file; a
/// failed write removes the partial file. `what` names it in errors.
fn create_session_file(
    dir: &Path,
    timestamp: &str,
    id: &str,
    what: &str,
    write: impl FnOnce(&mut BufWriter<File>) -> io::Result<()>,
) -> Result<PathBuf, String> {
    let file = dir.join(file_name(timestamp, id));
    let created = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file)
        .map_err(|e| format!("cannot create {what}: {e}"))?;
    let mut out = BufWriter::with_capacity(BUFFER, created);
    write(&mut out)
        .and_then(|()| out.flush())
        .and_then(|()| out.get_ref().sync_all())
        .map_err(|e| {
            let _ = fs::remove_file(&file);
            format!("cannot write {what}: {e}")
        })?;
    Ok(file)
}

/// omp keeps a session's artifacts in the directory named after the file
/// without `.jsonl` (`artifactsDirectoryFor`), beside the journal's REAL
/// path. Best-effort like omp's `copySessionArtifacts`: the fork stands
/// without them, so a failure is logged, never returned. Never overwrites.
fn copy_artifacts(source: &Path, destination: &Path) {
    let real = fs::canonicalize(source).unwrap_or_else(|_| source.to_path_buf());
    let (Some(from), Some(to)) = (artifacts_dir(&real), artifacts_dir(destination)) else {
        return;
    };
    if !from.is_dir() || from == to {
        return;
    }
    if let Err(e) = copy_tree(&from, &to) {
        tracing::warn!(from = %from.display(), to = %to.display(), "fork: artifact copy failed: {e}");
    }
}

fn artifacts_dir(session_file: &Path) -> Option<PathBuf> {
    let name = session_file.file_name()?.to_str()?;
    let stem = name.strip_suffix(".jsonl")?;
    Some(session_file.with_file_name(stem))
}

/// Recursive copy that keeps files already present at the destination. A
/// symlink is followed only when it points at a file: a linked directory
/// could loop.
fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if (kind.is_file() || entry.path().is_file()) && !target.exists() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Copy the selected path, resolving current labels across the whole journal.
/// Label receipts on the old path are discarded; fresh receipts refer only to
/// retained points, just like native createBranchedSession. The source is read-only.
fn append_branch_path(
    out: &mut impl Write,
    parsed: &Parsed,
    source: &mut (impl Read + Seek),
    leaf: Option<&str>,
) -> io::Result<()> {
    let path = path_to(parsed, leaf);
    let kept: Vec<&Entry> = path
        .iter()
        .map(|&i| &parsed.entries[i])
        .filter(|entry| !entry.is_label)
        .collect();
    let labels: HashMap<&str, Option<&str>> = parsed
        .labels
        .iter()
        .map(|(target, label)| (target.as_str(), label.as_deref()))
        .collect();
    let mut parent: Option<&str> = None;
    for entry in &kept {
        // A fork selects its own leaf. Any source-session redirect, even
        // one attached to a routed message rather than usage, must not survive.
        let strip_marker = entry.has_leaf_marker;
        // A skipped label may have been an intermediate parent. Never leave
        // dangling links that would make retained messages disappear on resume.
        let reparent = entry.has_parent && entry.parent.as_deref() != parent;
        if strip_marker || reparent {
            let mut copied = read_entry(source, entry)?;
            if let Some(object) = copied.as_object_mut() {
                if strip_marker {
                    object.remove("activeLeafId");
                }
                if reparent {
                    object.insert("parentId".into(), json!(parent));
                }
            }
            writeln!(out, "{copied}")?;
        } else {
            out.write_all(&read_raw(source, entry)?)?;
            out.write_all(b"\n")?;
        }
        parent = Some(&entry.id);
    }
    let mut label_parent = parent.map(str::to_owned);
    for entry in &kept {
        let target = entry.id.as_str();
        let Some(Some(label)) = labels.get(target) else {
            continue;
        };
        let (timestamp, mut id) = new_identity();
        while parsed.by_id.contains_key(&id) {
            id = new_identity().1;
        }
        let label = json!({
            "type": "label", "id": id, "parentId": label_parent,
            "timestamp": timestamp, "targetId": target, "label": label,
        });
        writeln!(out, "{label}")?;
        label_parent = Some(id);
    }
    Ok(())
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ`, the only timestamp shape omp writes.
fn iso_utc(ms: u64) -> String {
    let secs = ms / 1000;
    let (h, m, s) = ((secs / 3600) % 24, (secs / 60) % 60, secs % 60);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = (secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{:03}Z",
        ms % 1000
    )
}

/// RFC 9562 UUIDv7, the id shape omp mints for sessions (`Bun.randomUUIDv7`):
/// 48-bit millisecond timestamp, version 7, variant 0b10, random remainder.
fn uuid_v7(ms: u64) -> String {
    let mut b = [0u8; 16];
    rng().fill(&mut b[6..]);
    b[..6].copy_from_slice(&ms.to_be_bytes()[2..]);
    b[6] = (b[6] & 0x0f) | 0x70;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const SESSION: &str = concat!(
        r#"{"type":"title","v":1,"title":"T","source":"auto","updatedAt":"2026-09-24T06:40:29.161Z","pad":" "}"#,
        "\n",
        r#"{"type":"session","version":3,"id":"orig","timestamp":"2026-09-24T06:40:03.874Z","cwd":"/tmp/p"}"#,
        "\n",
        r#"{"type":"thinking_level_change","id":"t0","parentId":null,"thinkingLevel":"medium"}"#,
        "\n",
        r#"{"type":"message","id":"u1","parentId":"t0","message":{"role":"user","content":[{"type":"text","text":"first"}]}}"#,
        "\n",
        r#"{"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":[{"type":"text","text":"one"}]}}"#,
        "\n",
        r#"{"type":"label","id":"l1","parentId":"a1","targetId":"a1","label":"x"}"#,
        "\n",
        r#"{"type":"message","id":"u2","parentId":"l1","message":{"role":"user","content":"second"}}"#,
        "\n",
        r#"{"type":"message","id":"a2","parentId":"u2","message":{"role":"assistant","content":[]}}"#,
        "\n",
        // An abandoned branch off a1. The current branch is the one ending at
        // the newest entry (a3), so "old path" must not be offered.
        r#"{"type":"message","id":"u9","parentId":"a1","message":{"role":"user","content":"old path"}}"#,
        "\n",
        r#"{"type":"message","id":"a3","parentId":"a2","message":{"role":"assistant","content":[]}}"#,
        "\n",
        r#"{"type":"message","id":"torn""#,
    );

    fn scratch(name: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("omp-branch-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("src.jsonl");
        fs::write(&file, SESSION).unwrap();
        (dir, file)
    }

    #[test]
    fn active_leaf_fork_prefix_strips_leaf_markers_without_writing_a_fork() {
        for marker in [
            json!("a1"),
            Value::Null,
            json!("foreign"),
            json!({"bad": true}),
        ] {
            let ordinary = r#"{ "type": "message", "id": "u1", "parentId": null, "message": { "role": "user", "content": "one" }, "unknown": [1,2] }"#;
            let usage = json!({"type":"model_usage","id":"m1","parentId":"a1",
                "activeLeafId":marker,"usage":{"cost":{"total":0.3}},"futureField":{"nested":true}});
            let content = format!(
                "{{\"type\":\"session\",\"version\":3,\"id\":\"s\"}}\n{ordinary}\n{{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"u1\",\"message\":{{\"role\":\"assistant\",\"content\":\"answer\"}}}}\n{usage}\n{{\"type\":\"message\",\"id\":\"selected\",\"parentId\":\"m1\",\"message\":{{\"role\":\"user\",\"content\":\"amend\"}}}}\n"
            );
            let mut source = io::Cursor::new(&content);
            let parsed = parse(&mut source).unwrap();
            let selected = &parsed.entries[parsed.by_id["selected"]];
            let mut output = Vec::new();
            append_branch_path(
                &mut output,
                &parsed,
                &mut source,
                selected.parent.as_deref(),
            )
            .unwrap();
            let output = String::from_utf8(output).unwrap();
            assert_eq!(output.lines().next(), Some(ordinary));
            let values: Vec<Value> = output
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            assert_eq!(
                values
                    .iter()
                    .map(|v| v["id"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                ["u1", "a1", "m1"]
            );
            let mut expected = usage.clone();
            expected.as_object_mut().unwrap().remove("activeLeafId");
            assert_eq!(values[2], expected);
            assert_eq!(selected.parent.as_deref(), Some("m1"));
        }
    }

    #[test]
    fn active_leaf_fork_prefix_preserves_ordinary_bytes_and_strips_non_usage_marker() {
        let content = concat!(
            "{\"type\":\"session\",\"version\":3,\"id\":\"s\"}\n",
            "{ \"type\": \"model_usage\", \"id\": \"m\", \"parentId\": null, \"future\": 7 }\n",
            "{ \"type\": \"custom\", \"id\": \"c\", \"parentId\": \"m\", \"activeLeafId\": null }\n",
            "{\"type\":\"label\",\"id\":\"label\",\"parentId\":\"c\"}\n"
        );
        let mut source = io::Cursor::new(content);
        let parsed = parse(&mut source).unwrap();
        let mut output = Vec::new();
        append_branch_path(&mut output, &parsed, &mut source, Some("label")).unwrap();
        assert_eq!(
            String::from_utf8(output).unwrap(),
            format!(
                "{}\n{}\n",
                content.lines().nth(1).unwrap(),
                r#"{"id":"c","parentId":"m","type":"custom"}"#
            )
        );
        let mut empty = Vec::new();
        append_branch_path(&mut empty, &parsed, &mut source, None).unwrap();
        assert!(empty.is_empty());
    }

    #[test]
    fn lists_user_messages_on_the_current_branch_only() {
        let (dir, file) = scratch("list");
        let msgs = user_messages(&file).unwrap();
        let texts: Vec<_> = msgs.iter().map(|m| m.text.as_str()).collect();
        assert_eq!(
            texts,
            ["first", "second"],
            "the abandoned branch is not offered"
        );
        assert_eq!(msgs[1].entry_id, "u2");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn fork_holds_the_path_before_the_message_and_never_touches_the_source() {
        let (dir, file) = scratch("fork");
        let fork = fork_before(&file, "u2").unwrap();
        assert_eq!(fork.text, "second");
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            SESSION,
            "source is read-only"
        );
        assert_eq!(fork.path.parent(), file.parent());

        let written = fs::read_to_string(&fork.path).unwrap();
        let lines: Vec<Value> = written
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines[0]["type"], "title");
        assert_eq!(lines[1]["type"], "session");
        assert_eq!(lines[1]["cwd"], "/tmp/p");
        assert_eq!(lines[1]["parentSession"], file.to_string_lossy().as_ref());
        assert_ne!(lines[1]["id"], "orig");
        let ids: Vec<_> = lines[2..]
            .iter()
            .filter(|entry| entry["type"] != "label")
            .map(|l| l["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["t0", "u1", "a1"], "only retained conversation points");
        let labels: Vec<_> = lines
            .iter()
            .filter(|entry| entry["type"] == "label")
            .collect();
        assert_eq!(labels.len(), 1);
        assert_eq!(labels[0]["targetId"], "a1");
        assert_eq!(labels[0]["label"], "x");
        assert_ne!(labels[0]["id"], "l1");
        assert_eq!(labels[0]["parentId"], "a1");
        // omp names the file after the header's own timestamp and id.
        let name = fork
            .path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let id = lines[1]["id"].as_str().unwrap();
        assert!(name.ends_with(&format!("_{id}.jsonl")), "{name}");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn timeline_row_ids_select_repeated_text_and_inactive_turns_exactly() {
        let (dir, file) = scratch("timeline-entry-id");
        let source = SESSION
            .replace("\"first\"", "\"continue\"")
            .replace("\"second\"", "\"continue\"")
            .replace("\"old path\"", "\"continue\"");
        fs::write(&file, &source).unwrap();
        let rows = crate::sessions::jsonl::read_tree(&file);
        for target in ["u2", "u9"] {
            let row = rows.iter().find(|row| row.id == target).unwrap();
            assert_eq!(row.text, "continue");
            let fork = fork_before(&file, &row.id).unwrap();
            assert_eq!(fork.text, "continue");
            let written = fs::read_to_string(&fork.path).unwrap();
            let lines: Vec<Value> = written
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            let ids: Vec<_> = lines[2..]
                .iter()
                .filter(|entry| entry["type"] != "label")
                .map(|line| line["id"].as_str().unwrap())
                .collect();
            assert_eq!(ids, ["t0", "u1", "a1"]);
            assert_eq!(fs::read_to_string(&file).unwrap(), source);
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn rewind_carries_only_current_retained_labels_and_repairs_skipped_label_parents() {
        let (dir, file) = scratch("labels");
        let source = [
            SESSION,
            "\n",
            "{\"type\":\"label\",\"id\":\"late1\",\"parentId\":\"a3\",\"targetId\":\"u1\",\"label\":\"renamed on another branch\"}\n",
            "{\"type\":\"label\",\"id\":\"late2\",\"parentId\":\"late1\",\"targetId\":\"a1\",\"label\":\"changed\"}\n",
            "{\"type\":\"label\",\"id\":\"late3\",\"parentId\":\"late2\",\"targetId\":\"a1\"}\n",
            "{\"type\":\"label\",\"id\":\"late4\",\"parentId\":\"late3\",\"targetId\":\"u9\",\"label\":\"discard me\"}\n",
            "{\"type\":\"label\",\"id\":\"late5\",\"parentId\":\"late4\",\"targetId\":\"u2\",\"label\":\"retain intermediate point\"}\n",
            "{\"type\":\"message\",\"id\":\"u4\",\"parentId\":\"a2\",\"message\":{\"role\":\"user\",\"content\":\"rewind here\"}}\n",
        ].concat();
        fs::write(&file, &source).unwrap();
        let fork = fork_before(&file, "u4").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), source);
        let written = fs::read_to_string(&fork.path).unwrap();
        let parsed = parse(written.as_bytes()).unwrap();
        let label = |target: &str, text: &str| (target.to_owned(), Some(text.to_owned()));
        assert_eq!(
            parsed.labels,
            [
                label("u1", "renamed on another branch"),
                label("u2", "retain intermediate point")
            ]
        );
        assert_eq!(
            parsed.entries[parsed.by_id["u2"]].parent.as_deref(),
            Some("a1")
        );
        assert!(parsed.entries.iter().all(|entry| {
            entry
                .parent
                .as_ref()
                .is_none_or(|parent| parsed.by_id.contains_key(parent))
        }));
        assert_eq!(
            user_messages(&fork.path)
                .unwrap()
                .iter()
                .map(|row| row.entry_id.as_str())
                .collect::<Vec<_>>(),
            ["u1", "u2"]
        );
        assert!(
            parsed
                .entries
                .iter()
                .all(|entry| entry.id != "l1" && entry.id != "u9" && entry.id != "u4")
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn legacy_sessions_without_parent_ids_branch_as_a_linear_chain() {
        // The pre-v2 shape: no header version, no parentId anywhere.
        let dir = std::env::temp_dir().join(format!("omp-branch-legacy-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("old.jsonl");
        fs::write(
            &file,
            concat!(
                r#"{"id":"s","type":"session","cwd":"/tmp"}"#, "\n",
                r#"{"id":"u1","type":"message","message":{"role":"user","content":[{"type":"text","text":"one"}]}}"#, "\n",
                r#"{"id":"a1","type":"message","message":{"role":"assistant","content":[]}}"#, "\n",
                r#"{"type":"message","message":{"role":"user","content":[{"type":"text","text":"two"}]}}"#, "\n",
                r#"{"id":"a2","type":"message","message":{"role":"assistant","content":[]}}"#, "\n",
            ),
        )
        .unwrap();
        let msgs = user_messages(&file).unwrap();
        let texts: Vec<_> = msgs.iter().map(|m| m.text.as_str()).collect();
        assert_eq!(texts, ["one", "two"]);
        let fork = fork_before(&file, &msgs[1].entry_id).unwrap();
        assert_eq!(fork.text, "two");
        let written = fs::read_to_string(&fork.path).unwrap();
        assert_eq!(
            written.lines().count(),
            3,
            "header + one + its answer:\n{written}"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn rewinding_the_first_message_leaves_only_the_header_chain_before_it() {
        let (dir, file) = scratch("first");
        let fork = fork_before(&file, "u1").unwrap();
        let written = fs::read_to_string(&fork.path).unwrap();
        let ids: Vec<String> = written
            .lines()
            .skip(2)
            .map(|l| {
                serde_json::from_str::<Value>(l).unwrap()["id"]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect();
        assert_eq!(ids, ["t0"]);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn refuses_ids_that_are_not_user_messages() {
        let (dir, file) = scratch("refuse");
        assert!(fork_before(&file, "a1").is_err());
        assert!(fork_before(&file, "nope").is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn whole_fork_copies_every_entry_and_artifact_and_never_touches_the_source() {
        let (dir, file) = scratch("whole");
        let artifacts = dir.join("src");
        fs::create_dir_all(artifacts.join("sub")).unwrap();
        fs::write(artifacts.join("1.log"), "one").unwrap();
        fs::write(artifacts.join("sub").join("2.log"), "two").unwrap();

        let fork = fork_whole(&file).unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            SESSION,
            "source is read-only"
        );
        assert_eq!(fork.parent(), file.parent());

        let written = fs::read_to_string(&fork).unwrap();
        let lines: Vec<Value> = written
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        // The title slot rides along byte for byte.
        assert_eq!(written.lines().next(), SESSION.lines().next());
        let header = &lines[1];
        assert_eq!(header["type"], "session");
        assert_eq!(header["version"], 3);
        assert_eq!(header["cwd"], "/tmp/p");
        assert_ne!(header["id"], "orig");
        // SessionManager.fork: lineage by id, prompt-cache key inherited.
        assert_eq!(header["parentSession"], "orig");
        assert_eq!(header["providerPromptCacheKey"], "orig");
        let id = header["id"].as_str().unwrap();
        let name = fork.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.ends_with(&format!("_{id}.jsonl")), "{name}");

        // Every entry, every branch and the label, verbatim; the torn line
        // is not part of the session yet.
        let source_entries: Vec<&str> = SESSION.lines().skip(2).collect();
        let copied_entries: Vec<&str> = written.lines().skip(2).collect();
        assert_eq!(copied_entries, source_entries[..source_entries.len() - 1]);
        assert_eq!(
            user_messages(&fork).unwrap(),
            user_messages(&file).unwrap(),
            "the copy resumes on the source's active branch"
        );

        let copied = dir.join(name.strip_suffix(".jsonl").unwrap());
        assert_eq!(fs::read_to_string(copied.join("1.log")).unwrap(), "one");
        assert_eq!(
            fs::read_to_string(copied.join("sub").join("2.log")).unwrap(),
            "two"
        );
        assert_eq!(fs::read_to_string(artifacts.join("1.log")).unwrap(), "one");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn forks_keep_entries_of_unknown_shapes() {
        let (dir, file) = scratch("odd-shapes");
        let odd = r#"{"type":"custom","id":"c1","parentId":"u1","message":"text","id":"c1"}"#;
        let source = format!(
            "{}\n{odd}\n{}\n",
            SESSION.lines().take(4).collect::<Vec<_>>().join("\n"),
            r#"{"type":"message","id":"u8","parentId":"c1","message":{"role":"user","content":"amend"}}"#
        );
        fs::write(&file, source).unwrap();
        for path in [
            fork_whole(&file).unwrap(),
            fork_before(&file, "u8").unwrap().path,
        ] {
            assert!(fs::read_to_string(path).unwrap().lines().any(|l| l == odd));
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn whole_fork_keeps_an_existing_cache_key_and_refuses_a_headerless_file() {
        let (dir, file) = scratch("whole-key");
        fs::write(
            &file,
            SESSION.replace(
                "\"cwd\":\"/tmp/p\"",
                "\"cwd\":\"/tmp/p\",\"providerPromptCacheKey\":\"k\"",
            ),
        )
        .unwrap();
        let fork = fork_whole(&file).unwrap();
        let header: Value =
            serde_json::from_str(fs::read_to_string(&fork).unwrap().lines().nth(1).unwrap())
                .unwrap();
        assert_eq!(header["providerPromptCacheKey"], "k");
        assert_eq!(header["parentSession"], "orig");

        let bare = dir.join("bare.jsonl");
        fs::write(&bare, "{\"type\":\"message\",\"id\":\"x\"}\n").unwrap();
        assert!(fork_whole(&bare).is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn ids_and_timestamps_have_omps_shapes() {
        assert_eq!(iso_utc(1_790_211_600_123), "2026-09-24T01:00:00.123Z");
        assert_eq!(iso_utc(951_782_400_000), "2000-02-29T00:00:00.000Z");
        let id = uuid_v7(1_790_211_600_123);
        assert_eq!(id.len(), 36);
        assert_eq!(&id[14..15], "7");
        assert!(matches!(&id[19..20], "8" | "9" | "a" | "b"));
        assert!(
            id.starts_with("01a0"),
            "timestamp-ordered like omp's ids: {id}"
        );
    }
}
