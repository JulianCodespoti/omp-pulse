//! A linked desktop omp's subagents, as a phone lists, reads and talks to them.
//!
//! The owner's extension reads omp's agent registry and sends the roster over
//! the link: in its hello, and again after every change (`live_agents`). Its
//! running count also feeds the parent conversation's authority record.
//! Each row names the agent's transcript file. That path is kept here and never
//! forwarded: a phone asks for a transcript by agent id, and the daemon reads
//! the file the owner named, only inside the parent conversation's own
//! directory. This replaced reading transcripts through the omp's Collab host,
//! which needed a live Collab room for every desktop conversation.

use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{Value, json};

/// The largest integer a phone (JavaScript) can hold exactly; cursors and
/// timestamps beyond it would be rounded on the way back.
pub const MAX_SAFE_CURSOR: u64 = 9_007_199_254_740_991;
/// One transcript read.
const MAX_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
/// What a phone that holds nothing is given of a longer transcript: its end,
/// some fifty replies with their tool calls. That is 0.6 MB on the wire, and
/// already a sixth of a second of parsing on a phone.
const NEWEST_BYTES: u64 = 2 * 1024 * 1024;
/// omp writes an agent's model and thinking level in its first records.
const HEAD_BYTES: u64 = 64 * 1024;
/// A roster is a phone list, not an archive (the extension holds the same bound).
const MAX_AGENTS: usize = 256;
const STATUSES: [&str; 4] = ["running", "idle", "parked", "aborted"];

/// Why a roster or transcript read was not served. The codes are the phone's
/// contract; they predate the link.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TranscriptError {
    InvalidRequest,
    HostUnavailable,
    Unavailable,
    Host,
    AgentChanged,
}

impl TranscriptError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidRequest => "invalid_request",
            Self::HostUnavailable => "host_unavailable",
            Self::Unavailable => "transcript_unavailable",
            Self::Host => "host_error",
            Self::AgentChanged => "agent_changed",
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::InvalidRequest => "invalid agent ID or byte cursor",
            Self::HostUnavailable => "no linked desktop omp holds this conversation",
            Self::Unavailable => "no transcript available for this agent",
            Self::Host => "the agent transcript could not be read",
            Self::AgentChanged => "this agent changed; reopen it from the current agent list",
        }
    }
}

/// One page of an agent's transcript, as [`Records`] describes it.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Chunk {
    pub ok: bool,
    pub agent_id: String,
    pub connection_id: String,
    pub from_byte: u64,
    pub next_byte: u64,
    pub text: String,
    pub reset: bool,
    pub settings: String,
}

pub fn valid_request(agent: &str, cursor: u64) -> bool {
    !agent.trim().is_empty()
        && agent.len() <= 256
        && !agent.chars().any(char::is_control)
        && cursor <= MAX_SAFE_CURSOR
}

struct Agent {
    /// The row a phone sees.
    row: Value,
    created_at: f64,
    /// The transcript the owner named, when it lies inside the parent
    /// conversation's directory.
    file: Option<PathBuf>,
}

impl Agent {
    fn id(&self) -> &str {
        self.row["id"].as_str().unwrap_or_default()
    }

    fn status(&self) -> &str {
        self.row["status"].as_str().unwrap_or_default()
    }

    /// A row in the shape omp's own Collab host publishes; anything else
    /// (another kind of agent, a status this daemon does not know, a missing
    /// field) is left out rather than guessed.
    fn parse(row: &Value, agent_dir: Option<&Path>) -> Option<Self> {
        let id = row.get("id")?.as_str().filter(|id| valid_request(id, 0))?;
        if row.get("kind")?.as_str()? != "sub" {
            return None;
        }
        let has_file = row.get("hasSessionFile")?.as_bool()?;
        let time = |key: &str| {
            row.get(key)?
                .as_f64()
                .filter(|at| at.is_finite() && *at >= 0.0 && *at <= MAX_SAFE_CURSOR as f64)
        };
        let created_at = time("createdAt")?;
        let last_activity = time("lastActivity")?;
        let name = row.get("displayName")?.as_str()?;
        let status = row
            .get("status")?
            .as_str()
            .filter(|status| STATUSES.contains(status))?;
        let mut phone = json!({
            "id": id, "displayName": name, "kind": "sub", "status": status,
            "hasSessionFile": has_file, "createdAt": created_at, "lastActivity": last_activity,
        });
        if let Some(parent) = row.get("parentId").and_then(Value::as_str) {
            phone["parentId"] = json!(parent);
        }
        let file = row
            .get("sessionFile")
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .filter(|file| has_file && agent_dir.is_some_and(|dir| within(file, dir)));
        Some(Self {
            row: phone,
            created_at,
            file,
        })
    }
}

/// `<parent>.jsonl` keeps its subagents' transcripts in `<parent>/`.
fn agent_dir(session: &str) -> Option<PathBuf> {
    session.strip_suffix(".jsonl").map(PathBuf::from)
}

/// A `.jsonl` file below `dir`, named without any `..` that could climb out.
fn within(file: &Path, dir: &Path) -> bool {
    file.is_absolute()
        && file.extension().is_some_and(|ext| ext == "jsonl")
        && file.starts_with(dir)
        && !file
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
}

#[derive(Default)]
pub(super) struct Roster {
    agents: Vec<Agent>,
    running: u32,
}

impl Roster {
    /// Take what the owner sent for `session`. A duplicated id drops every
    /// row with it: which one is current cannot be told.
    pub(super) fn replace(&mut self, session: &str, listed: &Value) {
        let dir = agent_dir(session);
        let mut agents: Vec<Agent> = listed
            .as_array()
            .into_iter()
            .flatten()
            .take(MAX_AGENTS)
            .filter_map(|row| Agent::parse(row, dir.as_deref()))
            .collect();
        let mut seen = HashSet::new();
        let duplicates: HashSet<String> = agents
            .iter()
            .filter(|agent| !seen.insert(agent.id()))
            .map(|agent| agent.id().to_owned())
            .collect();
        agents.retain(|agent| !duplicates.contains(agent.id()));
        self.running = agents
            .iter()
            .map(|agent| u32::from(agent.status() == "running"))
            .sum();
        self.agents = agents;
    }

    /// Stamp activity on the initial roster or a count change, not every
    /// progress update, so the listing only refreshes for a meaningful change.
    pub(super) fn event(&self, previous_running: Option<u32>) -> Value {
        let mut event = json!({ "type": "live_agents", "agents": self.rows() });
        if previous_running != Some(self.running) {
            event["activeAgents"] = json!(self.running);
        }
        event
    }

    pub(super) fn rows(&self) -> Vec<Value> {
        self.agents.iter().map(|agent| agent.row.clone()).collect()
    }

    pub(super) fn running(&self) -> u32 {
        self.running
    }

    fn find(&self, agent_id: &str, created_at: Option<f64>) -> Result<&Agent, TranscriptError> {
        let agent = self
            .agents
            .iter()
            .find(|agent| agent.id() == agent_id)
            .ok_or(TranscriptError::Unavailable)?;
        if created_at.is_some_and(|expected| expected != agent.created_at) {
            return Err(TranscriptError::AgentChanged);
        }
        Ok(agent)
    }

    /// The transcript to read for `agent_id`, fenced by the `createdAt` the
    /// phone listed it with: the same id can name a newer agent.
    pub(super) fn transcript(
        &self,
        agent_id: &str,
        created_at: Option<f64>,
    ) -> Result<PathBuf, TranscriptError> {
        self.find(agent_id, created_at)?
            .file
            .clone()
            .ok_or(TranscriptError::Unavailable)
    }

    /// Whether `agent_id`, as the phone listed it, can take a message now.
    pub(super) fn follow_up(&self, agent_id: &str, created_at: f64) -> Result<(), &'static str> {
        match self.find(agent_id, Some(created_at)) {
            Err(TranscriptError::AgentChanged) => {
                Err("this agent changed; reopen it from the current agent list")
            }
            Err(_) => Err("this agent is no longer part of the desktop conversation"),
            Ok(agent) => match agent.status() {
                "running" | "idle" => Ok(()),
                "parked" => Err("this agent is parked; continue it on the computer"),
                _ => Err("this agent has ended"),
            },
        }
    }
}

/// Whole records read from an agent's file.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Records {
    /// Where `text` starts.
    pub from: u64,
    pub next: u64,
    pub text: String,
    /// The file is shorter than the cursor, so it was rewritten: start again.
    pub reset: bool,
    /// When `from` skipped the start of the file: the records there that name
    /// the agent's model and thinking level, which nothing later repeats.
    pub settings: String,
}

/// Whole records from `cursor`, at most 4 MiB. A cursor of 0 comes from a
/// phone that holds nothing, and it shows the newest messages only, so of a
/// longer file it gets the end. Reading from the top, a phone that polls every
/// three seconds took half a minute to reach the end of a 32 MB transcript.
pub fn read_chunk(file: &Path, cursor: u64) -> std::io::Result<Records> {
    let mut handle = std::fs::File::open(file)?;
    let len = handle.metadata()?.len();
    if len < cursor {
        return Ok(Records {
            from: cursor,
            reset: true,
            ..Records::default()
        });
    }
    let (start, from, mut bytes, settings) = if cursor == 0 && len > NEWEST_BYTES {
        let (start, from, bytes) = newest(&mut handle, len)?;
        let settings = if from > 0 {
            settings_at_the_top(&mut handle)?
        } else {
            String::new()
        };
        (start, from, bytes, settings)
    } else {
        let bytes = read_at(&mut handle, cursor, MAX_CHUNK_BYTES.min(len - cursor))?;
        (cursor, cursor, bytes, String::new())
    };
    // An unfinished record (omp mid-append) waits for the next read.
    bytes.truncate(
        bytes
            .iter()
            .rposition(|b| *b == b'\n')
            .map_or(0, |at| at + 1),
    );
    if bytes.is_empty() && len - start >= MAX_CHUNK_BYTES {
        return Err(std::io::Error::other("agent transcript record too large"));
    }
    Ok(Records {
        from,
        next: from + bytes.len() as u64,
        text: String::from_utf8(bytes).map_err(std::io::Error::other)?,
        reset: false,
        settings,
    })
}

/// The end of a file from the first record that starts in it: where the read
/// began, where that record is, and its bytes. Further back when one large
/// record fills the usual stretch.
fn newest(handle: &mut std::fs::File, len: u64) -> std::io::Result<(u64, u64, Vec<u8>)> {
    let mut found = (0, 0, Vec::new());
    for span in [NEWEST_BYTES, MAX_CHUNK_BYTES] {
        let start = len.saturating_sub(span);
        let mut bytes = read_at(handle, start, len - start)?;
        // The read began somewhere inside a record.
        let partial = if start == 0 {
            0
        } else {
            bytes
                .iter()
                .position(|b| *b == b'\n')
                .map_or(bytes.len(), |at| at + 1)
        };
        bytes.drain(..partial);
        let whole = bytes.contains(&b'\n');
        found = (start, start + partial as u64, bytes);
        if whole {
            break;
        }
    }
    Ok(found)
}

fn read_at(handle: &mut std::fs::File, from: u64, limit: u64) -> std::io::Result<Vec<u8>> {
    handle.seek(SeekFrom::Start(from))?;
    let mut bytes = Vec::new();
    handle.take(limit).read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn settings_at_the_top(handle: &mut std::fs::File) -> std::io::Result<String> {
    #[derive(serde::Deserialize)]
    struct Kind<'a> {
        #[serde(rename = "type", borrow)]
        kind: std::borrow::Cow<'a, str>,
    }
    let bytes = read_at(handle, 0, HEAD_BYTES)?;
    let mut settings = String::new();
    for line in bytes.split_inclusive(|b| *b == b'\n') {
        if let Ok(line) = std::str::from_utf8(line)
            && line.ends_with('\n')
            && let Ok(record) = serde_json::from_str::<Kind>(line)
            && matches!(&*record.kind, "model_change" | "thinking_level_change")
        {
            settings.push_str(line);
        }
    }
    Ok(settings)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(root: &Path) -> String {
        root.join("2026-01-01_parent.jsonl")
            .to_string_lossy()
            .into_owned()
    }

    fn row(id: &str, file: &Path) -> Value {
        json!({
            "id": id, "displayName": id, "kind": "sub", "status": "running",
            "hasSessionFile": true, "createdAt": 10, "lastActivity": 20,
            "sessionFile": file.to_string_lossy(),
        })
    }

    #[test]
    fn a_phone_never_sees_a_transcript_path_and_reads_only_inside_the_conversation() {
        let root = std::env::temp_dir().join("pulse-roster");
        let parent = session(&root);
        let dir = root.join("2026-01-01_parent");
        let mut roster = Roster::default();
        roster.replace(
            &parent,
            &json!([
                row("inside", &dir.join("inside.jsonl")),
                row("elsewhere", &root.join("other").join("x.jsonl")),
                row("climbs", &dir.join("..").join("escape.jsonl")),
            ]),
        );
        let event = roster.event(None);
        assert_eq!(event["type"], "live_agents");
        let rows = event["agents"].as_array().expect("rows");
        assert_eq!(rows.len(), 3);
        assert!(rows.iter().all(|row| row.get("sessionFile").is_none()));
        assert_eq!(
            roster.transcript("inside", Some(10.0)),
            Ok(dir.join("inside.jsonl"))
        );
        for outside in ["elsewhere", "climbs"] {
            assert_eq!(
                roster.transcript(outside, None),
                Err(TranscriptError::Unavailable),
                "{outside}"
            );
        }
    }

    #[test]
    fn a_reused_agent_id_is_fenced_by_when_the_phone_listed_it() {
        let root = std::env::temp_dir().join("pulse-roster-fence");
        let parent = session(&root);
        let dir = root.join("2026-01-01_parent");
        let mut roster = Roster::default();
        roster.replace(&parent, &json!([row("a", &dir.join("a.jsonl"))]));
        assert_eq!(
            roster.transcript("a", Some(11.0)),
            Err(TranscriptError::AgentChanged)
        );
        assert_eq!(
            roster.follow_up("a", 11.0),
            Err("this agent changed; reopen it from the current agent list")
        );
        assert_eq!(roster.follow_up("a", 10.0), Ok(()));
        assert_eq!(
            roster.transcript("gone", None),
            Err(TranscriptError::Unavailable)
        );
    }

    #[test]
    fn rows_the_phone_cannot_trust_are_left_out() {
        let root = std::env::temp_dir().join("pulse-roster-rows");
        let parent = session(&root);
        let file = root.join("2026-01-01_parent").join("x.jsonl");
        let mut main = row("main", &file);
        main["kind"] = json!("main");
        let mut odd = row("odd", &file);
        odd["status"] = json!("haunted");
        let mut stringly = row("stringly", &file);
        stringly["createdAt"] = json!("10");
        let mut parked = row("parked", &file);
        parked["status"] = json!("parked");
        let mut roster = Roster::default();
        roster.replace(
            &parent,
            &json!([
                main,
                odd,
                stringly,
                row("twin", &file),
                row("twin", &file),
                parked
            ]),
        );
        let event = roster.event(None);
        let ids: Vec<&str> = event["agents"]
            .as_array()
            .expect("rows")
            .iter()
            .filter_map(|row| row["id"].as_str())
            .collect();
        assert_eq!(ids, ["parked"]);
        assert_eq!(roster.running(), 0);
        assert_eq!(
            roster.follow_up("parked", 10.0),
            Err("this agent is parked; continue it on the computer")
        );
    }

    #[test]
    fn chunks_stop_at_whole_records_and_reset_when_the_file_shrinks() {
        let dir = std::env::temp_dir().join(format!("pulse-agent-file-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("A.jsonl");
        std::fs::write(&file, "{\"a\":1}\n{\"b\":").unwrap();
        let first = read_chunk(&file, 0).unwrap();
        assert_eq!(
            (first.text.as_str(), first.next, first.reset),
            ("{\"a\":1}\n", 8, false)
        );
        let again = read_chunk(&file, first.next).unwrap();
        assert_eq!((again.text.as_str(), again.next), ("", 8));
        std::fs::write(&file, "{}\n").unwrap();
        let rewritten = Records {
            from: 8,
            reset: true,
            ..Records::default()
        };
        assert_eq!(read_chunk(&file, 8).unwrap(), rewritten);
        assert_eq!(
            read_chunk(&dir.join("none.jsonl"), 0).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_phone_that_holds_nothing_gets_the_end_of_a_long_transcript() {
        let file = std::env::temp_dir().join(format!("pulse-agent-long-{}", std::process::id()));
        let level = "{\"type\":\"thinking_level_change\",\"thinkingLevel\":\"max\"}\n";
        let mut all = format!("{{\"type\":\"session\"}}\n{level}");
        let mut last = 0;
        while all.len() as u64 <= NEWEST_BYTES + 100_000 {
            last += 1;
            // Two bytes a letter, so most cuts land inside a character.
            all.push_str(&format!(
                "{{\"type\":\"message\",\"id\":{last},\"text\":\"{}\"}}\n",
                "é".repeat(700)
            ));
        }
        let len = all.len() as u64;
        std::fs::write(&file, format!("{all}{{\"half\":")).unwrap();
        let newest = read_chunk(&file, 0).unwrap();
        assert_eq!(newest.settings, level);
        assert_eq!(newest.next, len, "the unfinished record waits");
        assert_eq!(all[newest.from as usize..], newest.text, "whole records");
        assert!(newest.from > 0 && newest.text.len() as u64 > NEWEST_BYTES - 2_000);
        let more = read_chunk(&file, newest.next).unwrap();
        assert_eq!((more.from, more.text.as_str()), (len, ""));
        // One record as long as the usual stretch, a screenshot say.
        let large = format!("{{\"text\":\"{}\"}}\n", "x".repeat(NEWEST_BYTES as usize));
        std::fs::write(&file, format!("{all}{large}")).unwrap();
        assert!(read_chunk(&file, 0).unwrap().text.ends_with(&large));
        std::fs::write(&file, format!("{all}{large}{large}")).unwrap();
        assert_eq!(read_chunk(&file, 0).unwrap().text, large);
        std::fs::write(&file, "x".repeat(MAX_CHUNK_BYTES as usize + 1)).unwrap();
        assert!(read_chunk(&file, 0).is_err(), "too large to show at all");
        std::fs::remove_file(&file).unwrap();
    }
}
