//! Durable withdrawn drafts, replayed until the phone explicitly acknowledges them.
//!
//! Withdrawing a queued message (or Stop's whole-queue withdrawal) removes it
//! from omp for good, so the text and photos exist in exactly one place for
//! the moment between omp's reply and the phone saving them. That place is a
//! per-session journal under `<state_dir>/queue-recovery/<sha256(session)>/`,
//! the same directory the desktop-control extension writes when the desktop
//! owns the queue. A record leaves only when the phone acknowledges it after
//! its own durable draft save, so a dropped connection, a phone that died
//! mid-reply or a daemon restart replays it instead of losing it.
//!
//! A single-message withdrawal is keyed by the owner-issued `itemId` the phone
//! chose, so a repeated delivery of one withdrawal is one record, not two.
//! Message text is never logged; errors name only the I/O failure.

use super::*;
use sha2::{Digest, Sha256};
use std::io::Write;

/// Unacknowledged records kept per session. Past it the oldest is dropped, so
/// a phone that never reconnects cannot grow the state directory without
/// bound; a person withdrawing 64 messages without a single phone sync is not
/// a case worth unbounded disk.
const MAX_RECORDS_PER_SESSION: usize = 64;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn directory(state_dir: &FsPath, session: &str) -> PathBuf {
    let digest = Sha256::digest(session.as_bytes());
    state_dir.join("queue-recovery").join(hex(&digest))
}

/// A withdrawal of one owner-issued item always maps to the same record id.
fn item_recovery_id(item_id: &str) -> String {
    let digest = Sha256::digest(format!("queue-item\0{item_id}").as_bytes());
    hex(&digest[..16])
}

pub(super) enum Withdrawal {
    Stop,
    Edit(String),
    Discard,
}

/// Once withdrawal starts, its response and journal write outlive the HTTP
/// waiter. This task owns the only copy until persistence finishes.
pub(super) async fn capture(
    state_dir: PathBuf,
    session: String,
    action: Withdrawal,
    withdrawal: impl Future<Output = Result<Option<Value>, String>> + Send + 'static,
) -> Result<Option<Value>, String> {
    crate::task::spawn(async move {
        let Some(mut data) = withdrawal.await? else {
            return Ok(None);
        };
        let (kind, item_id) = match action {
            Withdrawal::Stop => ("queue", None),
            Withdrawal::Edit(id) => ("message", Some(id)),
            Withdrawal::Discard => {
                // Keep the outcome and command ID. Even a short-lived draft
                // here can be picked up by another phone as it reconnects.
                if let Some(fields) = data.as_object_mut() {
                    fields.remove("text");
                    fields.remove("images");
                }
                return Ok(Some(data));
            }
        };
        crate::task::spawn_blocking(move || {
            retain(&state_dir, &session, kind, item_id.as_deref(), data).map(Some)
        })
        .await
        .map_err(|_| "withdrawn draft persistence failed".to_string())?
    })
    .await
    .map_err(|_| "queue withdrawal failed".to_string())?
}

/// Journal records oldest first (modified time, then name for a stable tie).
fn records(dir: &FsPath) -> std::io::Result<Vec<(std::time::SystemTime, PathBuf)>> {
    let mut found: Vec<_> = std::fs::read_dir(dir)?
        .filter_map(Result::ok)
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .map(|entry| {
            let modified = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            (modified, entry.path())
        })
        .collect();
    found.sort();
    Ok(found)
}

pub(super) fn retain(
    state_dir: &FsPath,
    session: &str,
    kind: &str,
    item_id: Option<&str>,
    mut data: Value,
) -> Result<Value, String> {
    if data.get("recoveryId").and_then(Value::as_str).is_some() {
        return Ok(data); // The desktop owner persisted it before replying.
    }
    let empty = if kind == "message" {
        data.get("removed").and_then(Value::as_bool) != Some(true)
    } else {
        ["steering", "followUp"].iter().all(|key| {
            data.get(key)
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty)
        })
    };
    if empty {
        return Ok(data);
    }
    let dir = prepared_directory(state_dir, session)?;
    let id = match item_id {
        Some(item) => item_recovery_id(item),
        None => format!("{:032x}", rand::random::<u128>()),
    };
    let path = dir.join(format!("{id}.json"));
    data["recoveryId"] = json!(id);
    if item_id.is_some() && path.is_file() {
        return Ok(data); // This item's withdrawal is already journalled.
    }
    if let Ok(existing) = records(&dir)
        && existing.len() >= MAX_RECORDS_PER_SESSION
    {
        for (_, stale) in &existing[..existing.len() + 1 - MAX_RECORDS_PER_SESSION] {
            let _ = std::fs::remove_file(stale);
        }
    }
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Recovery<'a> {
        id: &'a str,
        kind: &'a str,
        session_path: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        item_id: Option<&'a str>,
        data: &'a Value,
    }
    let record = Recovery {
        id: &id,
        kind,
        session_path: session,
        item_id,
        data: &data,
    };
    write_record(&path, &record)?;
    Ok(data)
}

fn prepared_directory(state_dir: &FsPath, session: &str) -> Result<PathBuf, String> {
    let dir = directory(state_dir, session);
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot prepare draft recovery: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    Ok(dir)
}

fn write_record(path: &FsPath, record: &impl serde::Serialize) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> std::io::Result<()> {
        let file = options.open(&tmp)?;
        let mut output = std::io::BufWriter::new(file);
        serde_json::to_writer(&mut output, record).map_err(std::io::Error::other)?;
        output.flush()?;
        output.get_ref().sync_all()?;
        drop(output);
        std::fs::rename(&tmp, path)
    })();
    result.map_err(|e| format!("cannot persist withdrawn draft: {e}"))
}

// A phone may still have the edited draft waiting to send to a previous
// file. Only these names, not another chat with an equal item ID, identify
// the same recovery. Bound the list even across repeated folder moves.
fn remember_path(record: &mut Value, session: &str) {
    const MAX_PATHS: usize = 64;
    let mut paths = match record["previousPaths"].take() {
        Value::Array(paths) => paths,
        _ => Vec::new(),
    };
    paths.retain(|p| p.is_string() && p != session);
    paths.push(json!(session));
    if paths.len() > MAX_PATHS {
        paths.drain(..paths.len() - MAX_PATHS);
    }
    record["previousPaths"] = Value::Array(paths);
}

/// A chat goes on in another file. The phones that follow it ask for its drafts
/// under that name, so they are kept under that name from now on.
pub(super) fn follow(state_dir: &FsPath, from: &str, to: &str) -> Result<(), String> {
    let Ok(drafts) = records(&directory(state_dir, from)) else {
        return Ok(());
    };
    for (_, old) in drafts {
        let (Ok(bytes), Some(name)) = (std::fs::read(&old), old.file_name()) else {
            continue;
        };
        let Ok(mut record) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if record["sessionPath"].as_str() != Some(from) {
            continue;
        }
        remember_path(&mut record, from);
        record["sessionPath"] = json!(to);
        write_record(&prepared_directory(state_dir, to)?.join(name), &record)?;
        let _ = std::fs::remove_file(&old);
    }
    Ok(())
}

/// The drafts withdrawn from the chat a phone knows as `asked`, whose agent
/// may write `working` by now.
pub(super) fn replay(
    state_dir: &FsPath,
    asked: &str,
    working: &str,
    known_id: Option<&str>,
) -> Result<Value, String> {
    let known = |session: &str| match records(&directory(state_dir, session)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        found => found.map_err(|e| format!("cannot read withdrawn drafts: {e}")),
    };
    let (mut session, mut paths) = (asked, known(asked)?);
    if paths.is_empty() && working != asked {
        (session, paths) = (working, known(working)?);
    }
    // One full record per replay avoids dropping photos to fit a combined frame.
    // An unreadable record is skipped so it cannot hide the ones behind it.
    for (index, (_, path)) in paths.iter().enumerate() {
        let Ok(bytes) = std::fs::read(path) else {
            continue;
        };
        let Ok(mut record) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if record["sessionPath"].as_str() != Some(session) {
            return Err("withdrawn draft belongs to another session".into());
        }
        // The phone takes a draft only for the chat it asked about.
        if session != asked {
            remember_path(&mut record, session);
            record["sessionPath"] = json!(asked);
        }
        // A second phone may have used the withdrawal since the read.
        // Confirm the identity and current paths without making the phone
        // download the same photos twice. A different draft still needs them.
        if let Some(id) = known_id
            && record["id"] == id
            && let Some(fields) = record.as_object_mut()
        {
            fields.remove("data");
        }
        return Ok(Value::Object(serde_json::Map::from_iter([
            ("recoveries".into(), Value::Array(vec![record])),
            ("hasMore".into(), Value::Bool(index + 1 < paths.len())),
        ])));
    }
    Ok(json!({"recoveries": []}))
}

fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Check the whole list before admission. Never acknowledge half a request.
pub(super) fn prompt_ids(body: &Value) -> Option<Vec<String>> {
    let Some(value) = body.get("recoveryIds") else {
        return Some(Vec::new());
    };
    let ids = value.as_array()?;
    if ids.len() > MAX_RECORDS_PER_SESSION {
        return None;
    }
    ids.iter()
        .map(|id| id.as_str().filter(|s| valid_id(s)).map(str::to_owned))
        .collect()
}

pub(super) fn acknowledge(
    state_dir: &FsPath,
    asked: &str,
    working: &str,
    id: &str,
) -> Result<Value, String> {
    if !valid_id(id) {
        return Err("invalid recovery ID".into());
    }
    for session in [asked, working] {
        match std::fs::remove_file(directory(state_dir, session).join(format!("{id}.json"))) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("cannot acknowledge withdrawn draft: {e}")),
        }
        if asked == working {
            break;
        }
    }
    Ok(json!({"acknowledged": true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> PathBuf {
        std::env::temp_dir().join(format!("pulse-recovery-{:032x}", rand::random::<u128>()))
    }

    #[tokio::test]
    async fn discard_reports_which_command_left_without_a_draft_for_the_next_phone() {
        let root = root();
        let data =
            json!({"removed":true,"commandId":"first","text":"same","images":[{"data":"photo"}]});
        let answer = capture(root.clone(), "s".into(), Withdrawal::Discard, async {
            Ok(Some(data))
        })
        .await
        .unwrap();
        assert_eq!(answer, Some(json!({"removed":true,"commandId":"first"})));
        assert_eq!(
            replay(&root, "s", "s", None).unwrap()["recoveries"],
            json!([])
        );
    }

    #[tokio::test]
    async fn cancelled_http_waiter_does_not_cancel_withdrawal_capture() {
        let root = root();
        let (started, entered) = tokio::sync::oneshot::channel();
        let (release, released) = tokio::sync::oneshot::channel();
        let data = json!({"removed":true,"text":"desktop photo","images":[{"data":"photo","mimeType":"image/png"}]});
        let expected = data.clone();
        let task = crate::task::spawn(capture(
            root.clone(),
            "session".into(),
            Withdrawal::Edit("item-1".into()),
            async move {
                started.send(()).unwrap();
                released.await.unwrap();
                Ok(Some(data))
            },
        ));
        entered.await.unwrap();
        task.abort();
        release.send(()).unwrap();
        // A barrier on the blocking pool isn't ordered with the journal task;
        // observe its file with a bounded yield loop, never elapsed-time sleeps.
        let recovery = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let value = replay(&root, "session", "session", None).unwrap();
                if !value["recoveries"].as_array().unwrap().is_empty() {
                    break value;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let stored = &recovery["recoveries"][0]["data"];
        assert_eq!(stored["text"], expected["text"]);
        assert_eq!(stored["images"], expected["images"]);
        assert_eq!(recovery["recoveries"][0]["itemId"], "item-1");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn withdrawal_survives_reopen_until_explicit_ack_without_replay_to_owner() {
        let root = root();
        let original = json!({"steering":[{"text":"look [Photo 1]","images":[{"data":"photo-bytes","mimeType":"image/png"}]}],"followUp":[{"text":"","images":[{"data":"second","mimeType":"image/jpeg"}]}]});
        let stored = retain(&root, "session-a", "queue", None, original.clone()).unwrap();
        let id = stored["recoveryId"].as_str().unwrap();
        let first = replay(&root, "session-a", "session-a", None).unwrap();
        assert_eq!(first["recoveries"][0]["data"], stored);
        let check = replay(&root, "session-a", "session-a", Some(id)).unwrap();
        assert_eq!(check["recoveries"][0]["id"], id);
        assert!(check["recoveries"][0].get("data").is_none());
        assert_eq!(
            replay(&root, "session-a", "session-a", None).unwrap(),
            first,
            "reads never consume recovery"
        );
        assert_eq!(
            replay(&root, "session-b", "session-b", None).unwrap()["recoveries"],
            json!([])
        );
        acknowledge(&root, "session-b", "session-b", id).unwrap();
        assert_eq!(
            replay(&root, "session-a", "session-a", None).unwrap(),
            first,
            "ack is session scoped"
        );
        assert!(acknowledge(&root, "session-a", "session-a", "../other").is_err());
        acknowledge(&root, "session-a", "session-a", id).unwrap();
        acknowledge(&root, "session-a", "session-a", id).unwrap();
        assert_eq!(
            replay(&root, "session-a", "session-a", None).unwrap()["recoveries"],
            json!([])
        );
        let message = json!({"removed":true,"text":"","images":[{"data":"only-photo","mimeType":"image/webp"}]});
        let saved = retain(&root, "session-a", "message", Some("item-7"), message).unwrap();
        assert_eq!(
            replay(&root, "session-a", "session-a", Some(id)).unwrap()["recoveries"][0]["data"],
            saved
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn one_item_is_one_record_and_an_unremoved_item_journals_nothing() {
        let root = root();
        let removed = json!({"removed":true,"text":"hello"});
        let first = retain(&root, "s", "message", Some("item-1"), removed.clone()).unwrap();
        let again = retain(&root, "s", "message", Some("item-1"), removed.clone()).unwrap();
        assert_eq!(first["recoveryId"], again["recoveryId"]);
        retain(&root, "s", "message", Some("item-2"), removed).unwrap();
        let ids: std::collections::HashSet<_> = records(&directory(&root, "s"))
            .unwrap()
            .into_iter()
            .map(|(_, path)| path)
            .collect();
        assert_eq!(ids.len(), 2);
        let missed = retain(
            &root,
            "s",
            "message",
            Some("item-3"),
            json!({"removed":false}),
        )
        .unwrap();
        assert!(missed.get("recoveryId").is_none());
        assert_eq!(records(&directory(&root, "s")).unwrap().len(), 2);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn journal_is_bounded_per_session_and_skips_unreadable_records() {
        let root = root();
        for index in 0..MAX_RECORDS_PER_SESSION + 5 {
            let data = json!({"removed":true,"text":"x"});
            retain(&root, "s", "message", Some(&format!("item-{index}")), data).unwrap();
        }
        let dir = directory(&root, "s");
        assert_eq!(records(&dir).unwrap().len(), MAX_RECORDS_PER_SESSION);
        // Garbage that sorts first must not hide the readable records.
        let junk = dir.join(format!("{:032x}.json", 0));
        std::fs::write(&junk, b"not json").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&junk)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH)
            .unwrap();
        let replayed = replay(&root, "s", "s", None).unwrap();
        assert_eq!(replayed["recoveries"].as_array().unwrap().len(), 1);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_bounded_sets_of_journal_ids_can_accompany_a_prompt() {
        let id = "a".repeat(32);
        let ids = vec![id.clone(); MAX_RECORDS_PER_SESSION];
        assert_eq!(prompt_ids(&json!({})), Some(Vec::new()));
        assert_eq!(prompt_ids(&json!({"recoveryIds": ids})), Some(ids));
        let too_many = vec![id.clone(); MAX_RECORDS_PER_SESSION + 1];
        for bad in [
            json!(too_many),
            json!(id),
            json!([id, false]),
            json!([id, "../other"]),
        ] {
            assert!(prompt_ids(&json!({"recoveryIds": bad})).is_none());
        }
    }

    #[test]
    fn a_copy_keeps_the_paths_of_this_record_only() {
        let root = root();
        let removed = json!({"removed":true,"text":"hello"});
        for session in ["old", "unrelated"] {
            retain(&root, session, "message", Some("one"), removed.clone()).unwrap();
        }
        follow(&root, "old", "middle").unwrap();
        follow(&root, "middle", "new").unwrap();
        let here = replay(&root, "new", "new", None).unwrap();
        let stale = replay(&root, "old", "new", None).unwrap();
        assert_eq!(
            here["recoveries"][0]["previousPaths"],
            json!(["old", "middle"])
        );
        assert_eq!(
            stale["recoveries"][0]["previousPaths"],
            json!(["old", "middle", "new"])
        );
        let id = here["recoveries"][0]["id"].as_str().unwrap();
        acknowledge(&root, "old", "new", id).unwrap();
        let other = replay(&root, "unrelated", "unrelated", None).unwrap();
        assert_eq!(other["recoveries"][0]["id"], id);
        assert!(other["recoveries"][0].get("previousPaths").is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_draft_goes_along_with_its_chat() {
        let root = root();
        let removed = json!({"removed":true,"text":"hello"});
        let saved = retain(&root, "old", "message", Some("item-1"), removed).unwrap();
        // Withdrawn from an agent that has moved on, and asked for by a phone
        // that has not.
        let asked = replay(&root, "phone", "old", None).unwrap();
        assert_eq!(asked["recoveries"][0]["sessionPath"], "phone");
        assert_eq!(asked["recoveries"][0]["data"], saved);
        follow(&root, "old", "new").unwrap();
        let there = replay(&root, "new", "new", None).unwrap();
        assert_eq!(there["recoveries"][0]["sessionPath"], "new");
        assert_eq!(
            replay(&root, "old", "old", None).unwrap()["recoveries"],
            json!([])
        );
        let id = saved["recoveryId"].as_str().unwrap();
        acknowledge(&root, "old", "new", id).unwrap();
        assert_eq!(
            replay(&root, "new", "new", None).unwrap()["recoveries"],
            json!([])
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
