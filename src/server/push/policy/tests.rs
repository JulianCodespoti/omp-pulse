use super::*;
use crate::authority::session_state::SourceKind;
use crate::server::push::KIND_NEEDS_INPUT;

const CHAT: &str = "/sessions/chat.jsonl";

/// A daemon child, told apart from others by its process.
fn child(pid: i32) -> SourceIdentity {
    SourceIdentity {
        kind: SourceKind::Child,
        source_id: pid as u64,
        binding_epoch: 1,
        pid: Some(pid),
        process_start: Some(1),
    }
}

/// A policy with a clock the test turns, driven by one chat's owner.
struct Bench {
    policy: Policy,
    now: Instant,
    owner: SourceIdentity,
}

impl Bench {
    fn new() -> Self {
        Self {
            policy: Policy::default(),
            now: Instant::now(),
            owner: child(1),
        }
    }

    fn after(&mut self, secs: u64) -> &mut Self {
        self.now += Duration::from_secs(secs);
        self
    }

    /// Let `secs` go by, waking the policy whenever it asked for it.
    fn pass(&mut self, secs: u64) -> Vec<String> {
        let until = self.now + Duration::from_secs(secs);
        let mut effects = Vec::new();
        while let Some(at) = self.policy.next_deadline().filter(|at| *at <= until) {
            self.now = at;
            effects.extend(self.policy.due(at));
        }
        self.now = until;
        told(effects)
    }

    fn on(&mut self, event: Event) -> Vec<String> {
        self.on_chat(CHAT, event)
    }

    fn on_chat(&mut self, chat: &str, event: Event) -> Vec<String> {
        told(self.policy.observe(self.now, chat, &self.owner, event))
    }
}

/// The body of each alert, and the reason for each silence.
fn told(effects: Vec<Effect>) -> Vec<String> {
    effects
        .into_iter()
        .map(|effect| match effect {
            Effect::Alert { alert, .. } => alert.body,
            Effect::Silent { reason, .. } => format!("({reason:?})"),
        })
        .collect()
}

fn replied(text: &str) -> Event {
    Event::Replied(Some(text.into()))
}

fn aborted(command: &str) -> Event {
    Event::Aborted {
        command: Some(command.into()),
    }
}

fn ended(command: &str) -> Event {
    Event::Ended {
        command: Some(command.into()),
        aborted: false,
    }
}

fn asked(text: &str) -> Event {
    Event::Asked(Alert {
        kind: KIND_NEEDS_INPUT,
        body: text.into(),
        req_id: None,
        quick_actions: None,
    })
}

#[test]
fn the_end_of_a_turn_quotes_its_reply_once() {
    let mut bench = Bench::new();
    bench.on(replied("Tests pass."));
    // Only tool calls: nothing newer to say.
    bench.on(Event::Replied(None));
    assert_eq!(bench.on(ended("one")), ["Tests pass."]);
    assert_eq!(bench.on(ended("two")), ["agent finished"]);
}

/// Stopping a turn silences that turn. The marker once outlived it and
/// swallowed the end of somebody else's.
#[test]
fn a_stopped_turn_is_silent_and_no_other() {
    let mut bench = Bench::new();
    bench.on(replied("Half an answer"));
    bench.on(aborted("stopped"));
    assert_eq!(bench.on(ended("stopped")), ["(Aborted)"]);
    assert_eq!(bench.on(ended("stopped")), ["agent finished"]);

    // The end itself may say so.
    let end = Event::Ended {
        command: None,
        aborted: true,
    };
    assert_eq!(bench.on(end), ["(Aborted)"]);

    bench.on(aborted("stopped"));
    assert_eq!(bench.on(ended("another prompt")), ["agent finished"]);
    bench.on(aborted("its end was lost"));
    bench.on(Event::Started);
    assert_eq!(bench.on(ended("its end was lost")), ["agent finished"]);
    bench.on(aborted("stopped"));
    bench.owner = child(2);
    assert_eq!(bench.on(ended("stopped")), ["agent finished"]);
}

/// A failed reply marks its run, so the turn's end does not ALSO buzz "agent
/// finished"; a healthy run after it is told.
#[test]
fn a_failed_turn_is_silent_and_the_next_run_is_not() {
    let mut bench = Bench::new();
    bench.on(replied("Half an answer"));
    bench.on(Event::Failed);
    assert_eq!(bench.on(ended("one")), ["(Failed)"]);
    assert_eq!(bench.on(ended("one")), ["agent finished"]);

    bench.on(Event::Failed);
    bench.on(Event::Started);
    assert_eq!(bench.on(ended("two")), ["agent finished"]);
    bench.on(Event::Failed);
    bench.on(replied("The retry worked."));
    assert_eq!(bench.on(ended("three")), ["The retry worked."]);
}

/// A burst of open dialogs buzzes once, but the question that follows an
/// answer (or a finished turn) is new and buzzes inside the window.
#[test]
fn a_burst_of_questions_is_one_alert_per_chat() {
    let mut bench = Bench::new();
    assert_eq!(bench.on(asked("first")), ["first"]);
    assert_eq!(bench.after(29).on(asked("second")), ["(Repeated)"]);
    assert_eq!(bench.on_chat("/other.jsonl", asked("theirs")), ["theirs"]);
    assert_eq!(bench.after(1).on(asked("third")), ["third"]);

    bench.on(Event::Closed);
    assert_eq!(bench.on(asked("after an answer")), ["after an answer"]);
    assert_eq!(bench.on(asked("burst")), ["(Repeated)"]);
    bench.on(ended("turn"));
    assert_eq!(bench.on(asked("after the turn")), ["after the turn"]);
}

/// Words a dead process left behind are not quoted as the next one's.
#[test]
fn nothing_outlives_the_owner_it_is_about() {
    let mut bench = Bench::new();
    let left = Event::Left(Reason::SessionClosed);
    bench.on(replied("Half an answer"));
    bench.owner = child(2);
    bench.on(left.clone());
    bench.owner = child(1);
    assert_eq!(bench.on(ended("one")), ["Half an answer"]);
    bench.on(replied("Half an answer"));
    bench.on(left);
    assert_eq!(bench.on(ended("two")), ["agent finished"]);
}

const WAITS: Event = Event::Waiting { resumed: false };
const STILL_WAITS: Event = Event::Waiting { resumed: true };
const NOTHING: [&str; 0] = [];

/// Whatever settles a stop first is the only word on it.
#[test]
fn a_background_wait_ends_in_one_alert_or_one_reason() {
    let mut bench = Bench::new();
    bench.on(WAITS);
    assert_eq!(bench.pass(119), NOTHING);
    assert_eq!(bench.pass(1), [STILL_RUNNING]);
    assert_eq!(bench.on(ended("one")), ["agent finished"]);

    for (event, outcome) in [
        (Event::Started, vec!["(Resumed)"]),
        (ended("two"), vec!["(TurnEnded)", "agent finished"]),
        (Event::Left(Reason::LinkLost), vec!["(LinkLost)"]),
        (Event::Left(Reason::SessionClosed), vec!["(SessionClosed)"]),
    ] {
        bench.on(WAITS);
        bench.pass(119);
        assert_eq!(bench.on(event), outcome);
        assert_eq!(bench.pass(3600), NOTHING);
    }

    bench.on(WAITS);
    bench.owner = child(2);
    assert_eq!(bench.on(Event::Replied(None)), ["(SessionClosed)"]);

    // The question is what the user has to know, and he knows.
    bench.on(WAITS);
    bench.on(asked("Which port?"));
    assert_eq!(bench.pass(120), ["(QuestionOpen)"]);
}

/// The marker of a run cut short lasts until the turn ends, however long the
/// work it left behind goes on.
#[test]
fn a_run_cut_short_stays_silent_past_its_background_work() {
    for (cut, reason) in [
        (aborted("stopped"), "(Aborted)"),
        (Event::Failed, "(Failed)"),
    ] {
        let mut bench = Bench::new();
        bench.on(replied("Half an answer"));
        bench.on(cut);
        assert_eq!(bench.on(WAITS), [reason]);
        assert_eq!(bench.pass(3600), NOTHING);
        // omp has answered the prompt by now and no longer names it.
        let end = Event::Ended {
            command: None,
            aborted: false,
        };
        assert_eq!(bench.on(end), [reason]);
    }
}

/// A desktop omp repeats where it stands when it reconnects.
#[test]
fn a_reconnected_wait_keeps_its_timer_and_starts_none() {
    let mut bench = Bench::new();
    bench.on(WAITS);
    bench.pass(100);
    assert_eq!(bench.on(STILL_WAITS), NOTHING);
    assert_eq!(bench.pass(20), [STILL_RUNNING]);
    assert_eq!(bench.on(STILL_WAITS), NOTHING);
    assert_eq!(bench.pass(3600), NOTHING);
    bench.on(ended("one"));

    // First heard of this way, it is old news.
    assert_eq!(bench.on(STILL_WAITS), NOTHING);
    assert_eq!(bench.pass(3600), NOTHING);
    assert_eq!(bench.on(ended("two")), ["agent finished"]);
}

/// The end of a turn that ended while the connection was down never arrives.
#[test]
fn an_owner_with_nothing_left_to_do_has_finished_what_it_waited_for() {
    let mut bench = Bench::new();
    assert_eq!(bench.on(Event::Settled), NOTHING);
    bench.on(replied("Built."));
    bench.on(ended("one"));
    assert_eq!(bench.on(Event::Settled), NOTHING);

    for wait in [WAITS, STILL_WAITS] {
        bench.on(Event::Started);
        bench.on(replied("Building."));
        bench.on(wait);
        assert_eq!(bench.on(Event::Settled).last().unwrap(), "Building.");
        assert_eq!(bench.on(Event::Settled), NOTHING);
        // Should its end turn up after all, it has been told.
        assert_eq!(bench.on(ended("two")), ["(Repeated)"]);
    }
    bench.on(Event::Started);
    assert_eq!(bench.on(ended("three")), ["agent finished"]);
}
