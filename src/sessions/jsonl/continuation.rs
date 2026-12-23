//! Copies omp makes of a session it cannot keep writing.
//!
//! When another omp holds a session file, or the file changed under it, omp
//! leaves the file alone and goes on in a sibling: same folder, new id, and a
//! header naming the old id in `continuationOf` (before 18.13.2 only in
//! `parentSession`, which a fork sets too). Every turn after the move is in
//! the sibling, so reading only the file a phone asked for loses them.

use super::*;
use crate::types::SessionInfo;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash as _, Hasher as _};
use std::io::BufRead;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

impl SessionHeader {
    /// Whether this file started as a copy of `original`, or as a fork of it
    /// when omp is too old to mark the difference.
    fn made_from(&self, original: &SessionHeader) -> bool {
        let source = self
            .continuation_of
            .as_ref()
            .or(self.parent_session.as_ref());
        original.id.is_some() && source == original.id.as_ref()
    }
}

/// The copy the next message of `session` belongs in, or `None` for the file
/// itself. omp resumes by the same rule (its `findSessionContinuation`): a
/// copy counts only if it holds the newest turn of the file it was made from,
/// and of those the one with the newest turn is taken. A file that went on
/// after the move has turns no copy holds, so it stays itself.
///
/// `observed` lists copies our own agents were seen to move to, which is how
/// an unmarked one is told from a fork. `in_use` wins a tie: a copy made as an
/// agent started has no turns of its own yet, and must not be made again.
pub fn newest_copy(
    session: &Path,
    observed: &HashSet<String>,
    in_use: &[String],
) -> Option<PathBuf> {
    let start = parse_header(session);
    start.id.as_ref()?;
    let own_name = session.file_name()?.to_str()?;
    let copies: Vec<(PathBuf, SessionHeader)> = fs::read_dir(session.parent()?)
        .ok()?
        .flatten()
        .filter(|entry| {
            let name = entry.file_name();
            name.to_str()
                .is_some_and(|name| name.ends_with(".jsonl") && may_be_later(name, own_name))
        })
        .map(|entry| entry.path())
        .filter_map(|path| {
            let seen = path.to_str().is_some_and(|path| observed.contains(path));
            let header = if seen {
                parse_header(&path)
            } else {
                marked_header(&path)?
            };
            Some((path, header))
        })
        .collect();
    if copies.is_empty() {
        return None;
    }
    let (newest_turn, mut best_at) = newest_turn(session)?;
    let mut best = None;
    let mut seen = HashSet::new();
    let mut sources = vec![(start, newest_turn)];
    while let Some((source, newest_turn)) = sources.pop() {
        for (path, header) in &copies {
            if !header.made_from(&source) || seen.contains(path) || !holds_entry(path, &newest_turn)
            {
                continue;
            }
            seen.insert(path);
            let Some((turn, at)) = tail::newest_turn(path) else {
                continue;
            };
            let used = path
                .to_str()
                .is_some_and(|path| in_use.iter().any(|file| file == path));
            if at > best_at || (at == best_at && used) {
                best = Some(path.clone());
                best_at = at;
            }
            sources.push((header.clone(), turn));
        }
    }
    best
}

/// The header of a file omp marked as a copy.
///
/// Every message asks this about every later session of its folder. A file
/// never becomes a copy after it was made, so the ones that are none are read
/// once.
fn marked_header(path: &Path) -> Option<SessionHeader> {
    static NO_COPIES: LazyLock<Mutex<HashSet<u64>>> = LazyLock::new(Mutex::default);
    const MAX_REMEMBERED: usize = 16 * 1024;
    let mut hasher = std::hash::DefaultHasher::new();
    path.hash(&mut hasher);
    let key = hasher.finish();
    let no_copies = || {
        NO_COPIES
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    };
    if no_copies().contains(&key) {
        return None;
    }
    let header = parse_header(path);
    if header.continuation_of.is_some() {
        return Some(header);
    }
    // One without an id is still being written.
    if header.id.is_some() {
        let mut no_copies = no_copies();
        if no_copies.len() >= MAX_REMEMBERED {
            no_copies.clear();
        }
        no_copies.insert(key);
    }
    None
}

/// Whether nobody has written to `session` since `copy` was made of it. The
/// answer to a message the copy also holds does not count: an omp that was
/// busy with it when ours moved on still finishes it there.
pub fn goes_on_from(copy: &Path, session: &Path) -> bool {
    newest_request(session).is_none_or(|request| holds_entry(copy, &request))
}

/// The id of the session a file holds, or held before it was moved away.
pub fn session_id(session: &Path) -> Option<String> {
    parse_header(session)
        .id
        .or_else(|| Some(named_id(session.file_name()?.to_str()?)?.to_string()))
}

/// Where omp put a session file that is no longer there. `/move` and `/wt` file
/// a chat under the folder it works in from then on, with its name and its id.
pub fn moved_to(session: &Path) -> Option<PathBuf> {
    let name = session.file_name()?;
    let id = named_id(name.to_str()?)?;
    fs::read_dir(session.parent()?.parent()?)
        .ok()?
        .flatten()
        .map(|folder| folder.path().join(name))
        .filter(|file| parse_header(file).id.as_deref() == Some(id))
        .max_by_key(|file| {
            fs::metadata(file)
                .and_then(|meta| meta.modified())
                .unwrap_or(std::time::UNIX_EPOCH)
        })
}

/// omp names a session file `<creation time>_<id>.jsonl`, and a copy is made
/// after the session it continues. A file with any other name has to be read.
fn may_be_later(name: &str, than: &str) -> bool {
    named_id(name).is_none() || named_id(than).is_none() || name > than
}

fn named_id(name: &str) -> Option<&str> {
    let (stamp, id) = name.strip_suffix(".jsonl")?.split_once("Z_")?;
    (stamp.len() == 23).then_some(id)
}

/// Link each copy in a listing to the row it was made from.
///
/// A copy without a turn of its own is dropped unless something runs in it:
/// omp also makes one just by exiting, and the list then showed the same
/// conversation once more for every time it had been opened. The original of
/// a copy that does have the newer turns says where they are, because its own
/// transcript cannot.
pub fn link_copies(rows: &mut Vec<SessionInfo>, metadata: impl Fn(&str) -> SessionMetadata) {
    if !rows.iter().any(|row| row.continued) {
        return;
    }
    let newest = |path: &str| {
        metadata(path)
            .latest_entry_id
            .or_else(|| newest_turn(Path::new(path)).map(|(turn, _)| turn))
    };
    let mut strays = HashSet::new();
    let mut continued: HashMap<String, (f64, String)> = HashMap::new();
    for copy in rows.iter().filter(|row| row.continued) {
        let Some(original) = &copy.parent_session else {
            continue;
        };
        let (Some(own), Some(theirs)) = (newest(&copy.path), newest(original)) else {
            continue;
        };
        if own == theirs || holds_entry(Path::new(original), &own) {
            if !copy.live && !copy.running {
                strays.insert(copy.path.clone());
            }
        } else if holds_entry(Path::new(&copy.path), &theirs)
            && continued
                .get(original)
                .is_none_or(|(at, _)| copy.active_at > *at)
        {
            continued.insert(original.clone(), (copy.active_at, copy.path.clone()));
        }
    }
    rows.retain(|row| !strays.contains(&row.path));
    for row in rows {
        row.continued_in = continued.remove(&row.path).map(|(_, path)| path);
    }
}

/// `(file, entry)` pairs already looked up, with the file length a miss was
/// seen at. The listing asks about every copy on every refresh, and two files
/// that both went on are a miss for good: without this each refresh read them
/// from end to end.
type Lookups = HashMap<(PathBuf, String), Option<u64>>;
static LOOKUPS: LazyLock<Mutex<Lookups>> = LazyLock::new(|| Mutex::new(Lookups::new()));
const MAX_LOOKUPS: usize = 256;

/// Whether the session file at `path` holds the entry `id`. omp keeps entry
/// ids when it copies a session.
fn holds_entry(path: &Path, id: &str) -> bool {
    let Ok(length) = fs::metadata(path).map(|file| file.len()) else {
        return false;
    };
    let key = (path.to_path_buf(), id.to_string());
    let known = LOOKUPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key)
        .copied();
    match known {
        Some(None) => return true,
        Some(Some(missed_at)) if missed_at == length => return false,
        _ => {}
    }
    let found = reads_entry(path, id);
    let mut lookups = LOOKUPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if lookups.len() >= MAX_LOOKUPS {
        lookups.clear();
    }
    lookups.insert(key, (!found).then_some(length));
    found
}

fn reads_entry(path: &Path, id: &str) -> bool {
    let Ok(file) = fs::File::open(path) else {
        return false;
    };
    let mut reader = std::io::BufReader::new(file);
    let mut line = Vec::new();
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => return false,
            Ok(_) => {}
        }
        // Parse only a line that can match: most of a long session is tool
        // output, and a quoted id in it is not an entry.
        if line.windows(id.len()).any(|window| window == id.as_bytes())
            && serde_json::from_slice::<Value>(&line)
                .is_ok_and(|entry| entry.get("id").and_then(Value::as_str) == Some(id))
        {
            return true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::jsonl::tests::scratch_dir;
    use serde_json::json;

    /// One project folder of synthetic sessions, written as omp writes them.
    struct Folder {
        root: PathBuf,
        dir: PathBuf,
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    impl Folder {
        fn new(tag: &str) -> Self {
            let root = scratch_dir(tag);
            let dir = root.join("-proj");
            fs::create_dir_all(&dir).unwrap();
            Self { root, dir }
        }

        fn path(&self, hour: u32, id: &str) -> PathBuf {
            self.dir
                .join(format!("2026-09-05T{hour:02}-00-00-000Z_{id}.jsonl"))
        }

        /// A session made at `hour`, holding `turns` as `(entry id, hour)`.
        fn session(&self, hour: u32, id: &str, link: Value, turns: &[(&str, u32)]) -> PathBuf {
            let mut header = json!({"type": "session", "id": id, "cwd": "/w",
                "timestamp": format!("2026-09-05T{hour:02}:00:00.000Z")});
            for (key, value) in link.as_object().into_iter().flatten() {
                header[key] = value.clone();
            }
            let mut text = format!("{header}\n");
            for (entry, at) in turns {
                text.push_str(&format!("{}\n", turn(entry, *at)));
            }
            let path = self.path(hour, id);
            fs::write(&path, text).unwrap();
            path
        }

        fn rows(&self) -> Vec<SessionInfo> {
            let mut rows = list_sessions(&self.root);
            for row in &mut rows {
                row.active_at = session_metadata(Path::new(&row.path)).active_at.unwrap();
            }
            link_copies(&mut rows, |path| session_metadata(Path::new(path)));
            rows
        }
    }

    fn turn(entry: &str, hour: u32) -> Value {
        json!({"type": "message", "id": entry,
            "timestamp": format!("2026-09-05T{hour:02}:30:00.000Z"),
            "message": {"role": "user", "content": [{"type": "text", "text": "hello"}]}})
    }

    fn continues(id: &str) -> Value {
        json!({"parentSession": id, "continuationOf": id})
    }

    fn next(session: &Path) -> Option<PathBuf> {
        newest_copy(session, &HashSet::new(), &[])
    }

    #[test]
    fn the_next_message_goes_where_the_conversation_went_on() {
        let folder = Folder::new("copy-newest");
        let original = folder.session(1, "a", json!({}), &[("t1", 1)]);
        assert_eq!(next(&original), None);
        // A deliberate fork is another conversation.
        folder.session(
            2,
            "f",
            json!({"parentSession": "a"}),
            &[("t1", 1), ("f1", 9)],
        );
        assert_eq!(next(&original), None);
        // A copy omp made on its way out holds nothing new.
        let copy = folder.session(3, "b", continues("a"), &[("t1", 1)]);
        assert_eq!(next(&original), None);
        fs::write(
            &copy,
            fs::read_to_string(&copy).unwrap() + &format!("{}\n", turn("b1", 3)),
        )
        .unwrap();
        assert_eq!(next(&original), Some(copy.clone()));
        // The copy was itself continued.
        let last = folder.session(4, "c", continues("b"), &[("t1", 1), ("b1", 3), ("c1", 4)]);
        assert_eq!(next(&original), Some(last.clone()));
        assert_eq!(next(&copy), Some(last.clone()));
        assert_eq!(next(&last), None);
    }

    #[test]
    fn a_chat_that_went_on_after_the_move_stays_itself() {
        let folder = Folder::new("copy-diverged");
        // Its owner wrote `t2`, which the copy never got.
        let original = folder.session(1, "a", json!({}), &[("t1", 1), ("t2", 4)]);
        folder.session(3, "b", continues("a"), &[("t1", 1), ("b1", 9)]);
        assert_eq!(next(&original), None);
        assert!(folder.rows().iter().all(|row| row.continued_in.is_none()));
        assert_eq!(folder.rows().len(), 2, "both hold turns the other lacks");
    }

    /// One tool result can be larger than what the list reads from the end.
    #[test]
    fn a_turn_behind_a_lot_of_tool_output_still_counts() {
        let folder = Folder::new("copy-long-tail");
        let original = folder.session(1, "a", json!({}), &[("t1", 1)]);
        let copy = folder.session(2, "b", continues("a"), &[("t1", 1), ("b1", 2)]);
        let output = json!({"type": "message", "id": "r1", "timestamp": "2026-09-05T03:00:00.000Z",
            "message": {"role": "toolResult", "content": [{"type": "text", "text": "x".repeat(100_000)}]}});
        for file in [&original, &copy] {
            let text = fs::read_to_string(file).unwrap() + &format!("{output}\n");
            fs::write(file, text).unwrap();
        }
        assert_eq!(next(&original), Some(copy.clone()));
        let mut rows = list_sessions(&folder.root);
        link_copies(&mut rows, |path| session_metadata(Path::new(path)));
        let row = rows.iter().find(|row| row.id == "a").unwrap();
        assert_eq!(row.continued_in.as_deref(), copy.to_str());
    }

    #[test]
    fn a_moved_chat_is_found_by_its_name_and_id() {
        let folder = Folder::new("copy-moved");
        let session = folder.session(1, "a", json!({}), &[("t1", 1)]);
        let other = folder.root.join("-other");
        fs::create_dir(&other).unwrap();
        let moved = other.join(session.file_name().unwrap());
        fs::rename(&session, &moved).unwrap();
        assert_eq!(moved_to(&session), Some(moved.clone()));
        // The same name on something else is not the chat.
        fs::write(&moved, "{\"type\":\"session\",\"id\":\"z\"}\n").unwrap();
        assert_eq!(moved_to(&session), None);
    }

    #[test]
    fn an_unmarked_copy_counts_once_an_agent_was_seen_to_make_it() {
        let folder = Folder::new("copy-observed");
        let original = folder.session(1, "a", json!({}), &[("t1", 1)]);
        let copy = folder.session(
            2,
            "b",
            json!({"parentSession": "a"}),
            &[("t1", 1), ("b1", 2)],
        );
        let observed = HashSet::from([copy.to_str().unwrap().to_string()]);
        assert_eq!(next(&original), None);
        assert_eq!(newest_copy(&original, &observed, &[]), Some(copy));
    }

    #[test]
    fn an_empty_copy_is_used_again_only_by_the_agent_already_on_it() {
        let folder = Folder::new("copy-in-use");
        let original = folder.session(1, "a", json!({}), &[("t1", 1)]);
        let copy = folder.session(2, "b", continues("a"), &[("t1", 1)]);
        let in_use = [copy.to_str().unwrap().to_string()];
        assert_eq!(newest_copy(&original, &HashSet::new(), &in_use), Some(copy));
        // The other omp answered something since: the copy is out of date.
        fs::write(
            &original,
            fs::read_to_string(&original).unwrap() + &format!("{}\n", turn("t2", 3)),
        )
        .unwrap();
        assert_eq!(newest_copy(&original, &HashSet::new(), &in_use), None);
    }

    #[test]
    fn the_list_links_both_ways_and_hides_empty_copies() {
        let folder = Folder::new("copy-list");
        let original = folder.session(1, "a", json!({}), &[("t1", 1)]);
        folder.session(2, "exit", continues("a"), &[("t1", 1)]);
        let copy = folder.session(3, "b", continues("a"), &[("t1", 1), ("b1", 3)]);
        let rows = folder.rows();
        let mut ids: Vec<_> = rows.iter().map(|row| row.id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, ["a", "b"]);
        let row = |id: &str| rows.iter().find(|row| row.id == id).unwrap();
        assert_eq!(row("a").continued_in.as_deref(), copy.to_str());
        assert!(!row("a").continued);
        assert_eq!(row("b").parent_session.as_deref(), original.to_str());
        assert!(row("b").continued);

        // Deleting the original leaves the empty copy as the only one.
        fs::remove_file(&original).unwrap();
        assert_eq!(folder.rows().len(), 2);
    }

    #[test]
    fn an_empty_copy_someone_is_using_is_listed() {
        let folder = Folder::new("copy-live");
        folder.session(1, "a", json!({}), &[("t1", 1)]);
        folder.session(2, "b", continues("a"), &[("t1", 1)]);
        let mut rows = list_sessions(&folder.root);
        rows.iter_mut().for_each(|row| row.live = row.id == "b");
        link_copies(&mut rows, |path| session_metadata(Path::new(path)));
        assert_eq!(rows.len(), 2);
    }
}
