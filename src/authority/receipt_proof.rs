//! Settle `uncertain` command receipts from the session transcript.
//!
//! A receipt goes uncertain when the handoff to omp became ambiguous: the
//! daemon restarted (the phone app was killed) or the child stopped answering.
//! The Android outbox never replays uncertain work and counts it against its
//! 50-command cap, so every such send stayed a "Check status / Remove" row
//! until removed by hand, even though most had reached the agent.
//!
//! omp writes each prompt it accepts into the session JSONL as a user message.
//! Finding the command there proves delivery, so the receipt settles as
//! `forwarded` (`ACCEPTED_OUTCOME_UNTRACKED`): delivered, outcome unrecorded.
//! Nothing is resent, and an entry proves at most one command.
//!
//! Matching per file, other possible sends before uncertain ones, then oldest first:
//! 1. The full fingerprint (session, text, images) equals the entry's. Text
//!    prompts match this way; photos do not, because omp stores them
//!    re-encoded behind `blob:` references.
//! 2. The transcript witness (session, text, image count) equals the entry's.
//!    Recorded for every prompt since this module exists.
//! 3. Older photo prompts have neither: the first unclaimed user entry with
//!    images written within `LEGACY_PHOTO_WINDOW_MS` of the command, provided
//!    no other command in that session was created in between.
//!
//! An entry must not predate its command by more than `CLOCK_SLACK_MS`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::authority::command_ledger::{
    ACCEPTED_OUTCOME_UNTRACKED, AGENT_INTERRUPTED, CommandLedger, CommandReceipt, ProofRow,
    ReceiptState,
};
use crate::sessions::jsonl::resume::Fold;

const CLOCK_SLACK_MS: u64 = 5_000;
const LEGACY_PHOTO_WINDOW_MS: u64 = 60_000;
/// Recheck interval while an uncertain receipt remains: its prompt can land
/// in the transcript any time after the handoff went ambiguous.
const RESCAN: Duration = Duration::from_secs(60);

/// Settle uncertain receipts for the daemon's lifetime: one pass at startup
/// (a restart is what sweeps in-flight work to uncertain), then a pass every
/// `RESCAN` while any receipt is still uncertain, and otherwise none until a
/// receipt goes uncertain.
///
/// It used to pass every 60 s forever, cloning every ledger row each time,
/// so an idle phone woke once a minute with nothing that could be settled.
pub async fn run(ledger: Arc<CommandLedger>) {
    let mut seen = HashMap::new();
    loop {
        let pass = Arc::clone(&ledger);
        // A panicked pass loses its cache; the next one rereads every file.
        seen = crate::task::spawn_blocking(move || {
            reconcile(&pass, &mut seen);
            seen
        })
        .await
        .unwrap_or_default();
        if ledger.has_uncertain() {
            tokio::select! {
                _ = tokio::time::sleep(RESCAN) => continue,
                _ = ledger.uncertain_added() => {}
            }
        } else {
            ledger.uncertain_added().await;
        }
    }
}

struct UserEntry {
    id: Option<String>,
    at: u64,
    /// The message as one text, in each way omp may have joined its parts.
    texts: Vec<String>,
    images: Vec<Value>,
}

impl UserEntry {
    /// Whether this is the prompt of `row`. A prompt is recognised by the
    /// session it was sent for, which is not always the one it is in.
    fn is(&self, row: &ProofRow) -> bool {
        let sent_for = &row.session_path;
        self.texts.iter().any(|text| {
            CommandLedger::fingerprint(sent_for, text, &self.images) == row.fingerprint
                || row.witness.as_ref().is_some_and(|witness| {
                    CommandLedger::transcript_witness(sent_for, text, self.images.len()) == *witness
                })
        })
    }
}

/// The agent died while it had this prompt. The phone can have missed
/// the whole page with the saved message on it. Tell it which row, without
/// settling an outcome or making an uncertain command eligible for replay.
pub(crate) fn written_prompt(ledger: &CommandLedger, receipt: &CommandReceipt) -> Option<Value> {
    if !matches!(
        (&receipt.state, receipt.code.as_deref()),
        (ReceiptState::Completed, Some(AGENT_INTERRUPTED))
            | (ReceiptState::Forwarded, Some(ACCEPTED_OUTCOME_UNTRACKED))
    ) {
        return None;
    }
    // Same bound as the user timeline. A torn record or a prompt further
    // back leaves the send available for review, not a claim it never ran.
    let path = &receipt.session_path;
    let recent =
        crate::sessions::jsonl::RecentLines::read(Path::new(path), 8 * 1024 * 1024).ok()?;
    // As in reconcile, snapshot the commands last so a second phone cannot
    // have written a row we can see without its command being considered.
    let rows = ledger.proof_rows();
    let sent = rows.iter().find(|row| {
        row.command_id == receipt.command_id && row.file == *path && row.session_path == *path
    })?;
    let mut found = None;
    for (_, line) in recent.newest_first() {
        let Some(entry) = user_entry(line) else {
            continue;
        };
        // Both timestamps are from the computer. No clock slack here: the
        // next message in the queue can have exactly the same words.
        if entry.at < sent.created_at || entry.at > receipt.updated_at || !entry.is(sent) {
            continue;
        }
        if found.is_some()
            || rows.iter().any(|other| {
                other.command_id != sent.command_id
                    && other.file == *path
                    && other.created_at <= entry.at
                    && other.ended_at.is_none_or(|end| entry.at <= end)
                    && entry.is(other)
            })
        {
            return None;
        }
        let id = entry.id?;
        found = Some(serde_json::json!({"id":id, "at":entry.at}));
    }
    found
}

/// The user entries of each file with uncertain receipts, read once and then
/// only from where the last pass stopped: a pass a minute used to reread the
/// whole transcript of a running session.
type Transcripts = HashMap<String, Fold<Vec<UserEntry>>>;

/// One pass over every session file that has uncertain receipts. Returns the
/// number settled.
fn reconcile(ledger: &CommandLedger, seen: &mut Transcripts) -> usize {
    let mut files = ledger.uncertain_files();
    seen.retain(|file, _| files.contains(file));
    files.retain(|file| {
        let fold = seen.entry(file.clone()).or_default();
        fold.advance(Path::new(file), |entries, line, _| {
            entries.extend(user_entry(line));
        })
        .is_ok()
    });
    if files.is_empty() {
        return 0;
    }
    // Admission precedes the write. Take the receipts AFTER reading the files
    // or a second phone can add a row whose own command we never consider.
    let rows = ledger.proof_rows();
    let mut by_file: HashMap<&str, Vec<&ProofRow>> = HashMap::new();
    for row in &rows {
        if files.contains(&row.file) {
            by_file.entry(&row.file).or_default().push(row);
        }
    }
    let mut settle = Vec::new();
    for (file, rows) in by_file {
        if rows.iter().any(|r| r.uncertain) {
            settle.extend(matches(&rows, &seen[file].state));
        }
    }
    if settle.is_empty() {
        return 0;
    }
    match ledger.settle_delivered(&settle) {
        Ok(n) => {
            tracing::info!(
                settled = n,
                "uncertain receipts found delivered in transcripts"
            );
            n
        }
        Err(error) => {
            // The next pass looks again.
            tracing::warn!(%error, "could not settle delivered receipts");
            0
        }
    }
}

/// Uncertain command ids proven delivered by this file.
fn matches(rows: &[&ProofRow], entries: &[UserEntry]) -> Vec<String> {
    // Reserve evidence for known and in-flight sends first. Otherwise an old
    // lost "Continue" gets credit for a later acknowledged one after restart.
    let mut rows = rows.to_vec();
    rows.sort_by_key(|r| (r.uncertain, r.created_at, r.command_id.as_str()));
    let mut claimed = vec![false; entries.len()];
    let mut matched = vec![false; rows.len()];
    let mut out = Vec::new();
    let after = |row: &ProofRow, e: &UserEntry| e.at + CLOCK_SLACK_MS >= row.created_at;
    for (i, row) in rows.iter().enumerate() {
        let hit = entries
            .iter()
            .enumerate()
            .position(|(j, e)| !claimed[j] && after(row, e) && e.is(row));
        if let Some(j) = hit {
            claimed[j] = true;
            matched[i] = true;
            if row.uncertain {
                out.push(row.command_id.clone());
            }
        }
    }
    for (i, row) in rows.iter().enumerate() {
        if matched[i] || row.witness.is_some() {
            continue;
        }
        let hit = entries.iter().enumerate().position(|(j, e)| {
            !claimed[j]
                && !e.images.is_empty()
                && after(row, e)
                && e.at <= row.created_at + LEGACY_PHOTO_WINDOW_MS
        });
        let Some(j) = hit else { continue };
        let at = entries[j].at;
        let crowded = rows
            .iter()
            .any(|other| other.created_at > row.created_at && other.created_at <= at);
        if crowded {
            continue;
        }
        claimed[j] = true;
        if row.uncertain {
            out.push(row.command_id.clone());
        }
    }
    out
}

fn user_entry(line: &[u8]) -> Option<UserEntry> {
    let line = std::str::from_utf8(line).ok()?;
    // Cheap prefilter: most lines are assistant output and tool results.
    if !line.contains("\"user\"") {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    let message = v.get("message")?;
    if message.get("role").and_then(Value::as_str) != Some("user") {
        return None;
    }
    let at = crate::sessions::jsonl::entry_time_ms(&v)? as u64;
    let (texts, images): (Vec<&str>, Vec<Value>) = match message.get("content")? {
        Value::String(text) => (vec![text.as_str()], Vec::new()),
        Value::Array(parts) => {
            let texts = parts
                .iter()
                .filter(|p| p.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|p| p.get("text").and_then(Value::as_str))
                .collect();
            let images = parts
                .iter()
                .filter(|p| p.get("type").and_then(Value::as_str) == Some("image"))
                .cloned()
                .collect();
            (texts, images)
        }
        _ => return None,
    };
    // A prompt is one text part in practice; several are joined either way.
    let mut joined = vec![texts.concat()];
    if texts.len() > 1 {
        joined.push(texts.join("\n"));
    }
    Some(UserEntry {
        id: v
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && v["type"] == "message")
            .map(str::to_owned),
        at,
        texts: joined,
        images,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(text: &str, images: usize, at_ms: u64) -> String {
        let mut content = vec![json!({"type":"text","text":text})];
        for _ in 0..images {
            content.push(json!({"type":"image","mimeType":"image/webp","data":"blob:sha256:x"}));
        }
        json!({"type":"message","message":{"role":"user","content":content,"timestamp":at_ms}})
            .to_string()
    }

    /// The ledger stamps `created_at` itself; tests place transcript entries
    /// relative to it.
    fn created(ledger: &CommandLedger, id: &str) -> u64 {
        ledger.get(id).unwrap().unwrap().created_at
    }

    fn uncertain(ledger: &CommandLedger, id: &str) {
        ledger
            .update(
                id,
                ReceiptState::Uncertain,
                Some("interrupted_dispatch"),
                None,
            )
            .unwrap();
    }

    #[test]
    fn one_entry_is_not_proof_of_a_lost_send_and_a_later_acknowledged_one() {
        let t = 1_800_000_000_000;
        for photos in [0, 1] {
            // The first phone wrote to the original. The second sent from
            // its copy. Both commands need evidence in the same file.
            let command = |path: &str, at, uncertain| ProofRow {
                command_id: path.into(),
                session_path: path.into(),
                file: "copy".into(),
                created_at: at,
                ended_at: None,
                uncertain,
                fingerprint: CommandLedger::fingerprint(
                    path,
                    "Continue",
                    &vec![json!({"data":"original"}); photos],
                ),
                witness: Some(CommandLedger::transcript_witness(path, "Continue", photos)),
            };
            let lost = command("original", t, true);
            let entry = |at| user_entry(line("Continue", photos, at).as_bytes()).unwrap();
            for at in [t, t + 100] {
                let delivered = command("copy", at, false);
                let rows = [&lost, &delivered];
                assert!(
                    matches(&rows, &[entry(at)]).is_empty(),
                    "the second phone owns that row"
                );
                assert_eq!(matches(&rows, &[entry(at), entry(at + 1)]), ["original"]);
            }
        }
    }

    #[test]
    fn a_known_unsent_attempt_never_takes_the_row_of_its_retry() {
        let dir =
            std::env::temp_dir().join(format!("omp-pulse-proof-unsent-{}", std::process::id()));
        let ledger = CommandLedger::open(&dir).unwrap();
        let file = "copy";
        for id in ["unsent", "withdrawn", "retry"] {
            ledger
                .submit(id, file, &CommandLedger::fingerprint(file, "Continue", &[]))
                .unwrap();
        }
        ledger
            .update("unsent", ReceiptState::Failed, Some("child_unsent"), None)
            .unwrap();
        ledger
            .update(
                "withdrawn",
                ReceiptState::Completed,
                Some(crate::authority::command_ledger::QUEUE_WITHDRAWN),
                None,
            )
            .unwrap();
        uncertain(&ledger, "retry");
        let rows = ledger.proof_rows();
        let mut rows: Vec<_> = rows.iter().collect();
        rows.sort_by_key(|r| r.uncertain);
        let entry = user_entry(line("Continue", 0, created(&ledger, "retry")).as_bytes()).unwrap();
        let found = matches(&rows, &[entry]);
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(found, ["retry"]);
    }

    #[test]
    fn delivered_prompts_settle_and_undelivered_ones_stay_uncertain() {
        let dir = std::env::temp_dir().join(format!("omp-pulse-proof-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let session = dir.join("s.jsonl");
        let s = session.to_str().unwrap();
        let ledger = CommandLedger::open(&dir.join("state")).unwrap();
        let photo = [json!({"mimeType":"image/jpeg","data":"original-bytes"})];
        // text: proven by fingerprint. witnessed: a photo with a witness.
        // legacy: a photo without one. twice: the same text sent twice, one
        // entry only. lost: never reached the transcript.
        ledger
            .submit("text", s, &CommandLedger::fingerprint(s, "hello", &[]))
            .unwrap();
        ledger
            .submit_witnessed(
                "witnessed",
                s,
                &CommandLedger::fingerprint(s, "look", &photo),
                Some(&CommandLedger::transcript_witness(s, "look", 1)),
            )
            .unwrap();
        ledger
            .submit(
                "twice-a",
                s,
                &CommandLedger::fingerprint(s, "Continue", &[]),
            )
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        ledger
            .submit(
                "twice-b",
                s,
                &CommandLedger::fingerprint(s, "Continue", &[]),
            )
            .unwrap();
        ledger
            .submit("lost", s, &CommandLedger::fingerprint(s, "gone", &[]))
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        // Created last: no other command was made between it and its entry.
        ledger
            .submit("legacy", s, &CommandLedger::fingerprint(s, "old", &photo))
            .unwrap();
        for id in ["text", "witnessed", "legacy", "twice-a", "twice-b", "lost"] {
            uncertain(&ledger, id);
        }
        let t = created(&ledger, "legacy");
        let lines = [
            // Older than every command by far: proves nothing.
            line("gone", 0, t - 3_600_000),
            line("hello", 0, t + 100),
            line("look", 1, t + 200),
            line("old", 1, t + 300),
            line("Continue", 0, t + 400),
        ];
        std::fs::write(&session, lines.join("\n") + "\n").unwrap();

        let mut seen = HashMap::new();
        assert_eq!(reconcile(&ledger, &mut seen), 4);
        let state = |id: &str| ledger.get(id).unwrap().unwrap().state;
        for id in ["text", "witnessed", "legacy", "twice-a"] {
            assert!(matches!(state(id), ReceiptState::Forwarded), "{id}");
        }
        assert!(
            matches!(state("twice-b"), ReceiptState::Uncertain),
            "one entry, one command"
        );
        assert!(matches!(state("lost"), ReceiptState::Uncertain));
        assert_eq!(reconcile(&ledger, &mut seen), 0);
        let mut grown = std::fs::read_to_string(&session).unwrap();
        grown.push_str(&(line("Continue", 0, t + 500) + "\n"));
        std::fs::write(&session, grown).unwrap();
        assert_eq!(reconcile(&ledger, &mut seen), 1);
        assert!(matches!(state("twice-b"), ReceiptState::Forwarded));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// omp put the message in a copy of the chat it was sent for, and the phone
    /// only ever asks about the chat it knows.
    #[test]
    fn a_message_is_proven_by_the_file_it_was_written_to() {
        let dir = std::env::temp_dir().join(format!("omp-pulse-proof-copy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = |name: &str| dir.join(name).to_str().unwrap().to_owned();
        let (original, copy, moved) = (path("a.jsonl"), path("b.jsonl"), path("moved.jsonl"));
        let submit = |ledger: &CommandLedger, id: &str, session: &str| {
            let fingerprint = CommandLedger::fingerprint(session, "Continue", &[]);
            ledger.submit(id, session, &fingerprint).unwrap();
        };
        let ledger = CommandLedger::open(&dir.join("state")).unwrap();
        submit(&ledger, "from-the-original", &original);
        ledger.written_in("from-the-original", &copy).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        submit(&ledger, "from-the-copy", &copy);
        // The daemon restarts before omp has answered either.
        drop(ledger);
        let ledger = CommandLedger::open(&dir.join("state")).unwrap();
        std::fs::write(&original, line("hello", 0, 1) + "\n").unwrap();
        let t = created(&ledger, "from-the-copy");
        std::fs::write(&copy, line("Continue", 0, t + 100) + "\n").unwrap();
        let state = |id: &str| ledger.get(id).unwrap().unwrap().state;
        let mut seen = HashMap::new();
        assert_eq!(reconcile(&ledger, &mut seen), 1);
        assert!(matches!(
            state("from-the-original"),
            ReceiptState::Forwarded
        ));
        assert!(
            matches!(state("from-the-copy"), ReceiptState::Uncertain),
            "one entry, one command"
        );
        assert_eq!(ledger.for_session(&original).len(), 1, "the phone finds it");

        // The chat moves to another folder, with what it holds.
        ledger.follow(&copy, &moved).unwrap();
        let grown = std::fs::read_to_string(&copy).unwrap() + &line("Continue", 0, t + 200) + "\n";
        std::fs::remove_file(&copy).unwrap();
        std::fs::write(&moved, grown).unwrap();
        assert_eq!(reconcile(&ledger, &mut seen), 1);
        assert!(matches!(state("from-the-copy"), ReceiptState::Forwarded));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_legacy_photo_never_borrows_a_later_commands_entry() {
        let dir =
            std::env::temp_dir().join(format!("omp-pulse-proof-crowd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let session = dir.join("s.jsonl");
        let s = session.to_str().unwrap();
        let ledger = CommandLedger::open(&dir.join("state")).unwrap();
        let photo = [json!({"mimeType":"image/jpeg","data":"a"})];
        ledger
            .submit("first", s, &CommandLedger::fingerprint(s, "one", &photo))
            .unwrap();
        uncertain(&ledger, "first");
        std::thread::sleep(std::time::Duration::from_millis(5));
        ledger
            .submit("second", s, &CommandLedger::fingerprint(s, "two", &photo))
            .unwrap();
        // Only the second photo reached the transcript, after both were made.
        let t = created(&ledger, "second");
        std::fs::write(&session, line("two", 1, t + 100) + "\n").unwrap();
        assert_eq!(reconcile(&ledger, &mut HashMap::new()), 0);
        assert!(matches!(
            ledger.get("first").unwrap().unwrap().state,
            ReceiptState::Uncertain
        ));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Wait in real time for the reconciler's blocking pass to land, while
    /// letting the (paused-clock) runtime poll the reconciler task.
    async fn eventually(what: &str, done: impl Fn() -> bool) {
        for _ in 0..1_000 {
            if done() {
                return;
            }
            tokio::task::yield_now().await;
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        panic!("never happened: {what}");
    }

    /// The reconciler used to pass every minute forever. Now it sleeps while
    /// nothing is uncertain, runs as soon as a receipt goes uncertain, and
    /// keeps rechecking while one is left, so a prompt that reaches the
    /// transcript later still settles.
    #[tokio::test(start_paused = true)]
    async fn reconciler_wakes_on_uncertainty_and_rechecks_while_some_remains() {
        let dir = std::env::temp_dir().join(format!("omp-pulse-proof-run-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let session = dir.join("s.jsonl");
        let s = session.to_str().unwrap();
        let ledger = Arc::new(CommandLedger::open(&dir.join("state")).unwrap());
        ledger
            .submit("sent", s, &CommandLedger::fingerprint(s, "hello", &[]))
            .unwrap();
        ledger
            .submit("late", s, &CommandLedger::fingerprint(s, "later", &[]))
            .unwrap();
        let t = created(&ledger, "late");
        std::fs::write(&session, line("hello", 0, t + 100) + "\n").unwrap();
        let state = |id: &str| ledger.get(id).unwrap().unwrap().state;
        let task = crate::task::spawn(run(Arc::clone(&ledger)));
        // Startup pass, then parked: nothing is uncertain.
        tokio::time::sleep(Duration::from_secs(3600)).await;

        // Going uncertain wakes it; the prompt is already in the transcript.
        uncertain(&ledger, "sent");
        eventually("the woken pass settles `sent`", || {
            matches!(state("sent"), ReceiptState::Forwarded)
        })
        .await;

        // Not in the transcript yet: it stays uncertain, and is found by a
        // recheck once its prompt lands, with no further wake.
        uncertain(&ledger, "late");
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(matches!(state("late"), ReceiptState::Uncertain));
        let mut grown = std::fs::read_to_string(&session).unwrap();
        grown.push_str(&(line("later", 0, t + 200) + "\n"));
        std::fs::write(&session, grown).unwrap();
        tokio::time::sleep(RESCAN + Duration::from_secs(1)).await;
        eventually("a recheck settles `late`", || {
            matches!(state("late"), ReceiptState::Forwarded)
        })
        .await;
        task.abort();
        let _ = std::fs::remove_dir_all(dir);
    }
}
