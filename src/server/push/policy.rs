//! What a phone is told about a chat, decided from what the chat's owner
//! reports.
//!
//! A pure state machine: the driver ([`super::alerts`]) says what happened and
//! when, and carries out the effects that come back, so every rule can be
//! tested without a clock, a file or a network.
//!
//! Every stop and every question gets a [`Ticket`], and a ticket ends in one
//! alert or in one named [`Reason`] for silence. Both are logged and counted:
//! "it never told me" could not be answered from a log that knew only what had
//! been sent.

use std::collections::HashMap;
use std::time::Duration;

use serde_json::Value;
use tokio::time::Instant;

use super::KIND_AGENT_END;
use crate::authority::session_state::SourceIdentity;

/// Questions asked this soon after an alert about one are covered by it: an
/// agent can open several at once, and they are one interruption.
const QUESTION_BURST: Duration = Duration::from_secs(30);

/// How long an agent that stopped may wait for work it left in the background
/// before the phone is told. Short work wakes it again and is no news. A dev
/// server never ends, and a chat with one running used to say nothing at all.
const BACKGROUND_WAIT: Duration = Duration::from_secs(120);
const STILL_RUNNING: &str = "Background work is still running.";

/// One stop or one question, until it is settled.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Ticket(u64);

/// Why a ticket ended without an alert.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    /// The user stopped the turn.
    Aborted,
    /// The turn failed, which the user asked not to be told.
    Failed,
    /// The agent went back to work.
    Resumed,
    /// The turn ended, which is told on its own.
    TurnEnded,
    /// The agent is waiting for an answer, which was asked on its own.
    QuestionOpen,
    /// The desktop omp went away and did not come back.
    LinkLost,
    /// Nobody runs the chat any more.
    SessionClosed,
    /// An alert has just gone out about this end, or this burst of questions.
    Repeated,
    /// Someone is using the computer the chat runs on.
    AtComputer,
    /// Answered at that computer before the phone was asked.
    Answered,
}

/// What a notification says.
#[derive(Clone, Debug, PartialEq)]
pub struct Alert {
    pub kind: &'static str,
    pub body: String,
    /// The question a tap should land on.
    pub req_id: Option<u64>,
    /// One-tap answers for the notification shade.
    pub quick_actions: Option<Value>,
}

/// What omp reported, as far as alerts care.
#[derive(Clone, Debug)]
pub enum Event {
    /// A run started.
    Started,
    /// A reply ended cleanly, with what it said, if anything.
    Replied(Option<String>),
    /// A reply failed or was refused.
    Failed,
    /// A reply was cut off by a stop.
    Aborted { command: Option<String> },
    /// The turn is over.
    Ended {
        command: Option<String>,
        aborted: bool,
    },
    /// The agent stopped, and work it left in the background may wake it.
    /// `resumed`: said again by a desktop omp that has just reconnected, so
    /// there is no telling since when.
    Waiting { resumed: bool },
    /// The owner has nothing left to do. It says so after the end of a turn,
    /// so it is news only when that end got lost on the way.
    Settled,
    /// The agent is blocked on a question.
    Asked(Alert),
    /// A question was answered, cancelled or withdrawn.
    Closed,
    /// The owner no longer runs the chat.
    Left(Reason),
}

/// What the driver has to do.
#[derive(Clone, Debug, PartialEq)]
pub enum Effect {
    Alert {
        ticket: Ticket,
        session: String,
        alert: Alert,
    },
    Silent {
        ticket: Ticket,
        session: String,
        reason: Reason,
    },
}

/// How a run's last reply ended, when not cleanly.
enum Cut {
    Failed,
    Aborted { command: Option<String> },
}

/// A stop that is told unless something overtakes it.
struct Stop {
    ticket: Ticket,
    at: Instant,
}

/// Everything remembered about one chat, dropped when its owner goes.
struct Chat {
    owner: SourceIdentity,
    gone: bool,
    /// The last clean reply, until the alert about the turn's end says it.
    reply: Option<String>,
    /// Kept until the turn ends or another run starts, however long background
    /// work holds the end back.
    cut: Option<Cut>,
    /// The agent stopped with background work running.
    waiting: bool,
    /// That stop, until it has been told or overtaken.
    stop: Option<Stop>,
    /// The turn's end was told without its own event, which may still come.
    end_told: bool,
    /// When a question was last alerted, until one is resolved.
    asked_at: Option<Instant>,
}

/// One call into the policy: what it is about, and what came of it.
struct Step<'a> {
    now: Instant,
    session: &'a str,
    tickets: &'a mut u64,
    effects: &'a mut Vec<Effect>,
}

impl Step<'_> {
    fn ticket(&mut self) -> Ticket {
        *self.tickets += 1;
        Ticket(*self.tickets)
    }

    fn alert(&mut self, ticket: Ticket, alert: Alert) {
        self.effects.push(Effect::Alert {
            ticket,
            session: self.session.to_owned(),
            alert,
        });
    }

    fn silent(&mut self, ticket: Ticket, reason: Reason) {
        self.effects.push(Effect::Silent {
            ticket,
            session: self.session.to_owned(),
            reason,
        });
    }
}

#[derive(Default)]
pub struct Policy {
    chats: HashMap<String, Chat>,
    /// Tickets given out so far.
    tickets: u64,
}

impl Policy {
    /// The owner of `session` reported `event`.
    pub fn observe(
        &mut self,
        now: Instant,
        session: &str,
        owner: &SourceIdentity,
        event: Event,
    ) -> Vec<Effect> {
        let mut effects = Vec::new();
        let mut step = Step {
            now,
            session,
            tickets: &mut self.tickets,
            effects: &mut effects,
        };
        let chat = self
            .chats
            .entry(session.to_owned())
            .or_insert_with(|| Chat::new(owner));
        if !same_owner(&chat.owner, owner) {
            // The process that left is not always the one the chat has now.
            if matches!(event, Event::Left(_)) {
                return effects;
            }
            // A chat's next process starts clean: a marker the last one left
            // behind must not silence it, nor its words be quoted.
            chat.observe(&mut step, Event::Left(Reason::SessionClosed));
            *chat = Chat::new(owner);
        }
        chat.observe(&mut step, event);
        if chat.gone {
            self.chats.remove(session);
        }
        effects
    }

    /// Decide what has waited long enough.
    pub fn due(&mut self, now: Instant) -> Vec<Effect> {
        let mut effects = Vec::new();
        for (session, chat) in &mut self.chats {
            chat.due(&mut Step {
                now,
                session,
                tickets: &mut self.tickets,
                effects: &mut effects,
            });
        }
        effects
    }

    /// When [`Policy::due`] is next needed.
    pub fn next_deadline(&self) -> Option<Instant> {
        self.chats
            .values()
            .filter_map(|chat| chat.stop.as_ref())
            .map(|stop| stop.at)
            .min()
    }
}

impl Chat {
    fn new(owner: &SourceIdentity) -> Self {
        Self {
            owner: owner.clone(),
            gone: false,
            reply: None,
            cut: None,
            waiting: false,
            stop: None,
            end_told: false,
            asked_at: None,
        }
    }

    fn observe(&mut self, step: &mut Step, event: Event) {
        match event {
            Event::Started => {
                // A new run supersedes the marker of one that died before its
                // end.
                self.cut = None;
                self.end_told = false;
                self.waiting = false;
                self.overtake(step, Reason::Resumed);
            }
            Event::Replied(reply) => {
                self.cut = None;
                if reply.is_some() {
                    self.reply = reply;
                }
            }
            Event::Failed => {
                self.cut = Some(Cut::Failed);
                self.reply = None;
            }
            Event::Aborted { command } => {
                self.cut = Some(Cut::Aborted { command });
                self.reply = None;
            }
            Event::Ended { command, aborted } => self.ended(step, command.as_deref(), aborted),
            Event::Waiting { resumed } => self.waits(step, resumed),
            // The background work is done and the end of the turn was lost on
            // the way, so nothing else will say so.
            Event::Settled => {
                if self.waiting {
                    self.ended(step, None, false);
                    self.end_told = true;
                }
            }
            Event::Asked(alert) => {
                let ticket = step.ticket();
                if self
                    .asked_at
                    .is_some_and(|at| step.now.duration_since(at) < QUESTION_BURST)
                {
                    step.silent(ticket, Reason::Repeated);
                } else {
                    self.asked_at = Some(step.now);
                    step.alert(ticket, alert);
                }
            }
            // The question after an answer is a new one. While it was muted,
            // the agent sat waiting with the phone in a pocket.
            Event::Closed => self.asked_at = None,
            Event::Left(reason) => {
                self.overtake(step, reason);
                self.gone = true;
            }
        }
    }

    fn waits(&mut self, step: &mut Step, resumed: bool) {
        // A stop that is only said again keeps the timer it has. One from
        // before this daemon started gets none: after an update every chat
        // with a dev server running would buzz.
        if std::mem::replace(&mut self.waiting, true) || resumed {
            return;
        }
        let ticket = step.ticket();
        if let Some(reason) = self.cut_short(None) {
            step.silent(ticket, reason);
            return;
        }
        self.stop = Some(Stop {
            ticket,
            at: step.now + BACKGROUND_WAIT,
        });
    }

    fn due(&mut self, step: &mut Step) {
        let Some(Stop { ticket, .. }) = self.stop.take_if(|stop| stop.at <= step.now) else {
            return;
        };
        if self.asked_at.is_some() {
            step.silent(ticket, Reason::QuestionOpen);
            return;
        }
        // The reply stays: the end of the turn, whenever it comes, quotes it.
        let body = match &self.reply {
            Some(reply) => format!("{STILL_RUNNING} {reply}"),
            None => STILL_RUNNING.to_string(),
        };
        step.alert(ticket, stopped(body));
    }

    /// Something else settles the pending stop.
    fn overtake(&mut self, step: &mut Step, reason: Reason) {
        if let Some(stop) = self.stop.take() {
            step.silent(stop.ticket, reason);
        }
    }

    /// Why a stop is not told when the user cut the run short or it failed.
    fn cut_short(&self, command: Option<&str>) -> Option<Reason> {
        match &self.cut {
            Some(Cut::Failed) => Some(Reason::Failed),
            // Only two known commands tell two prompts apart: the end of a
            // turn that waited for background work comes after omp has
            // answered the prompt, and no longer names it.
            Some(Cut::Aborted { command: stopped })
                if command.is_none() || stopped.is_none() || stopped.as_deref() == command =>
            {
                Some(Reason::Aborted)
            }
            _ => None,
        }
    }

    fn ended(&mut self, step: &mut Step, command: Option<&str>, aborted: bool) {
        self.asked_at = None;
        self.waiting = false;
        self.overtake(step, Reason::TurnEnded);
        let ticket = step.ticket();
        let reason = if std::mem::take(&mut self.end_told) {
            Some(Reason::Repeated)
        } else if aborted {
            Some(Reason::Aborted)
        } else {
            self.cut_short(command)
        };
        let reply = self.reply.take();
        self.cut = None;
        if let Some(reason) = reason {
            step.silent(ticket, reason);
            return;
        }
        // INVARIANT: a terminal turn always notifies, even while the app is
        // foregrounded. Previous versions suppressed this when a client was
        // attached to the session (`has_headroom`, then `client_count > 0`,
        // then a `watching` flag), which made the buzz unreliable exactly when
        // it was wanted: a quick background after sending raced the flag flip,
        // and the user asked for "notify whether or not im in the app".
        // Nothing may be reintroduced here without that decision changing.
        // The body falls back only when the turn produced no readable text.
        step.alert(
            ticket,
            stopped(reply.unwrap_or_else(|| "agent finished".into())),
        );
    }
}

/// The alert for an agent that stopped.
fn stopped(body: String) -> Alert {
    Alert {
        kind: KIND_AGENT_END,
        body,
        req_id: None,
        quick_actions: None,
    }
}

/// A desktop omp that reconnects has a new `source_id` and is the same process.
fn same_owner(a: &SourceIdentity, b: &SourceIdentity) -> bool {
    match (a.pid.zip(a.process_start), b.pid.zip(b.process_start)) {
        (Some(a), Some(b)) => a == b,
        _ => (a.kind, a.source_id) == (b.kind, b.source_id),
    }
}

#[cfg(test)]
mod tests;
