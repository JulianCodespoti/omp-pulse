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

use std::collections::{HashMap, VecDeque};
use std::time::Duration;

use serde_json::Value;
use tokio::time::Instant;

use super::KIND_AGENT_END;
use crate::authority::interrupted::{self, Cause, Lost};
use crate::authority::session_state::{SourceIdentity, SourceKind};

/// Questions asked this soon after an alert about another that is still open
/// are covered by it: an agent can ask several at once, and they are one
/// interruption.
const QUESTION_BURST: Duration = Duration::from_secs(30);
/// How long a covered question waits for its turn once the alert that covered
/// it is gone. A turn that is aborted closes its questions one by one, and must
/// not raise each in passing.
const NEXT_QUESTION: Duration = Duration::from_secs(1);
/// Closed questions remembered per chat. A desktop that repeats its open
/// questions can be overtaken by the answer to one of them.
const CLOSED_QUESTIONS: usize = 64;

/// Someone may be at the computer when its keyboard or pointer was touched this
/// recently.
const AT_COMPUTER: Duration = Duration::from_secs(60);
/// How long they have to answer a question there, or to show that they are
/// still there when a turn ends, before the phone is told. Having been there a
/// moment ago used to be enough, and whoever got up as the agent finished was
/// never told.
const SECOND_LOOK: Duration = Duration::from_secs(30);

/// How long an agent that stopped may wait for work it left in the background
/// before the phone is told. Short work wakes it again and is no news. A dev
/// server never ends, and a chat with one running used to say nothing at all.
const BACKGROUND_WAIT: Duration = Duration::from_secs(120);
const STILL_RUNNING: &str = "Background work is still running.";

/// One stop or one question, until it is settled.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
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
    /// This end has been told, from what else was known.
    Repeated,
    /// Someone has used the computer since, and the chat is open on it.
    AtComputer,
    /// Answered, cancelled or withdrawn before the phone was asked.
    Answered,
    /// The daemon fell behind, and cannot tell what became of it.
    EventsLost,
    /// Somebody has read it in the app before the phone was told.
    Read,
    /// The daemon stopped and took the agent with it. The next one says so.
    Interrupted,
}

/// How a run stands, by the word of its owner.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Run {
    On,
    /// The agent has stopped, and work it left in the background may wake it.
    Waiting,
    /// Nothing is left to do, or nobody runs the chat any more.
    Over,
}

/// What a notification says.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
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
    /// so it is news only when that end got lost on the way: the policy still
    /// takes the agent to be at work, or to be waiting.
    Settled,
    /// The agent is blocked on a question. An owner that reconnects asks its
    /// open ones again.
    Asked { id: String, alert: Alert },
    /// A question was answered, cancelled or withdrawn.
    Closed { id: String },
    /// A run is over, and only these questions are still being asked. It takes
    /// its own with it, without a word about each.
    StillOpen(Vec<String>),
    /// The owner no longer runs the chat.
    Left(Reason),
}

/// What the driver has to do, in this order.
#[derive(Clone, Debug, PartialEq)]
pub enum Effect {
    /// Tell the phone. A question is told again when the alert that took its
    /// place there is gone.
    Alert {
        ticket: Ticket,
        session: String,
        alert: Alert,
    },
    /// List it on the phone without a sound, while its ticket is still open.
    Record {
        ticket: Ticket,
        session: String,
        alert: Alert,
    },
    Silent {
        ticket: Ticket,
        session: String,
        reason: Reason,
    },
    /// The question has been answered: take its alert off the phone.
    Withdraw(Ticket),
    /// Find out how long nobody has touched the computer, and answer with
    /// [`Policy::looked`].
    Look(Ticket),
}

/// How a run's last reply ended, when not cleanly.
#[derive(serde::Serialize, serde::Deserialize)]
enum Cut {
    Failed,
    Aborted { command: Option<String> },
}

/// The alert for an agent that has stopped.
fn stopped(body: String) -> Alert {
    Alert {
        kind: KIND_AGENT_END,
        body,
        req_id: None,
        quick_actions: None,
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
enum Gate {
    /// This moment.
    At(#[serde(with = "moment")] Instant),
    /// The answer to [`Effect::Look`], asked for at this moment.
    Looking(#[serde(with = "moment")] Instant),
}

/// The agent has stopped, and the phone is told unless something overtakes it.
#[derive(serde::Serialize, serde::Deserialize)]
struct Stop {
    ticket: Ticket,
    #[serde(with = "moment")]
    since: Instant,
    alert: Alert,
    /// Background work may yet wake the agent. Otherwise the turn is over.
    waits: bool,
    /// A desktop omp shows the chat on the computer.
    on_computer: bool,
    gate: Gate,
}

/// A question that has not been answered.
#[derive(serde::Serialize, serde::Deserialize)]
struct Question {
    id: String,
    ticket: Ticket,
    alert: Alert,
    /// What it waits for. `None` once it is on the phone, or covered by the one
    /// that is.
    gate: Option<Gate>,
    /// Whoever is at the computer has had the time to answer it there.
    looked: bool,
    told: bool,
    /// Somebody has read it since, and knows of it.
    read: bool,
}

/// The question alert that is on the phone. A phone shows one per chat.
#[derive(Clone, Copy, serde::Serialize, serde::Deserialize)]
struct Shown {
    ticket: Ticket,
    #[serde(with = "moment")]
    covers_until: Instant,
}

/// Everything remembered about one chat, dropped when its owner goes.
#[derive(serde::Serialize, serde::Deserialize)]
struct Chat {
    owner: SourceIdentity,
    gone: bool,
    /// The last clean reply, until the alert about the turn's end says it.
    reply: Option<String>,
    /// Kept until the turn ends or another run starts, however long background
    /// work holds the end back.
    cut: Option<Cut>,
    /// The agent is at work.
    running: bool,
    /// The agent stopped with background work running.
    waiting: bool,
    /// The turn's end was told without its own events, which may still come.
    end_told: bool,
    /// The last stop, until it is settled.
    stop: Option<Stop>,
    /// Oldest first.
    questions: Vec<Question>,
    shown: Option<Shown>,
    /// The last few closed questions, oldest first.
    closed: VecDeque<String>,
}

/// One call into the policy: what it is about, and what came of it.
struct Step<'a> {
    now: Instant,
    session: &'a str,
    closing: bool,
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

/// Serialised for the next daemon, which goes on with the same agents. What it
/// was told once must not be told again, and what waits must still be told.
#[derive(Default, serde::Serialize, serde::Deserialize)]
pub struct Policy {
    chats: HashMap<String, Chat>,
    /// Tickets given out so far.
    tickets: u64,
    /// The daemon is stopping.
    #[serde(skip)]
    closing: bool,
}

/// A moment as milliseconds from now, which mean the same to another process.
mod moment {
    use super::*;
    use serde::{Deserialize as _, Deserializer, Serialize as _, Serializer};

    pub(super) fn serialize<S: Serializer>(at: &Instant, to: S) -> Result<S::Ok, S::Error> {
        let now = Instant::now();
        let ahead = at.saturating_duration_since(now).as_millis() as i64;
        let ago = now.saturating_duration_since(*at).as_millis() as i64;
        (ahead - ago).serialize(to)
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(from: D) -> Result<Instant, D::Error> {
        let ms = i64::deserialize(from)?;
        let now = Instant::now();
        let distance = Duration::from_millis(ms.unsigned_abs());
        Ok(if ms < 0 {
            now.checked_sub(distance).unwrap_or(now)
        } else {
            now + distance
        })
    }
}

/// Derived, it would take only text that lives as long as the program.
impl<'de> serde::Deserialize<'de> for Alert {
    fn deserialize<D: serde::Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        #[derive(serde::Deserialize)]
        struct Carried {
            kind: String,
            body: String,
            req_id: Option<u64>,
            quick_actions: Option<Value>,
        }
        let from = Carried::deserialize(from)?;
        let kind = [KIND_AGENT_END, super::KIND_NEEDS_INPUT]
            .into_iter()
            .find(|known| *known == from.kind)
            .ok_or_else(|| serde::de::Error::custom("unknown kind of alert"))?;
        Ok(Self {
            kind,
            body: from.body,
            req_id: from.req_id,
            quick_actions: from.quick_actions,
        })
    }
}

impl Policy {
    /// Go on from what the last daemon knew. A desktop omp links up again by
    /// itself and asks its open questions anew, under other ids.
    pub fn resume(&mut self, now: Instant) {
        for chat in self.chats.values_mut() {
            if chat.owner.kind == SourceKind::Desktop {
                chat.questions.clear();
                chat.shown = None;
            }
            // Whoever was looking has gone. Look again.
            let gates = chat.questions.iter_mut().filter_map(|q| q.gate.as_mut());
            for gate in gates.chain(chat.stop.as_mut().map(|stop| &mut stop.gate)) {
                if matches!(gate, Gate::Looking(_)) {
                    *gate = Gate::At(now);
                }
            }
        }
        self.chats.retain(|_, chat| !chat.is_over());
    }

    /// Every ticket that is still open.
    pub fn open_tickets(&self) -> impl Iterator<Item = Ticket> {
        self.chats.values().flat_map(|chat| {
            let questions = chat.questions.iter().map(|question| question.ticket);
            questions.chain(chat.stop.as_ref().map(|stop| stop.ticket))
        })
    }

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
            closing: self.closing,
            tickets: &mut self.tickets,
            effects: &mut effects,
        };
        let chat = self
            .chats
            .entry(session.to_owned())
            .or_insert_with(|| Chat::new(owner));
        let left = matches!(event, Event::Left(_));
        if !same_owner(&chat.owner, owner) {
            // The process that left is not always the one the chat has now.
            if left {
                return effects;
            }
            chat.left(&mut step, Reason::SessionClosed);
        }
        chat.owner = owner.clone();
        chat.gone = left;
        chat.observe(&mut step, event);
        if chat.is_over() {
            self.chats.remove(session);
        }
        effects
    }

    /// Decide what has waited long enough.
    pub fn due(&mut self, now: Instant) -> Vec<Effect> {
        self.each(now, |chat, step| chat.advance(step))
    }

    /// When [`Policy::due`] is next needed.
    pub fn next_deadline(&self) -> Option<Instant> {
        self.chats.values().filter_map(Chat::next_deadline).min()
    }

    /// The computer has not been touched for `idle`, or there is no telling.
    pub fn looked(&mut self, now: Instant, ticket: Ticket, idle: Option<Duration>) -> Vec<Effect> {
        // Nobody there and no telling come to the same: the phone is told.
        let idle = idle.filter(|idle| *idle < AT_COMPUTER);
        self.each(now, |chat, step| {
            chat.looked_for_question(step, ticket, idle.is_some());
            chat.looked_for_stop(step, ticket, idle);
        })
    }

    /// The alert of `ticket` did not go out, as somebody had read it by then. A
    /// question they know of covers no other, and is not raised again.
    pub fn already_read(&mut self, now: Instant, ticket: Ticket) -> Vec<Effect> {
        self.each(now, |chat, step| {
            if let Some(question) = chat.questions.iter_mut().find(|q| q.ticket == ticket) {
                question.read = true;
                chat.shown.take_if(|shown| shown.ticket == ticket);
                chat.advance(step);
            }
        })
    }

    /// The daemon is stopping, and nothing can wait any longer. What a new one
    /// would not find out is told now.
    pub fn close(&mut self, now: Instant) -> Vec<Effect> {
        self.closing = true;
        self.each(now, |chat, step| chat.close_now(step))
    }

    /// Whether [`Policy::close`] would say that the background work of `session`
    /// stops. A daemon that is killed cannot, so the next one has to know.
    pub fn would_miss_work(&self, session: &str) -> bool {
        self.chats
            .get(session)
            .is_some_and(|chat| chat.waits_here() && chat.cut_short(None).is_none())
    }

    /// The chats with a run that is not over, as far as the policy knows.
    pub fn open_runs(&self) -> Vec<String> {
        let open = |chat: &Chat| chat.running || chat.waiting;
        let chats = self.chats.iter().filter(|(_, chat)| open(chat));
        chats.map(|(session, _)| session.clone()).collect()
    }

    /// How the runs of these chats stand, when events have been lost and what
    /// was left of them has been dealt with.
    pub fn runs_are(&mut self, now: Instant, runs: &HashMap<String, Run>) -> Vec<Effect> {
        self.each(now, |chat, step| {
            if let Some(run) = runs.get(step.session) {
                chat.run_is(step, *run);
            }
        })
    }

    /// Some of what the owners reported never arrived. Only the questions in
    /// `open`, by chat, are still being asked.
    pub fn events_lost(
        &mut self,
        now: Instant,
        open: &HashMap<String, Vec<String>>,
    ) -> Vec<Effect> {
        self.each(now, |chat, step| {
            let open = open.get(step.session).map(Vec::as_slice);
            chat.events_lost(step, open.unwrap_or_default());
        })
    }

    fn each(&mut self, now: Instant, mut f: impl FnMut(&mut Chat, &mut Step)) -> Vec<Effect> {
        let mut effects = Vec::new();
        self.chats.retain(|session, chat| {
            let mut step = Step {
                now,
                session,
                closing: self.closing,
                tickets: &mut self.tickets,
                effects: &mut effects,
            };
            f(chat, &mut step);
            !chat.is_over()
        });
        effects
    }
}

impl Chat {
    fn new(owner: &SourceIdentity) -> Self {
        Self {
            owner: owner.clone(),
            gone: false,
            reply: None,
            cut: None,
            running: false,
            waiting: false,
            end_told: false,
            stop: None,
            questions: Vec::new(),
            shown: None,
            closed: VecDeque::new(),
        }
    }

    fn observe(&mut self, step: &mut Step, event: Event) {
        match event {
            Event::Started => {
                // A new run supersedes the marker of one that died before its
                // end.
                self.cut = None;
                self.end_told = false;
                self.running = true;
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
            // The end of the turn was lost on the way, so nothing else will say
            // so. A link that broke as the agent finished used to swallow it.
            Event::Settled => self.run_is(step, Run::Over),
            Event::Asked { id, alert } => {
                if !self.closed.contains(&id) && !self.questions.iter().any(|q| q.id == id) {
                    self.questions.push(Question {
                        id,
                        ticket: step.ticket(),
                        alert,
                        gate: Some(Gate::At(step.now)),
                        looked: false,
                        told: false,
                        read: false,
                    });
                }
            }
            Event::Closed { id } => {
                self.close(step, Reason::Answered, |q| q.id == id);
                // The answer can overtake the question itself.
                if !self.closed.contains(&id) {
                    remember(&mut self.closed, id);
                }
            }
            Event::StillOpen(open) => {
                self.close(step, Reason::TurnEnded, |q| !open.contains(&q.id));
            }
            Event::Left(reason) => self.left(step, reason),
        }
        self.advance(step);
    }

    /// The owner is gone. The next one starts clean: a marker this one left
    /// behind must not silence it, nor its words be quoted. A turn that has
    /// ended is told all the same, as whoever closed the chat may not have
    /// waited for it.
    fn left(&mut self, step: &mut Step, reason: Reason) {
        self.forget_wait(step, reason);
        self.forget_words();
        self.running = false;
        self.waiting = false;
        self.close(step, reason, |_| true);
        self.closed.clear();
    }

    fn is_over(&self) -> bool {
        self.gone && self.stop.is_none()
    }

    /// Nothing that rests on having heard everything holds any more. How the run
    /// stands is for its owner to say (`run_is`).
    fn events_lost(&mut self, step: &mut Step, open: &[String]) {
        if self.forget_wait(step, Reason::EventsLost) {
            self.waiting = false;
            self.running = true;
        }
        self.forget_words();
        self.close(step, Reason::EventsLost, |q| !open.contains(&q.id));
        self.advance(step);
    }

    /// What the owner says of a run that is not over as far as the policy knows.
    fn run_is(&mut self, step: &mut Step, run: Run) {
        if !self.running && !self.waiting {
            return;
        }
        match run {
            Run::On => {
                self.running = true;
                self.waiting = false;
            }
            Run::Waiting => self.waits(step, false),
            Run::Over => {
                self.ended(step, None, false);
                self.end_told = true;
            }
        }
        self.advance(step);
    }

    /// The agent waits for background work that dies with this daemon, and its
    /// turn then never ends.
    fn waits_here(&self) -> bool {
        self.waiting && self.owner.kind == SourceKind::Child
    }

    /// Settle the last stop without waiting for anything, as nobody will be
    /// there to do it later.
    fn close_now(&mut self, step: &mut Step) {
        let stop = self.stop.take();
        if self.waits_here() {
            // News even to someone who has been told that the work was running.
            self.waiting = false;
            self.end_told = true;
            let ticket = stop.map_or_else(|| step.ticket(), |stop| stop.ticket);
            match self.cut_short(None) {
                Some(reason) => step.silent(ticket, reason),
                None => {
                    let too = interrupted::notice(Cause::Restart, Lost::Work);
                    step.alert(ticket, stopped(self.with_reply(too)));
                }
            }
        } else if let Some(stop) = stop {
            if stop.waits && !self.questions.is_empty() {
                step.silent(stop.ticket, Reason::QuestionOpen);
            } else {
                step.alert(stop.ticket, stop.alert);
            }
        }
    }

    /// Nobody can tell any more how long the agent has been waiting. Whether it
    /// was still to be told.
    fn forget_wait(&mut self, step: &mut Step, reason: Reason) -> bool {
        let waits = self.stop.as_ref().is_some_and(|stop| stop.waits);
        if waits {
            self.overtake(step, reason);
        }
        waits
    }

    /// `say`, and what the agent said last. That stays: the end of the turn,
    /// whenever it comes, quotes it.
    fn with_reply(&self, say: &str) -> String {
        match &self.reply {
            Some(reply) => format!("{say} {reply}"),
            None => say.to_string(),
        }
    }

    /// The last words heard may not be the last of the run.
    fn forget_words(&mut self) {
        self.end_told = false;
        self.cut = None;
        self.reply = None;
    }

    fn next_deadline(&self) -> Option<Instant> {
        let questions = self.questions.iter().filter_map(|q| q.gate.as_ref());
        questions
            .chain(self.stop.as_ref().map(|stop| &stop.gate))
            .filter_map(|gate| match gate {
                Gate::At(at) => Some(*at),
                Gate::Looking(_) => None,
            })
            .min()
    }

    /// Decide whatever has waited long enough.
    fn advance(&mut self, step: &mut Step) {
        self.advance_questions(step);
        self.advance_stop(step);
    }

    fn advance_questions(&mut self, step: &mut Step) {
        // As long as a question is open, the phone shows one. The alert it
        // showed is gone and nothing else is on its way, so the oldest is next:
        // one that nobody raises keeps the agent waiting for good.
        if self.shown.is_none()
            && self.questions.iter().all(|q| q.gate.is_none())
            && let Some(oldest) = self.questions.iter_mut().find(|q| !q.read)
        {
            oldest.gate = Some(Gate::At(step.now + NEXT_QUESTION));
            oldest.looked = false;
        }
        for question in &mut self.questions {
            if !matches!(question.gate, Some(Gate::At(at)) if at <= step.now) {
                continue;
            }
            question.gate = None;
            // One that has had its turn waits for what is up now to go.
            let had_its_turn = question.told;
            if self
                .shown
                .is_some_and(|shown| had_its_turn || step.now < shown.covers_until)
            {
                continue;
            }
            // A desktop omp asks on the computer as well. A chat that Pulse
            // hosts is on the phone and nowhere else.
            if self.owner.kind == SourceKind::Desktop && !question.looked {
                question.gate = Some(Gate::Looking(step.now));
                step.effects.push(Effect::Look(question.ticket));
                continue;
            }
            question.told = true;
            self.shown = Some(Shown {
                ticket: question.ticket,
                covers_until: step.now + QUESTION_BURST,
            });
            step.alert(question.ticket, question.alert.clone());
        }
    }

    fn looked_for_question(&mut self, step: &mut Step, ticket: Ticket, at_computer: bool) {
        if let Some(question) = self.questions.iter_mut().find(|q| q.ticket == ticket)
            && let Some(Gate::Looking(since)) = question.gate
        {
            question.looked = true;
            question.gate = Some(Gate::At(if at_computer {
                since + SECOND_LOOK
            } else {
                step.now
            }));
            self.advance(step);
        }
    }

    /// Settle the questions that `is_closed`.
    fn close(&mut self, step: &mut Step, reason: Reason, is_closed: impl Fn(&Question) -> bool) {
        for question in self.questions.extract_if(.., |q| is_closed(q)) {
            if question.told {
                step.effects.push(Effect::Withdraw(question.ticket));
            } else {
                step.silent(question.ticket, reason);
            }
            self.shown.take_if(|shown| shown.ticket == question.ticket);
            remember(&mut self.closed, question.id);
        }
    }

    fn waits(&mut self, step: &mut Step, resumed: bool) {
        self.end_told = false;
        self.running = false;
        // A stop that is only said again keeps the timer it has. One from
        // before this daemon started gets none: after an update every chat
        // with a dev server running would buzz.
        if std::mem::replace(&mut self.waiting, true) || resumed {
            return;
        }
        let body = self.with_reply(STILL_RUNNING);
        self.overtake(step, Reason::Resumed);
        self.stopped(step, self.cut_short(None), body, Some(BACKGROUND_WAIT));
    }

    fn ended(&mut self, step: &mut Step, command: Option<&str>, aborted: bool) {
        // The next question is no part of this turn's burst.
        if let Some(shown) = &mut self.shown {
            shown.covers_until = step.now;
        }
        self.running = false;
        self.waiting = false;
        if std::mem::take(&mut self.end_told) {
            // Nor is what it said part of the next turn.
            self.reply = None;
            self.cut = None;
            let ticket = step.ticket();
            step.silent(ticket, Reason::Repeated);
            return;
        }
        let cut = if aborted {
            Some(Reason::Aborted)
        } else {
            self.cut_short(command)
        };
        // A daemon that stops ends the turns of its own agents. The user did not
        // stop those, and hears of them from the next daemon.
        let taken_along = step.closing && self.owner.kind == SourceKind::Child;
        let silence = match cut {
            Some(Reason::Aborted) if taken_along => Some(Reason::Interrupted),
            cut => cut,
        };
        // INVARIANT: a terminal turn always notifies, even while the app is
        // foregrounded. Previous versions suppressed this when a client was
        // attached to the session (`has_headroom`, then `client_count > 0`,
        // then a `watching` flag), which made the buzz unreliable exactly when
        // it was wanted: a quick background after sending raced the flag flip,
        // and the user asked for "notify whether or not im in the app".
        // Nothing may be reintroduced here without that decision changing. The
        // one exception is someone who goes on using the computer that shows
        // the chat (`looked_for_stop`).
        // The body falls back only when the turn produced no readable text.
        let body = self.reply.take().unwrap_or_else(|| "agent finished".into());
        self.cut = None;
        self.overtake(step, Reason::TurnEnded);
        self.stopped(step, silence, body, None);
    }

    /// The agent has stopped. Without a reason for `silence` the phone is told,
    /// at once or after the `wait` for its background work.
    fn stopped(
        &mut self,
        step: &mut Step,
        silence: Option<Reason>,
        body: String,
        wait: Option<Duration>,
    ) {
        let ticket = step.ticket();
        if let Some(reason) = silence {
            step.silent(ticket, reason);
            return;
        }
        self.stop = Some(Stop {
            ticket,
            since: step.now,
            alert: stopped(body),
            waits: wait.is_some(),
            on_computer: self.owner.kind == SourceKind::Desktop,
            gate: Gate::At(step.now + wait.unwrap_or_default()),
        });
        if step.closing {
            self.close_now(step);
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

    /// Something else settles the last stop.
    fn overtake(&mut self, step: &mut Step, reason: Reason) {
        if let Some(stop) = self.stop.take() {
            step.silent(stop.ticket, reason);
        }
    }

    fn advance_stop(&mut self, step: &mut Step) {
        let is_due = |stop: &mut Stop| matches!(stop.gate, Gate::At(at) if at <= step.now);
        let Some(mut stop) = self.stop.take_if(is_due) else {
            return;
        };
        if stop.waits && !self.questions.is_empty() {
            step.silent(stop.ticket, Reason::QuestionOpen);
        } else if stop.on_computer {
            step.effects.push(Effect::Look(stop.ticket));
            stop.gate = Gate::Looking(step.now);
            self.stop = Some(stop);
        } else {
            step.alert(stop.ticket, stop.alert);
        }
    }

    /// `idle` is given when someone may be at the computer.
    fn looked_for_stop(&mut self, step: &mut Step, ticket: Ticket, idle: Option<Duration>) {
        let Some(stop) = &mut self.stop else { return };
        let Gate::Looking(at) = stop.gate else { return };
        if stop.ticket != ticket {
            return;
        }
        let elapsed = at.duration_since(stop.since);
        if idle.is_some() && elapsed < SECOND_LOOK {
            // They were there a moment ago, which says nothing about now. The
            // phone lists it meanwhile.
            stop.gate = Gate::At(stop.since + SECOND_LOOK);
            step.effects.push(Effect::Record {
                ticket,
                session: step.session.to_owned(),
                alert: stop.alert.clone(),
            });
            return;
        }
        if idle.is_some_and(|idle| idle < elapsed) {
            self.overtake(step, Reason::AtComputer);
        } else if let Some(stop) = self.stop.take() {
            step.alert(ticket, stop.alert);
        }
    }
}

fn remember(closed: &mut VecDeque<String>, id: String) {
    if closed.len() == CLOSED_QUESTIONS {
        closed.pop_front();
    }
    closed.push_back(id);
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
