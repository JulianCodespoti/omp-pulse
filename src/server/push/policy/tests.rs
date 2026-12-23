use super::*;
use crate::authority::session_state::SourceKind;
use crate::server::push::KIND_NEEDS_INPUT;

mod any_order;

const CHAT: &str = "/sessions/chat.jsonl";
const NOTHING: [&str; 0] = [];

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

fn desktop(pid: i32) -> SourceIdentity {
    SourceIdentity {
        kind: SourceKind::Desktop,
        ..child(pid)
    }
}

/// A policy with a clock the test turns, driven by one chat's owner.
struct Bench {
    policy: Policy,
    now: Instant,
    owner: SourceIdentity,
    /// When someone last touched the computer, if that can be told.
    touched: Option<Instant>,
    /// What each ticket's alert said.
    said: HashMap<Ticket, String>,
}

impl Bench {
    fn new() -> Self {
        Self {
            policy: Policy::default(),
            now: Instant::now(),
            owner: child(1),
            touched: None,
            said: HashMap::new(),
        }
    }

    /// Let `secs` go by, waking the policy whenever it asked for it.
    fn pass(&mut self, secs: u64) -> Vec<String> {
        let until = self.now + Duration::from_secs(secs);
        let mut told = Vec::new();
        while let Some(at) = self.policy.next_deadline().filter(|at| *at <= until) {
            self.now = at;
            let effects = self.policy.due(at);
            told.extend(self.told(effects));
        }
        self.now = until;
        told
    }

    fn on(&mut self, event: Event) -> Vec<String> {
        self.on_chat(CHAT, event)
    }

    fn on_chat(&mut self, chat: &str, event: Event) -> Vec<String> {
        let effects = self.policy.observe(self.now, chat, &self.owner, event);
        self.told(effects)
    }

    fn touch(&mut self) {
        self.touched = Some(self.now);
    }

    /// The ticket of the question that was told as `text`.
    fn ticket(&self, text: &str) -> Ticket {
        let mut said = self.said.iter();
        *said.find(|(_, said)| *said == text).unwrap().0
    }

    /// The body of each alert, the reason for each silence, what was listed
    /// without a sound and what was taken back. Looks at the computer are
    /// answered on the spot.
    fn told(&mut self, effects: Vec<Effect>) -> Vec<String> {
        let mut told = Vec::new();
        for effect in effects {
            match effect {
                Effect::Alert { ticket, alert, .. } => {
                    self.said.insert(ticket, alert.body.clone());
                    told.push(alert.body);
                }
                Effect::Silent { reason, .. } => told.push(format!("({reason:?})")),
                Effect::Record { alert, .. } => told.push(format!("[{}]", alert.body)),
                Effect::Withdraw(ticket) => told.push(format!("-{}", self.said[&ticket])),
                Effect::Look(ticket) => {
                    let idle = self.touched.map(|touched| self.now - touched);
                    let effects = self.policy.looked(self.now, ticket, idle);
                    told.extend(self.told(effects));
                }
            }
        }
        told
    }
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

/// A question known by its own text.
fn asked(text: &str) -> Event {
    Event::Asked {
        id: text.into(),
        alert: Alert {
            kind: KIND_NEEDS_INPUT,
            body: text.into(),
            req_id: None,
            quick_actions: None,
        },
    }
}

fn closed(text: &str) -> Event {
    Event::Closed { id: text.into() }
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

/// The second question of a chat was dropped when it came within half a minute
/// of the first, answered or not, and the agent sat waiting for an answer
/// nobody knew it wanted.
#[test]
fn every_question_is_told_or_covered_by_one_that_is_open() {
    let mut bench = Bench::new();
    assert_eq!(bench.on(asked("first")), ["first"]);
    assert_eq!(bench.on(closed("first")), ["-first"]);
    assert_eq!(bench.on(asked("second")), ["second"]);

    // One interruption: the chat it opens shows both.
    assert_eq!(bench.on(asked("third")), NOTHING);
    assert_eq!(bench.on_chat("/other.jsonl", asked("theirs")), ["theirs"]);
    // The answer took the alert along, and one is still open.
    assert_eq!(bench.on(closed("second")), ["-second"]);
    assert_eq!(bench.pass(1), ["third"]);
    assert_eq!(bench.on(closed("third")), ["-third"]);
    assert_eq!(bench.pass(3600), NOTHING);

    // Long after the first, it is a new interruption.
    bench.on(asked("fourth"));
    bench.pass(30);
    assert_eq!(bench.on(asked("fifth")), ["fifth"]);
    // The fourth had its alert, until that of the fifth took its place.
    assert_eq!(bench.on(closed("fifth")), ["-fifth"]);
    assert_eq!(bench.pass(1), ["fourth"]);
    assert_eq!(bench.on(closed("fourth")), ["-fourth"]);

    // Answered before its turn came, it is never raised.
    bench.on(asked("sixth"));
    bench.on(asked("seventh"));
    assert_eq!(bench.on(closed("seventh")), ["(Answered)"]);
    assert_eq!(bench.on(closed("sixth")), ["-sixth"]);
    assert_eq!(bench.pass(3600), NOTHING);
}

/// Stopping a turn closes its questions one by one, and none of them is raised
/// on the way.
#[test]
fn questions_closed_together_do_not_buzz_as_they_go() {
    let mut bench = Bench::new();
    let texts = ["one", "two", "three"];
    let told: Vec<_> = texts
        .iter()
        .flat_map(|text| bench.on(asked(text)))
        .collect();
    assert_eq!(told, ["one"]);
    let told: Vec<_> = texts
        .iter()
        .flat_map(|text| bench.on(closed(text)))
        .collect();
    assert_eq!(told, ["-one", "(Answered)", "(Answered)"]);
    assert_eq!(bench.pass(3600), NOTHING);
}

/// omp says nothing about each question a run took with it when it ended.
#[test]
fn a_question_does_not_outlive_its_run_or_its_owner() {
    let mut bench = Bench::new();
    bench.on(asked("one"));
    bench.on(asked("two"));
    bench.on(asked("three"));
    assert_eq!(
        bench.on(Event::StillOpen(vec!["two".into()])),
        ["-one", "(TurnEnded)"]
    );
    assert_eq!(bench.pass(1), ["two"]);
    // The next turn's question is not part of this one's burst.
    bench.on(ended("turn"));
    assert_eq!(bench.on(asked("four")), ["four"]);
    assert_eq!(bench.on(Event::Left(Reason::LinkLost)), ["-two", "-four"]);
    assert_eq!(bench.pass(3600), NOTHING);
}

/// A desktop omp asks its open questions again when it reconnects, and what it
/// sent before an answer can arrive after it.
#[test]
fn a_question_asked_again_is_no_new_question() {
    let mut bench = Bench::new();
    assert_eq!(bench.on(asked("one")), ["one"]);
    bench.pass(3600);
    assert_eq!(bench.on(asked("one")), NOTHING);
    bench.on(closed("one"));
    assert_eq!(bench.on(asked("one")), NOTHING);
    // Answered before it was even heard of.
    bench.on(closed("two"));
    assert_eq!(bench.on(asked("two")), NOTHING);
    assert_eq!(bench.pass(3600), NOTHING);
}

/// Whoever sits at the computer gets the time to answer there before the phone
/// asks too. A chat that Pulse hosts is not on that screen.
#[test]
fn a_question_on_the_computer_is_first_asked_there() {
    let mut bench = Bench::new();
    bench.touch();
    assert_eq!(bench.on(asked("hosted")), ["hosted"]);

    bench.owner = desktop(2);
    assert_eq!(bench.on(asked("answered there")), ["-hosted"]);
    assert_eq!(bench.pass(29), NOTHING);
    assert_eq!(bench.on(closed("answered there")), ["(Answered)"]);
    bench.touch();
    assert_eq!(bench.on(asked("not seen")), NOTHING);
    assert_eq!(bench.pass(29), NOTHING);
    assert_eq!(bench.pass(1), ["not seen"]);
    bench.on(closed("not seen"));

    bench.pass(60);
    assert_eq!(bench.on(asked("nobody there")), ["nobody there"]);
    bench.on(closed("nobody there"));
    bench.touched = None;
    assert_eq!(bench.on(asked("no telling")), ["no telling"]);
}

/// The phone took one that was read down, and nothing else had the next one
/// raised: for half a minute it counted as covered by what nobody could see.
#[test]
fn a_question_that_has_been_read_covers_no_other() {
    let mut bench = Bench::new();
    let read = |bench: &mut Bench, text: &str| {
        let ticket = bench.ticket(text);
        let effects = bench.policy.already_read(bench.now, ticket);
        bench.told(effects)
    };
    bench.on(asked("one"));
    bench.on(asked("two"));
    bench.pass(30);
    bench.on(asked("three"));
    // Its answer leaves the phone empty, and the oldest is raised again.
    bench.on(closed("three"));
    assert_eq!(bench.pass(1), ["one"]);
    // But somebody has read that one. "two" never had an alert of its own.
    assert_eq!(read(&mut bench, "one"), NOTHING);
    assert_eq!(bench.pass(1), ["two"]);

    // With none left to raise, a new one is told at once.
    bench.on(closed("two"));
    assert_eq!(bench.pass(3600), NOTHING);
    assert_eq!(bench.on(asked("four")), ["four"]);
    // Known of or not, it is over with its answer.
    assert_eq!(bench.on(closed("one")), ["-one"]);
}

/// "one" was raised again beside the question that had just come in.
#[test]
fn a_question_that_had_its_turn_waits_for_the_one_that_is_up() {
    let mut bench = Bench::new();
    bench.on(asked("one"));
    bench.pass(30);
    bench.on(asked("two"));
    bench.on(closed("two"));
    assert_eq!(bench.on(asked("three")), ["three"]);
    // The end of a run ends the burst.
    bench.on(ended("one"));
    assert_eq!(bench.pass(3600), NOTHING);
    bench.on(closed("three"));
    assert_eq!(bench.pass(1), ["one"]);
}

/// Whoever had used the computer in the last minute counted as being there, so
/// getting up as the agent finished meant never being told.
#[test]
fn a_turn_that_ends_on_the_computer_is_told_unless_its_owner_is_still_there() {
    let mut bench = Bench::new();
    bench.owner = desktop(2);
    bench.touch();
    bench.pass(5);
    assert_eq!(bench.on(ended("one")), ["[agent finished]"]);
    assert_eq!(bench.pass(29), NOTHING);
    assert_eq!(bench.pass(1), ["agent finished"]);
    assert_eq!(bench.pass(3600), NOTHING);

    bench.touch();
    assert_eq!(bench.on(ended("two")), ["[agent finished]"]);
    bench.pass(1);
    bench.touch();
    assert_eq!(bench.pass(29), ["(AtComputer)"]);
    assert_eq!(bench.pass(3600), NOTHING);

    // Nobody has been there for a minute, or there is no telling.
    assert_eq!(bench.on(ended("three")), ["agent finished"]);
    bench.touched = None;
    assert_eq!(bench.on(ended("four")), ["agent finished"]);

    // The next prompt settles it. Closing the chat does not.
    bench.touch();
    bench.on(ended("five"));
    assert_eq!(bench.on(Event::Started), ["(Resumed)"]);
    bench.on(ended("six"));
    assert_eq!(bench.on(Event::Left(Reason::SessionClosed)), NOTHING);
    assert_eq!(bench.pass(30), ["agent finished"]);
    assert!(bench.policy.chats.is_empty());
}

/// What someone does at the computer says nothing about a chat that is only on
/// the phone.
#[test]
fn a_chat_that_pulse_hosts_is_told_whoever_is_at_the_computer() {
    let mut bench = Bench::new();
    bench.touch();
    assert_eq!(bench.on(ended("one")), ["agent finished"]);
    bench.on(WAITS);
    bench.pass(119);
    bench.touch();
    assert_eq!(bench.pass(1), [STILL_RUNNING]);
}

/// By the time a wait is told, two minutes have shown who is there.
#[test]
fn one_look_settles_a_background_wait() {
    let mut bench = Bench::new();
    bench.owner = desktop(2);
    bench.touch();
    bench.on(WAITS);
    assert_eq!(bench.pass(120), [STILL_RUNNING]);
    bench.on(Event::Started);
    bench.on(WAITS);
    bench.pass(100);
    bench.touch();
    assert_eq!(bench.pass(20), ["(AtComputer)"]);
    assert_eq!(bench.pass(3600), NOTHING);
}

/// Once the daemon has missed events, a wait may be over and a question
/// answered, and it must not say otherwise.
#[test]
fn what_rests_on_lost_events_is_dropped() {
    let mut bench = Bench::new();
    bench.on(replied("Half an answer"));
    bench.on(asked("still open"));
    bench.on(asked("answered"));
    bench.on(WAITS);
    let open = HashMap::from([(CHAT.to_string(), vec!["still open".to_string()])]);
    let effects = bench.policy.events_lost(bench.now, &open);
    assert_eq!(bench.told(effects), ["(EventsLost)", "(EventsLost)"]);
    assert_eq!(bench.pass(3600), NOTHING);
    let effects = bench.policy.events_lost(bench.now, &HashMap::new());
    assert_eq!(bench.told(effects), ["-still open"]);

    // The stop that cut the run short may have been of another.
    bench.on(aborted("stopped"));
    bench.policy.events_lost(bench.now, &open);
    assert_eq!(bench.on(ended("stopped")), ["agent finished"]);
}

/// Nobody was told of a turn that ended among the lost events. The owner knows
/// how its run stands, and is asked once what was left of them is dealt with.
#[test]
fn the_owner_says_what_became_of_a_run_whose_events_were_lost() {
    let ask = |bench: &mut Bench, run| {
        let runs = bench.policy.open_runs().into_iter();
        let runs = runs.map(|chat| (chat, run)).collect();
        let effects = bench.policy.runs_are(bench.now, &runs);
        bench.told(effects)
    };
    let lose = |bench: &mut Bench| {
        let effects = bench.policy.events_lost(bench.now, &HashMap::new());
        bench.told(effects)
    };
    let mut bench = Bench::new();
    bench.on(Event::Started);
    assert_eq!(lose(&mut bench), NOTHING);
    assert_eq!(ask(&mut bench, Run::On), NOTHING);
    assert_eq!(ask(&mut bench, Run::Over), ["agent finished"]);
    assert_eq!(ask(&mut bench, Run::Over), NOTHING);

    // A wait may have begun among them, or gone on. Two minutes tell.
    for before in [Event::Started, WAITS] {
        bench.on(Event::Started);
        bench.on(before);
        lose(&mut bench);
        assert_eq!(ask(&mut bench, Run::Waiting), NOTHING);
        assert_eq!(bench.pass(119), NOTHING);
        assert_eq!(bench.pass(1), [STILL_RUNNING]);
        // Told once, however often this happens.
        assert_eq!(lose(&mut bench), NOTHING);
        assert_eq!(ask(&mut bench, Run::Waiting), NOTHING);
        assert_eq!(bench.pass(3600), NOTHING);
        assert_eq!(ask(&mut bench, Run::Over), ["agent finished"]);
    }

    // What was left of the events told it in full.
    bench.on(Event::Started);
    lose(&mut bench);
    bench.on(replied("Tests pass."));
    assert_eq!(bench.on(ended("one")), ["Tests pass."]);
    assert_eq!(bench.policy.open_runs(), NOTHING);
}

/// What was being held back was gone with the daemon: an update in the second
/// minute of a wait, or while the computer was in use, and nobody was told.
#[test]
fn a_daemon_that_stops_tells_what_it_was_holding_back() {
    let close = |bench: &mut Bench| {
        let effects = bench.policy.close(bench.now);
        let mut told = bench.told(effects);
        told.extend(bench.pass(3600));
        told
    };
    let mut at_work = Bench::new();
    at_work.owner = desktop(2);
    at_work.touch();
    at_work.on(ended("one"));
    assert_eq!(close(&mut at_work), ["agent finished"]);
    // Until it is gone, nothing is held back any more.
    at_work.touch();
    at_work.on(Event::Started);
    assert_eq!(at_work.on(ended("two")), ["agent finished"]);

    // The work goes on in the terminal. That of a hosted chat does not, and
    // that is news to someone who was told that it was running.
    let mut in_terminal = Bench::new();
    in_terminal.owner = desktop(2);
    in_terminal.on(WAITS);
    assert_eq!(close(&mut in_terminal), [STILL_RUNNING]);
    let mut asking = Bench::new();
    asking.owner = desktop(2);
    asking.on(WAITS);
    asking.on(asked("Which port?"));
    assert_eq!(close(&mut asking), ["(QuestionOpen)"]);
    for told_before in [0, 120] {
        let mut hosted = Bench::new();
        hosted.on(replied("The server is up."));
        hosted.on(WAITS);
        hosted.pass(told_before);
        let gone = "Pulse stopped, and its background work with it. The server is up.";
        assert_eq!(close(&mut hosted), [gone]);
        assert_eq!(hosted.on(ended("one")), ["(Repeated)"]);
    }
}

/// The daemon aborts the turns of its own agents as it stops. The next one
/// finds out and says so, and it is not the user who stopped them.
#[test]
fn a_turn_that_ends_with_the_daemon_was_not_stopped_by_the_user() {
    let mut bench = Bench::new();
    for owner in [child(1), desktop(2)] {
        bench.owner = owner;
        bench.on(Event::Started);
        bench.on(aborted("one"));
        assert_eq!(bench.on(ended("one")), ["(Aborted)"]);
        bench.on(Event::Started);
    }
    bench.policy.close(bench.now);
    bench.on(aborted("one"));
    assert_eq!(bench.on(ended("one")), ["(Aborted)"], "in a terminal");
    bench.owner = child(1);
    bench.on(Event::Started);
    bench.on(aborted("one"));
    assert_eq!(bench.on(ended("one")), ["(Interrupted)"]);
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
/// That of a turn that ran until then used to be told by nobody.
#[test]
fn an_owner_with_nothing_left_to_do_has_finished() {
    let mut bench = Bench::new();
    bench.on(Event::Started);
    bench.on(replied("Built."));
    assert_eq!(bench.on(Event::Settled), ["Built."]);
    // All of it turns up after all.
    bench.on(replied("Built."));
    assert_eq!(bench.on(ended("one")), ["(Repeated)"]);
    // Its words are not those of the next turn.
    bench.on(Event::Started);
    assert_eq!(bench.on(ended("two")), ["agent finished"]);

    // The user stopped it, and that much was heard.
    bench.on(Event::Started);
    bench.on(aborted("three"));
    assert_eq!(bench.on(Event::Settled), ["(Aborted)"]);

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

    // The repeat does not settle what is still being decided.
    bench.owner = desktop(2);
    bench.touch();
    bench.on(WAITS);
    assert_eq!(
        bench.on(Event::Settled),
        ["(TurnEnded)", "[agent finished]"]
    );
    assert_eq!(bench.on(ended("four")), ["(Repeated)"]);
    assert_eq!(bench.pass(30), ["agent finished"]);
}

/// The next daemon goes on with the same agents. It must not ask again what is
/// on the phone already, and still tell what this one was holding back.
#[test]
fn the_next_daemon_goes_on_where_this_one_was() {
    let mut last = Policy::default();
    let now = Instant::now();
    let owner = SourceIdentity {
        kind: SourceKind::Child,
        source_id: 4,
        binding_epoch: 1,
        pid: Some(10),
        process_start: Some(20),
    };
    let ask = |id: &str| Event::Asked {
        id: id.to_string(),
        alert: Alert {
            kind: super::super::KIND_NEEDS_INPUT,
            body: "Deploy?".to_string(),
            req_id: Some(1),
            quick_actions: None,
        },
    };
    last.observe(now, "/a", &owner, Event::Started);
    let told = last.observe(now, "/a", &owner, ask("q1"));
    let [Effect::Alert { ticket, .. }] = told.as_slice() else {
        panic!("{told:?}");
    };
    last.observe(now, "/b", &owner, Event::Started);
    last.observe(now, "/b", &owner, Event::Replied(Some("Built.".into())));
    last.observe(now, "/b", &owner, Event::Waiting { resumed: false });

    let text = serde_json::to_string(&last).unwrap();
    let mut next: Policy = serde_json::from_str(&text).unwrap();
    let now = Instant::now();
    next.resume(now);
    assert_eq!(next.due(now), [], "nothing is told twice");
    assert_eq!(next.observe(now, "/a", &owner, ask("q1")), []);
    let answered = next.observe(now, "/a", &owner, Event::Closed { id: "q1".into() });
    assert!(
        answered.contains(&Effect::Withdraw(*ticket)),
        "{answered:?}"
    );
    // Its two minutes go on from where they were.
    let due = next.next_deadline().expect("the wait goes on");
    assert!(due > now + BACKGROUND_WAIT - Duration::from_secs(5) && due <= now + BACKGROUND_WAIT);
    assert!(next.would_miss_work("/b"));
    let told = next.due(due);
    assert!(
        matches!(told.as_slice(), [Effect::Alert { session, alert, .. }]
            if session == "/b" && alert.body.contains("Built.")),
        "{told:?}"
    );
}
