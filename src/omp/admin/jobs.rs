//! Project-scoped and global views of omp's supervised units and bounded logs.

use super::{
    Result,
    runner::{self, Runner},
    validate_identifier,
};
use serde::{Deserialize, Serialize};
use std::path::Path;

const MAX_LINES: usize = 1000;
const MAX_LOG_BYTES: usize = 128 * 1024;

#[derive(Deserialize)]
struct Board {
    reports: Vec<Report>,
}

#[derive(Deserialize)]
struct Report {
    scope: UnitScope,
    units: Vec<Unit>,
}

#[derive(Deserialize)]
struct UnitScope {
    kind: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Unit {
    id: String,
    key: String,
    label: Option<String>,
    kind: String,
    state: String,
    started_at: Option<u64>,
    command: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Job {
    id: String,
    label: String,
    kind: String,
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    scope: String,
}

pub(crate) async fn list(runner: &impl Runner, cwd: &Path, all: bool) -> Result<Vec<Job>> {
    let mut args = runner::args(["ps", "list", "--json"]);
    append_dir(&mut args, cwd);
    if all {
        args.push("--all".into());
    }
    let board: Board = runner::json(runner, cwd, args, "ps list").await?;
    Ok(board
        .reports
        .into_iter()
        .flat_map(|report| {
            report.units.into_iter().map(move |unit| Job {
                id: unit.id,
                label: unit
                    .label
                    .filter(|label| !label.is_empty())
                    .unwrap_or(unit.key),
                kind: unit.kind,
                state: unit.state,
                started_at: unit.started_at,
                command: unit.command.map(|text| runner::clean_text(&text)),
                scope: report.scope.kind.clone(),
            })
        })
        .collect())
}

fn append_dir(args: &mut Vec<std::ffi::OsString>, cwd: &Path) {
    args.push("--dir".into());
    args.push(cwd.as_os_str().into());
}

pub(crate) async fn logs(
    runner: &impl Runner,
    cwd: &Path,
    id: &str,
    lines: usize,
) -> Result<Vec<String>> {
    validate_identifier(id, "job id")?;
    let lines = lines.clamp(1, MAX_LINES);
    let mut args = runner::args(["ps", "logs", id, "--json", "-n"]);
    args.push(lines.to_string().into());
    append_dir(&mut args, cwd);
    let stdout = runner.run(cwd, args).await?;
    Ok(log_tail(
        &runner::clean_text(&String::from_utf8_lossy(&stdout)),
        lines,
    ))
}

fn log_tail(text: &str, lines: usize) -> Vec<String> {
    // v19.1 ignores --json for logs. The final status line is not a log line;
    // the preceding ones can include an identical user-printed string.
    let mut reversed = text.lines().rev();
    let first = reversed.next().filter(|line| !is_footer(line));
    let log_lines = first.into_iter().chain(reversed).take(lines);
    let mut remaining = MAX_LOG_BYTES;
    let mut tail = Vec::new();
    for line in log_lines {
        let start = line.ceil_char_boundary(line.len().saturating_sub(remaining));
        tail.push(line[start..].to_owned());
        remaining = remaining.saturating_sub(line.len().saturating_add(1));
        if remaining == 0 {
            break;
        }
    }
    tail.reverse();
    tail
}

fn is_footer(line: &str) -> bool {
    line.strip_prefix('[')
        .and_then(|line| line.strip_suffix(']'))
        .and_then(|line| line.rsplit_once(": "))
        .is_some()
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Action {
    Stop,
    Kill,
    Restart,
}

pub(crate) async fn act(runner: &impl Runner, cwd: &Path, id: &str, action: Action) -> Result<()> {
    validate_identifier(id, "job id")?;
    let verb = match action {
        Action::Stop => "stop",
        Action::Kill => "kill",
        Action::Restart => "restart",
    };
    let mut args = runner::args(["ps", verb, id, "--json"]);
    append_dir(&mut args, cwd);
    // Restarting a shared service may replace the old unit with a new id.
    let _: Unit = runner::json(runner, cwd, args, "ps action").await?;
    Ok(())
}
