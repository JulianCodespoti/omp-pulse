//! Opt-in recording of how Pulse behaves, for finding and fixing problems later.
//!
//! WHY: every bug report used to start from a description ("it jumped", "the
//! chat didn't show up"), and by the time anyone looked, the phone and the
//! daemon had forgotten what they did. On 2026-12-22 a chat that never appeared
//! could not be replayed at all: the log could only say when it was opened.
//!
//! Off until someone turns it on in Settings → Diagnostics. While on, the
//! daemon and every phone connected to it append one JSON object per line to
//! `<state dir>/telemetry/`. Nothing is sent anywhere else. Rows name chats,
//! messages and tools by id or name and never carry message text, tool output,
//! tokens or push endpoints; `docs/internals/telemetry.md` lists them.
//!
//! INVARIANT: recording never slows or fails the work it describes. Callers
//! hand rows to a bounded queue without waiting; a full queue drops the row and
//! counts it, and a disk that refuses writes loses rows, not requests.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, TrySendError, sync_channel};
use std::sync::{LazyLock, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde_json::{Map, Value, json};

/// A segment is closed at this size, so the oldest can be deleted whole.
const SEGMENT_BYTES: u64 = 8 * 1024 * 1024;
/// Everything recorded, on one computer. The oldest segment goes first.
pub const TOTAL_BYTES: u64 = 200 * 1024 * 1024;
/// A recording older than this describes a version nobody runs any more.
const KEEP: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// Rows waiting for the writer. A burst past this is dropped and counted.
const QUEUE_ROWS: usize = 4096;
const FLUSH_EVERY: Duration = Duration::from_secs(2);
/// Longest string a row keeps. Error text can quote what it failed on.
const MAX_TEXT: usize = 300;

static ENABLED: AtomicBool = AtomicBool::new(false);
static DROPPED: AtomicU64 = AtomicU64::new(0);
static RECORDER: OnceLock<Recorder> = OnceLock::new();

struct Recorder {
    state_dir: PathBuf,
    tx: SyncSender<Job>,
}

enum Job {
    Row(String),
    /// Everything queued before this is on disk when it is answered.
    Flush(SyncSender<()>),
    Delete(SyncSender<io::Result<()>>),
}

/// Whether anything is being recorded. One relaxed load: hot paths ask first.
pub fn on() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// Read the saved choice and start the writer. Called once, at startup.
pub fn init(state_dir: &Path) {
    let (tx, rx) = sync_channel(QUEUE_ROWS);
    let recorder = Recorder {
        state_dir: state_dir.to_path_buf(),
        tx,
    };
    if RECORDER.set(recorder).is_err() {
        return;
    }
    let store = Store::new(state_dir.join("telemetry"), SEGMENT_BYTES, TOTAL_BYTES);
    let started = std::thread::Builder::new()
        .name("telemetry".into())
        .spawn(move || write_rows(store, &rx));
    match started {
        Ok(_) => ENABLED.store(read_choice(state_dir), Ordering::Relaxed),
        Err(error) => tracing::warn!(%error, "telemetry writer could not start"),
    }
}

/// Turn recording on or off, and remember it.
///
/// # Errors
///
/// A sentence saying why the choice could not be saved; it is then unchanged.
pub fn set_enabled(enabled: bool) -> Result<(), String> {
    let Some(recorder) = RECORDER.get() else {
        return Err("recording is not available".to_string());
    };
    save_choice(&recorder.state_dir, enabled)?;
    if enabled {
        ENABLED.store(true, Ordering::Relaxed);
        record("record.on", || json!({}));
    } else {
        record("record.off", || json!({}));
        ENABLED.store(false, Ordering::Relaxed);
    }
    Ok(())
}

/// Append one daemon row. `fields` runs only while recording is on.
pub fn record(kind: &str, fields: impl FnOnce() -> Value) {
    if on() {
        push_row(now_ms(), "daemon", kind, fields());
    }
}

/// Append one row under any source and time (a phone's rows carry their own).
pub fn push_row(at: u64, source: &str, kind: &str, fields: Value) {
    // A batch can have waited for a blocking worker across an opt-out.
    if !on() {
        return;
    }
    let Some(recorder) = RECORDER.get() else {
        return;
    };
    let line = event_row(at, source, kind, fields).to_string();
    if let Err(TrySendError::Full(_)) = recorder.tx.try_send(Job::Row(line)) {
        DROPPED.fetch_add(1, Ordering::Relaxed);
    }
}

fn event_row(at: u64, source: &str, kind: &str, fields: Value) -> Value {
    let mut row = Map::new();
    // The receiving binary, even for an upload queued before a daemon swap.
    row.insert("daemonId".into(), crate::server::assets::DAEMON_ID.into());
    row.insert("t".into(), at.into());
    row.insert("src".into(), source.into());
    row.insert("k".into(), kind.into());
    if let Value::Object(fields) = fields {
        for (key, value) in fields {
            if !value.is_null() {
                row.entry(key).or_insert(value);
            }
        }
    }
    if source == "phone" {
        sanitise_client_fields(kind, &mut row);
    }
    Value::Object(row)
}

// Older WebViews sent the page fragment (including an encoded session path)
// as a script location. Never trust an upload to have run the local filter.
fn sanitise_client_fields(kind: &str, row: &mut Map<String, Value>) {
    static SCRIPT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,95}(?:\.min)?\.[cm]?js(?::[0-9]{1,10}){0,2}$")
            .expect("literal script location pattern")
    });
    static NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[a-zA-Z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)*$")
            .expect("literal script name pattern")
    });
    static BUILD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_-]{1,64}$").expect("literal build id pattern"));
    static PATH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)%(?:25)*(?:2f|5c)|[?#]s=|://|(?:^|[\s("':=])[\\/]"#)
            .expect("literal path pattern")
    });
    row.retain(|key, value| match key.as_str() {
        "release" | "apkId" => value.as_str().is_some_and(|s| BUILD.is_match(s)),
        "surface" => matches!(
            value.as_str(),
            Some("android-app" | "desktop-web" | "mobile-web")
        ),
        "automated" => value.is_boolean(),
        "chat" => value
            .as_str()
            .is_some_and(|s| !s.contains(['/', '\\', '%', '?', '#'])),
        "text" | "error" => value.as_str().is_some_and(|s| !PATH.is_match(s)),
        "at" if kind == "error" => value.as_str().is_some_and(|s| SCRIPT.is_match(s)),
        "stack" if kind == "error" => {
            let Some(stack) = value.as_array_mut() else {
                return false;
            };
            stack.truncate(6);
            stack.retain(|frame| frame.as_str().is_some_and(|s| SCRIPT.is_match(s)));
            !stack.is_empty()
        }
        _ => true,
    });
    if kind != "freeze" {
        return;
    }
    let Some(Value::Array(scripts)) = row.get_mut("by") else {
        row.remove("by");
        return;
    };
    scripts.truncate(3);
    scripts.retain_mut(|script| {
        let Some(fields) = script.as_object_mut() else {
            return false;
        };
        fields.retain(|key, value| match key.as_str() {
            "ms" | "layoutMs" => value.is_number(),
            "at" => value.as_str().is_some_and(|s| SCRIPT.is_match(s)),
            "fn" | "what" => value.as_str().is_some_and(|s| {
                s.len() <= 100 && NAME.is_match(s) && !s.to_ascii_lowercase().contains(".jsonl")
            }),
            _ => false,
        });
        !fields.is_empty()
    });
}

/// Put everything queued on disk, waiting at most two seconds. Used at shutdown.
pub fn flush() {
    if let Some(recorder) = RECORDER.get() {
        let (done, wait) = sync_channel(1);
        if recorder.tx.try_send(Job::Flush(done)).is_ok() {
            let _ = wait.recv_timeout(Duration::from_secs(2));
        }
    }
}

/// Delete every recorded row. Recording itself stays as it was.
///
/// # Errors
///
/// A sentence naming what could not be deleted.
pub fn delete_all() -> Result<(), String> {
    let Some(recorder) = RECORDER.get() else {
        return Ok(());
    };
    let (done, wait) = sync_channel(1);
    recorder
        .tx
        .send(Job::Delete(done))
        .map_err(|_| "the recorder has stopped".to_string())?;
    wait.recv_timeout(Duration::from_secs(10))
        .map_err(|_| "deleting the recording took too long".to_string())?
        .map_err(|error| format!("could not delete the recording: {error}"))
}

/// `{enabled, bytes, limitBytes, since}` for the settings page.
pub fn status() -> Value {
    let segments = RECORDER
        .get()
        .map(|recorder| segments(&recorder.state_dir.join("telemetry")))
        .unwrap_or_default();
    json!({
        "enabled": on(),
        "bytes": segments.iter().map(|segment| segment.bytes).sum::<u64>(),
        "limitBytes": TOTAL_BYTES,
        "since": segments.first().map(|segment| segment.started),
    })
}

/// Milliseconds since the epoch.
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

/// A conversation as rows name it: the id its file is named after. The rest of
/// the path is the project's folder, which a timing does not need.
pub fn chat_id(session: &str) -> &str {
    let name = session.rsplit(['/', '\\']).next().unwrap_or(session);
    let name = name.strip_suffix(".jsonl").unwrap_or(name);
    match name.rsplit_once('_') {
        Some((_, id)) if !id.is_empty() => id,
        _ => name,
    }
}

/// `text` cut to what a row keeps, on a character boundary.
pub fn short(text: &str) -> &str {
    match text.char_indices().nth(MAX_TEXT) {
        Some((end, _)) => &text[..end],
        None => text,
    }
}

// --- What the agent did ------------------------------------------------------

/// Fields of an omp event that say what happened without saying what was said.
const EVENT_FIELDS: &[&str] = &[
    "toolName",
    "toolCallId",
    "isError",
    "isTerminal",
    "reason",
    "attempt",
    "maxAttempts",
    "delayMs",
    "success",
    "willRetry",
    "bridgeLost",
    "errorMessage",
];
const MESSAGE_FIELDS: &[&str] = &[
    "role",
    "model",
    "provider",
    "stopReason",
    "duration",
    "ttft",
    "errorMessage",
];
const USAGE_FIELDS: &[&str] = &["input", "output", "cacheRead", "cacheWrite", "totalTokens"];

/// One omp event as a row. Token updates are left out: the phone reports how a
/// reply arrived, and hundreds of rows a second would describe nothing more.
pub fn omp_event(session: &str, writer: &str, viewers: usize, event: &Value) {
    if !on() {
        return;
    }
    let Some(kind) = event.get("type").and_then(Value::as_str) else {
        return;
    };
    if matches!(
        kind,
        "message_update" | "tool_execution_update" | "live_agents"
    ) {
        return;
    }
    let mut row = Map::new();
    row.insert("chat".into(), chat_id(session).into());
    row.insert("event".into(), kind.into());
    row.insert("writer".into(), writer.into());
    row.insert("viewers".into(), viewers.into());
    copy_fields(&mut row, event, EVENT_FIELDS);
    if let Some(message) = event.get("message") {
        copy_fields(&mut row, message, MESSAGE_FIELDS);
        if let Some(usage) = message.get("usage") {
            copy_fields(&mut row, usage, USAGE_FIELDS);
        }
    }
    push_row(now_ms(), "daemon", "omp", Value::Object(row));
}

fn copy_fields(row: &mut Map<String, Value>, from: &Value, keys: &[&str]) {
    for key in keys {
        let kept = match from.get(key) {
            Some(Value::String(text)) => Value::from(short(text)),
            Some(value @ (Value::Bool(_) | Value::Number(_))) => value.clone(),
            _ => continue,
        };
        row.insert((*key).into(), kept);
    }
}

// --- The daemon's own log ----------------------------------------------------

struct LogRows;

/// Copies the daemon's log lines into the recording, debug lines included, so
/// a problem on the phone can be read against what the daemon said about it.
/// The log's own rule (no tokens, endpoints or session content) covers these.
pub fn log_layer<S>() -> impl tracing_subscriber::Layer<S>
where
    S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
{
    use tracing::subscriber::Interest;
    use tracing_subscriber::{Layer as _, filter};
    // This program's own lines. Dependencies stay out (hyper alone logs every
    // connection), and while recording is off no line is even gathered.
    let ours = |meta: &tracing::Metadata<'_>| {
        *meta.level() <= tracing::Level::DEBUG && meta.target().starts_with("omp_pulse")
    };
    let wanted = filter::dynamic_filter_fn(move |meta, _| on() && ours(meta))
        .with_max_level_hint(filter::LevelFilter::DEBUG)
        .with_callsite_filter(move |meta| {
            if ours(meta) {
                Interest::sometimes()
            } else {
                Interest::never()
            }
        });
    LogRows.with_filter(wanted)
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for LogRows {
    fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
        let mut fields = LogFields(Map::new());
        event.record(&mut fields);
        let mut row = fields.0;
        let meta = event.metadata();
        row.insert(
            "level".into(),
            meta.level().as_str().to_ascii_lowercase().into(),
        );
        row.insert("at".into(), meta.target().into());
        push_row(now_ms(), "daemon", "log", Value::Object(name_chats(row)));
    }
}

/// `text` with each chat file it names cut down to the chat's id, and each
/// folder of chats down to where such folders are: their names say whose work
/// it is and nothing about what went wrong.
pub fn without_folders(text: &str) -> String {
    const FOLDERS: [&str; 2] = ["/sessions/-", "\\sessions\\-"];
    if !text.contains(".jsonl") && !FOLDERS.iter().any(|folder| text.contains(folder)) {
        return text.to_string();
    }
    let words: Vec<&str> = text
        .split(' ')
        .map(|word| {
            if word.contains(".jsonl") {
                chat_id(word.trim_end_matches(|c: char| !c.is_alphanumeric()))
            } else if let Some(at) = FOLDERS.iter().find_map(|folder| word.find(folder)) {
                &word[..at + "/sessions".len()]
            } else {
                word
            }
        })
        .collect();
    words.join(" ")
}

/// A log line names a chat by its file and a process by its folder. Rows name
/// chats by id, which is also what sets this line beside the phone's.
fn name_chats(mut row: Map<String, Value>) -> Map<String, Value> {
    row.remove("cwd");
    if let Some(Value::String(session)) = row.remove("session")
        && !session.is_empty()
    {
        row.insert("chat".into(), chat_id(&session).into());
    }
    for value in row.values_mut() {
        if let Value::String(text) = value {
            *text = without_folders(text);
        }
    }
    row
}

struct LogFields(Map<String, Value>);

impl tracing::field::Visit for LogFields {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        self.0
            .insert(field.name().into(), short(&format!("{value:?}")).into());
    }
    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        self.0.insert(field.name().into(), short(value).into());
    }
    fn record_u64(&mut self, field: &tracing::field::Field, value: u64) {
        self.0.insert(field.name().into(), value.into());
    }
    fn record_i64(&mut self, field: &tracing::field::Field, value: i64) {
        self.0.insert(field.name().into(), value.into());
    }
    fn record_bool(&mut self, field: &tracing::field::Field, value: bool) {
        self.0.insert(field.name().into(), value.into());
    }
}

// --- The files ---------------------------------------------------------------

struct Segment {
    path: PathBuf,
    started: u64,
    bytes: u64,
}

/// Recorded segments, oldest first.
fn segments(dir: &Path) -> Vec<Segment> {
    let mut found: Vec<Segment> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let started = name
                .to_str()?
                .strip_prefix("events-")?
                .strip_suffix(".jsonl")?
                .parse()
                .ok()?;
            Some(Segment {
                path: entry.path(),
                started,
                bytes: entry.metadata().ok()?.len(),
            })
        })
        .collect();
    found.sort_by_key(|segment| segment.started);
    found
}

struct Store {
    dir: PathBuf,
    segment_bytes: u64,
    total_bytes: u64,
    open: Option<(BufWriter<File>, u64)>,
}

impl Store {
    fn new(dir: PathBuf, segment_bytes: u64, total_bytes: u64) -> Self {
        Self {
            dir,
            segment_bytes,
            total_bytes,
            open: None,
        }
    }

    fn append(&mut self, line: &str) -> io::Result<()> {
        let added = line.len() as u64 + 1;
        if self
            .open
            .as_ref()
            .is_none_or(|(_, bytes)| bytes + added > self.segment_bytes)
        {
            self.roll()?;
        }
        if let Some((file, bytes)) = &mut self.open {
            file.write_all(line.as_bytes())?;
            file.write_all(b"\n")?;
            *bytes += added;
        }
        Ok(())
    }

    /// Close the open segment, make room, and start the next one.
    fn roll(&mut self) -> io::Result<()> {
        if let Some((mut file, _)) = self.open.take() {
            file.flush()?;
        }
        create_private_dir(&self.dir)?;
        self.prune();
        // Names order the segments. Two can start within one millisecond, and a
        // clock can be set back; either way the newest must sort last.
        let newest = segments(&self.dir)
            .last()
            .map_or(0, |segment| segment.started);
        let started = now_ms().max(newest + 1);
        let path = self.dir.join(format!("events-{started}.jsonl"));
        self.open = Some((BufWriter::new(create_private_file(&path)?), 0));
        Ok(())
    }

    fn prune(&self) {
        let mut kept = segments(&self.dir);
        let oldest = now_ms().saturating_sub(KEEP.as_millis() as u64);
        let mut total: u64 = kept.iter().map(|segment| segment.bytes).sum();
        // The segment about to open may grow to its full size.
        let room = self.total_bytes.saturating_sub(self.segment_bytes);
        while let Some(first) = kept.first() {
            if total <= room && first.started >= oldest {
                break;
            }
            let first = kept.remove(0);
            total = total.saturating_sub(first.bytes);
            let _ = fs::remove_file(&first.path);
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match &mut self.open {
            Some((file, _)) => file.flush(),
            None => Ok(()),
        }
    }

    fn delete_all(&mut self) -> io::Result<()> {
        self.open = None;
        for segment in segments(&self.dir) {
            fs::remove_file(&segment.path)?;
        }
        Ok(())
    }
}

fn write_rows(mut store: Store, rx: &Receiver<Job>) {
    let mut flushed = Instant::now();
    let mut dirty = false;
    loop {
        // Nothing waiting to be flushed: sleep until there is work.
        let job = if dirty {
            match rx.recv_timeout(FLUSH_EVERY.saturating_sub(flushed.elapsed())) {
                Ok(job) => Some(job),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        } else {
            flushed = Instant::now();
            match rx.recv() {
                Ok(job) => Some(job),
                Err(_) => return,
            }
        };
        match job {
            Some(Job::Row(line)) => {
                let dropped = DROPPED.swap(0, Ordering::Relaxed);
                if dropped > 0 {
                    let lost =
                        event_row(now_ms(), "daemon", "record.dropped", json!({"n": dropped}));
                    let _ = store.append(&lost.to_string());
                }
                // A full disk loses the row. The next append starts a new
                // segment, so recording resumes once there is room.
                if store.append(&line).is_err() {
                    store.open = None;
                }
                dirty = true;
            }
            Some(Job::Flush(done)) => {
                let _ = store.flush();
                dirty = false;
                let _ = done.send(());
            }
            Some(Job::Delete(done)) => {
                dirty = false;
                let _ = done.send(store.delete_all());
            }
            None => {}
        }
        if dirty && flushed.elapsed() >= FLUSH_EVERY {
            if store.flush().is_err() {
                store.open = None;
            }
            flushed = Instant::now();
            dirty = false;
        }
    }
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

fn create_private_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn choice_path(state_dir: &Path) -> PathBuf {
    state_dir.join("telemetry.json")
}

/// Off unless the file says otherwise: missing, unreadable and damaged all mean
/// nobody agreed to a recording.
fn read_choice(state_dir: &Path) -> bool {
    fs::read(choice_path(state_dir))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|choice| choice.get("enabled").and_then(Value::as_bool))
        .unwrap_or(false)
}

fn save_choice(state_dir: &Path, enabled: bool) -> Result<(), String> {
    let path = choice_path(state_dir);
    let bytes = json!({ "enabled": enabled }).to_string();
    crate::omp::desktop::write_private_atomic(&path, bytes.as_bytes())
        .map_err(|error| format!("could not save {}: {error}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(dir: &Path) -> Vec<Value> {
        segments(dir)
            .iter()
            .flat_map(|segment| {
                fs::read_to_string(&segment.path)
                    .unwrap()
                    .lines()
                    .map(|line| serde_json::from_str(line).unwrap())
                    .collect::<Vec<Value>>()
            })
            .collect()
    }

    #[test]
    fn the_oldest_segments_make_room_and_the_total_stays_under_its_limit() {
        let dir = crate::paths::testenv::scratch("telemetry-limit");
        let mut store = Store::new(dir, 1_000, 5_000);
        for n in 0..400 {
            store
                .append(&json!({"n": n, "pad": "x".repeat(60)}).to_string())
                .unwrap();
        }
        store.flush().unwrap();
        let kept = segments(&store.dir);
        let total: u64 = kept.iter().map(|segment| segment.bytes).sum();
        assert!(total <= 5_000, "{total}");
        assert!(kept.iter().all(|segment| segment.bytes <= 1_000));
        let rows = rows(&store.dir);
        // The newest rows survive, unbroken and in order.
        assert_eq!(rows.last().unwrap()["n"], 399);
        let first = rows[0]["n"].as_u64().unwrap();
        assert!(first > 0);
        assert_eq!(rows.len() as u64, 400 - first);
    }

    #[test]
    fn deleting_removes_every_row_and_recording_continues_after_it() {
        let dir = crate::paths::testenv::scratch("telemetry-delete");
        let mut store = Store::new(dir, 200, 100_000);
        for n in 0..20 {
            store.append(&json!({"n": n}).to_string()).unwrap();
        }
        store.delete_all().unwrap();
        assert!(segments(&store.dir).is_empty());
        store.append(&json!({"n": "after"}).to_string()).unwrap();
        store.flush().unwrap();
        assert_eq!(rows(&store.dir), vec![json!({"n": "after"})]);
    }

    #[test]
    fn nobody_is_recorded_until_a_saved_choice_says_so() {
        let dir = crate::paths::testenv::scratch("telemetry-choice");
        assert!(!read_choice(&dir));
        fs::write(choice_path(&dir), b"{ damaged").unwrap();
        assert!(!read_choice(&dir));
        save_choice(&dir, true).unwrap();
        assert!(read_choice(&dir));
        save_choice(&dir, false).unwrap();
        assert!(!read_choice(&dir));
    }

    #[test]
    fn the_receiving_daemon_stamps_every_row() {
        for source in ["daemon", "phone"] {
            let row = event_row(1, source, "sample", json!({"daemonId": "stale"}));
            assert_eq!(row["daemonId"], crate::server::assets::DAEMON_ID);
        }
    }

    #[test]
    fn old_or_malformed_freeze_uploads_cannot_supply_paths_as_script_locations() {
        for bad in [
            json!("#s=%2Fhome%2FSecret%2Fsessions%2F-x%2Fchat.jsonl:42"),
            json!("bundle.js?session=/home/Secret/chat.jsonl"),
            json!("/home/Secret/index.js:1"),
            json!("Secret%252Ffile.js:42"),
            json!("Secret.jsonl:1"),
            json!({"at": "Secret"}),
            json!(["Secret"]),
        ] {
            let fields = json!({"apkId": "app-123", "by": [
                {"ms": 104, "at": bad, "fn": "/Secret", "what": "%2FSecret", "url": "Secret"},
                {"at": "chunk-7_A.js:42", "fn": "run", "what": "Window.setTimeout"},
                bad,
            ]});
            let row = event_row(1, "phone", "freeze", fields);
            assert_eq!(row["apkId"], "app-123");
            assert_eq!(
                row["by"],
                json!([
                    {"ms": 104},
                    {"at": "chunk-7_A.js:42", "fn": "run", "what": "Window.setTimeout"},
                ])
            );
            let row = event_row(1, "phone", "freeze", json!({"by": bad, "apkId": "/Secret"}));
            assert!(!row.to_string().contains("Secret"));
        }
    }

    #[test]
    fn old_error_rows_cannot_store_page_urls_or_paths_in_build_fields() {
        let fields = json!({
            "at": "chunk.js?chat=/Secret/file.jsonl",
            "text": "failed #s=%252FSecret%252Fmessage",
            "stack": ["at https://host/Secret/index.js:1:2", "bundle.min.js:1:2"],
            "release": "/Secret", "surface": "Secret", "automated": ["Secret"],
        });
        let row = event_row(1, "phone", "error", fields);
        assert!(!row.to_string().contains("Secret"));
        assert_eq!(row["stack"], json!(["bundle.min.js:1:2"]));
        let fields = json!({
            "at": "chunk.mjs:1:2", "release": "web-123", "surface": "mobile-web", "automated": false,
        });
        let row = event_row(1, "phone", "error", fields);
        assert_eq!(row["at"], "chunk.mjs:1:2");
        assert_eq!(row["release"], "web-123");
        assert_eq!(row["surface"], "mobile-web");
        assert_eq!(row["automated"], false);
    }

    #[test]
    fn a_log_line_names_its_chat_and_no_folder() {
        let session = "/home/me/sessions/-Secret-Client/2026-12-21T08-38-23-037Z_01a2.jsonl";
        let line = json!({
            "message": format!("reaping child (unwatched reap): {session}"),
            "session": session, "cwd": "/home/me/Secret-Client", "pid": 7,
            "path": "/home/me/sessions/-Secret-Client",
        });
        let Value::Object(line) = line else {
            unreachable!()
        };
        assert_eq!(
            Value::Object(name_chats(line)),
            json!({
                "message": "reaping child (unwatched reap): 01a2", "chat": "01a2", "pid": 7,
                "path": "/home/me/sessions",
            })
        );
    }

    #[test]
    fn a_chat_is_named_by_its_id_not_its_folder() {
        let id = "01a297c0-783d-74ac-896d-5c86d8376cfd";
        let unix =
            format!("/home/someone/sessions/-Secret-Client/2026-12-21T08-38-23-037Z_{id}.jsonl");
        assert_eq!(chat_id(&unix), id);
        assert_eq!(chat_id(&unix.replace('/', "\\")), id);
        assert_eq!(chat_id("__sessions__"), "__sessions__");
        assert_eq!(
            without_folders(&format!("Cannot resume session \"{unix}\": bad header.")),
            format!("Cannot resume session {id} bad header.")
        );
    }

    #[test]
    fn an_omp_event_row_never_carries_what_was_said() {
        let event = json!({
            "type": "message_end",
            "message": {
                "role": "assistant", "model": "m", "stopReason": "stop",
                "content": [{"type": "text", "text": "SECRET reply"}],
                "usage": {"input": 5, "output": 7, "cost": {"total": 1}},
            },
            "args": {"command": "SECRET command"},
            "result": "SECRET output",
        });
        let mut row = Map::new();
        copy_fields(&mut row, &event, EVENT_FIELDS);
        copy_fields(&mut row, &event["message"], MESSAGE_FIELDS);
        copy_fields(&mut row, &event["message"]["usage"], USAGE_FIELDS);
        let text = Value::Object(row).to_string();
        assert!(!text.contains("SECRET"), "{text}");
        assert!(text.contains("\"output\":7") && text.contains("\"stopReason\":\"stop\""));
    }
}
