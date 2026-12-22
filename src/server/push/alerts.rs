//! Feeds [`super::policy`] with what omp reports, and carries out what it
//! decides.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::task::AbortHandle;
use tokio::time::Instant;
use tracing::info;

use super::policy::{Alert, Effect, Event, Policy, Reason, Ticket};
use super::{Push, summarise_assistant};
use crate::authority::session_state::SourceIdentity;
use crate::omp::{desktop, ui_dialog};
use crate::sessions::jsonl;

/// Push-kind names. The set is a contract with the phone: the service worker
/// and the Android app pick a notification's channel and actions by it.
pub const KIND_AGENT_END: &str = "agent_end";
pub const KIND_NEEDS_INPUT: &str = "needs_input";
pub const KIND_PROMPT_FAILED: &str = "prompt_failed";
pub const KIND_LINK_LOST: &str = "link_lost";
pub const KIND_CHILD_DIED: &str = "child_died";

/// Longest question a notification quotes.
const QUESTION_MAX_CHARS: usize = 120;

/// The computer is in use when its keyboard or pointer was touched this
/// recently.
const COMPUTER_IN_USE: Duration = Duration::from_secs(60);
/// How long someone at the computer has to answer a question there before the
/// phone is asked too.
const COMPUTER_ANSWER_GRACE: Duration = Duration::from_secs(30);

/// The policy, and the one timer that wakes it.
#[derive(Default)]
pub(super) struct Alerts {
    policy: Policy,
    timer: Option<(Instant, AbortHandle)>,
}

impl Push {
    /// The router accepted `event` from the owner of `session`.
    pub fn observe(self: &Arc<Self>, session: &str, owner: &SourceIdentity, event: &Value) {
        if let Some(event) = reading(event) {
            self.decide(|policy, now| policy.observe(now, session, owner, event));
        }
    }

    /// `owner` no longer runs `session`.
    pub fn owner_gone(self: &Arc<Self>, session: &str, owner: &SourceIdentity) {
        let left = Event::Left(Reason::SessionClosed);
        self.decide(|policy, now| policy.observe(now, session, owner, left));
    }

    /// Take one step of the policy, set its next alarm and carry out what it
    /// decided.
    fn decide(self: &Arc<Self>, step: impl FnOnce(&mut Policy, Instant) -> Vec<Effect>) {
        let effects = {
            let mut alerts = self.alerts.lock().unwrap_or_else(|p| p.into_inner());
            let effects = step(&mut alerts.policy, Instant::now());
            let next = alerts.policy.next_deadline();
            if alerts.timer.as_ref().map(|(at, _)| *at) != next {
                if let Some((_, timer)) = alerts.timer.take() {
                    timer.abort();
                }
                alerts.timer = next.map(|at| (at, self.wake_at(at)));
            }
            effects
        };
        for effect in effects {
            self.carry_out(effect);
        }
    }

    fn wake_at(self: &Arc<Self>, at: Instant) -> AbortHandle {
        let push = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::time::sleep_until(at).await;
            if let Some(push) = push.upgrade() {
                push.decide(|policy, now| policy.due(now.max(at)));
            }
        })
        .abort_handle()
    }

    fn carry_out(self: &Arc<Self>, effect: Effect) {
        match effect {
            Effect::Silent {
                ticket,
                session,
                reason,
            } => silent(ticket, &session, reason),
            Effect::Alert {
                ticket,
                session,
                alert,
            } => {
                let push = Arc::clone(self);
                tokio::spawn(async move {
                    if let Some(reason) = handled_at_the_computer(&session, alert.kind).await {
                        silent(ticket, &session, reason);
                        return;
                    }
                    crate::metrics::inc("alert_sent");
                    info!(%session, ?ticket, kind = alert.kind, "alert");
                    push.notify_with_actions(
                        &session,
                        &session_title(&session),
                        &alert.body,
                        alert.kind,
                        alert.req_id,
                        alert.quick_actions,
                    )
                    .await;
                });
            }
        }
    }
}

fn silent(ticket: Ticket, session: &str, reason: Reason) {
    crate::metrics::inc(match reason {
        Reason::Aborted => "alert_silent_aborted",
        Reason::Failed => "alert_silent_failed",
        Reason::Resumed => "alert_silent_resumed",
        Reason::TurnEnded => "alert_silent_turn_ended",
        Reason::QuestionOpen => "alert_silent_question_open",
        Reason::LinkLost => "alert_silent_link_lost",
        Reason::SessionClosed => "alert_silent_session_closed",
        Reason::Repeated => "alert_silent_repeated",
        Reason::AtComputer => "alert_silent_at_computer",
        Reason::Answered => "alert_silent_answered",
    });
    info!(%session, ?ticket, ?reason, "no alert");
}

/// What an omp event means for alerts: nothing for most, streaming tokens first
/// of all.
fn reading(event: &Value) -> Option<Event> {
    let text = |key: &str| event.get(key).and_then(Value::as_str);
    let flag = |key: &str| event.get(key).and_then(Value::as_bool);
    let command = || text("commandId").map(str::to_owned);
    match text("type")? {
        "agent_start" => Some(Event::Started),
        "agent_end" if flag("bridgeLost") == Some(true) => Some(Event::Left(Reason::LinkLost)),
        "agent_end" if flag("isTerminal").unwrap_or(true) => Some(Event::Ended {
            command: command(),
            aborted: text("stopReason") == Some("aborted"),
        }),
        // A turn is many requests, and the pauses between them are no news. In
        // these two the agent has stopped: it waits for background work, or
        // its desktop reconnected and says there is nothing left to do.
        "agent_end" => {
            let resumed = flag("bridgeResumed") == Some(true);
            if flag("awaitingAsyncWork") == Some(true) || flag("yielded") == Some(true) {
                Some(Event::Waiting { resumed })
            } else {
                resumed.then_some(Event::Settled)
            }
        }
        "session_settled" => Some(Event::Settled),
        "message_end" => {
            let message = event.get("message")?;
            // Only the agent's messages carry a stop reason. "error" is the
            // wire signal for a failed or refused one.
            match message.get("stopReason")?.as_str()? {
                "error" => Some(Event::Failed),
                "aborted" => Some(Event::Aborted { command: command() }),
                _ => Some(Event::Replied(summarise_assistant(message))),
            }
        }
        // A cancel resolves a dialog: omp's own (abort, timeout) or the
        // daemon's when a client answered it. The other methods that are not
        // questions only draw something.
        "extension_ui_request" => match text("method") {
            Some("cancel") => Some(Event::Closed),
            method => ui_dialog::is_blocking(method).then(|| Event::Asked(question(event))),
        },
        _ => None,
    }
}

/// The alert for a dialog: the question itself, never the method name. Every
/// request carries `method`, so trying it first made every alert read
/// "confirm".
fn question(request: &Value) -> Alert {
    let text = ui_dialog::question_text(request);
    Alert {
        kind: KIND_NEEDS_INPUT,
        body: text
            .as_deref()
            .unwrap_or("agent needs your input")
            .chars()
            .take(QUESTION_MAX_CHARS)
            .collect(),
        req_id: request_number(request),
        quick_actions: ui_dialog::quick_actions(request),
    }
}

/// The child's `extension_ui_request` id is a 16-hex-char snowflake STRING on
/// the wire (rpc-types.ts `Snowflake`), but the push contract carries a
/// numeric `reqId`: parsed here so a tap can land on the exact dialog. `None`
/// when the id is not numeric (the payload field is optional).
fn request_number(request: &Value) -> Option<u64> {
    let id = request.get("id")?.as_str()?;
    if id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
        u64::from_str_radix(id, 16).ok()
    } else {
        id.parse().ok()
    }
}

/// Human-readable title for a push: the session's title (the one it was
/// given, else its first prompt, as the list shows it), else the file name,
/// else the raw path.
pub fn session_title(session: &str) -> String {
    let path = Path::new(session);
    jsonl::display_title(path)
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| {
            path.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| session.to_string())
        })
}

/// Why the phone need not hear about something a desktop omp is showing: the
/// computer is in use. A question waits to see whether it is answered there.
async fn handled_at_the_computer(session: &str, kind: &str) -> Option<Reason> {
    if desktop::live_pid(session).is_none() || !computer_in_use().await {
        return None;
    }
    if kind != KIND_NEEDS_INPUT {
        return Some(Reason::AtComputer);
    }
    tokio::time::sleep(COMPUTER_ANSWER_GRACE).await;
    desktop::pending_dialogs(session)
        .is_empty()
        .then_some(Reason::Answered)
}

/// Whether someone is using the computer right now. Unknown counts as no (a
/// headless server, a Wayland desktop without an idle oracle, Windows, or
/// `OMP_PULSE_DESKTOP_PRESENCE=0`), so nothing is dropped on a guess.
async fn computer_in_use() -> bool {
    if std::env::var("OMP_PULSE_DESKTOP_PRESENCE")
        .is_ok_and(|v| matches!(v.trim(), "0" | "false" | "off" | "no"))
    {
        return false;
    }
    tokio::task::spawn_blocking(computer_idle)
        .await
        .ok()
        .flatten()
        .is_some_and(|idle| idle < COMPUTER_IN_USE)
}

#[cfg(target_os = "linux")]
fn computer_idle() -> Option<Duration> {
    std::env::var_os("DISPLAY")?;
    let out = std::process::Command::new("xprintidle").output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse()
        .ok()
        .map(Duration::from_millis)
}

#[cfg(target_os = "macos")]
fn computer_idle() -> Option<Duration> {
    let out = std::process::Command::new("ioreg")
        .args(["-c", "IOHIDSystem"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|line| {
            let (_, idle) = line.split_once("\"HIDIdleTime\" = ")?;
            idle.trim().parse().ok().map(Duration::from_nanos)
        })
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn computer_idle() -> Option<Duration> {
    None
}

#[cfg(test)]
mod tests;
