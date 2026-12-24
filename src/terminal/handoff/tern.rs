//! Tern half of the phone -> laptop handoff.
//!
//! A deliberate open shows the exact live Tern pane if it already exists.
//! Otherwise, once the phone's writer exits, the TUI starts in a tab of the
//! Pulse mobile session. No terminal is read or typed into.
//!
//! Tern keeps panes alive in its daemon even when no window shows them.
//! `focus` selects a block within its window key; `reopen` then brings that
//! window forward or restores it. Neither command resumes a conversation.
//! The tab's program is `omp --resume <file>`, so the tab closes when omp exits
//! cleanly. Closing goes through the owner's desktop link (the parent module).

use super::*;

/// The `tern` executable: the operator's own install first (the daemon's
/// systemd PATH has no `~/.local/bin`), then PATH.
///
/// Windows installs `tern.exe`. Looking only for `tern` made Pulse treat Tern
/// as missing there and answer that herdr was not installed, with a Tern
/// window open.
fn tern_bin() -> Option<std::path::PathBuf> {
    let name = format!("tern{}", std::env::consts::EXE_SUFFIX);
    let own = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(|dir| Path::new(&dir).join("Programs").join("Tern"))
    } else {
        std::env::var_os("HOME").map(|dir| Path::new(&dir).join(".local/bin"))
    };
    let path = std::env::var_os("PATH").unwrap_or_default();
    own.into_iter()
        .chain(std::env::split_paths(&path))
        .map(|dir| dir.join(&name))
        .find(|bin| bin.is_file())
}

pub(super) fn installed() -> bool {
    tern_bin().is_some()
}

/// Tern's wait for omp to come up with the session. omp with a large MCP set
/// measured ~3 s under herdr; the same bound applies.
const READY_TIMEOUT: Duration = Duration::from_secs(30);
// When another native window is already attached, it can take a retained tab
// if reopening the tab's original window does not work.
const RETAINED_REOPEN_WAIT: Duration = Duration::from_secs(2);
// Tern's first window key is empty; subsequent keys start at "2".
// A missing key makes `reopen` report the retained keys without opening any.
const WINDOW_LIST_KEY: &str = "0";
const WINDOW_LIST_PREFIX: &str =
    "tern reopen: no window of key \"0\": the session daemon keeps windows";

struct TernError {
    not_running: bool,
    message: String,
}

impl TernError {
    fn failed(message: impl Into<String>) -> Self {
        Self {
            not_running: false,
            message: message.into(),
        }
    }
}

fn daemon_absent(message: &str) -> bool {
    message.lines().any(|line| {
        line.starts_with("tern inspect: no Tern is running (no session daemon on ")
            // The number, not the text before it: Windows words it differently.
            && (line.contains("(os error 2)")
                || line.contains("Connection refused (os error "))
    })
}

async fn run(bin: &Path, args: &[&str]) -> Result<String, TernError> {
    let out = tokio::time::timeout(
        CALL_TIMEOUT,
        tokio::process::Command::new(bin)
            .args(args)
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| TernError::failed("timed out"))?
    .map_err(|e| TernError::failed(format!("not runnable: {e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(TernError {
            not_running: daemon_absent(&err),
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
    serde_json::from_str(&raw).map_err(|e| TernError::failed(format!("unreadable tern reply: {e}")))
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

/// True when a local Tern window is attached, not merely its session daemon.
pub(super) async fn window_is_open() -> bool {
    match tern_bin() {
        Some(bin) => inspect_window(&bin, "")
            .await
            .is_ok_and(|layout| attached_windows(&layout).next().is_some()),
        None => false,
    }
}

/// True when Tern's daemon answers, including when all its windows are closed.
pub(super) async fn reachable() -> bool {
    match tern_bin() {
        Some(bin) => inspect_window(&bin, "").await.is_ok(),
        None => false,
    }
}

async fn inspect_window(bin: &Path, key: &str) -> Result<Value, TernError> {
    let layout = json(bin, &["inspect", "--window", key, "--json"]).await?;
    if ["clients", "sessions", "panes"]
        .iter()
        .any(|key| !layout.get(*key).is_some_and(Value::is_array))
    {
        return Err(TernError::failed("Tern returned an incomplete layout"));
    }
    Ok(layout)
}

fn entries<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn attached_windows(inspect: &Value) -> impl Iterator<Item = &str> {
    entries(inspect, "clients")
        .filter(|c| c.get("kind").and_then(Value::as_str) == Some("window"))
        .filter_map(|c| c.get("window").and_then(Value::as_str))
}

struct Window {
    key: String,
    layout: Value,
}

impl Window {
    fn is_attached(&self) -> bool {
        attached_windows(&self.layout).any(|key| key == self.key)
    }
}

fn retained_keys(message: &str) -> Option<Vec<String>> {
    let keys = message
        .lines()
        .find_map(|line| line.strip_prefix(WINDOW_LIST_PREFIX))?;
    serde_json::from_str(&format!("[{keys}]")).ok()
}

async fn window_layouts(bin: &Path, primary: Value) -> Result<Vec<Window>, TernError> {
    let mut keys = match run(bin, &["reopen", WINDOW_LIST_KEY, "--json"]).await {
        Err(e) => retained_keys(&e.message).ok_or(e)?,
        Ok(_) => return Err(TernError::failed("Tern did not list its retained windows")),
    };
    keys.extend(attached_windows(&primary).map(str::to_owned));
    keys.sort_unstable();
    keys.dedup();

    let mut windows = vec![Window {
        key: String::new(),
        layout: primary,
    }];
    for key in keys.into_iter().filter(|key| !key.is_empty()) {
        let layout = inspect_window(bin, &key).await?;
        windows.push(Window { key, layout });
    }
    Ok(windows)
}

fn live_panes(inspect: &Value) -> impl Iterator<Item = &Value> {
    entries(inspect, "panes").filter(|p| p.get("exited").is_none_or(Value::is_null))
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

/// Keep fresh handoffs in a Pulse mobile workspace that can be shown. A
/// retained workspace is eligible only when no native window is attached.
fn destination(windows: &[Window]) -> Option<(&str, Option<u64>)> {
    let attached = windows.iter().find(|window| window.is_attached());
    windows
        .iter()
        .filter(|window| attached.is_none() || window.is_attached())
        .find_map(|window| {
            handoff_session(&window.layout).map(|id| (window.key.as_str(), Some(id)))
        })
        .or_else(|| {
            attached
                .or_else(|| windows.first())
                .map(|window| (window.key.as_str(), None))
        })
}

fn cannot_show(reason: &str) -> Refusal {
    refusal(
        "tern_focus_failed",
        format!("Tern could not show this conversation on the computer: {reason}"),
    )
}

fn matching_pane<'a>(
    windows: &'a [Window],
    session: &str,
) -> Result<Option<(&'a Window, u64)>, Refusal> {
    let mut found = None;
    for window in windows {
        for pane in live_panes(&window.layout).filter(|pane| holds_session(pane, session)) {
            if found.is_some() {
                return Err(cannot_show("more than one live pane holds it."));
            }
            let id = pane
                .get("pane")
                .and_then(Value::as_u64)
                .ok_or_else(|| cannot_show("Tern did not identify its pane."))?;
            found = Some((window, id));
        }
    }
    Ok(found)
}

fn is_shown(value: &Value) -> bool {
    value.get("shown").and_then(Value::as_bool) == Some(true)
}

fn shown_pane(inspect: &Value, id: u64) -> Option<(&Value, &Value, &Value)> {
    for session in entries(inspect, "sessions").filter(|s| is_shown(s)) {
        for tab in entries(session, "tabs").filter(|t| is_shown(t)) {
            if let Some(block) = entries(tab, "blocks").find(|b| {
                b.get("id").and_then(Value::as_u64) == Some(id)
                    && b.get("focused").and_then(Value::as_bool) == Some(true)
            }) {
                return Some((session, tab, block));
            }
        }
    }
    None
}

async fn focus(bin: &Path, window: &str, block: u64) -> Result<(), Refusal> {
    let focused = json(
        bin,
        &["focus", &block.to_string(), "--window", window, "--json"],
    )
    .await
    .map_err(|e| cannot_show(&e.message))?;
    if focused.get("block").and_then(Value::as_u64) != Some(block) {
        return Err(cannot_show("Tern did not confirm the requested pane."));
    }
    Ok(())
}

enum RaisedWindow {
    Attached(Value),
    Retained(Value),
}

impl RaisedWindow {
    fn require_attachment(self) -> Result<Value, Refusal> {
        match self {
            Self::Attached(now) => Ok(now),
            Self::Retained(_) => Err(cannot_show(
                "its window did not attach. Open the Tern window and try again.",
            )),
        }
    }
}

async fn raise_window(bin: &Path, window: &str, wait: Duration) -> Result<RaisedWindow, Refusal> {
    // Focus alone selects the pane even in a headless layout. Reopen is the
    // native CLI action for raising that window, or attaching it again.
    //
    // No pipes: on Windows the window it starts inherits them, so reading to
    // the end waited for the user to close that window and the handoff failed
    // with "timed out". The exit status and the attachment below are the proof.
    let reopened = tokio::time::timeout(
        CALL_TIMEOUT,
        tokio::process::Command::new(bin)
            .args(["reopen", window])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .status(),
    )
    .await
    .map_err(|_| cannot_show("reopening its window timed out."))?
    .map_err(|e| cannot_show(&format!("not runnable: {e}")))?;
    if !reopened.success() {
        return Err(cannot_show("Tern did not reopen its window."));
    }

    let deadline = Instant::now() + wait;
    loop {
        let now = inspect_window(bin, window)
            .await
            .map_err(|e| cannot_show(&e.message))?;
        if attached_windows(&now).any(|key| key == window) {
            return Ok(RaisedWindow::Attached(now));
        }
        if Instant::now() >= deadline {
            return Ok(RaisedWindow::Retained(now));
        }
        tokio::time::sleep(POLL).await;
    }
}

async fn move_retained_tab(
    bin: &Path,
    (from, block): (&str, u64),
    session: &str,
    retained: &Value,
) -> Result<(Value, u64), Refusal> {
    let to = attached_windows(retained)
        .min()
        .ok_or_else(|| cannot_show("its window did not attach. Open Tern and try again."))?;
    if !pane_by_id(retained, block).is_some_and(|pane| holds_session(pane, session))
        || shown_pane(retained, block).is_none()
    {
        return Err(cannot_show(
            "the retained pane is no longer showing this conversation.",
        ));
    }

    // Tern 0.9.43 can acknowledge reopen without attaching a retained
    // secondary window while another window is open. Moving the whole tab
    // into the attached window keeps its running programs and splits.
    let moved = json(
        bin,
        &[
            "move",
            &block.to_string(),
            "window",
            to,
            "--whole-tab",
            "--window",
            from,
            "--json",
        ],
    )
    .await
    .map_err(|e| cannot_show(&e.message))?;
    let moved_block = moved
        .get("block")
        .and_then(Value::as_u64)
        .ok_or_else(|| cannot_show("Tern did not identify the moved pane."))?;
    let now = raise_window(bin, to, CALL_TIMEOUT)
        .await?
        .require_attachment()?;
    Ok((now, moved_block))
}

/// Show the unique live pane reporting `session`, without starting omp.
/// An absent daemon or no exact match returns `None`; an ambiguous lookup or
/// a pane that could not be shown returns a refusal, never a new launch.
pub(super) async fn show_existing(session: &str) -> Result<Option<Opened>, Refusal> {
    let Some(bin) = tern_bin() else {
        return Ok(None);
    };
    let primary = match inspect_window(&bin, "").await {
        Ok(layout) => layout,
        Err(e) if e.not_running => return Ok(None),
        Err(e) => return Err(unreachable(e)),
    };
    let windows = window_layouts(&bin, primary).await.map_err(unreachable)?;
    let Some((window, block)) = matching_pane(&windows, session)? else {
        return Ok(None);
    };

    let window_was_attached = window.is_attached();
    let wait = if !window_was_attached && attached_windows(&window.layout).next().is_some() {
        RETAINED_REOPEN_WAIT
    } else {
        CALL_TIMEOUT
    };
    focus(&bin, &window.key, block).await?;
    let raised = raise_window(&bin, &window.key, wait).await?;
    let (now, block) = match raised {
        RaisedWindow::Retained(retained) if !window_was_attached => {
            move_retained_tab(&bin, (&window.key, block), session, &retained).await?
        }
        raised => (raised.require_attachment()?, block),
    };
    if !pane_by_id(&now, block).is_some_and(|pane| holds_session(pane, session)) {
        return Err(cannot_show("the pane no longer holds this conversation."));
    }
    let (workspace, tab, pane) = shown_pane(&now, block)
        .ok_or_else(|| cannot_show("the pane is no longer shown in its window."))?;
    let id = |value: &Value| {
        value
            .get("id")
            .and_then(Value::as_u64)
            .map(|id| id.to_string())
            .ok_or_else(|| cannot_show("Tern did not identify its tab and session."))
    };
    Ok(Some(Opened {
        workspace_id: id(workspace)?,
        workspace_label: workspace
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        created_workspace: false,
        tab_id: id(tab)?,
        tab_label: tab
            .get("name")
            .and_then(Value::as_str)
            .or_else(|| pane.get("title").and_then(Value::as_str))
            .unwrap_or_default()
            .to_owned(),
        tab_number: tab.get("number").and_then(Value::as_u64),
        pane_id: block.to_string(),
        reused: true,
        ready: true,
        bridged: crate::omp::desktop::live_pid(session).is_some(),
    }))
}

// --- The handoff -----------------------------------------------------------------

pub(super) struct TernLauncher;

impl Launcher for TernLauncher {
    async fn prepare(&self) -> Result<Value, Refusal> {
        let Some(bin) = tern_bin() else {
            return Err(missing("there is nowhere to open this conversation"));
        };
        let primary = inspect_window(&bin, "").await.map_err(unreachable)?;
        let windows = window_layouts(&bin, primary).await.map_err(unreachable)?;
        let (window, workspace) =
            destination(&windows).ok_or_else(|| cannot_show("there is no addressable window."))?;
        Ok(json!({"window": window, "workspace": workspace}))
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
        let window = listed
            .get("window")
            .and_then(Value::as_str)
            .ok_or_else(|| cannot_show("the destination window is unknown."))?;
        let existing = listed
            .get("workspace")
            .and_then(Value::as_u64)
            .map(|id| id.to_string());
        let cwd = cwd.to_string_lossy();
        // The same omp the daemon runs for phone conversations, by absolute path:
        // a Tern pane's PATH comes from the user's shell and may name another
        // install (or none). Tern quotes each argument for the pane's shell, so a
        // path with spaces survives as one argument.
        let omp = crate::task::spawn_blocking(crate::paths::find_omp_binary)
            .await
            .ok()
            .flatten()
            .map_or_else(|| "omp".to_string(), |p| p.to_string_lossy().into_owned());
        let args = [
            "new",
            if existing.is_some() { "tab" } else { "session" },
            existing.as_deref().unwrap_or(WORKSPACE_LABEL),
            "--window",
            window,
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
        let pane_id = block.to_string();
        // Cosmetic: name the tab for its conversation. A failure is logged only.
        if let Err(e) = run(&bin, &["rename", &pane_id, &label, "--window", window]).await {
            warn!(tab = tab_id, error = %e.message, "handoff: tern tab rename failed");
        }

        let deadline = Instant::now() + READY_TIMEOUT;
        let ready = loop {
            // Readiness is either the launched omp's desktop-link hello or
            // Tern's own report that the pane holds the session; only a pane
            // Tern no longer lists as live proves omp did not start.
            let linked = crate::omp::desktop::live_pid(session).is_some();
            if let Ok(now) = inspect_window(&bin, window).await {
                match pane_by_id(&now, block) {
                    Some(pane) if linked || holds_session(pane, session) => break true,
                    Some(_) => {}
                    None => {
                        warn!(%session, pane = block, "handoff: omp did not start in Tern; removing the tab");
                        if let Err(e) = run(&bin, &["close", &pane_id, "--window", window]).await {
                            warn!(pane = block, error = %e.message, "handoff: Tern tab cleanup failed");
                        }
                        return Err(refusal(
                            "launch_failed",
                            "Tern could not start omp on the computer.",
                        ));
                    }
                }
            } else if linked {
                break true;
            }
            if Instant::now() >= deadline {
                warn!(%session, pane = block, "handoff: omp started in Tern but is not ready yet");
                break false;
            }
            tokio::time::sleep(POLL).await;
        };

        // The new command may already own the file. If visibility cannot be
        // confirmed, leave that pane running; do not try another launch.
        focus(&bin, window, block).await?;
        let now = raise_window(&bin, window, CALL_TIMEOUT)
            .await?
            .require_attachment()?;
        let (workspace, tab, _) = shown_pane(&now, block)
            .filter(|(workspace, tab, _)| {
                workspace.get("id").and_then(Value::as_u64) == Some(session_id)
                    && tab.get("id").and_then(Value::as_u64) == Some(tab_id)
            })
            .ok_or_else(|| cannot_show("the new pane is no longer shown in its tab."))?;
        if let Some(pane) = pane_by_id(&now, block) {
            if pane.get("omp_session_file").is_some_and(Value::is_string)
                && !holds_session(pane, session)
            {
                return Err(cannot_show("the new pane now holds another conversation."));
            }
        } else {
            return Err(cannot_show("the new pane is no longer live."));
        }
        Ok(Launched {
            workspace_id: session_id.to_string(),
            workspace_label: workspace
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(WORKSPACE_LABEL)
                .to_owned(),
            created_workspace: existing.is_none(),
            tab_id: tab_id.to_string(),
            tab_label: label,
            tab_number: tab.get("number").and_then(Value::as_u64),
            pane_id,
            ready,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(key: &str, layout: Value) -> Window {
        Window {
            key: key.to_owned(),
            layout,
        }
    }

    #[test]
    fn cli_and_web_clients_do_not_make_a_window_open() {
        let mut layout = json!({
            "clients": [
                {"kind": "cli", "window": ""},
                {"kind": "web", "window": "2"}
            ]
        });
        assert!(attached_windows(&layout).next().is_none());
        layout["clients"][1]["kind"] = json!("window");
        assert_eq!(attached_windows(&layout).collect::<Vec<_>>(), ["2"]);
    }

    #[test]
    fn discovers_retained_keys_without_accepting_an_ambiguous_failure() {
        assert_eq!(
            retained_keys(&format!(
                "warning\n{WINDOW_LIST_PREFIX} \"\", \"2\", \"11\""
            )),
            Some(vec![String::new(), "2".into(), "11".into()])
        );
        assert_eq!(retained_keys(WINDOW_LIST_PREFIX), Some(Vec::new()));
        assert_eq!(retained_keys("tern reopen: timed out"), None);
        for absent in [
            "/run/tern.sock: No such file or directory (os error 2)",
            r"\\.\pipe\tern-me: The system cannot find the file specified. (os error 2)",
        ] {
            assert!(daemon_absent(&format!(
                "tern inspect: no Tern is running (no session daemon on {absent}); start Tern"
            )));
        }
        assert!(!daemon_absent(
            "tern inspect: no Tern is running (no session daemon on /test: Permission denied (os error 13)); start Tern"
        ));
    }

    #[test]
    fn fresh_handoffs_use_a_workspace_in_an_attached_window_before_any_retained_one() {
        let mut windows = [
            window("", json!({"sessions": [{"id": 4, "name": "Default"}]})),
            window("2", json!({"clients": [{"kind": "window", "window": "2"}]})),
            window(
                "3",
                json!({"sessions": [{"id": 9, "name": "Pulse mobile"}]}),
            ),
        ];
        assert_eq!(destination(&windows), Some(("2", None)));
        windows[1].layout["sessions"] = json!([{"id": 7, "name": "Pulse mobile"}]);
        assert_eq!(destination(&windows), Some(("2", Some(7))));
        windows[1].layout = json!({"sessions": [{"id": 7, "name": "Other"}]});
        assert_eq!(destination(&windows), Some(("3", Some(9))));
    }

    #[test]
    fn exact_live_session_in_a_retained_window_wins_over_shell_and_exited_pane() {
        let windows = [
            window(
                "",
                json!({"panes": [
                    {"pane": 5, "title": "/s/a.jsonl", "exited": null},
                    {"pane": 7, "omp_session_file": "/s/a.jsonl", "exited": 0}
                ]}),
            ),
            window(
                "2",
                json!({"panes": [
                    {"pane": 9, "omp_session_file": "/s/a.jsonl", "exited": null, "working": true}
                ]}),
            ),
        ];
        let (which, pane) = matching_pane(&windows, "/s/a.jsonl").unwrap().unwrap();
        assert_eq!((which.key.as_str(), pane), ("2", 9));
        assert!(matching_pane(&windows, "/other/a.jsonl").unwrap().is_none());
    }

    #[test]
    fn two_live_panes_holding_the_same_file_are_ambiguous() {
        let windows = [
            window(
                "",
                json!({"panes": [{"pane": 5, "omp_session_file": "/s/a.jsonl"}]}),
            ),
            window(
                "2",
                json!({"panes": [{"pane": 9, "omp_session_file": "/s/a.jsonl"}]}),
            ),
        ];
        assert!(matching_pane(&windows, "/s/a.jsonl").is_err());
    }
}
