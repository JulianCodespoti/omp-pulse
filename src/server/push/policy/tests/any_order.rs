//! The promise of the policy, held against random histories of one chat: every
//! stop and every question ends in exactly one alert or one named reason for
//! silence, in good time, and nothing is told that is no longer true.

use std::collections::BTreeMap;

use proptest::collection::vec;
use proptest::prelude::*;
use proptest::test_runner::{Config, RngSeed, TestRunner};

use super::*;

const QUESTIONS: usize = 5;
/// The longest the computer takes here to say whether it is in use.
const SLOWEST_LOOK: Duration = Duration::from_secs(2);

/// What can happen to a chat, in any order.
#[derive(Clone, Debug)]
enum Op {
    Start,
    Reply,
    Fail,
    Abort,
    Wait {
        resumed: bool,
    },
    End,
    Settle,
    /// New the first time, and said again after that.
    Ask(usize),
    Answer(usize),
    /// Somebody who was told of it has read it, and has yet to answer.
    Read(usize),
    /// A run is over, and of the open questions only these outlive it.
    RunOver([bool; QUESTIONS]),
    /// The router fell behind, and only these are still open.
    Lose([bool; QUESTIONS]),
    /// The owner says how its run stands.
    Stands(Run),
    Leave,
    /// A process that ran the chat before says at last that it has left.
    LeaveLate,
    /// Another process runs the chat now.
    TakeOver {
        desktop: bool,
    },
    /// Milliseconds go by.
    Pass(u64),
    /// Someone uses the computer.
    Touch,
    /// Whether the computer can tell.
    Tell(bool),
    /// How many milliseconds it takes to answer.
    Slow(u64),
}

fn op() -> impl Strategy<Value = Op> {
    let still_open = || any::<[bool; QUESTIONS]>();
    let moments = prop_oneof![0..2_000u64, 2_000..40_000u64, 40_000..150_000u64];
    prop_oneof![
        3 => Just(Op::Start),
        2 => Just(Op::Reply),
        1 => Just(Op::Fail),
        1 => Just(Op::Abort),
        4 => (0..5).prop_map(|n| Op::Wait { resumed: n == 0 }),
        5 => Just(Op::End),
        2 => Just(Op::Settle),
        6 => (0..QUESTIONS).prop_map(Op::Ask),
        4 => (0..QUESTIONS).prop_map(Op::Answer),
        2 => (0..QUESTIONS).prop_map(Op::Read),
        1 => still_open().prop_map(Op::RunOver),
        1 => still_open().prop_map(Op::Lose),
        1 => prop_oneof![Just(Run::On), Just(Run::Waiting), Just(Run::Over)]
            .prop_map(Op::Stands),
        1 => Just(Op::Leave),
        1 => Just(Op::LeaveLate),
        1 => any::<bool>().prop_map(|desktop| Op::TakeOver { desktop }),
        9 => moments.prop_map(Op::Pass),
        4 => Just(Op::Touch),
        1 => any::<bool>().prop_map(Op::Tell),
        1 => (0..SLOWEST_LOOK.as_millis() as u64).prop_map(Op::Slow),
    ]
}

struct StopSeen {
    since: Instant,
    waits: bool,
    desktop: bool,
    /// What it has to end in, when that is known from the start.
    expected: Option<Reason>,
    /// The agent has gone on or stopped again, or nobody can tell any more.
    overtaken: bool,
    listed: bool,
    /// `None` inside is an alert.
    outcome: Option<Option<Reason>>,
}

struct QuestionSeen {
    ticket: Ticket,
    open: bool,
    read: bool,
    alerts: usize,
    silence: Option<Reason>,
    withdrawn: bool,
}

/// One chat as the test sees it: what is true, and what the phone was told.
struct World {
    policy: Policy,
    now: Instant,
    owner: SourceIdentity,
    touched: Instant,
    can_tell: bool,
    slow: Duration,
    looks: Vec<(Instant, Ticket)>,
    /// Why the end of this run would not be told.
    cut: Option<Reason>,
    running: bool,
    waiting: bool,
    end_told: bool,
    /// The daemon is stopping.
    closing: bool,
    stops: HashMap<Ticket, StopSeen>,
    /// By process and number: an id is never used twice.
    questions: BTreeMap<(i32, usize), QuestionSeen>,
    /// The question in the phone's shade, and until when it covers others.
    shade: Option<(Ticket, Instant)>,
    /// Since when the same questions have been open that nobody has read, with
    /// none in the shade. Each has its own time to be answered on the computer,
    /// so one that comes or goes starts this anew.
    unseen_since: Option<Instant>,
}

impl World {
    fn new(desktop: bool) -> Self {
        let now = Instant::now();
        Self {
            policy: Policy::default(),
            now,
            owner: process(1, desktop),
            touched: now,
            can_tell: true,
            slow: Duration::ZERO,
            looks: Vec::new(),
            cut: None,
            running: false,
            waiting: false,
            end_told: false,
            closing: false,
            stops: HashMap::new(),
            questions: BTreeMap::new(),
            shade: None,
            unseen_since: None,
        }
    }

    fn on_desktop(&self) -> bool {
        self.owner.kind == SourceKind::Desktop
    }

    fn pid(&self) -> i32 {
        self.owner.pid.unwrap()
    }

    fn is_asking(&self) -> bool {
        self.questions.values().any(|question| question.open)
    }

    fn act(&mut self, op: Op) {
        match op {
            Op::Start => {
                self.cut = None;
                self.end_told = false;
                self.running = true;
                self.waiting = false;
                self.overtake_stops(|_| true);
                self.report(Event::Started);
            }
            Op::Reply => {
                self.cut = None;
                self.report(replied("Done."));
            }
            Op::Fail => {
                self.cut = Some(Reason::Failed);
                self.report(Event::Failed);
            }
            Op::Abort => {
                self.cut = Some(Reason::Aborted);
                self.report(aborted("one"));
            }
            Op::Wait { resumed } => {
                self.waits(resumed);
                self.report(Event::Waiting { resumed });
            }
            Op::End => {
                let repeated = self.end_told.then_some(Reason::Repeated);
                self.ends(repeated.or(self.ending()));
                self.end_told = false;
                self.report(ended("one"));
            }
            Op::Settle => {
                self.stands(Run::Over);
                self.report(Event::Settled);
            }
            Op::Stands(run) => {
                self.stands(run);
                let runs = HashMap::from([(CHAT.to_owned(), run)]);
                let effects = self.policy.runs_are(self.now, &runs);
                self.absorb(effects);
            }
            Op::Ask(n) => {
                let key = (self.pid(), n);
                self.questions.entry(key).or_insert_with(|| {
                    self.unseen_since = None;
                    QuestionSeen {
                        ticket: Ticket(self.policy.tickets + 1),
                        open: true,
                        read: false,
                        alerts: 0,
                        silence: None,
                        withdrawn: false,
                    }
                });
                self.report(asked(&n.to_string()));
            }
            Op::Answer(n) => {
                let key = (self.pid(), n);
                if let Some(question) = self.questions.get_mut(&key) {
                    if std::mem::replace(&mut question.open, false) {
                        self.unseen_since = None;
                    }
                    self.report(closed(&n.to_string()));
                }
            }
            Op::Read(n) => {
                let key = (self.pid(), n);
                if let Some(question) = self.questions.get_mut(&key) {
                    question.read = question.alerts > 0;
                }
            }
            Op::RunOver(open) => {
                let open = self.close_all_but(open);
                self.report(Event::StillOpen(open));
            }
            Op::Lose(open) => {
                let mut stops = self.stops.values();
                if stops.any(|stop| stop.waits && stop.outcome.is_none()) {
                    self.running = true;
                    self.waiting = false;
                }
                self.loses_track();
                let open = self.close_all_but(open);
                let open = HashMap::from([(CHAT.to_owned(), open)]);
                let effects = self.policy.events_lost(self.now, &open);
                self.absorb(effects);
                for id in &open[CHAT] {
                    self.report(asked(id));
                }
            }
            Op::Leave => {
                self.loses_track();
                self.running = false;
                self.waiting = false;
                self.close_all_but([false; QUESTIONS]);
                self.report(Event::Left(Reason::SessionClosed));
                self.owner = process(self.pid() + 1, self.on_desktop());
            }
            Op::LeaveLate => {
                let earlier = process(self.pid() - 1, true);
                let left = Event::Left(Reason::LinkLost);
                let effects = self.policy.observe(self.now, CHAT, &earlier, left);
                assert_eq!(effects, []);
            }
            Op::TakeOver { desktop } => {
                self.loses_track();
                self.running = false;
                self.waiting = false;
                self.close_all_but([false; QUESTIONS]);
                self.owner = process(self.pid() + 1, desktop);
                self.report(Event::Replied(None));
            }
            Op::Pass(millis) => self.pass(Duration::from_millis(millis)),
            Op::Touch => self.touched = self.now,
            Op::Tell(can_tell) => self.can_tell = can_tell,
            Op::Slow(millis) => self.slow = Duration::from_millis(millis),
        }
        // What stopping now would tell, a daemon that is killed leaves unsaid.
        let work_goes = self.waiting && !self.on_desktop() && self.cut.is_none();
        assert_eq!(self.policy.would_miss_work(CHAT), work_goes);
    }

    /// The daemon stops, and what it runs itself goes with it.
    fn close(&mut self) {
        self.closing = true;
        if self.waiting && !self.on_desktop() {
            let mut stops = self.stops.values_mut();
            match stops.find(|stop| stop.outcome.is_none()) {
                Some(stop) => stop.expected = self.cut,
                None => self.stops(true, self.cut),
            }
            self.waiting = false;
            self.end_told = true;
        }
        let effects = self.policy.close(self.now);
        self.absorb(effects);
        self.check_nothing_is_late();
    }

    fn waits(&mut self, resumed: bool) {
        self.end_told = false;
        self.running = false;
        if std::mem::replace(&mut self.waiting, true) || resumed {
            return;
        }
        self.stops(true, self.cut);
        if self.closing && !self.on_desktop() && self.cut.is_none() {
            self.waiting = false;
            self.end_told = true;
        }
    }

    fn stands(&mut self, run: Run) {
        if !self.running && !self.waiting {
            return;
        }
        match run {
            Run::On => {
                self.running = true;
                self.waiting = false;
            }
            Run::Waiting => self.waits(false),
            Run::Over => {
                self.ends(self.ending());
                self.end_told = true;
            }
        }
    }

    /// Why the end of the run is not told, if it is not.
    fn ending(&self) -> Option<Reason> {
        match self.cut {
            Some(Reason::Aborted) if self.closing && !self.on_desktop() => {
                Some(Reason::Interrupted)
            }
            cut => cut,
        }
    }

    fn loses_track(&mut self) {
        self.cut = None;
        self.end_told = false;
        self.overtake_stops(|stop| stop.waits);
    }

    fn overtake_stops(&mut self, which: impl Fn(&StopSeen) -> bool) {
        for stop in self.stops.values_mut() {
            stop.overtaken |= which(stop);
        }
    }

    fn close_all_but(&mut self, open: [bool; QUESTIONS]) -> Vec<String> {
        let mut left = Vec::new();
        for ((_, n), question) in &mut self.questions {
            if question.open && !open[*n] {
                question.open = false;
                self.unseen_since = None;
            }
            if question.open {
                left.push(n.to_string());
            }
        }
        left
    }

    fn ends(&mut self, expected: Option<Reason>) {
        self.stops(false, expected);
        self.running = false;
        self.waiting = false;
        self.cut = None;
        if let Some((_, covers_until)) = &mut self.shade {
            *covers_until = self.now;
        }
    }

    fn stops(&mut self, waits: bool, expected: Option<Reason>) {
        // An end that is only repeated leaves what was made of it alone.
        if expected != Some(Reason::Repeated) {
            self.overtake_stops(|_| true);
        }
        let stop = StopSeen {
            since: self.now,
            waits,
            desktop: self.on_desktop(),
            expected,
            overtaken: false,
            listed: false,
            outcome: None,
        };
        self.stops.insert(Ticket(self.policy.tickets + 1), stop);
    }

    fn report(&mut self, event: Event) {
        let effects = self.policy.observe(self.now, CHAT, &self.owner, event);
        self.absorb(effects);
    }

    fn pass(&mut self, time: Duration) {
        let until = self.now + time;
        loop {
            let look = self.looks.iter().map(|(at, _)| *at).min();
            let next = self.policy.next_deadline().into_iter().chain(look).min();
            let Some(next) = next.filter(|next| *next <= until) else {
                break;
            };
            self.now = self.now.max(next);
            self.check_nothing_is_late();
            let effects = if look == Some(next) {
                let index = self.looks.iter().position(|(at, _)| *at == next).unwrap();
                let (_, ticket) = self.looks.remove(index);
                let idle = self.can_tell.then(|| self.now - self.touched);
                self.policy.looked(self.now, ticket, idle)
            } else {
                self.policy.due(self.now)
            };
            self.absorb(effects);
        }
        self.now = until;
        self.check_nothing_is_late();
    }

    fn check_nothing_is_late(&self) {
        let undisturbed = SECOND_LOOK + 2 * SLOWEST_LOOK;
        if let Some(since) = self.unseen_since {
            let at_computer = if self.on_desktop() {
                undisturbed
            } else {
                Duration::ZERO
            };
            let late = self.now - since > NEXT_QUESTION + at_computer;
            assert!(!late, "an open question that nobody raises");
        }
        for stop in self.stops.values().filter(|stop| stop.outcome.is_none()) {
            let patience = if self.closing {
                Duration::ZERO
            } else if stop.waits {
                BACKGROUND_WAIT + SLOWEST_LOOK
            } else {
                undisturbed
            };
            assert!(!self.closing, "nobody will decide it any more");
            assert!(self.now - stop.since <= patience, "a stop left undecided");
        }
    }

    fn question(&mut self, ticket: Ticket) -> Option<&mut QuestionSeen> {
        let mut questions = self.questions.values_mut();
        questions.find(|question| question.ticket == ticket)
    }

    fn absorb(&mut self, effects: Vec<Effect>) {
        assert_eq!(
            self.policy.tickets,
            (self.stops.len() + self.questions.len()) as u64,
            "a ticket for each stop and question, and no other"
        );
        for effect in effects {
            match effect {
                Effect::Alert { ticket, .. }
                    if self.question(ticket).is_some_and(|question| question.read) =>
                {
                    // The next one has its turn after another short pause.
                    self.unseen_since = None;
                    let effects = self.policy.already_read(self.now, ticket);
                    self.absorb(effects);
                }
                Effect::Alert { ticket, .. } => self.alerted(ticket),
                Effect::Silent { ticket, reason, .. } => self.silenced(ticket, reason),
                Effect::Record { ticket, .. } => {
                    let stop = self.stops.get_mut(&ticket).unwrap();
                    assert!(stop.desktop && !stop.waits && stop.outcome.is_none());
                    assert!(!std::mem::replace(&mut stop.listed, true), "listed twice");
                }
                Effect::Withdraw(ticket) => {
                    let question = self.question(ticket).unwrap();
                    assert!(question.alerts > 0 && !question.open);
                    assert!(!std::mem::replace(&mut question.withdrawn, true));
                    self.shade.take_if(|(shown, _)| *shown == ticket);
                }
                Effect::Look(ticket) => self.looks.push((self.now + self.slow, ticket)),
            }
        }
        if let Some((ticket, _)) = self.shade {
            let question = self.question(ticket).unwrap();
            assert!(question.open, "answered, and still up");
        }
        let mut questions = self.questions.values();
        let unseen = questions.any(|question| question.open && !question.read);
        if self.shade.is_some() || !unseen {
            self.unseen_since = None;
        } else {
            self.unseen_since.get_or_insert(self.now);
        }
    }

    fn alerted(&mut self, ticket: Ticket) {
        let (now, shade, is_asking) = (self.now, self.shade, self.is_asking());
        let idle = self.can_tell.then(|| now - self.touched);
        if let Some(stop) = self.stops.get_mut(&ticket) {
            assert_eq!(stop.outcome.replace(None), None, "settled twice");
            assert_eq!(stop.expected, None);
            assert!(!stop.overtaken, "no longer true");
            let waited = now - stop.since;
            if stop.waits {
                assert!(self.closing || waited >= BACKGROUND_WAIT);
                assert!(!is_asking || (self.closing && !stop.desktop));
            } else if !stop.desktop {
                assert_eq!(waited, Duration::ZERO, "held back for no reason");
            }
            let may_be_there = idle.is_some_and(|idle| idle < AT_COMPUTER);
            if stop.desktop && may_be_there && !self.closing {
                assert!(waited >= SECOND_LOOK, "someone may be there");
                let used_since = self.touched > stop.since + SLOWEST_LOOK;
                assert!(!used_since, "someone is there");
            }
        } else {
            let question = self.question(ticket).unwrap();
            assert!(question.open, "told after its answer");
            question.alerts += 1;
            if let Some((shown, covers_until)) = shade {
                assert!(shown != ticket, "told while it was still up");
                assert!(now >= covers_until, "a burst is one interruption");
            }
            self.shade = Some((ticket, now + QUESTION_BURST));
        }
    }

    fn silenced(&mut self, ticket: Ticket, reason: Reason) {
        let (is_asking, touched) = (self.is_asking(), self.touched);
        if let Some(stop) = self.stops.get_mut(&ticket) {
            assert_eq!(stop.outcome.replace(Some(reason)), None, "settled twice");
            if stop.expected.is_some() {
                assert_eq!(stop.expected, Some(reason));
                return;
            }
            match reason {
                Reason::AtComputer => assert!(stop.desktop && touched > stop.since),
                Reason::QuestionOpen => assert!(stop.waits && is_asking),
                Reason::Resumed
                | Reason::TurnEnded
                | Reason::SessionClosed
                | Reason::EventsLost => assert!(stop.overtaken, "nothing has overtaken it"),
                _ => panic!("{reason:?} does not go with a stop"),
            }
        } else {
            let question = self.question(ticket).unwrap();
            assert!(!question.open, "nobody was told of an open question");
            assert_eq!(question.alerts, 0);
            assert_eq!(question.silence.replace(reason), None, "settled twice");
        }
    }

    /// Let everything come to its end: each open question is answered from the
    /// phone, which has to show it for that.
    fn finish(mut self) {
        let long = Duration::from_secs(600);
        self.pass(long);
        while let Some((ticket, _)) = self.shade {
            let mut questions = self.questions.iter();
            let (key, _) = questions.find(|(_, q)| q.ticket == ticket).unwrap();
            self.act(Op::Answer(key.1));
            self.pass(long);
        }
        let mut questions = self.questions.values();
        assert!(questions.all(|question| !question.open || question.read));
        self.act(Op::Leave);
        self.pass(long);
        assert!(self.policy.chats.is_empty(), "nothing is kept for good");
        for stop in self.stops.values() {
            assert!(stop.outcome.is_some(), "a stop without an outcome");
        }
        for question in self.questions.values() {
            assert_eq!(question.withdrawn, question.alerts > 0);
            assert_ne!(question.withdrawn, question.silence.is_some());
        }
    }
}

fn process(pid: i32, on_desktop: bool) -> SourceIdentity {
    if on_desktop { desktop(pid) } else { child(pid) }
}

/// The histories are the same on every run. To look for others, set
/// `PROPTEST_RNG_SEED`, and `PROPTEST_CASES` for more of them.
#[test]
fn every_stop_and_question_ends_in_one_alert_or_one_reason() {
    let mut config = Config {
        failure_persistence: None,
        ..Config::default()
    };
    if config.rng_seed == RngSeed::Random {
        config.rng_seed = RngSeed::Fixed(1);
    }
    let last_ops = proptest::option::of(vec(op(), 0..10));
    let history = (any::<bool>(), vec(op(), 0..80), last_ops);
    TestRunner::new(config)
        .run(&history, |(desktop, ops, last_ops)| {
            let mut world = World::new(desktop);
            for op in ops {
                world.act(op);
            }
            if let Some(ops) = last_ops {
                world.close();
                for op in ops {
                    world.act(op);
                }
            }
            world.finish();
            Ok(())
        })
        .unwrap();
}
