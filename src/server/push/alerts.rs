//! Feeds [`super::policy`] with what omp reports, and carries out what it
//! decides.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, MutexGuard};
use std::time::Duration;

use serde_json::Value;
use tokio::task::{AbortHandle, JoinHandle, JoinSet};
use tokio::time::Instant;
use tracing::{info, warn};

use super::policy::{Alert, Effect, Event, Policy, Reason, Run, Ticket};
use super::webpush::push_payload;
use super::{AckState, Push, or_unrecorded, summarise_assistant};
use crate::authority::session_state::SourceIdentity;
use crate::omp::ui_dialog;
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

/// How long the computer's keyboard and pointer have been left alone, when that
/// can be told.
pub(super) type Idle = Box<dyn Fn() -> Option<Duration> + Send + Sync>;
/// Longest wait for that answer. A display server that hangs must not hold an
/// alert back.
const IDLE_TIMEOUT: Duration = Duration::from_secs(2);
/// Longest that a daemon which is stopping waits for its last alerts to go out.
/// They are in the inbox by then, and a restart must not hang on a push service.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
/// How long an alert that a daemon did not get to is still told by the next one.
/// A computer that loses power on a Friday must not ring on Monday. For the
/// turns that an omp in a terminal finished meanwhile, `UNHEARD_END_MS` in
/// extensions/pulse-control-stream.ts is the same limit.
const STILL_NEWS: Duration = Duration::from_secs(600);

/// The policy, the one timer that wakes it, and what carrying out its decisions
/// takes.
#[derive(Default)]
pub(super) struct Alerts {
    policy: Policy,
    timer: Option<(Instant, AbortHandle)>,
    /// The inbox record of each ticket that may still need it.
    records: HashMap<Ticket, String>,
    /// The decisions being carried out. The next ones wait for them, as an
    /// answer has to find the alert it takes back.
    work: Option<JoinHandle<()>>,
    /// Pushes under way.
    sends: JoinSet<()>,
}

impl Push {
    /// The router accepted `event` from the owner of `session`. `open` lists the
    /// questions that owner is still asking: a run that ends takes its own with
    /// it, and says no more about them.
    pub fn observe(
        self: &Arc<Self>,
        session: &str,
        owner: &SourceIdentity,
        event: &Value,
        open: impl FnOnce() -> Vec<Value>,
    ) {
        let still_open = ends_a_run(event).then(|| Event::StillOpen(unanswered(&open())));
        let event = reading(event);
        if still_open.is_none() && event.is_none() {
            return;
        }
        if matches!(event, Some(Event::Started)) {
            // Whoever sent the agent on has seen what it did, and the end of
            // this turn is what there is to check next.
            self.checked(session, false);
        }
        self.decide(|policy, now| {
            let events = still_open.into_iter().chain(event);
            events
                .flat_map(|event| policy.observe(now, session, owner, event))
                .collect()
        });
    }

    /// `owner` no longer runs `session`.
    pub fn owner_gone(self: &Arc<Self>, session: &str, owner: &SourceIdentity) {
        let left = Event::Left(Reason::SessionClosed);
        self.decide(|policy, now| policy.observe(now, session, owner, left));
    }

    /// The router fell behind, and what it missed is gone. `asking` is every
    /// chat with an open question, who runs it and the questions.
    pub fn events_lost(self: &Arc<Self>, asking: &[(String, SourceIdentity, Vec<Value>)]) {
        let open = asking
            .iter()
            .map(|(session, _, questions)| (session.clone(), unanswered(questions)))
            .collect();
        self.decide(|policy, now| {
            let mut effects = policy.events_lost(now, &open);
            for (session, owner, questions) in asking {
                for event in questions.iter().filter_map(reading) {
                    effects.extend(policy.observe(now, session, owner, event));
                }
            }
            effects
        });
    }

    /// Whether the user is told if the background work that `session` waits for
    /// ends with this daemon or its agent.
    pub fn would_miss_work(&self, session: &str) -> bool {
        self.alerts().policy.would_miss_work(session)
    }

    /// The chats with a run that is not over, as far as is known here.
    pub fn open_runs(&self) -> Vec<String> {
        self.alerts().policy.open_runs()
    }

    /// How those runs stand, by the word of their owners. Asked once the router
    /// has dealt with what was left after it fell behind: the end of a turn that
    /// was among the lost was never told.
    pub fn runs_are(self: &Arc<Self>, runs: &HashMap<String, Run>) {
        self.decide(|policy, now| policy.runs_are(now, runs));
    }

    /// Settle what the last daemon left open. Its questions leave every phone:
    /// those of its own agents died with it, and a desktop omp asks its open ones
    /// again once it links up, under new ids, so the one-tap answers of the old
    /// alerts lead nowhere. What it had not got through to every browser, and a
    /// finished turn that it was holding back when it was killed, is told while it
    /// is news.
    ///
    /// Alerts whose agents came along ([`Push::resume`]) are not among these.
    pub fn take_over(self: &Arc<Self>) {
        let kept: HashSet<String> = self.alerts().records.values().cloned().collect();
        let mut old = self.inbox.unread(KIND_NEEDS_INPUT);
        old.retain(|record| !kept.contains(record));
        let mut held_back = self.inbox.held_back();
        held_back.retain(|(record, _)| !kept.contains(record));
        let mut unsent = self.inbox.unsent(STILL_NEWS);
        let is_kept = |alert: &Value| {
            alert["notificationId"]
                .as_str()
                .is_some_and(|id| kept.contains(id))
        };
        unsent.retain(|alert| alert["kind"] != KIND_NEEDS_INPUT || is_kept(alert));
        let push = Arc::clone(self);
        self.then(async move {
            if !old.is_empty() {
                push.withdraw(old).await;
            }
            for alert in unsent {
                info!(record = record_id(&alert), "alert is sent again");
                push.send_alert(alert);
            }
            for (record, age) in held_back {
                let told = if age <= STILL_NEWS {
                    push.inbox.announce(&record).await
                } else {
                    push.inbox.keep_quiet(&record).await.map(|()| None)
                };
                match told {
                    Ok(Some(alert)) => {
                        crate::metrics::inc("alert_sent");
                        push.send_alert(alert);
                    }
                    Ok(None) => info!(record, ?age, "no alert, as it was read or is no news"),
                    Err(error) => warn!(error, "a finished turn is listed, and was not told"),
                }
            }
        });
    }

    /// What the next daemon needs to go on telling about the same agents.
    pub fn carry(&self) -> Value {
        let alerts = self.alerts();
        let records: Vec<(&Ticket, &String)> = alerts.records.iter().collect();
        serde_json::json!({ "policy": alerts.policy, "records": records })
    }

    /// Go on from what the last daemon knew. Before [`Push::take_over`].
    pub fn resume(self: &Arc<Self>, carried: Value) {
        #[derive(serde::Deserialize)]
        struct Carried {
            policy: Policy,
            records: Vec<(Ticket, String)>,
        }
        match serde_json::from_value::<Carried>(carried) {
            Ok(carried) => {
                {
                    let mut alerts = self.alerts();
                    alerts.policy = carried.policy;
                    alerts.policy.resume(Instant::now());
                    let open: HashSet<Ticket> = alerts.policy.open_tickets().collect();
                    let records = carried.records.into_iter();
                    alerts.records = records.filter(|(at, _)| open.contains(at)).collect();
                }
                // Sets the alarm.
                self.decide(|policy, now| policy.due(now));
            }
            Err(error) => warn!(%error, "open questions are asked again"),
        }
    }

    /// The daemon is stopping: tell now what could not be told later.
    pub fn close(self: &Arc<Self>) {
        self.decide(|policy, now| policy.close(now));
    }

    /// Give what is still on its way out a moment.
    pub async fn closed(&self) {
        let all_sent = async {
            // Each piece of work waits for the last, so the newest ends them all.
            let work = self.alerts().work.take();
            if let Some(work) = work {
                let _ = work.await;
            }
            let mut sends = std::mem::take(&mut self.alerts().sends);
            while sends.join_next().await.is_some() {}
        };
        if tokio::time::timeout(CLOSE_TIMEOUT, all_sent).await.is_err() {
            warn!("stopping before every alert has been sent");
        }
    }

    fn alerts(&self) -> MutexGuard<'_, Alerts> {
        self.alerts.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Take one step of the policy, set its next alarm and have its decisions
    /// carried out.
    fn decide(self: &Arc<Self>, step: impl FnOnce(&mut Policy, Instant) -> Vec<Effect>) {
        let mut alerts = self.alerts();
        let effects = step(&mut alerts.policy, Instant::now());
        let next = alerts.policy.next_deadline();
        if alerts.timer.as_ref().map(|(at, _)| *at) != next {
            if let Some((_, timer)) = alerts.timer.take() {
                timer.abort();
            }
            alerts.timer = next.map(|at| (at, self.wake_at(at)));
        }
        if effects.is_empty() {
            return;
        }
        let push = Arc::clone(self);
        alerts.then(async move {
            for effect in effects {
                push.carry_out(effect).await;
            }
        });
    }

    fn then(&self, work: impl Future<Output = ()> + Send + 'static) {
        self.alerts().then(work);
    }

    /// Push without waiting for it: a push service can take seconds to answer.
    fn send(&self, push: impl Future<Output = ()> + Send + 'static) {
        let sends = &mut self.alerts().sends;
        while sends.try_join_next().is_some() {}
        sends.spawn(push);
    }

    /// Nothing the agent has finished in `session` so far needs checking.
    fn checked(self: &Arc<Self>, session: &str, tell: bool) {
        let push = Arc::clone(self);
        let session = session.to_owned();
        // After what was decided before: the record may still be on its way.
        self.alerts()
            .then(async move { push.settle(&session, tell).await });
    }

    async fn settle(&self, session: &str, tell: bool) {
        if let Err(error) = self.inbox.settle(session, tell).await {
            warn!(?error, "a finished turn stays on the list to check");
        }
    }

    /// `ids` are about to be marked read. A finished turn among them that only
    /// answered needs no checking then: the reply was all of it.
    pub async fn read_through(self: &Arc<Self>, ids: &[String]) {
        let sessions = self.inbox.to_check(ids);
        if sessions.is_empty() {
            return;
        }
        let answers = crate::task::spawn_blocking(move || {
            let mut answers = sessions;
            answers.retain(|session| !jsonl::newest_turn_made_something(Path::new(session)));
            answers
        });
        for session in answers.await.unwrap_or_default() {
            // The read that follows is the change clients hear of.
            self.settle(&session, false).await;
        }
    }

    fn send_alert(self: &Arc<Self>, notification: Value) {
        let push = Arc::clone(self);
        self.send(async move { push.deliver_alert(&notification).await });
    }

    fn wake_at(self: &Arc<Self>, at: Instant) -> AbortHandle {
        let push = Arc::downgrade(self);
        crate::task::spawn(async move {
            tokio::time::sleep_until(at).await;
            if let Some(push) = push.upgrade() {
                push.decide(|policy, now| policy.due(now.max(at)));
            }
        })
        .abort_handle()
    }

    async fn carry_out(self: &Arc<Self>, effect: Effect) {
        match effect {
            Effect::Alert {
                ticket,
                session,
                alert,
            } => self.tell(ticket, session, alert).await,
            Effect::Record {
                ticket,
                session,
                alert,
            } => {
                let listed = self.inbox.record_quietly(payload(&session, alert)).await;
                match listed.as_ref().map(record_id) {
                    Ok(Some(record)) => {
                        self.alerts().records.insert(ticket, record.to_owned());
                    }
                    Ok(None) => {}
                    Err(error) => warn!(error, "a finished turn is not listed yet"),
                }
            }
            Effect::Silent {
                ticket,
                session,
                reason,
            } => {
                silent(ticket, &session, reason);
                if reason == Reason::AtComputer {
                    self.checked(&session, true);
                }
                let listed = self.alerts().records.remove(&ticket);
                if let Some(listed) = listed
                    && let Err(error) = self.inbox.keep_quiet(&listed).await
                {
                    warn!(error, "a turn that was not told may be after a restart");
                }
            }
            Effect::Withdraw(ticket) => {
                let record = self.alerts().records.remove(&ticket);
                if let Some(record) = record {
                    crate::metrics::inc("alert_withdrawn");
                    info!(?ticket, "alert withdrawn");
                    self.withdraw(vec![record]).await;
                }
            }
            Effect::Look(ticket) => {
                let push = Arc::clone(self);
                crate::task::spawn(async move {
                    let idle = push.idle_time().await;
                    push.decide(|policy, now| policy.looked(now, ticket, idle));
                });
            }
        }
    }

    async fn tell(self: &Arc<Self>, ticket: Ticket, session: String, alert: Alert) {
        let kind = alert.kind;
        let payload = payload(&session, alert);
        let listed = self.alerts().records.remove(&ticket);
        let recorded = match &listed {
            None => self.inbox.record(payload.clone()).await.map(Some),
            // Listed without a sound so far, or the alert of another question
            // took its place on the phone and is gone.
            Some(record) => self.inbox.announce(record).await,
        };
        let notification = match recorded {
            Ok(Some(notification)) => Ok(notification),
            // Read in the meantime, so there is nothing left to tell.
            Ok(None) => {
                silent(ticket, &session, Reason::Read);
                self.remember_question(ticket, kind, listed);
                self.decide(|policy, now| policy.already_read(now, ticket));
                return;
            }
            Err(e) => Err(e),
        };
        let notification = or_unrecorded(notification, payload);
        crate::metrics::inc("alert_sent");
        info!(%session, ?ticket, kind, "alert");
        self.remember_question(ticket, kind, record_id(&notification).map(str::to_owned));
        self.send_alert(notification);
    }

    /// An answer takes the question's notification back. A stop that has been
    /// told stays told.
    fn remember_question(&self, ticket: Ticket, kind: &str, record: Option<String>) {
        if kind == KIND_NEEDS_INPUT
            && let Some(record) = record
        {
            self.alerts().records.insert(ticket, record);
        }
    }

    /// Take questions that need no answer any more off every phone.
    async fn withdraw(self: &Arc<Self>, records: Vec<String>) {
        // What was read has been taken down by that. An iPhone puts up a note
        // for every push, so a needless one is seen.
        let unread = |record: &&String| self.inbox.standing(record).unread;
        let shown: Vec<String> = records.iter().filter(unread).cloned().collect();
        let daemon = self.inbox.daemon_id();
        let dismissed = self
            .inbox
            .acknowledge(&daemon, &records, AckState::Dismissed)
            .await;
        let mut views = match dismissed {
            Ok(ack) => ack.updated,
            Err(error) => {
                warn!(?error, "an answered question stays on the phone");
                return;
            }
        };
        views.retain(|view| shown.iter().any(|shown| record_id(view) == Some(shown)));
        let push = Arc::clone(self);
        self.send(async move { push.push_state(&views).await });
    }

    /// How long nobody has touched the computer, if that can be told in time.
    async fn idle_time(self: &Arc<Self>) -> Option<Duration> {
        let push = Arc::clone(self);
        let ask = async move {
            // Held until the answer comes, also when nobody waits for it any
            // more: a display server that hangs left a thread and a process
            // behind at every look, until nothing could be written or sent.
            let asking = Arc::clone(&push.asking).lock_owned().await;
            let idle = move || {
                let _asking = asking;
                (push.idle)()
            };
            crate::task::spawn_blocking(idle).await.ok()?
        };
        tokio::time::timeout(IDLE_TIMEOUT, ask).await.ok()?
    }
}

impl Alerts {
    /// Do `work` after all that was decided before it.
    fn then(&mut self, work: impl Future<Output = ()> + Send + 'static) {
        let earlier = self.work.take();
        self.work = Some(crate::task::spawn(async move {
            if let Some(earlier) = earlier {
                let _ = earlier.await;
            }
            work.await;
        }));
    }
}

fn payload(session: &str, alert: Alert) -> Value {
    let title = session_title(session);
    let mut payload = push_payload(&title, &alert.body, session, alert.kind, alert.req_id);
    if let Some(actions) = alert.quick_actions {
        payload["quickActions"] = actions;
    }
    payload
}

/// The inbox record a notification is about.
fn record_id(notification: &Value) -> Option<&str> {
    notification["notificationId"].as_str()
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
        Reason::EventsLost => "alert_silent_events_lost",
        Reason::Read => "alert_silent_read",
        Reason::Interrupted => "alert_silent_interrupted",
    });
    info!(%session, ?ticket, ?reason, "no alert");
}

/// Whether a run ends with `event`, taking its open questions with it.
fn ends_a_run(event: &Value) -> bool {
    match event.get("type").and_then(Value::as_str) {
        Some("prompt_result" | "session_settled") => true,
        Some("agent_end") => event.get("isTerminal") != Some(&Value::Bool(false)),
        _ => false,
    }
}

/// The ids of the questions nobody has answered. An answer that was handed to
/// omp keeps its question listed until omp has moved on.
fn unanswered(questions: &[Value]) -> Vec<String> {
    questions
        .iter()
        .filter(|question| is_unanswered(question))
        .filter_map(|question| question["id"].as_str())
        .map(str::to_owned)
        .collect()
}

fn is_unanswered(question: &Value) -> bool {
    question["pulseDelivery"] != "handoff"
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
        // Said for an agent that would not stop and was killed.
        "session_settled" if flag("synthetic") == Some(true) => Some(Event::Ended {
            command: None,
            aborted: true,
        }),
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
        // A cancel closes a question that omp gave up on (an abort, a timeout)
        // or that was answered on the computer. The other methods that are not
        // questions only draw something.
        "extension_ui_request" => match text("method") {
            Some("cancel") => Some(Event::Closed {
                id: text("targetId")?.to_owned(),
            }),
            method => {
                (ui_dialog::is_blocking(method) && is_unanswered(event)).then(|| Event::Asked {
                    id: text("id").unwrap_or_default().to_owned(),
                    alert: question(event),
                })
            }
        },
        // An answer from a phone has reached the child. The other phases say
        // that it is on its way, or that there is no telling.
        "extension_ui_response_ack" if text("phase") == Some("handoff") => Some(Event::Closed {
            id: text("id")?.to_owned(),
        }),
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

/// How long nobody has touched this computer. `None` when there is no telling (a
/// headless server, a Wayland desktop without an idle oracle, Windows, or
/// `OMP_PULSE_DESKTOP_PRESENCE=0`), so nothing is held back on a guess.
pub fn idle_time() -> Option<Duration> {
    let off = std::env::var("OMP_PULSE_DESKTOP_PRESENCE")
        .is_ok_and(|v| matches!(v.trim(), "0" | "false" | "off" | "no"));
    if off { None } else { input_idle() }
}

#[cfg(target_os = "linux")]
fn input_idle() -> Option<Duration> {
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
fn input_idle() -> Option<Duration> {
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
fn input_idle() -> Option<Duration> {
    None
}

#[cfg(test)]
mod tests;
