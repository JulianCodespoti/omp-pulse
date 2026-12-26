//! Spawning and opening children: the boot handshake, registration, the
//! command line and settings overlay, and the monitor task's start.

use super::monitor::Output;
use super::process::Process;
use super::*;
use crate::{metrics, types::ChildEvent};

use futures_util::FutureExt as _;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::future::poll_fn;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::process::{Child as TokioChild, ChildStderr, ChildStdin, ChildStdout};
use tokio::sync::{Mutex as AsyncMutex, oneshot};
use tracing::{error, info, warn};

/// The saved model named by omp's `Could not restore model <provider/id>`
/// switch_session error, or None for every other failure (which must keep
/// failing the open unchanged).
fn unrestorable_model(error: &str) -> Option<&str> {
    let rest = &error[error.find("Could not restore model")? + "Could not restore model".len()..];
    let model = rest
        .trim_start_matches([' ', ':'])
        .split_whitespace()
        .next()?;
    Some(model.trim_end_matches(['.', ',', ';']))
}

/// What to tell the phone after a chat was opened with another model than the
/// one it was saved with.
///
/// An assistant entry without model metadata makes omp report the literal
/// `undefined/undefined`. It still needs the retry, but the chat never named a
/// model: nothing is missing or was replaced, and the chat's header names the
/// one in use. Such a chat used to open with "This chat has incomplete model
/// details" laid over whatever was open. Only half a name is incomplete.
fn model_restore_notice(saved: &str, provider: &str, model_id: &str) -> Option<String> {
    let unnamed = |part: &str| matches!(part, "" | "undefined" | "null");
    if saved.split('/').all(unnamed) {
        return None;
    }
    Some(if saved.split('/').any(unnamed) {
        format!("This chat has incomplete model details. Using {provider}/{model_id}.")
    } else {
        format!("{saved} isn't available here. Using {provider}/{model_id}.")
    })
}

/// `(provider, modelId)` from a get_state `model` object.
fn current_model(state: &Value) -> Option<(&str, &str)> {
    let model = state.get("model")?;
    Some((model.get("provider")?.as_str()?, model.get("id")?.as_str()?))
}

/// Fallible pipe setup is identical for the two ownership lanes.
fn take_child_pipes(
    proc: &mut TokioChild,
) -> Result<(ChildStdin, ChildStdout, ChildStderr), String> {
    let stdin = proc
        .stdin
        .take()
        .ok_or_else(|| "child stdin not available".to_string())?;
    let stdout = proc
        .stdout
        .take()
        .ok_or_else(|| "child stdout not available".to_string())?;
    let stderr = proc
        .stderr
        .take()
        .ok_or_else(|| "child stderr not available".to_string())?;
    Ok((stdin, stdout, stderr))
}

/// Each temporary wait and mutex guard die before returning Pending.
pub(super) async fn wait_registered(
    registry: &registered::Registry<Process>,
    owner: &Arc<registered::Owner<Process>>,
) {
    let result = poll_fn(|cx| owner.poll_reap(cx, Process::poll_wait)).await;
    match result {
        Ok(_) => registry.remove_reaped(owner),
        Err(error) => warn!("registered child wait() failed; capacity retained: {error}"),
    }
}

/// JavaScriptCore options (read by Bun from `BUN_JSC_<name>`) for a headless
/// omp child: drop the bytecode of functions that have not run for a while at
/// GC and regenerate it from source on the next call. omp evaluates ~60k
/// functions at boot, most of them once. Measured on the phone (omp 18.8.6,
/// Bun 1.4.2, idle child after a forced full GC): JS heap 99 -> 78 MiB,
/// out-of-heap code 45 -> 28 MiB; after 6 mock turns anon RSS 283 -> 260 MiB
/// (mean of 3), ~50 ms more CPU per turn, same time to `ready`. Without the
/// eager clock the saving halves (273 MiB).
const LEAN_JS_ENV: [(&str, &str); 2] = [
    ("BUN_JSC_useUnlinkedCodeBlockJettisoning", "1"),
    ("BUN_JSC_useEagerCodeBlockJettisonTiming", "1"),
];

/// Set [`LEAN_JS_ENV`] on a child command, except keys the daemon's own
/// environment already defines (`inherited`): an operator's explicit value,
/// including `0`, wins and is passed through unchanged.
fn apply_lean_js_env(cmd: &mut std::process::Command, inherited: impl Fn(&str) -> bool) {
    for (key, value) in LEAN_JS_ENV {
        if !inherited(key) {
            cmd.env(key, value);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EphemeralPurpose {
    Read,
    ProjectRoles,
}

fn configure_project_role_writer(
    command: &mut tokio::process::Command,
    purpose: Option<EphemeralPurpose>,
) {
    let writer = purpose == Some(EphemeralPurpose::ProjectRoles);
    // Ordinary children may be reachable from Control devices. Override even
    // an inherited value so only this unroutable child advertises the writer.
    command.env("OMP_PULSE_PROJECT_ROLES", if writer { "1" } else { "0" });
    if writer {
        command.args(["--no-session", "--no-extensions"]);
    }
}

/// The argument list of every `omp` child this module spawns.
///
/// `rpc-ui`, not `rpc`: only rpc-ui gives the agent a UI (omp main.ts
/// `hasUI = isInteractive || mode === "rpc-ui"`), and without one omp drops
/// the `ask` tool entirely (tools/ask.ts `createIf`), so a phone-driven agent
/// could only ask in prose. Same JSON protocol. The settings overlay (see
/// CHILD_SETTINGS_OVERLAY) and the phone-control extension
/// (src/omp/child/extension.rs) are per-process additions, never the user's own
/// omp config; `-e` adds to the extensions omp discovers, it replaces none.
/// Either is omitted when it could not be written (omp refuses to boot on a
/// missing `--config` file).
fn child_args(
    cwd: &str,
    session_dir: &Path,
    overlay: Option<&Path>,
    extension: Option<&Path>,
) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = [
        "--mode",
        "rpc-ui",
        "--cwd",
        cwd,
        "--no-title",
        "--session-dir",
    ]
    .into_iter()
    .map(Into::into)
    .collect();
    args.push(session_dir.into());
    if let Some(overlay) = overlay {
        args.push("--config".into());
        args.push(overlay.into());
    }
    if let Some(extension) = extension {
        args.push("-e".into());
        args.push(extension.into());
    }
    args
}

/// omp settings overlay passed to every child with `--config`. omp layers an
/// overlay above the user's config for that one process (settings.ts
/// `--config` / `PI_CONFIG_FILES`), so the user's omp config is never edited.
///
/// `goal.continuationModes` defaults to `["interactive"]`, and an RPC child
/// continues a goal only when the list holds `"rpc"` (rpc-goal.ts
/// `#continuationWanted`): a goal started from the phone ran one turn and
/// then waited for the next message. Same in omp 18.8.6 and 18.11.0.
const CHILD_SETTINGS_OVERLAY: &str =
    "{\"goal\":{\"continuationModes\":[\"interactive\",\"rpc\"]}}\n";

/// Write [`CHILD_SETTINGS_OVERLAY`] under `state_dir` and return its path.
/// omp treats a missing or unparsable `--config` file as a hard boot error,
/// so a failed write returns `None` and the child boots without the overlay
/// (goals then advance one turn per message) rather than not at all. The file
/// is replaced by rename: a child booting beside a concurrent spawn must
/// never read a half-written overlay.
fn child_settings_overlay(state_dir: &Path) -> Option<std::path::PathBuf> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let path = state_dir.join("omp-child-settings.yml");
    if std::fs::read_to_string(&path).is_ok_and(|current| current == CHILD_SETTINGS_OVERLAY) {
        return Some(path);
    }
    let tmp = state_dir.join(format!(
        ".omp-child-settings.{}.{}.tmp",
        std::process::id(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let written = std::fs::create_dir_all(state_dir)
        .and_then(|()| std::fs::write(&tmp, CHILD_SETTINGS_OVERLAY))
        .and_then(|()| std::fs::rename(&tmp, &path));
    match written {
        Ok(()) => Some(path),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            warn!(path = %path.display(), error = %e, "could not write the omp settings overlay; children boot without it");
            None
        }
    }
}

/// Refuse a session that a linked desktop drives, or that a handoff is moving
/// there. No process scan shows either in time: a TUI that resumed the chat has
/// neither an open fd nor the path in its argv.
///
/// WHY it is asked again up to the first write: a boot takes 1 to 3 s, and an
/// agent used to be registered beside a desktop that linked in the meantime.
/// A link publishes itself before it looks for an agent to retire, so with this
/// asked under the `children` lock one of the two always sees the other.
pub(super) fn refuse_linked(session: &str) -> Result<(), String> {
    if let Some(pid) = crate::omp::desktop::live_pid(session) {
        return Err(format!(
            "session_owned_by_terminal: session is open in omp on the desktop (pid {pid}); the phone drives it through that process"
        ));
    }
    // Our child has stopped and the TUI has not taken the file yet. A durable
    // phone outbox retries sends on its own.
    if crate::terminal::handoff::in_progress(session) {
        return Err("session_owned_by_terminal: This conversation is opening on the computer. Send again once it is open there.".to_string());
    }
    Ok(())
}

/// How long a chat that another omp holds may take to come free, or its
/// terminal to link. A terminal redials within 2 s of a daemon restart.
pub(super) const HOLDER_GRACE: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 3 });
const HOLDER_POLL: Duration = Duration::from_millis(100);
/// How long a chat found held is taken to be, for calls that only look at it.
/// Finding out costs a whole boot, and one opened settings sheet makes several.
const HELD_FOR: Duration = Duration::from_secs(10);

/// The refusal of a call that must not go on in a copy.
const HELD: &str = "session_owned_by_terminal: this chat is open in another omp on the computer";

impl ChildManager {
    /// Before `child` opens a session, ask it whether another omp holds the
    /// lease, and if so give that one a moment: an omp that is exiting lets go,
    /// and one in a terminal links and can be given the message itself. After a
    /// daemon restart such a message used to go on in a copy of the chat.
    ///
    /// Whoever still holds it then is no reason to refuse a message. omp goes on
    /// in a copy by itself, and follow.rs takes the phone there. Any other call
    /// is refused at once, before a copy is made that nobody wanted.
    pub(super) async fn await_holder(
        &self,
        child: &Arc<Child>,
        chat: &Chat,
        session_path: &str,
        access: RpcAccess<'_>,
    ) -> Result<(), String> {
        let Some(id) = crate::sessions::jsonl::parse_header(Path::new(session_path)).id else {
            return Ok(());
        };
        let mut held_since = None;
        while refuse_linked(session_path).is_ok() {
            let answer = Self::rpc_with_id(
                child,
                &self.next_rpc_id(),
                "get_session_lease",
                json!({ "sessionIds": [id] }),
                SUBSCRIBE_TIMEOUT,
                access,
            )
            .await;
            // No answer is no evidence: omp 18.10.4 does not know the command.
            if !answer.is_ok_and(|report| crate::authority::lease::is_held(&report, &id)) {
                return Ok(());
            }
            if !chat.may_copy() {
                lock_poisoned(&self.held).insert(session_path.to_string(), Instant::now());
                return Err(HELD.to_string());
            }
            // From when omp said so, not from the question. On a busy computer
            // the answer alone can take this long, and the agent then opened the
            // chat without giving the terminal any time to link.
            if held_since.get_or_insert_with(Instant::now).elapsed() >= HOLDER_GRACE {
                info!("another omp still holds {session_path}");
                return Ok(());
            }
            tokio::time::sleep(HOLDER_POLL).await;
        }
        Ok(())
    }

    /// Whether [`Self::await_holder`] refused this session a moment ago.
    fn known_held(&self, session_path: &str) -> bool {
        let mut held = lock_poisoned(&self.held);
        held.retain(|_, since| since.elapsed() < HELD_FOR);
        held.contains_key(session_path)
    }

    /// Refuse a session another process may write. omp rewrites whole files
    /// from memory, so a second writer destroys what the first one appended.
    pub(super) fn refuse_foreign(&self, session_path: &str) -> Result<(), String> {
        match crate::authority::guard::foreign_session_owner(session_path, &self.live_pids()) {
            Some(owner) => Err(crate::authority::guard::refusal_message(&owner)),
            None => refuse_linked(session_path),
        }
    }

    /// Get a child for `session_path`, the file `chat` is about by now.
    pub(super) async fn do_open(&self, chat: &Chat, session_path: &str) -> Result<Ready, String> {
        // The browser owns these even when no current process can be found.
        if crate::sessions::jsonl::parse_header(Path::new(session_path)).is_chrome() {
            return Err("This conversation belongs to the Chrome side panel.".to_string());
        }
        // Every write path (prompt, prewarm, open) funnels through here.
        self.refuse_foreign(session_path)?;
        if chat.only_looks() && self.known_held(session_path) {
            return Err(HELD.to_string());
        }
        // Before a warm child is given up for it.
        let cwd = self.session_cwd(session_path)?;
        self.clear_of_writers(session_path).await?;
        // One whose switch here went unanswered did arrive.
        if let Some(child) = self.child(session_path) {
            return Ok(Ready {
                child,
                session: session_path.to_string(),
            });
        }
        // What a new chat starts with is omp's own default, which only an agent
        // that has not opened a chat yet still knows.
        let new = self.is_fresh(session_path);
        let director = crate::sessions::jsonl::is_director_session(Path::new(session_path));
        let mut spare = match director {
            true => None,
            false => self.take_spare(&cwd).await,
        };
        // Reuse before spawn: when the pool is at the cap and an idle child
        // exists, retarget it to this session instead of evicting + booting —
        // switch_session on a warm child costs 59-444 ms vs a 1.3-2.7 s boot
        // and adds zero memory. A retarget is morally a spawn for the TARGET
        // session, so it stays behind the ownership guard above. On any
        // failure we fall back to reserve+spawn (see retarget_idle).
        if spare.is_none()
            && !new
            && self.live_count() <= self.config.max_children
            && slots_free(
                self.occupied.load(Ordering::SeqCst),
                self.config.max_children,
            ) == 0
            && let Some(ready) = self.retarget_idle(chat, session_path, &cwd).await?
        {
            return Ok(ready);
        }
        // A spare may die after take_spare checked it. Only the first
        // attempt can have one. No prompt has been dispatched here.
        loop {
            if let Some(ready) = self
                .open_agent(chat, session_path, &cwd, new, spare.take())
                .await?
            {
                return Ok(ready);
            }
        }
    }

    /// None only when the spare exited during the switch. Go through the
    /// writer and ownership checks again before starting its replacement.
    async fn open_agent(
        &self,
        chat: &Chat,
        session_path: &str,
        cwd: &str,
        new: bool,
        spare: Option<Arc<Child>>,
    ) -> Result<Option<Ready>, String> {
        let boot_started = Instant::now();
        // From here the guard stops it, whatever this open ends with.
        let guard = spare.as_ref().map(|child| BootGuard(child));
        // The child that was to be switched may have landed here after all.
        self.clear_of_writers(session_path).await?;
        if let Some(child) = self.child(session_path) {
            return Ok(Some(Ready {
                child,
                session: session_path.to_string(),
            }));
        }
        self.refuse_foreign(session_path)?;
        let (child, booted) = match &spare {
            Some(child) => {
                // What it writes as it exits goes to this file from now on.
                *lock_poisoned(&child.session) = session_path.to_string();
                (Arc::clone(child), true)
            }
            None => {
                // Reservation taken here, after the ownership refusal (a refused open
                // must not consume a slot): counts this spawn against the cap while it
                // is still invisible to `children`; at most one retirement is attempted.
                //
                // Refusal is not failure. The at-cap path above already tried to
                // retarget a warm child; if that failed too, every child is busy or
                // freshly booted, and the honest answer is to say so rather than add a
                // 281 MiB process the operator did not budget for. /api/prompt holds
                // a send that gets this answer until a slot frees.
                let Some(reserved) = self.try_reserve().await else {
                    return Err(self.busy_error());
                };
                (self.spawn(cwd, session_path.to_string(), reserved)?, false)
            }
        };
        let _boot = guard.is_none().then(|| BootGuard(&child));
        // Declare ownership in the sidecar the moment the pid exists: a
        // second omp-pulse instance recognises our children ONLY through the
        // sidecar — their argv is `omp --mode rpc-ui`, which the guard's argv
        // layer deliberately skips — so declaring at spawn (not at boot
        // completion) closes the window where another writer could grab the
        // session mid-boot. Best-effort: the guard's other layers still
        // protect the file if the write fails, and finish_child withdraws the
        // claim if boot fails.
        let _ = crate::authority::owner::declare(session_path, child.pid, "rpc");
        let mut model_notice: Option<String> = None;
        let notice = &mut model_notice;
        let outcome = async {
            if !booted {
                self.introduce(&child).await?;
            }
            self.await_holder(&child, chat, session_path, RpcAccess::Boot)
                .await?;
            // From here omp has the file open, and it writes to it even to say
            // that it exits.
            self.refuse_foreign(session_path)?;
            let default_thinking = match new {
                true => self.default_thinking(&child).await?,
                false => None,
            };
            self.write_fresh(session_path)?;
            let switch = |extra: Value| {
                let mut params = json!({ "sessionPath": session_path });
                if let (Some(p), Value::Object(e)) = (params.as_object_mut(), extra) {
                    p.extend(e);
                }
                self.rpc_on(&child, "switch_session", params, SWITCH_SESSION_TIMEOUT)
            };
            let sw = match switch(Value::Null).await {
                Ok(sw) => sw,
                Err(e) => {
                    // WHY: rpc-ui disables omp's model fallback, so a session
                    // saved with a model this machine cannot restore (another
                    // host's provider) fails outright where the TUI would warn
                    // and keep the current model. Retry once, explicitly asking
                    // for the child's current model, and tell the phone.
                    let Some(saved) = unrestorable_model(&e) else {
                        return Err(e);
                    };
                    let state = self
                        .rpc_on(&child, "get_state", Value::Null, GET_STATE_TIMEOUT)
                        .await?;
                    let Some((provider, model_id)) = current_model(&state) else {
                        return Err(e);
                    };
                    let sw = switch(json!({ "provider": provider, "modelId": model_id })).await?;
                    *notice = model_restore_notice(saved, provider, model_id);
                    sw
                }
            };
            if sw.get("cancelled").and_then(|c| c.as_bool()) == Some(true) {
                return Err("switch_session was cancelled".to_string());
            }
            let state = self
                .rpc_on(&child, "get_state", Value::Null, GET_STATE_TIMEOUT)
                .await?;
            // WHY: a file without a thinking level opens on Auto, while a chat
            // that omp begins has the level of its model role. A new chat then
            // thought less than the same chat begun in a terminal (19.8.12).
            if let Some(level) = default_thinking
                && fresh::thinking_of(&state) != Some(&level)
            {
                self.rpc_on(
                    &child,
                    "set_thinking_level",
                    json!({ "level": level }),
                    rpc_timeout("set_thinking_level"),
                )
                .await?;
            }
            follow::landing(&state, session_path)
                .await
                .and_then(|session| {
                    // Taken between the question about the lease and the switch.
                    if chat.is_row() && session != session_path {
                        return Err(HELD.to_string());
                    }
                    Ok(session)
                })
        }
        .await;
        let outcome = outcome.and_then(|session| {
            metrics::inc("child_spawn");
            metrics::observe_ms("child_boot_ms", boot_started.elapsed().as_millis() as u64);
            self.register_child(&child, &session).map(|()| session)
        });
        match outcome {
            Ok(session) => {
                touch(&child);
                if booted {
                    follow::catch_up(&self.tx, &child, &session);
                }
                if session != session_path {
                    follow::note_copy(&child, session_path, &session);
                    crate::authority::owner::release(session_path, child.pid);
                    let _ = crate::authority::owner::declare(&session, child.pid, "rpc");
                    metrics::inc("child_opened_copy");
                    info!("omp continued {session_path} in a copy: {session}");
                }
                if let Some(message) = model_notice {
                    let (session, source) = child_bound_stamp(&child);
                    let _ = self.tx.send(ChildEvent::Event {
                        session,
                        event: json!({ "type": "notice", "message": message }),
                        source: Some(source),
                    });
                }
                // Routing does not refund or reacquire the physical charge.
                self.trim_to_cap().await;
                info!("child ready: {session}");
                Ok(Some(Ready {
                    child: Arc::clone(&child),
                    session,
                }))
            }
            Err(e) if crate::authority::guard::owned_by_terminal(&e) => {
                self.discard(&child, "the chat is open elsewhere");
                Err(e)
            }
            Err(_)
                if booted
                    && !child.alive.load(Ordering::SeqCst)
                    && !self.shutting_down.load(Ordering::SeqCst)
                    && let Some(owner) = &child.physical
                    && ensure_exited(owner, DELETED_EXIT_GRACE).await =>
            {
                Ok(None)
            }
            Err(e) => {
                self.kill(&child, "open failure", Exit::Unexpected);
                Err(e)
            }
        }
    }

    /// Wait out every process of ours that may still write this file: one that
    /// was told to stop and has not exited, or one whose switch to this file
    /// went unanswered.
    ///
    /// INVARIANT: one writer per session file. omp appends to it as it exits,
    /// so a replacement that was already writing could interleave with it.
    async fn clear_of_writers(&self, session_path: &str) -> Result<(), String> {
        let until = tokio::time::Instant::now() + settle::READY_TIMEOUT;
        loop {
            let undecided = lock_poisoned(&self.children)
                .values()
                .find(|child| lock_poisoned(&child.gate).may_be_on(session_path))
                .cloned();
            let Some(child) = undecided else { break };
            let bound = lock_poisoned(&child.session).clone();
            if settle::ready(&child, &bound, until).await == settle::Readiness::Unsettled {
                return Err(UNAVAILABLE.to_string());
            }
        }
        while let Some(owner) = self.physical.leaving(session_path) {
            if !ensure_exited(&owner, DELETED_EXIT_GRACE).await {
                return Err("agent process still shutting down; try again in a moment".to_string());
            }
        }
        Ok(())
    }

    /// What every agent is told once it has started, before it opens a chat.
    pub(super) async fn introduce(&self, child: &Arc<Child>) -> Result<(), String> {
        self.rpc_on(
            child,
            "negotiate_protocol",
            json!({ "protocolVersion": 2 }),
            NEGOTIATE_TIMEOUT,
        )
        .await?;
        self.enable_ask_dialog(child).await;
        // Gate subagent frames so the Agent Hub gets live lifecycle data.
        // Best-effort: a failure just means no hub events; never block open.
        // "progress", not "events": "events" also relays every subagent
        // `message_update` snapshot through the pipe, the parser and the WS
        // fan-out, and nothing reads `subagent_event` (the Agents sheet
        // polls get_subagents and reads the agents' files instead).
        let progress = json!({ "level": "progress" });
        if self
            .rpc_on(
                child,
                "set_subagent_subscription",
                progress,
                SUBSCRIBE_TIMEOUT,
            )
            .await
            .is_err()
        {
            warn!("set_subagent_subscription failed (non-fatal)");
        }
        Ok(())
    }

    /// The level that omp begins a chat with. The child has not opened one yet.
    async fn default_thinking(&self, child: &Arc<Child>) -> Result<Option<String>, String> {
        let state = self
            .rpc_on(child, "get_state", Value::Null, GET_STATE_TIMEOUT)
            .await?;
        Ok(fresh::thinking_of(&state).map(str::to_string))
    }

    /// Opt extensions using `ui.askDialog` into one structured `ask` request
    /// with an `answers` reply. Omp's native form surface in `rpc-ui` is
    /// separate: the built-in ask tool sends `form` on omp 19.x regardless of
    /// this flag. Older field-by-field `select` / `input` prompts still work
    /// if the child does not support the opt-in.
    pub(super) async fn enable_ask_dialog(&self, child: &Arc<Child>) {
        if self
            .rpc_on(
                child,
                "set_ask_dialog",
                json!({ "enabled": true }),
                SUBSCRIBE_TIMEOUT,
            )
            .await
            .is_err()
        {
            warn!("set_ask_dialog failed (non-fatal)");
        }
    }

    /// Publish only the still-running exact owner, never an ended boot or a
    /// replacement route. Lock order: routes -> gate -> owner -> binding.
    pub(super) fn register_child(&self, child: &Arc<Child>, session: &str) -> Result<(), String> {
        let mut map = lock_poisoned(&self.children);
        refuse_linked(session)?;
        let gate = lock_poisoned(&child.gate);
        if !child.alive.load(Ordering::SeqCst)
            || gate.phase != ChildPhase::Active
            || map
                .get(session)
                .is_some_and(|current| !Arc::ptr_eq(current, child))
        {
            return Err(child.boot_failure.get().cloned().unwrap_or_else(|| {
                "agent process ended or session route changed during boot".to_string()
            }));
        }
        let Some(owner) = &child.physical else {
            return Err("unregistered child cannot publish a session route".to_string());
        };
        let mut retired = None;
        owner
            .publish(|| {
                let mut binding = lock_poisoned(&child.session);
                if binding.as_str() != session {
                    retired = Some((binding.clone(), child_source_stamp(child)));
                    child.binding_epoch.fetch_add(1, Ordering::SeqCst);
                    lock_poisoned(&child.retained_agents)
                        .reset(child.binding_epoch.load(Ordering::SeqCst));
                    if !binding.is_empty() {
                        lock_poisoned(&child.feedback).clear();
                    }
                    *binding = session.to_string();
                }
                map.insert(session.to_string(), Arc::clone(child));
                child.unrouted_work.store(false, Ordering::SeqCst);
            })
            .ok_or_else(|| "agent process ended during boot".to_string())?;
        // What it said while it started, it said as the owner of the file it was
        // to open. Left standing, that made the next agent there a second owner,
        // and nothing could be sent to the chat until the daemon restarted.
        if let Some((from, source)) = retired
            && !from.is_empty()
        {
            let _ = self.tx.send(ChildEvent::Event {
                session: from,
                event: json!({"type": "session_binding_retired"}),
                source: Some(source),
            });
        }
        // The only path that grows the map from empty: wake a parked
        // maintenance ticker, and count the new child's work toward busy.
        self.child_added.notify_one();
        child.gate_changed();
        Ok(())
    }

    pub(super) fn spawn_ephemeral(
        &self,
        cwd: &str,
        reserved: Reservation,
    ) -> Result<(Arc<Child>, ephemeral::RequestScope), String> {
        self.spawn_ephemeral_for(cwd, reserved, EphemeralPurpose::Read)
    }

    pub(super) fn spawn_project_role_writer(
        &self,
        cwd: &str,
        reserved: Reservation,
    ) -> Result<(Arc<Child>, ephemeral::RequestScope), String> {
        self.spawn_ephemeral_for(cwd, reserved, EphemeralPurpose::ProjectRoles)
    }

    fn spawn_ephemeral_for(
        &self,
        cwd: &str,
        reserved: Reservation,
        purpose: EphemeralPurpose,
    ) -> Result<(Arc<Child>, ephemeral::RequestScope), String> {
        let (scope, ended) = ephemeral::request_scope();
        let child = self.spawn_inner(cwd, String::new(), reserved, Some((ended, purpose)))?;
        Ok((child, scope))
    }

    pub(super) fn spawn(
        &self,
        cwd: &str,
        session: String,
        reserved: Reservation,
    ) -> Result<Arc<Child>, String> {
        self.spawn_inner(cwd, session, reserved, None)
    }

    /// Where the sessions of a project are.
    ///
    /// omp's per-project session directory (session-paths.ts
    /// getDefaultSessionDirName). The old code passed the sessions ROOT
    /// itself as --session-dir, which overrode omp's per-project
    /// directory: every phone-created session landed DIRECTLY at the root,
    /// where scan_sessions hides root-level files and omp's own listing
    /// globs `*/*.jsonl` — invisible on BOTH surfaces (measured: 87 real
    /// sessions stranded there, largest 8.5 MB). Passing the encoded
    /// per-project directory files new sessions where every lister looks.
    pub(super) fn session_dir(&self, cwd: &str) -> std::path::PathBuf {
        crate::sessions::jsonl::project_session_dir(
            &self.config.sessions_root,
            cwd,
            &self.config.home,
        )
    }

    fn spawn_inner(
        &self,
        cwd: &str,
        session: String,
        reserved: Reservation,
        ephemeral: Option<(oneshot::Receiver<()>, EphemeralPurpose)>,
    ) -> Result<Arc<Child>, String> {
        let is_director = crate::sessions::jsonl::is_director_session(Path::new(&session));
        // Director's own sessions are in hidden folders beside the projects', so
        // that they never clutter the chat list and still resolve under the root.
        let session_dir = match Path::new(&session).parent() {
            Some(own) if is_director => own.to_path_buf(),
            _ => self.session_dir(cwd),
        };
        // Best-effort creation: an uncreatable directory must not fail the
        // spawn (a session the phone can reach is better than none) — fall
        // back to the root exactly like the old behaviour, and say so. The
        // startup refile will pick up anything that lands at the root again.
        let session_dir = match std::fs::create_dir_all(&session_dir) {
            Ok(()) => session_dir,
            Err(e) => {
                warn!(
                    path = %session_dir.display(),
                    error = %e,
                    "could not create per-project session dir; falling back to the sessions root"
                );
                self.config.sessions_root.clone()
            }
        };
        let mut cmd = tokio::process::Command::new(&self.config.omp_bin);
        // A headless RPC child must never present as a terminal pane occupant:
        // it inherits our environ, and under a herdr/kitty/tmux shell that
        // includes pane identity (HERDR_PANE_ID et al). The herdr-omp
        // extension activates on exactly those vars and reports the child's
        // session AS THE PANE'S session — poisoning the agent list (and our
        // oracle map) for the real TUI, and attributing the pane's omp pid as
        // owner of a file it never touched. Observed live: a test-daemon rpc
        // child inherited HERDR_PANE_ID and the smoke suite watched pid
        // 1927739 become "owner" of a /tmp fixture. kitty/tmux vars go too:
        // adoption resolves windows/panes from the same environ authority.
        for var in [
            "HERDR_ENV",
            "HERDR_PANE_ID",
            "HERDR_SOCKET_PATH",
            "HERDR_TAB_ID",
            "HERDR_WORKSPACE_ID",
            "HERDR_STARTUP_CWD",
            "HERDR_BIN_PATH",
            "KITTY_WINDOW_ID",
            "KITTY_LISTEN_ON",
            "TMUX",
            "TMUX_PANE",
            // Tern: per-pane/window routing and session-scoped hooks. Tern
            // picks its target from inherited TERN_PANE / TERN_WINDOW_KEY, so
            // keeping them lets a headless child impersonate the parent pane.
            // TERN_EXE, TERN_CONFIG_DIR and TERN_DAEMON_SOCKET stay: they are
            // binary/state choices, not identity, and a test harness relies on
            // them to point children at throwaway state.
            "TERN_PANE",
            "TERN_PANE_SOCKET",
            "TERN_WINDOW_KEY",
            "TERN_WINDOW_SOCKET",
            "TERN_IDENTITY",
            "TERN_ACP",
            "TERN_COMPLETE",
            "TERN_PROMPT_ENV",
            "TERN_PROMPT_FILE",
            "TERN_BLOB_DIR",
            "TERN_LENSES",
        ] {
            cmd.env_remove(var);
        }
        // Our children are driven over this stdio. The omp-pulse extension
        // loads in them too, and without this marker it would ALSO stream
        // their events over the desktop bridge — every token twice.
        cmd.env("OMP_PULSE_CHILD", "1");
        // Never leak the internal Director token into ordinary coding sessions.
        cmd.env_remove("OMP_PULSE_DIRECTOR_URL");
        cmd.env_remove("OMP_PULSE_DIRECTOR_TOKEN");
        cmd.env_remove("OMP_PULSE_DIRECTOR_SESSION");
        configure_project_role_writer(&mut cmd, ephemeral.as_ref().map(|(_, purpose)| *purpose));
        if self.config.child_lean_js {
            apply_lean_js_env(cmd.as_std_mut(), |key| std::env::var_os(key).is_some());
        }
        let state_dir = &self.config.paths.state_dir;
        // Temporary probes and unattended jobs never get the worker notebook.
        cmd.env_remove("OMP_PULSE_LIBRARY_DIR");
        if ephemeral.is_none() && !crate::sessions::jsonl::is_job_run(Path::new(&session)) {
            cmd.env("OMP_PULSE_LIBRARY_DIR", state_dir);
        }
        cmd.args(child_args(
            cwd,
            &session_dir,
            child_settings_overlay(state_dir).as_deref(),
            extension::materialize(state_dir).as_deref(),
        ));
        if is_director {
            // Isolate Director from user workspace LSPs/context files/extensions
            // and attach only the bundled Director orchestration extension.
            // The Director extension supplies the current approved rules each
            // turn. A second, startup-only copy can outlive a removal, and a
            // review must not get rules outside its bounded evidence packet.
            cmd.args([
                "--no-lsp",
                "--no-context-files",
                "--no-rules",
                "--no-extensions",
            ]);
            if let Some(director_ext) = extension::materialize_director(state_dir) {
                cmd.arg("-e").arg(director_ext);
            }
            // omp adds report_issue outside setActiveTools. A private review
            // or unattended job must not be able to file external reports.
            if crate::sessions::jsonl::is_job_run(Path::new(&session)) {
                cmd.env("PI_AUTO_QA", "0");
            }
            let base_url = self.director_base_url();
            cmd.env("OMP_PULSE_DIRECTOR_URL", base_url);
            cmd.env(
                "OMP_PULSE_DIRECTOR_TOKEN",
                lock_poisoned(&self.director_token).as_str(),
            );
            if !session.is_empty() {
                cmd.env("OMP_PULSE_DIRECTOR_SESSION", &session);
            }
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        // Own process group, so teardown reaches the MCP servers omp starts.
        // Signalling only omp's pid left them behind: an `azmcp` from a child
        // reaped 40 minutes earlier was still running under init, holding
        // ~150 MB, and every idle reap added another set.
        #[cfg(unix)]
        cmd.process_group(0);
        let model_inputs_at_spawn = ephemeral.is_none().then(|| self.model_inputs());
        let mut proc = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn omp rpc child: {e}"))?;
        // Transfer before any fallible setup. Registered ownership is durable
        // even if pipe extraction or a later boot/caller/monitor fails.
        let charge = reserved.retain();
        let pid = proc.id().map(|p| p as i32).unwrap_or(0);
        let (proc, physical, ephemeral, pipes) = if let Some((ended, _)) = ephemeral {
            let pipes = take_child_pipes(&mut proc);
            (Some(proc), None, Some((charge, ended)), pipes)
        } else {
            let pipes = take_child_pipes(&mut proc);
            let owner = self.physical.insert(Process::Started(proc), charge);
            (None, Some(owner), None, pipes)
        };
        let (stdin, stdout, stderr) = match pipes {
            Ok(pipes) => pipes,
            Err(error) => {
                if let Some(owner) = physical {
                    // Existing setup-error immediate-kill policy; only a
                    // successful owned wait can return this slot afterward.
                    owner.finish(Vec::new());
                    owner.request_stop(|process| process.start_kill().is_ok());
                    let registry = Arc::clone(&self.physical);
                    tokio::spawn(async move {
                        wait_registered(&registry, &owner).await;
                    });
                } else if let (Some((charge, _)), Some(mut proc)) = (ephemeral, proc) {
                    let _ = proc.start_kill();
                    tokio::spawn(async move {
                        if let Err(error) = ephemeral::release_on_reap(charge, proc.wait()).await {
                            warn!("ephemeral setup-failure wait() failed: {error}");
                        }
                    });
                }
                return Err(error);
            }
        };
        let child = Arc::new(Child {
            session: Mutex::new(session.clone()),
            came_from: Mutex::new(Vec::new()),
            pid,
            source_id: self.next_source_id.fetch_add(1, Ordering::SeqCst),
            binding_epoch: AtomicU64::new(1),
            source_sequence: AtomicU64::new(0),
            process_start: crate::authority::session_state::process_start_time(pid)
                .unwrap_or_else(crate::authority::session_state::now_ms),
            cwd: cwd.to_string(),
            changed_folder: AtomicBool::new(false),
            model_inputs_at_spawn,
            helper: extension::version(is_director),
            proc: Mutex::new(proc),
            physical,
            stdin: Arc::new(AsyncMutex::new(stdin)),
            alive: AtomicBool::new(true),
            unrouted_work: AtomicBool::new(true),
            tells_queue: AtomicBool::new(false),
            streaming: AtomicBool::new(false),
            compacting: AtomicBool::new(false),
            background_since: AtomicU64::new(0),
            btw_since: AtomicU64::new(0),
            loop_since: AtomicU64::new(0),
            loop_held_since: AtomicU64::new(0),
            call: Mutex::default(),
            active_prompt: Mutex::new(PromptLifecycle::Idle),
            last_active: AtomicU64::new(now_ms()),
            spawned_at: AtomicU64::new(now_ms()),
            last_viewed: AtomicU64::new(now_ms()),
            session_name: Mutex::new(String::new()),
            model: Mutex::new(String::new()),
            configured_thinking: Mutex::new(None),
            model_fallback: Mutex::new(None),
            retained_agents: Mutex::new(agents::RetainedAgents::new(1)),
            message_count: Mutex::new(0),
            context_percent: Mutex::new(None),
            gate: Mutex::new(ChildGate::default()),
            pending_ui: Mutex::new(HashMap::new()),
            boot_failure: OnceLock::new(),
            dialog_scope: Mutex::new(None),
            ask_call: Mutex::new(None),
            tree_cancel: Mutex::new(TreeCancellation::default()),
            feedback: Mutex::new(crate::omp::ui_feedback::Feedback::default()),
            extension_replies: Mutex::new(HashMap::new()),
            extension_ready: AtomicBool::new(false),
            chunks: Mutex::new(HashMap::new()),
            hush: Notify::new(),
            silence: Mutex::new(None),
            busy_wake: Arc::clone(&self.busy_wake),
            doubt: Notify::new(),
            settled: Notify::new(),
        });
        {
            let mut work = lock_poisoned(&self.work_children);
            work.retain(|weak| {
                weak.upgrade()
                    .is_some_and(|child| child.alive.load(Ordering::SeqCst))
            });
            work.push(Arc::downgrade(&child));
        }
        child.busy_may_have_changed();
        self.spawn_monitor(Arc::clone(&child), Output::new(stdout, stderr), ephemeral);
        info!(pid, session, cwd, "spawned child");
        Ok(child)
    }

    fn spawn_monitor(
        &self,
        child: Arc<Child>,
        output: Output,
        ephemeral: Option<(ephemeral::RetainedCharge, oneshot::Receiver<()>)>,
    ) {
        if let Some((charge, ended)) = ephemeral {
            let tx = self.tx.clone();
            let children = Arc::clone(&self.children);
            tokio::spawn(async move {
                let owner = ephemeral::Owner::new(charge, |reason: &str| {
                    let exit = if reason == "monitor panic" {
                        Exit::Unexpected
                    } else {
                        Exit::Planned
                    };
                    {
                        let mut gate = lock_poisoned(&child.gate);
                        gate.phase = ChildPhase::Terminating;
                        gate.intended_exit = Some(exit);
                        let _ = term_proc(&child);
                    }
                    finish_child(&tx, &children, &child, reason, exit);
                });
                let monitor = monitor_loop(
                    tx.clone(),
                    children.clone(),
                    child.clone(),
                    output,
                    Some(&owner),
                );
                let monitor = monitor.map(|_| ());
                if let Err(payload) = ephemeral::supervise(&owner, ended, monitor).await {
                    error!("ephemeral child monitor task panicked: {payload:?}");
                }
            });
            return;
        }
        tokio::spawn(settle::settler(
            self.tx.clone(),
            Arc::clone(&self.children),
            Arc::clone(&child),
        ));
        self.listen(child, output);
    }

    /// Read what a registered child says until it exits or is handed over.
    pub(super) fn listen(&self, child: Arc<Child>, output: Output) {
        let tx = self.tx.clone();
        let children = Arc::clone(&self.children);
        let physical = Arc::clone(&self.physical);
        tokio::spawn(async move {
            // Panic guard: a monitor panic must never leak a live child.
            let fut = std::panic::AssertUnwindSafe(
                monitor_loop(tx.clone(), children.clone(), child.clone(), output, None).boxed(),
            );
            match fut.catch_unwind().await {
                Ok(monitor::End::Exited) => {}
                Ok(monitor::End::Silenced) => return,
                Err(payload) => {
                    error!("child monitor task panicked: {payload:?}");
                    {
                        let mut gate = lock_poisoned(&child.gate);
                        gate.phase = ChildPhase::Terminating;
                        let _ = term_proc(&child);
                    }
                    finish_child(&tx, &children, &child, "monitor panic", Exit::Unexpected);
                }
            }
            if let Some(owner) = &child.physical {
                wait_registered(&physical, owner).await;
            }
        });
    }

    /// cwd for a child: the session header's `cwd`, or $HOME when it names
    /// none. Refused when that folder is gone: omp will not switch to a
    /// session recorded for another folder, so a child booted in $HOME instead
    /// was killed half a second later, on every focus of the message box, and
    /// the phone could only say that the agent had stopped unexpectedly.
    ///
    /// Refused too when the file is gone (see fresh.rs).
    pub(super) fn session_cwd(&self, session_path: &str) -> Result<String, String> {
        let file = Path::new(session_path);
        let cwd = if file.exists() {
            crate::sessions::jsonl::parse_header(file).cwd
        } else {
            let made_here = self.fresh_cwd(session_path);
            Some(
                made_here
                    .ok_or("This chat is no longer on the computer. It was moved or deleted.")?,
            )
        };
        match cwd {
            Some(cwd) if Path::new(&cwd).is_dir() => Ok(cwd),
            Some(_) => Err("working directory no longer exists".to_string()),
            None => Ok(self.config.home.to_string_lossy().into_owned()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_during_open_releases_the_writer_and_only_slot() {
        use std::os::unix::fs::PermissionsExt;

        let mut manager = super::super::tests::fixture_manager();
        let root = std::env::temp_dir().join(format!(
            "pulse-cancel-boot-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir(&root).unwrap();
        let cfg = Arc::make_mut(&mut manager.config);
        cfg.max_children = 1;
        cfg.home = root.clone();
        cfg.sessions_root = root.join("sessions");
        cfg.state_dir = root.join("state");
        Arc::make_mut(&mut cfg.paths).state_dir = cfg.state_dir.clone();
        cfg.omp_bin = root.join("wait-for-input");
        // Never answer negotiation, regardless of the RPC flags passed in.
        std::fs::write(&cfg.omp_bin, "#!/bin/sh\nexec /bin/cat >/dev/null\n").unwrap();
        std::fs::set_permissions(&cfg.omp_bin, std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = root.join("existing.jsonl");
        std::fs::write(&path, b"{\"type\":\"session\"}\n").unwrap();
        let session = path.to_str().unwrap();
        let home = root.canonicalize().unwrap();
        let new = manager.name_chat(home.to_str().unwrap(), None, StartWith::default());
        for session in [session, &new] {
            let mut request = Box::pin(super::super::tests::open(&manager, session));
            let child = loop {
                assert!(futures_util::poll!(&mut request).is_pending());
                let started = lock_poisoned(&manager.work_children)
                    .iter()
                    .filter_map(std::sync::Weak::upgrade)
                    .find(|child| child.alive.load(Ordering::SeqCst));
                match started {
                    Some(child) => break child,
                    None => tokio::time::sleep(Duration::from_millis(5)).await,
                }
            };
            assert_eq!(
                crate::authority::owner::lookup(session).unwrap().pid,
                child.pid
            );
            drop(request);
            assert!(lock_poisoned(&manager.opening).is_empty());
            assert!(await_reaped(&child, Duration::from_secs(3)).await);
            assert!(crate::authority::owner::lookup(session).is_none());
            assert!(!Path::new(&format!("{session}.owner")).exists());
            assert_eq!(manager.occupied.load(Ordering::SeqCst), 0);
            assert!(!manager.any_busy());
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a_chat_whose_folder_is_gone_says_so_without_booting_an_agent() {
        let mut manager = super::super::tests::fixture_manager();
        let root = crate::paths::testenv::scratch("gone-folder");
        let cfg = Arc::make_mut(&mut manager.config);
        cfg.max_children = 1;
        cfg.home = root.clone();
        cfg.omp_bin = root.join("must-not-spawn");
        let path = root.join("chat.jsonl");
        let header = json!({"type": "session", "id": "s1", "cwd": root.join("deleted-checkout")});
        std::fs::write(&path, format!("{header}\n")).unwrap();
        assert_eq!(
            super::super::tests::open(&manager, path.to_str().unwrap())
                .await
                .unwrap_err(),
            "working directory no longer exists"
        );
        assert_eq!(manager.occupied.load(Ordering::SeqCst), 0);
        assert!(lock_poisoned(&manager.work_children).is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_the_isolated_child_can_advertise_project_role_writes() {
        for (purpose, expected) in [
            (None, "0"),
            (Some(EphemeralPurpose::Read), "0"),
            (Some(EphemeralPurpose::ProjectRoles), "1"),
        ] {
            let mut command = tokio::process::Command::new("omp");
            command.env("OMP_PULSE_PROJECT_ROLES", "1");
            configure_project_role_writer(&mut command, purpose);
            let inner = command.as_std();
            assert!(inner.get_envs().any(|(key, value)| {
                key == "OMP_PULSE_PROJECT_ROLES" && value.is_some_and(|value| value == expected)
            }));
            let args: Vec<_> = inner.get_args().collect();
            if expected == "1" {
                assert_eq!(args, ["--no-session", "--no-extensions"]);
            } else {
                assert!(args.is_empty());
            }
        }
    }

    #[test]
    fn missing_assistant_metadata_still_retries_without_showing_placeholder_model_names() {
        let notice = |id: &str| {
            let error = format!("Could not restore model {id}.");
            model_restore_notice(unrestorable_model(&error).unwrap(), "local", "current")
        };
        // Never named a model: there is nothing to report.
        assert_eq!(notice("undefined/undefined"), None);
        for id in ["null/fixture", "provider/undefined", "/x"] {
            assert_eq!(
                notice(id).as_deref(),
                Some("This chat has incomplete model details. Using local/current.")
            );
        }
        assert_eq!(
            notice("host/team/fixture").as_deref(),
            Some("host/team/fixture isn't available here. Using local/current.")
        );
    }

    #[test]
    fn only_an_unrestorable_model_retries_with_the_current_model() {
        assert_eq!(
            unrestorable_model("Could not restore model anthropic/fixture"),
            Some("anthropic/fixture")
        );
        assert_eq!(
            unrestorable_model("rpc error: Could not restore model: openai/gpt-x."),
            Some("openai/gpt-x")
        );
        assert_eq!(unrestorable_model("Session file not found"), None);
        assert_eq!(unrestorable_model("Could not restore model"), None);
        let state = json!({"model": {"provider": "google", "id": "gemini"}});
        assert_eq!(current_model(&state), Some(("google", "gemini")));
        assert_eq!(current_model(&json!({"model": null})), None);
    }

    #[test]
    fn child_args_add_overlay_and_extension_only_when_written() {
        let dir = Path::new("/sessions/--p--");
        let base: Vec<String> = [
            "--mode",
            "rpc-ui",
            "--cwd",
            "/p",
            "--no-title",
            "--session-dir",
            "/sessions/--p--",
        ]
        .map(String::from)
        .to_vec();
        let strings = |args: Vec<std::ffi::OsString>| -> Vec<String> {
            args.into_iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect()
        };
        assert_eq!(strings(child_args("/p", dir, None, None)), base);
        let mut full = base.clone();
        full.extend(["--config", "/s/o.yml", "-e", "/s/ext.ts"].map(String::from));
        assert_eq!(
            strings(child_args(
                "/p",
                dir,
                Some(Path::new("/s/o.yml")),
                Some(Path::new("/s/ext.ts"))
            )),
            full
        );
        let mut ext_only = base;
        ext_only.extend(["-e", "/s/ext.ts"].map(String::from));
        assert_eq!(
            strings(child_args("/p", dir, None, Some(Path::new("/s/ext.ts")))),
            ext_only
        );
    }

    #[test]
    fn lean_js_env_sets_jsc_options_unless_the_daemon_env_has_them() {
        let explicit = |cmd: &std::process::Command| -> Vec<(String, String)> {
            cmd.get_envs()
                .map(|(k, v)| {
                    (
                        k.to_string_lossy().into_owned(),
                        v.map(|v| v.to_string_lossy().into_owned())
                            .unwrap_or_default(),
                    )
                })
                .collect()
        };
        let mut cmd = std::process::Command::new("omp");
        apply_lean_js_env(&mut cmd, |_| false);
        let set = explicit(&cmd);
        for (key, value) in LEAN_JS_ENV {
            assert!(
                set.contains(&(key.to_string(), value.to_string())),
                "{key} not set: {set:?}"
            );
        }
        // An inherited value (e.g. an operator's `=0`) is left to pass through.
        let mut cmd = std::process::Command::new("omp");
        apply_lean_js_env(&mut cmd, |key| {
            key == "BUN_JSC_useEagerCodeBlockJettisonTiming"
        });
        let set = explicit(&cmd);
        assert!(
            set.iter()
                .any(|(k, _)| k == "BUN_JSC_useUnlinkedCodeBlockJettisoning")
        );
        assert!(
            !set.iter()
                .any(|(k, _)| k == "BUN_JSC_useEagerCodeBlockJettisonTiming")
        );
    }
}
