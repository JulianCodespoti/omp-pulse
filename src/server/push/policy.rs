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

/// How long a failed reply explains the end of a turn.
const FAILED_STALENESS: Duration = Duration::from_secs(120);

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
    /// An alert about the same burst of questions has just gone out.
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
    /// The agent is blocked on a question.
    Asked(Alert),
    /// A question was answered, cancelled or withdrawn.
    Closed,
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
    Failed { at: Instant },
    Aborted { command: Option<String> },
}

/// Everything remembered about one chat, dropped when its owner goes.
struct Chat {
    owner: SourceIdentity,
    /// The last clean reply, until the alert about the turn's end says it.
    reply: Option<String>,
    cut: Option<Cut>,
    /// When a question was last alerted, until one is resolved.
    asked_at: Option<Instant>,
}

/// One call into the policy: what it is about, and what came of it.
struct Step<'a> {
    now: Instant,
    session: &'a str,
    tickets: &'a mut u64,
    effects: Vec<Effect>,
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
        let chat = self
            .chats
            .entry(session.to_owned())
            .or_insert_with(|| Chat::new(owner));
        // A chat's next process starts clean: a marker the last one left
        // behind must not silence it, nor its words be quoted.
        if !same_owner(&chat.owner, owner) {
            *chat = Chat::new(owner);
        }
        let mut step = Step {
            now,
            session,
            tickets: &mut self.tickets,
            effects: Vec::new(),
        };
        chat.observe(&mut step, event);
        step.effects
    }

    /// `owner` no longer runs `session`.
    pub fn owner_gone(&mut self, session: &str, owner: &SourceIdentity) {
        if self
            .chats
            .get(session)
            .is_some_and(|chat| same_owner(&chat.owner, owner))
        {
            self.chats.remove(session);
        }
    }
}

impl Chat {
    fn new(owner: &SourceIdentity) -> Self {
        Self {
            owner: owner.clone(),
            reply: None,
            cut: None,
            asked_at: None,
        }
    }

    fn observe(&mut self, step: &mut Step, event: Event) {
        match event {
            // A new run supersedes the marker of one that died before its end.
            Event::Started => self.cut = None,
            Event::Replied(reply) => {
                self.cut = None;
                if reply.is_some() {
                    self.reply = reply;
                }
            }
            Event::Failed => {
                self.cut = Some(Cut::Failed { at: step.now });
                self.reply = None;
            }
            Event::Aborted { command } => {
                self.cut = Some(Cut::Aborted { command });
                self.reply = None;
            }
            Event::Ended { command, aborted } => self.ended(step, command, aborted),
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
        }
    }

    fn ended(&mut self, step: &mut Step, command: Option<String>, aborted: bool) {
        self.asked_at = None;
        let reply = self.reply.take();
        let cut = self.cut.take();
        let ticket = step.ticket();
        let reason = match cut {
            _ if aborted => Some(Reason::Aborted),
            Some(Cut::Aborted { command: stopped }) if stopped == command => Some(Reason::Aborted),
            Some(Cut::Failed { at }) if step.now.duration_since(at) < FAILED_STALENESS => {
                Some(Reason::Failed)
            }
            _ => None,
        };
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
        step.alert(
            ticket,
            Alert {
                kind: KIND_AGENT_END,
                // Falls back only when the turn produced no readable text.
                body: reply.unwrap_or_else(|| "agent finished".to_string()),
                req_id: None,
                quick_actions: None,
            },
        );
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
