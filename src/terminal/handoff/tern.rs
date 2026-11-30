//! Tern half of the phone -> laptop handoff.
//!
//! Same contract as the herdr half in the parent module (one writer, nothing
//! focused, our RPC child gone before the TUI takes the file), mapped onto
//! Tern's model: every handoff is a tab of ONE Tern session named
//! [`WORKSPACE_LABEL`], created on first use. Tern shows no tab strip limit
//! that needs herdr's four-tabs-per-workspace rollover, and a new tab in a
//! session that is not the one on screen steals nothing from the user.
//!
//! The TUI is `omp --resume <file>` launched as the tab's program, so Tern
//! closes the tab when omp exits cleanly. Readiness is Tern's own report that
//! the pane holds the session (`omp_session_file`); no terminal is read or
//! typed into. Closing goes through the owner's desktop link like every other
//! terminal's (the parent module).

use super::*;

/// The `tern` executable: the operator's own install first (the daemon's
/// systemd PATH has no `~/.local/bin`), then PATH.
fn tern_bin() -> Option<std::path::PathBuf> {
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Some(home) = std::env::var_os("HOME") {
        candidates.push(std::path::PathBuf::from(home).join(".local/bin/tern"));
    }
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path).map(|d| d.join("tern")));
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// Tern's wait for omp to come up with the session. omp with a large MCP set
/// measured ~3 s under herdr; the same bound applies.
const READY_TIMEOUT: Duration = Duration::from_secs(30);
const NOT_RUNNING: &str = "no Tern is running";

struct TernError {
    not_running: bool,
    message: String,
}

async fn run(bin: &Path, args: &[&str]) -> Result<String, TernError> {
    let failed = |message: String| TernError {
        not_running: false,
        message,
    };
    let out = tokio::time::timeout(
        CALL_TIMEOUT,
        tokio::process::Command::new(bin)
            .args(args)
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| failed("timed out".into()))?
    .map_err(|e| failed(format!("not runnable: {e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(TernError {
            not_running: err.contains(NOT_RUNNING),
            message: if err.is_empty() {
                "tern failed".into()
            } else {
                err
            },
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn json(bin: &Path, args: &[&str]) -> Result<Value, TernError> {
    let raw = run(bin, args).await?;
    serde_json::from_str(&raw).map_err(|e| TernError {
        not_running: false,
        message: format!("unreadable tern reply: {e}"),
    })
}

fn unreachable(e: TernError) -> Refusal {
    if e.not_running {
        refusal(
            "tern_not_running",
            "Tern is not running on the computer. Start it there, then try again.",
        )
    } else {
        refusal(
            "tern_unreachable",
            format!("Tern on the computer did not answer: {}", e.message),
        )
    }
}

fn missing(what: &str) -> Refusal {
    refusal(
        "tern_missing",
        format!("Tern is not installed on the computer, so {what}."),
    )
}

/// True when a Tern is installed AND answering.
pub(super) async fn reachable() -> bool {
    match tern_bin() {
        Some(bin) => json(&bin, &["inspect", "--json"]).await.is_ok(),
        None => false,
    }
}

// --- `tern inspect --json` reading (pure) --------------------------------------

fn live_panes(inspect: &Value) -> impl Iterator<Item = &Value> {
    inspect
        .get("panes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|p| p.get("exited").is_none_or(Value::is_null))
}

fn pane_by_id(inspect: &Value, id: u64) -> Option<&Value> {
    live_panes(inspect).find(|p| p.get("pane").and_then(Value::as_u64) == Some(id))
}

fn holds_session(pane: &Value, session: &str) -> bool {
    pane.get("omp_session_file")
        .and_then(Value::as_str)
        .is_some_and(|file| {
            file == session
                || matches!(
                    (std::fs::canonicalize(file), std::fs::canonicalize(session)),
                    (Ok(a), Ok(b)) if a == b
                )
        })
}

/// The id of the handoff session, when it exists.
fn handoff_session(inspect: &Value) -> Option<u64> {
    inspect
        .get("sessions")?
        .as_array()?
        .iter()
        .find(|s| s.get("name").and_then(Value::as_str) == Some(WORKSPACE_LABEL))?
        .get("id")?
        .as_u64()
}

/// The 1-based number of a tab within its session.
fn tab_number(inspect: &Value, tab_id: u64) -> Option<u64> {
    inspect
        .get("sessions")?
        .as_array()?
        .iter()
        .flat_map(|s| {
            s.get("tabs")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
        })
        .find(|t| t.get("id").and_then(Value::as_u64) == Some(tab_id))?
        .get("number")?
        .as_u64()
}

// --- The handoff -----------------------------------------------------------------

pub(super) struct TernLauncher;

impl Launcher for TernLauncher {
    async fn prepare(&self) -> Result<Value, Refusal> {
        let Some(bin) = tern_bin() else {
            return Err(missing("there is nowhere to open this conversation"));
        };
        json(&bin, &["inspect", "--json"])
            .await
            .map_err(unreachable)
    }

    async fn launch(
        &self,
        listed: Value,
        session: &str,
        cwd: &Path,
        label: String,
    ) -> Result<Launched, Refusal> {
        let Some(bin) = tern_bin() else {
            return Err(missing("there is nowhere to open this conversation"));
        };
        let cwd = cwd.to_string_lossy();
        let existing = handoff_session(&listed);
        // The same omp the daemon runs for phone conversations, by absolute path:
        // a Tern pane's PATH comes from the user's shell and may name another
        // install (or none). Tern quotes each argument for the pane's shell, so a
        // path with spaces survives as one argument.
        let omp = tokio::task::spawn_blocking(crate::paths::find_omp_binary)
            .await
            .ok()
            .flatten()
            .map_or_else(|| "omp".to_string(), |p| p.to_string_lossy().into_owned());
        let args = [
            "new",
            if existing.is_some() { "tab" } else { "session" },
            WORKSPACE_LABEL,
            "--json",
            "--cwd",
            &cwd,
            "--",
            &omp,
            "--resume",
            session,
        ];
        let made = json(&bin, &args).await.map_err(|e| {
            refusal(
                "tern_failed",
                format!("Tern could not open a tab on the computer: {}", e.message),
            )
        })?;
        let id = |key: &str| made.get(key).and_then(Value::as_u64);
        let (Some(session_id), Some(tab_id), Some(block)) = (id("session"), id("tab"), id("block"))
        else {
            return Err(refusal(
                "tern_failed",
                "Tern opened a tab but did not say which one.",
            ));
        };
        // Cosmetic: name the tab for its conversation. A failure is logged only.
        if let Err(e) = run(&bin, &["rename", &block.to_string(), &label]).await {
            warn!(tab = tab_id, error = %e.message, "handoff: tern tab rename failed");
        }

        let deadline = Instant::now() + READY_TIMEOUT;
        let mut ready = false;
        let mut tab_no = None;
        loop {
            // Readiness is either the launched omp's desktop-link hello or
            // Tern's own report that the pane holds the session; only a pane
            // Tern no longer lists as live proves omp did not start.
            let linked = crate::omp::desktop::live_pid(session).is_some();
            if let Ok(now) = json(&bin, &["inspect", "--json"]).await {
                match pane_by_id(&now, block) {
                    Some(pane) if linked || holds_session(pane, session) => {
                        ready = true;
                        tab_no = tab_number(&now, tab_id);
                        break;
                    }
                    Some(_) => {}
                    None => {
                        let screen = run(&bin, &["capture", &block.to_string()])
                            .await
                            .unwrap_or_default();
                        warn!(%session, pane = block, screen = %screen.trim(),
                            "handoff: omp did not start in Tern; removing the tab");
                        let _ = run(&bin, &["close", &block.to_string()]).await;
                        return Err(refusal(
                            "launch_failed",
                            "Tern could not start omp on the computer.",
                        ));
                    }
                }
            } else if linked {
                ready = true;
                break;
            }
            if Instant::now() >= deadline {
                warn!(%session, pane = block, "handoff: omp started in Tern but is not ready yet");
                break;
            }
            tokio::time::sleep(POLL).await;
        }
        Ok(Launched {
            workspace_id: session_id.to_string(),
            workspace_label: WORKSPACE_LABEL.to_string(),
            created_workspace: existing.is_none(),
            tab_id: tab_id.to_string(),
            tab_label: label,
            tab_number: tab_no,
            pane_id: block.to_string(),
            ready,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inspect() -> Value {
        json!({
            "sessions": [
                {"id": 4, "name": "Default", "tabs": [{"id": 6, "number": 1}]},
                {"id": 9, "name": "Pulse mobile", "tabs": [{"id": 10, "number": 1}, {"id": 11, "number": 2}]}
            ],
            "panes": [
                {"pane": 5, "exited": null, "omp_session_file": "/s/a.jsonl", "working": false},
                {"pane": 6, "exited": null, "omp_session_file": "/s/busy.jsonl", "working": true},
                {"pane": 7, "exited": 0, "omp_session_file": "/s/gone.jsonl", "working": false},
                {"pane": 8, "exited": null, "omp_session_file": "/s/dup.jsonl", "working": false},
                {"pane": 9, "exited": null, "omp_session_file": "/s/dup.jsonl", "working": false}
            ]
        })
    }

    #[test]
    fn handoff_tabs_live_in_the_named_session_and_are_numbered_by_tern() {
        let v = inspect();
        assert_eq!(handoff_session(&v), Some(9));
        assert_eq!(
            handoff_session(&json!({"sessions": [{"id": 4, "name": "Default"}]})),
            None
        );
        assert_eq!(tab_number(&v, 11), Some(2));
        assert_eq!(tab_number(&v, 99), None);
    }

    #[test]
    fn only_a_live_pane_reporting_the_session_is_ready() {
        let v = inspect();
        assert!(pane_by_id(&v, 5).is_some_and(|p| holds_session(p, "/s/a.jsonl")));
        assert!(!pane_by_id(&v, 5).is_some_and(|p| holds_session(p, "/s/busy.jsonl")));
        // An exited pane is gone: that is how a failed start is told apart
        // from a slow one.
        assert!(pane_by_id(&v, 7).is_none());
    }
}
