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
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{Value, json};

/// The largest integer a phone (JavaScript) can hold exactly; cursors and
/// timestamps beyond it would be rounded on the way back.
pub const MAX_SAFE_CURSOR: u64 = 9_007_199_254_740_991;
/// One transcript read; a phone pages through the rest.
const MAX_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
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

/// One page of an agent's transcript: whole records from `from_byte`.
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

/// Whole records from `from`, at most 4 MiB. A file shorter than the cursor
/// was rewritten: report a reset at 0 with no text.
pub fn read_chunk(file: &Path, from: u64) -> std::io::Result<(String, u64, bool)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut handle = std::fs::File::open(file)?;
    let len = handle.metadata()?.len();
    if len < from {
        return Ok((String::new(), 0, true));
    }
    handle.seek(SeekFrom::Start(from))?;
    let mut bytes = Vec::new();
    handle
        .take(MAX_CHUNK_BYTES.min(len - from))
        .read_to_end(&mut bytes)?;
    // An unfinished record (omp mid-append) waits for the next read.
    bytes.truncate(
        bytes
            .iter()
            .rposition(|b| *b == b'\n')
            .map_or(0, |at| at + 1),
    );
    if bytes.is_empty() && len - from >= MAX_CHUNK_BYTES {
        return Err(std::io::Error::other("agent transcript record too large"));
    }
    let next = from + bytes.len() as u64;
    let text = String::from_utf8(bytes).map_err(std::io::Error::other)?;
    Ok((text, next, false))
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
        let (text, next, reset) = read_chunk(&file, 0).unwrap();
        assert_eq!((text.as_str(), next, reset), ("{\"a\":1}\n", 8, false));
        let (text, again, _) = read_chunk(&file, next).unwrap();
        assert_eq!((text.as_str(), again), ("", 8));
        std::fs::write(&file, "{}\n").unwrap();
        assert_eq!(read_chunk(&file, 8).unwrap(), (String::new(), 0, true));
        assert_eq!(
            read_chunk(&dir.join("none.jsonl"), 0).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
