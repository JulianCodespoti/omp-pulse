//! Session listing: walking the sessions root, with a header memo validated by
//! each file's (mtime, length) so a refresh only re-reads changed files.

use super::*;
use crate::types::*;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Dedicated subdirectory under `sessions_root` holding the persistent Director
/// conversation. Lives inside `sessions_root` so every session-scoped route
/// (`/api/open`, `/api/history`, `/api/prompt`, `/ws`) serves it natively,
/// while regular chat listings omit it so Director stays separate from coding
/// sessions.
pub const DIRECTOR_SESSION_DIR: &str = ".pulse-director";

pub fn director_session_dir(sessions_root: &Path) -> PathBuf {
    sessions_root.join(DIRECTOR_SESSION_DIR)
}

/// Where each run of a job that Director repeats has a conversation of its own.
/// Beside Director's, so that the newest file there stays the one with the
/// person, and as well hidden.
const JOB_RUNS_DIR: &str = ".pulse-jobs";

pub fn job_runs_dir(sessions_root: &Path) -> PathBuf {
    sessions_root.join(JOB_RUNS_DIR)
}

fn folder(path: &Path) -> Option<&str> {
    path.parent()?.file_name()?.to_str()
}

/// Whether Director writes this session: its conversation with the person, or
/// a run of one of its jobs.
pub fn is_director_session(path: &Path) -> bool {
    folder(path) == Some(DIRECTOR_SESSION_DIR) || is_job_run(path)
}

/// Whether nobody but Director is in this session.
pub fn is_job_run(path: &Path) -> bool {
    folder(path) == Some(JOB_RUNS_DIR)
}

/// Newest non-empty (or most recently modified) `.jsonl` session file inside
/// the dedicated Director directory, if one exists.
pub fn latest_director_session(sessions_root: &Path) -> Option<PathBuf> {
    let dir = director_session_dir(sessions_root);
    let entries = fs::read_dir(&dir).ok()?;
    let mut best: Option<(f64, PathBuf)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
            continue;
        }
        let mtime = entry
            .metadata()
            .ok()
            .map(|meta| mtime_millis(&meta))
            .unwrap_or(0.0);
        let replace = match &best {
            None => true,
            Some((best_mtime, best_path)) => {
                mtime > *best_mtime || (mtime == *best_mtime && path > *best_path)
            }
        };
        if replace {
            best = Some((mtime, path));
        }
    }
    best.map(|(_, path)| path)
}

/// Modification time is kept at fractional-millisecond precision so listing
/// ordering stays stable across platforms.
/// Modification time as fractional milliseconds since the epoch.
///
/// PORTABILITY: this used to read `MetadataExt::mtime`/`mtime_nsec`, which are
/// POSIX-only and stopped the crate compiling for Windows. `Metadata::modified`
/// is portable and carries the same nanosecond resolution, so the wire value is
/// unchanged including its fractional part - the listing's total order depends on
/// it, and rounding here would reshuffle equal-second sessions.
pub(super) fn mtime_millis(meta: &std::fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as f64 * 1000.0 + f64::from(d.subsec_nanos()) / 1_000_000.0)
        .unwrap_or(0.0)
}

/// `parse_header` answers from the previous `list_sessions` walk, keyed by path
/// and validated by the (mtime, length) the walk stats anyway. The header sits
/// in the first 4 KiB of an append-only file, so without this every listing
/// refresh re-opened and re-read every idle session for an unchanged answer:
/// ~3 ms of open+read+close per file under proot (measured on a phone,
/// 38 sessions, 2026-10-14), about half of a ~220 ms scan. Each walk keeps only
/// the files it saw, so the memo never outgrows the catalogue. The last field
/// is an untitled session's first-prompt title: once found, it survives a stamp
/// change only while the freshly parsed header has the same present session
/// ID. Appending to that session needs no new prompt scan, while a different
/// session at the same path must derive its own label.
type HeaderMemo = HashMap<
    PathBuf,
    (
        Option<std::time::SystemTime>,
        u64,
        SessionHeader,
        Option<String>,
    ),
>;
static HEADER_MEMO: std::sync::LazyLock<Mutex<HeaderMemo>> =
    std::sync::LazyLock::new(|| Mutex::new(HeaderMemo::new()));

pub fn list_sessions(root: &Path) -> Vec<SessionInfo> {
    // Taken, not locked across the walk: a concurrent walk (search, collab
    // id lookup) starts from an empty memo and re-reads, and the last walk to
    // finish stores its memo. Both outcomes only cost reads, never answers.
    let mut memo = std::mem::take(&mut *HEADER_MEMO.lock().unwrap_or_else(|p| p.into_inner()));
    let out = list_sessions_with_memo(root, &mut memo);
    *HEADER_MEMO.lock().unwrap_or_else(|p| p.into_inner()) = memo;
    out
}

/// Reviewed evidence for pre-extension sessions, and explicit promotions.
/// Read once per walk, outside the per-transcript memo: changing the list
/// must take effect even when none of the sessions themselves changed.
#[derive(Default, serde::Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Origins {
    helpers: Vec<HelperOrigin>,
    visible: HashSet<String>,
}

impl Origins {
    fn read(root: &Path) -> Option<Self> {
        const LIMIT: u64 = 1024 * 1024;
        let path = root.join(".pulse-origins.json");
        let meta = path.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > LIMIT {
            return None;
        }
        let mut bytes = Vec::new();
        fs::File::open(path)
            .ok()?
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 > LIMIT {
            return None;
        }
        serde_json::from_slice(&bytes).ok()
    }
}

fn list_sessions_with_memo(root: &Path, memo: &mut HeaderMemo) -> Vec<SessionInfo> {
    let mut previous = std::mem::take(memo);
    let mut out: Vec<SessionInfo> = Vec::new();
    let origins = Origins::read(root).unwrap_or_default();
    let helpers: HashSet<_> = origins
        .helpers
        .into_iter()
        .filter(HelperOrigin::valid)
        .map(|origin| origin.session_id)
        .collect();
    let listed = |header: &SessionHeader| {
        let Some(id) = &header.id else {
            return false;
        };
        // A fork or continuation is a distinct conversation, even if omp
        // copied custom entries from its source.
        listed_header(header)
            && (header.parent_session.is_some()
                || header.continuation_of.is_some()
                || origins.visible.contains(id)
                || (!header.helper && !helpers.contains(id)))
    };
    scan_sessions(root, true, &mut out, &mut previous, memo, &listed);
    // A header is file content, not permission to navigate to a path. Check
    // against this walk (including the visibility rules), never stat a path
    // supplied by a session. This also drops links to deleted originals.
    // omp names the parent by id and keeps the child beside it; our own
    // branches name it by path.
    let unlisted = |parent: &str| {
        !memo
            .get(Path::new(parent))
            .is_some_and(|(_, _, header, _)| listed(header))
    };
    let folder = |path: &str| Path::new(path).parent().map(Path::to_path_buf);
    let mut by_id = HashMap::new();
    if out
        .iter()
        .any(|row| row.parent_session.as_deref().is_some_and(unlisted))
    {
        by_id = out
            .iter()
            .map(|row| ((folder(&row.path), row.id.clone()), row.path.clone()))
            .collect();
    }
    for row in &mut out {
        if row.parent_session.as_deref().is_some_and(unlisted) {
            row.parent_session = row
                .parent_session
                .take()
                .and_then(|id| by_id.get(&(folder(&row.path), id)).cloned());
        }
        row.parent_session.take_if(|parent| *parent == row.path);
    }
    out.sort_by(|a, b| b.mtime.total_cmp(&a.mtime));
    out
}

fn listed_header(header: &SessionHeader) -> bool {
    header.id.is_some()
        && !header.is_chrome()
        && !header.cwd.as_deref().is_some_and(is_doctor_scratch)
}

fn scan_sessions(
    dir: &Path,
    recurse: bool,
    out: &mut Vec<SessionInfo>,
    previous: &mut HeaderMemo,
    next: &mut HeaderMemo,
    listed: &impl Fn(&SessionHeader) -> bool,
) {
    let ents = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for ent in ents {
        let ent = match ent {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = ent.file_name();
        let name = name.to_string_lossy();
        let ft = match ent.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        if ft.is_dir() {
            // The agent's own session store IS phone material — the user
            // drives those conversations too. Only real sessions (header
            // check below) are listed; subagent transcripts, headerless
            // sidecar jsonl, and the dedicated Director store stay hidden from
            // the regular coding chat list.
            if recurse && name != DIRECTOR_SESSION_DIR && name != JOB_RUNS_DIR {
                scan_sessions(&ent.path(), false, out, previous, next, listed);
            }
            continue;
        }
        if !ft.is_file() {
            continue;
        }
        if !name.ends_with(".jsonl") {
            continue;
        }
        // Files directly under sessions_root are scratch/test sessions
        // (created via /api/new with cwd outside a project — e.g. the agent
        // store or /tmp land at root). Real sessions always live in
        // per-project subdirectories, so root-level files never belong in the
        // phone list. `recurse` is true only for the root scan.
        if recurse {
            continue;
        }
        let path = ent.path();
        let st = match fs::metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let mtime = st.modified().ok();
        let (hdr, mut prompt, fresh) = match previous.remove(&path) {
            Some((was_mtime, was_len, hdr, prompt))
                if was_mtime == mtime && was_len == st.len() =>
            {
                (hdr, prompt, false)
            }
            Some((_, _, old_header, prompt @ Some(_))) => {
                let header = parse_header(&path);
                let same_session = old_header.id.is_some() && old_header.id == header.id;
                (header, if same_session { prompt } else { None }, true)
            }
            _ => (parse_header(&path), None, true),
        };
        // `omp-pulse doctor`'s live probe runs a real TUI in a temp scratch
        // dir, and every run leaves one conversation behind. Those were
        // showing up in the phone list as "Collaborate on a Shared Task".
        // Only real terminal sessions belong in the phone list. Chrome
        // side-panel sessions share the store but are hidden in omp's own
        // terminal resume picker; headerless sidecars also stay hidden.
        // A promotion can make a memoised session visible without a write.
        if fresh && prompt.is_none() && hdr.chosen_title().is_none() && listed_header(&hdr) {
            prompt = first_prompt_title(&path);
        }
        // A header without an ID may be a read that failed (out of file
        // descriptors, a busy disk), which parses like an empty file.
        // Remembering it hid the conversation from the list until something
        // else was written to its file; the few real sidecars cost a read.
        if hdr.id.is_some() {
            next.insert(path.clone(), (mtime, st.len(), hdr.clone(), prompt.clone()));
        }
        if !listed(&hdr) {
            continue;
        }
        let title = hdr.chosen_title().map(str::to_string).or(prompt);
        let Some(id) = hdr.id else { continue };
        out.push(SessionInfo {
            path: path.to_string_lossy().into_owned(),
            continued: hdr.continuation_of.is_some(),
            continued_in: None,
            parent_session: hdr.continuation_of.or(hdr.parent_session),
            id,
            // Metadata-only sessions are real new/abandoned chats, not files
            // for the user to interpret. Keep them, with an honest fallback.
            title: title.unwrap_or_else(|| "Untitled session".to_string()),
            cwd: hdr.cwd.unwrap_or_default(),
            mtime: mtime_millis(&st),
            // Replaced by the scan with the newest message's timestamp.
            active_at: mtime_millis(&st),
            size: st.len(),
            running: false,
            owner_pid: None,
            live: false,
        });
    }
}

/// A cwd inside the doctor's live-probe scratch dir (`doctor::live_probe`
/// names it `omp-pulse-doctor-<pid>` under the temp dir).
fn is_doctor_scratch(cwd: &str) -> bool {
    Path::new(cwd)
        .strip_prefix(std::env::temp_dir())
        .ok()
        .and_then(|rest| rest.components().next())
        .and_then(|c| c.as_os_str().to_str())
        .is_some_and(|name| name.starts_with("omp-pulse-doctor-"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::jsonl::tests::folder_titled;
    use crate::sessions::jsonl::tests::scratch_dir;

    #[test]
    fn helpers_leave_the_catalogue_not_the_session_store() {
        let root = scratch_dir("origins");
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        let helper = project.join("helper.jsonl");
        let copy = project.join("copy.jsonl");
        let old = project.join("old.jsonl");
        let origins = root.join(".pulse-origins.json");
        let marker = serde_json::json!({"type":"custom","customType":"omp-pulse-helper",
            "data":{"sessionId":"helper","parentId":"parent","toolCallId":"call"}});
        let header = |id: &str| serde_json::json!({"type":"session","id":id,"cwd":"/w"});
        fs::write(&helper, format!("{}\n{marker}\n", header("helper"))).unwrap();
        let mut branch = header("copy");
        branch["parentSession"] = serde_json::json!(helper);
        fs::write(&copy, format!("{branch}\n{marker}\n")).unwrap();
        fs::write(&old, format!("{}\n", header("old"))).unwrap();
        let mut memo = HeaderMemo::new();
        let mut listed = || {
            let mut rows = list_sessions_with_memo(&root, &mut memo);
            rows.sort_by_key(|row| row.id.clone());
            rows
        };
        let initial = listed();
        assert_eq!(initial.len(), 2);
        assert_eq!(initial[0].id, "copy");
        assert_eq!(initial[0].parent_session, None);
        assert_eq!(initial[1].id, "old");
        assert_eq!(parse_header(&helper).id.as_deref(), Some("helper"));
        // Editing the sidecar, not the session, must change even a warm listing.
        let old_origin =
            serde_json::json!({"sessionId":"old","parentId":"parent","toolCallId":"call"});
        fs::write(
            &origins,
            serde_json::json!({"helpers":[old_origin]}).to_string(),
        )
        .unwrap();
        assert_eq!(listed().len(), 1);
        fs::write(&origins, r#"{"visible":["helper"]}"#).unwrap();
        let visible = listed();
        assert_eq!(visible.len(), 3);
        assert_eq!(visible[0].parent_session.as_deref(), helper.to_str());
        fs::write(&origins, "{").unwrap();
        assert_eq!(listed().len(), 2);
        fs::remove_dir_all(root).unwrap();
    }

    proptest::proptest! {
        #[test]
        fn only_an_original_startup_mark_counts(id in "[a-z]{1,16}", other in "[a-z]{1,16}") {
            let session = serde_json::json!({"type":"session", "id": id});
            let mark = |child: &str, parent: &str, call: &str| serde_json::json!({
                "type":"custom","customType":"omp-pulse-helper",
                "data":{"sessionId":child,"parentId":parent,"toolCallId":call}
            });
            let marked = |entry| header_fields(format!("{session}\n{entry}\n").as_bytes()).helper;
            let valid = mark(&id, "0", "1");
            proptest::prop_assert!(marked(valid.clone()));
            proptest::prop_assert_eq!(marked(mark(&other, "0", "1")), id == other);
            proptest::prop_assert!(!marked(mark(&id, &id, "1")));
            proptest::prop_assert!(!marked(mark(&id, "0", " ")));
            let native = |entry: serde_json::Value| {
                let mut header = session.clone();
                header["toolOrigin"] = entry["data"].clone();
                header_fields(header.to_string().as_bytes()).helper
            };
            proptest::prop_assert!(native(valid.clone()));
            proptest::prop_assert_eq!(native(mark(&other, "0", "1")), id == other);
            proptest::prop_assert!(!native(mark(&id, &id, "1")));
            proptest::prop_assert!(!native(mark(&id, "0", " ")));
            let turn = serde_json::json!({"type":"message"});
            let resumed = header_fields(format!("{session}\n{turn}\n{valid}\n").as_bytes());
            proptest::prop_assert!(!resumed.helper);
        }
    }

    #[test]
    fn branch_returns_only_to_a_listed_original() {
        let root = scratch_dir("branch-link");
        let project = root.join("-proj");
        fs::create_dir_all(&project).unwrap();
        let source = project.join("original.jsonl");
        let branch = project.join("edit.jsonl");
        let mut memo = HeaderMemo::new();
        let mut parent = || {
            list_sessions_with_memo(&root, &mut memo)
                .into_iter()
                .find(|row| row.id == "edit")
                .unwrap()
                .parent_session
        };
        let write = |path: &Path, data: Value| fs::write(path, format!("{data}\n")).unwrap();
        write(
            &branch,
            serde_json::json!({"type":"session","id":"edit","parentSession":source}),
        );
        assert_eq!(parent(), None);
        write(&source, serde_json::json!({"type":"session","id":"source"}));
        assert_eq!(parent().as_deref(), source.to_str());
        write(
            &source,
            serde_json::json!({"type":"session","id":"source","origin":"chrome"}),
        );
        assert_eq!(parent(), None);
        write(
            &branch,
            serde_json::json!({"type":"session","id":"edit","parentSession":branch}),
        );
        assert_eq!(parent(), None);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn chrome_sessions_stay_out_of_the_terminal_listing() {
        let root = scratch_dir("chrome-origin");
        let project = root.join("-proj");
        fs::create_dir_all(&project).unwrap();
        let chrome = project.join("chrome.jsonl");
        fs::write(
            &chrome,
            "{\"type\":\"session\",\"id\":\"panel\",\"cwd\":\"/w\",\"origin\":\"chrome\"}\n",
        )
        .unwrap();
        for origin in [serde_json::Value::Null, serde_json::json!("tui")] {
            fs::write(
                project.join("terminal.jsonl"),
                format!(
                    "{}\n",
                    serde_json::json!({"type":"session", "id":"terminal", "cwd":"/w", "origin":origin})
                ),
            )
            .unwrap();
            let rows = list_sessions(&root);
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].id, "terminal");
        }
        assert!(parse_header(&chrome).is_chrome());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn list_sessions_header_memo_follows_mtime_and_length() {
        let root = scratch_dir("header-memo");
        let project = root.join("-proj");
        std::fs::create_dir_all(&project).unwrap();
        let file = project.join("a.jsonl");
        let header = |title: &str| {
            format!("{{\"type\":\"session\",\"id\":\"s1\",\"cwd\":\"/w\",\"title\":\"{title}\"}}\n")
        };
        let mut memo = HeaderMemo::new();
        std::fs::write(&file, header("One")).unwrap();
        assert_eq!(list_sessions_with_memo(&root, &mut memo)[0].title, "One");
        assert_eq!(memo.len(), 1);

        // Same length and the old mtime: the memo answers, the file is not
        // re-read (the stale title proves which path ran).
        let mtime = std::fs::metadata(&file).unwrap().modified().unwrap();
        std::fs::write(&file, header("Two")).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        assert_eq!(list_sessions_with_memo(&root, &mut memo)[0].title, "One");

        // A new length invalidates the entry.
        std::fs::write(&file, header("Three")).unwrap();
        assert_eq!(list_sessions_with_memo(&root, &mut memo)[0].title, "Three");

        // A file the walk no longer sees leaves the memo.
        std::fs::remove_file(&file).unwrap();
        assert!(list_sessions_with_memo(&root, &mut memo).is_empty());
        assert!(memo.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    fn memo_title_session(id: &str, prompt: Option<&str>, title: Option<&str>) -> String {
        let mut body = serde_json::json!({
            "type": "session", "id": id, "cwd": "/w", "title": title,
        })
        .to_string();
        body.push('\n');
        if let Some(prompt) = prompt {
            body.push_str(
                &serde_json::json!({
                    "type": "message", "message": { "role": "user", "content": prompt },
                })
                .to_string(),
            );
            body.push('\n');
        }
        body
    }

    fn write_memo_title_session(path: &Path, body: &str, stamp: u64) {
        std::fs::write(path, body).unwrap();
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(stamp))
            .unwrap();
    }

    #[test]
    fn list_sessions_prompt_memo_is_scoped_to_session_identity() {
        let root = scratch_dir("prompt-memo-identity");
        let project = root.join("-proj");
        std::fs::create_dir_all(&project).unwrap();
        let file = project.join("a.jsonl");
        let mut memo = HeaderMemo::new();
        for (stamp, id, prompt, chosen, expected) in [
            (1, "a", Some("Old prompt"), None, "Old prompt"),
            (2, "b", Some("New prompt"), None, "New prompt"),
            (3, "c", None, None, "Untitled session"),
            (
                4,
                "e",
                Some("Cached before name"),
                None,
                "Cached before name",
            ),
            (
                5,
                "d",
                Some("Hidden prompt"),
                Some("Chosen name"),
                "Chosen name",
            ),
        ] {
            write_memo_title_session(&file, &memo_title_session(id, prompt, chosen), stamp);
            let rows = list_sessions_with_memo(&root, &mut memo);
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].id, id);
            assert_eq!(rows[0].title, expected);
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn list_sessions_prompt_memo_drops_identity_through_missing_header() {
        for recovered_id in ["a", "b"] {
            let root = scratch_dir(&format!("prompt-memo-missing-{recovered_id}"));
            let project = root.join("-proj");
            std::fs::create_dir_all(&project).unwrap();
            let file = project.join("a.jsonl");
            let mut memo = HeaderMemo::new();
            write_memo_title_session(&file, &memo_title_session("a", Some("Old prompt"), None), 1);
            assert_eq!(
                list_sessions_with_memo(&root, &mut memo)[0].title,
                "Old prompt"
            );
            write_memo_title_session(&file, "{\"type\":\"session\",", 2);
            assert!(list_sessions_with_memo(&root, &mut memo).is_empty());
            assert!(
                !memo.contains_key(&file),
                "an unlisted identity must not retain a prompt"
            );
            write_memo_title_session(
                &file,
                &memo_title_session(recovered_id, Some("Recovered prompt"), None),
                3,
            );
            let rows = list_sessions_with_memo(&root, &mut memo);
            assert_eq!(rows[0].id, recovered_id);
            assert_eq!(rows[0].title, "Recovered prompt");
            let _ = std::fs::remove_dir_all(root);
        }
    }

    /// Unix only: permissions stand in for any read that fails on a file whose
    /// size and time stay the same.
    #[cfg(unix)]
    #[test]
    fn a_conversation_whose_header_could_not_be_read_is_listed_once_it_can() {
        use std::os::unix::fs::PermissionsExt;
        let root = scratch_dir("header-unreadable");
        let project = root.join("-proj");
        std::fs::create_dir_all(&project).unwrap();
        let file = project.join("a.jsonl");
        write_memo_title_session(&file, &memo_title_session("a", None, Some("Named")), 1);
        let mode = |mode| {
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        let mut memo = HeaderMemo::new();
        mode(0o000);
        list_sessions_with_memo(&root, &mut memo);
        mode(0o600);
        assert_eq!(list_sessions_with_memo(&root, &mut memo)[0].title, "Named");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn list_sessions_prompt_memo_preserves_same_identity_append() {
        let root = scratch_dir("prompt-memo-append");
        let project = root.join("-proj");
        std::fs::create_dir_all(&project).unwrap();
        let file = project.join("a.jsonl");
        let mut memo = HeaderMemo::new();
        let body = memo_title_session("a", Some("First prompt"), None);
        write_memo_title_session(&file, &body, 1);
        assert_eq!(
            list_sessions_with_memo(&root, &mut memo)[0].title,
            "First prompt"
        );
        write_memo_title_session(&file, &(body + "{\"type\":\"bookkeeping\"}\n"), 2);
        assert_eq!(
            list_sessions_with_memo(&root, &mut memo)[0].title,
            "First prompt"
        );
        assert_eq!(memo[&file].3.as_deref(), Some("First prompt"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn listing_titles_untitled_sessions_from_their_first_prompt() {
        let root = scratch_dir("prompt-title");
        let project = root.join("-home-dev-code-todo-list-app");
        std::fs::create_dir_all(&project).unwrap();
        let file = project.join("a.jsonl");
        let mut memo = HeaderMemo::new();
        // Header only: nothing to derive from yet.
        std::fs::write(
            &file,
            "{\"type\":\"session\",\"id\":\"s1\",\"timestamp\":\"2026-10-14T14:37:30.741Z\",\"cwd\":\"/home/dev/code/todo-list-app\"}\n",
        )
        .unwrap();
        assert_eq!(
            list_sessions_with_memo(&root, &mut memo)[0].title,
            "Untitled session"
        );
        std::fs::write(
            &file,
            folder_titled(
                "todo-list-app",
                "2026-10-14T14:37:30.832Z",
                "Why is the list full of folders",
            ),
        )
        .unwrap();
        assert_eq!(
            list_sessions_with_memo(&root, &mut memo)[0].title,
            "Why is the list full of folders"
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
