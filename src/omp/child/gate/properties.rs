//! The gate against a model of omp, over random histories.
//!
//! The model is what the settler's proof rests on (see [`ChildGate::judge`]):
//! omp runs the calls it reads one at a time, in order, and answers each
//! before the next. Everything else is up to chance: which calls time out,
//! whether a switch lands, when a turn runs, when callers give up, whether omp
//! moves to another copy of the conversation by itself.
//!
//! The daemon knows a file only by its header, so that is all the model shows
//! it. A fork and a copy by an older omp have the same one.

use super::*;
use proptest::prelude::*;
use std::collections::VecDeque;

/// A session file: the conversation in it, which only the model knows, and what
/// its header tells.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct File {
    chat: u8,
    /// The folder it is in: `/move` files the same session elsewhere.
    place: u8,
    id: u32,
    made: Made,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Made {
    New,
    ForkOf(u32),
    /// omp goes on in a sibling when another omp holds the original. It says so
    /// in the header from 18.13.2 on.
    CopyOf(u32, bool),
}

impl File {
    fn of(chat: u8) -> Self {
        Self {
            chat,
            place: 0,
            id: chat.into(),
            made: Made::New,
        }
    }

    /// What `follow::kin` reads from the two files.
    fn kin(self, bound: Self) -> Kin {
        match self.made {
            _ if self.id == bound.id => Kin::Moved,
            Made::CopyOf(source, true) if source == bound.id => Kin::Continues,
            Made::CopyOf(source, false) | Made::ForkOf(source) if source == bound.id => Kin::Names,
            _ => Kin::Unrelated,
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Kind {
    Read,
    Write,
    Prompt,
    Compact,
}

impl Kind {
    fn command(self) -> &'static str {
        match self {
            Self::Read => "get_state",
            Self::Write => "set_model",
            Self::Prompt => "prompt",
            Self::Compact => "compact",
        }
    }
}

#[derive(Clone, Debug)]
enum Step {
    Send(Kind),
    Stop,
    /// Switch an idle child to another conversation, or fork this one.
    Switch(u8),
    Fork(u8),
    /// Whoever asked for the move is gone.
    DropMove,
    /// omp runs the next call. A move lands only when `lands`.
    Run {
        lands: bool,
    },
    /// A waiting call's deadline passes.
    Expire(prop::sample::Index),
    DialogAnswerFails,
    OmpMovesToACopy,
    ChatMovesToAnotherFolder,
    /// Another agent or a desktop opens the file omp is on, or lets go of it.
    TakenByOthers(bool),
    PlanBegins,
    PlanEnds {
        moved: bool,
    },
    PlanExpires,
    TurnStarts,
    TurnEnds,
    Ask,
    AskGoesUnanswered,
}

fn step() -> impl Strategy<Value = Step> {
    let kind = prop_oneof![
        Just(Kind::Read),
        Just(Kind::Write),
        Just(Kind::Prompt),
        Just(Kind::Compact),
    ];
    prop_oneof![
        4 => kind.prop_map(Step::Send),
        1 => Just(Step::Stop),
        2 => (1u8..4).prop_map(Step::Switch),
        1 => (4u8..7).prop_map(Step::Fork),
        1 => Just(Step::DropMove),
        5 => any::<bool>().prop_map(|lands| Step::Run { lands }),
        3 => any::<prop::sample::Index>().prop_map(Step::Expire),
        1 => Just(Step::DialogAnswerFails),
        1 => Just(Step::OmpMovesToACopy),
        1 => Just(Step::ChatMovesToAnotherFolder),
        1 => any::<bool>().prop_map(Step::TakenByOthers),
        1 => Just(Step::PlanBegins),
        1 => any::<bool>().prop_map(|moved| Step::PlanEnds { moved }),
        1 => Just(Step::PlanExpires),
        1 => Just(Step::TurnStarts),
        2 => Just(Step::TurnEnds),
        3 => Just(Step::Ask),
        1 => Just(Step::AskGoesUnanswered),
    ]
}

struct Frame {
    id: String,
    call: Written,
}

enum Written {
    /// Admitted for this conversation, and must run in it.
    Ordinary {
        chat: u8,
    },
    Move {
        by: Lost,
        to: u8,
        token: u64,
    },
    Stop,
    Ask,
}

/// The daemon's side of one child, and omp's.
struct World {
    gate: ChildGate,
    bound: File,
    moving: Option<(u64, Lost)>,
    turn: bool,
    asking: bool,
    retired: bool,
    ids: u64,
    marks_copies: bool,
    taken: bool,
    files: u32,
    file: File,
    queue: VecDeque<Frame>,
}

impl World {
    fn new(marks_copies: bool) -> Self {
        let file = File::of(0);
        Self {
            gate: ChildGate::default(),
            bound: file,
            moving: None,
            turn: false,
            asking: false,
            retired: false,
            ids: 0,
            marks_copies,
            taken: false,
            files: 100,
            file,
            queue: VecDeque::new(),
        }
    }

    /// Admit and write, as `dispatch_rpc` does under the stdin lock.
    fn write(&mut self, command: &str, access: RpcAccess<'_>, call: Written) -> bool {
        self.ids += 1;
        let id = format!("r{}", self.ids);
        let (tx, _rx) = oneshot::channel();
        let admitted = self.gate.admit_rpc(&id, command, 1, tx, access).is_ok();
        assert!(
            !(admitted && self.retired),
            "a retired child took {command}"
        );
        if admitted {
            self.queue.push_back(Frame { id, call });
        }
        admitted
    }

    fn made_from_this(&mut self, chat: u8, made: Made) -> File {
        self.files += 1;
        File {
            chat,
            place: 0,
            id: self.files,
            made,
        }
    }

    fn begin_move(&mut self, command: &str, to: u8, by: Lost) {
        // `retarget_ready`: never a child that is working or in doubt.
        if self.moving.is_some() || self.turn || !self.gate.quiescent() {
            return;
        }
        let token = self.gate.token().unwrap();
        self.gate.phase = ChildPhase::Retargeting(token);
        self.moving = Some((token, by.clone()));
        let written = self.write(
            command,
            RpcAccess::Retarget(token),
            Written::Move { by, to, token },
        );
        assert!(written, "an exclusive move is always admitted");
    }

    fn drop_move(&mut self) {
        if let Some((token, by)) = self.moving.take() {
            self.gate.lose_retarget(token, by);
        }
    }

    /// omp runs one call and the daemon hears the answer.
    fn run(&mut self, lands: bool) {
        let Some(Frame { id, call }) = self.queue.pop_front() else {
            return;
        };
        match call {
            Written::Ordinary { chat } => {
                assert_eq!(
                    self.file.chat, chat,
                    "a call admitted for one conversation ran in another"
                );
                self.gate.complete_rpc(&id);
                // The monitor checks the file every state read names.
                if self.gate.phase == ChildPhase::Active && self.file != self.bound {
                    self.gate.lose_binding(Lost::Unexplained);
                }
            }
            Written::Stop => {
                self.turn = false;
                self.gate.complete_rpc(&id);
            }
            Written::Move { by, to, token } => {
                if lands {
                    self.file = match by {
                        Lost::Fork => self.made_from_this(to, Made::ForkOf(self.file.id)),
                        _ => File::of(to),
                    };
                }
                self.gate.complete_rpc(&id);
                // Only the caller that still holds the lease follows the move.
                if matches!(self.moving, Some((moving, _)) if moving == token)
                    && self.gate.binding_known()
                {
                    self.moving = None;
                    self.bound = self.file;
                    self.gate.end_retarget(token);
                }
            }
            Written::Ask => {
                self.gate.complete_rpc(&id);
                // An answer that came after the settler stopped waiting.
                if !std::mem::take(&mut self.asking) {
                    return;
                }
                // The settler files the child under the file omp is on, and
                // takes everybody along when that is the same conversation.
                if self.file != self.bound && !self.taken {
                    let kin = self.file.kin(self.bound);
                    if self.gate.conversation_went(kin) {
                        assert_eq!(
                            self.file.chat, self.bound.chat,
                            "everybody was taken to another conversation"
                        );
                    } else {
                        assert!(
                            !matches!(kin, Kin::Moved | Kin::Continues),
                            "the conversation went on without anybody"
                        );
                    }
                    self.bound = self.file;
                }
                let omp = if self.file == self.bound {
                    Whereabouts::Bound
                } else {
                    Whereabouts::Elsewhere
                };
                self.judge(omp);
            }
        }
    }

    fn judge(&mut self, omp: Whereabouts) -> Verdict {
        let working = self.turn || self.gate.call_running();
        let verdict = self.gate.judge(omp, working);
        if verdict == Verdict::Retire {
            assert!(!self.turn, "a running turn was cut");
            self.retired = true;
        }
        verdict
    }

    fn ask(&mut self) {
        if !self.asking && self.gate.phase == ChildPhase::Active && self.gate.unanswered() {
            self.asking = self.write("get_state", RpcAccess::Ask("/", 1), Written::Ask);
            assert!(self.asking, "the settler may always ask");
        }
    }

    fn ask_goes_unanswered(&mut self) {
        if std::mem::take(&mut self.asking) {
            let asked = self.gate.asked;
            let id = self
                .gate
                .pending
                .iter()
                .find(|(_, rpc)| rpc.token == asked)
                .map(|(id, _)| id.clone());
            if let Some(id) = id {
                self.gate.fail_rpc(&id, asked, false);
            }
            self.judge(Whereabouts::Silent);
        }
    }

    fn expire_one(&mut self, pick: impl FnOnce(&[(String, u64)]) -> Option<(String, u64)>) {
        let mut waiting: Vec<(String, u64)> = self
            .gate
            .pending
            .iter()
            .filter(|(_, rpc)| rpc.call == Call::Waiting && rpc.token != self.gate.asked)
            .map(|(id, rpc)| (id.clone(), rpc.token))
            .collect();
        waiting.sort_by_key(|(_, token)| *token);
        if let Some((id, token)) = pick(&waiting) {
            let moves = effect(&self.gate.pending[&id].command) == Effect::Moves;
            self.gate.fail_rpc(&id, token, false);
            if moves {
                self.drop_move();
            }
        }
    }

    fn plan(&self) -> Option<u64> {
        match self.gate.phase {
            ChildPhase::PlanTransition(token) => Some(token),
            _ => None,
        }
    }

    fn apply(&mut self, step: &Step) {
        match step {
            Step::Send(kind) => {
                let command = kind.command();
                let known = self.gate.binding_known();
                let written = self.write(
                    command,
                    RpcAccess::Bound("/", 1),
                    Written::Ordinary {
                        chat: self.bound.chat,
                    },
                );
                assert!(
                    !written || known,
                    "{command} was admitted while the child's file was unknown"
                );
            }
            Step::Stop => {
                let written = self.write("abort", RpcAccess::Stop("/", 1), Written::Stop);
                assert_eq!(
                    written, !self.retired,
                    "Stop is refused only by a dead child"
                );
            }
            Step::Switch(to) => {
                self.begin_move("switch_session", *to, Lost::Switch(to.to_string()));
            }
            Step::Fork(to) => self.begin_move("fork", *to, Lost::Fork),
            Step::DropMove => self.drop_move(),
            Step::Run { lands } => self.run(*lands),
            Step::Expire(index) => self.expire_one(|waiting| {
                (!waiting.is_empty()).then(|| waiting[index.index(waiting.len())].clone())
            }),
            Step::DialogAnswerFails => {
                if self.gate.phase == ChildPhase::Active && self.gate.binding_known() {
                    self.gate.unknown_write = Some(self.gate.next_token);
                }
            }
            // It moves as it writes, so never while a switch is being made.
            Step::OmpMovesToACopy if self.moving.is_none() && self.plan().is_none() => {
                let made = Made::CopyOf(self.file.id, self.marks_copies);
                self.file = self.made_from_this(self.file.chat, made);
                if self.gate.phase == ChildPhase::Active {
                    self.gate.lose_binding(Lost::Copied); // omp's notice
                }
            }
            Step::OmpMovesToACopy => {}
            // omp says nothing about it: the next state read shows it.
            Step::ChatMovesToAnotherFolder if self.moving.is_none() && self.plan().is_none() => {
                self.file.place = self.file.place.wrapping_add(1);
            }
            Step::ChatMovesToAnotherFolder => {}
            Step::TakenByOthers(taken) => self.taken = *taken,
            Step::PlanBegins => {
                if !self.turn && self.gate.quiescent() {
                    let token = self.gate.token().unwrap();
                    self.gate.phase = ChildPhase::PlanTransition(token);
                }
            }
            Step::PlanEnds { moved } => {
                if self.plan().is_some() {
                    if *moved {
                        self.file = self.made_from_this(9, Made::ForkOf(self.file.id));
                        self.bound = self.file;
                    }
                    self.gate.phase = ChildPhase::Active;
                }
            }
            Step::PlanExpires => {
                if let Some(token) = self.plan() {
                    self.gate.expire_plan_transition(token);
                }
            }
            Step::TurnStarts => self.turn = !self.retired,
            Step::TurnEnds => self.turn = false,
            Step::Ask => self.ask(),
            Step::AskGoesUnanswered => self.ask_goes_unanswered(),
        }
    }

    /// Nothing is under way that ends on its own clock.
    fn let_deadlines_pass(&mut self) {
        self.drop_move();
        if let Some(token) = self.plan() {
            self.gate.expire_plan_transition(token);
        }
    }

    fn usable(&self) -> bool {
        self.gate.ordinary_ready()
    }
}

fn history() -> impl Strategy<Value = Vec<Step>> {
    prop::collection::vec(step(), 0..60)
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 2_000,
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    /// `World` asserts, at every step of any history: a call admitted for one
    /// conversation never runs in another, none is admitted while the child's
    /// file is unknown, no running turn is cut, Stop is always taken, and a
    /// retired child takes nothing.
    #[test]
    fn no_history_lets_a_call_reach_the_wrong_file(steps in history(), marks in any::<bool>()) {
        let mut world = World::new(marks);
        for step in &steps {
            world.apply(step);
        }
        while !world.queue.is_empty() {
            world.run(true);
        }
    }

    /// Once omp answers, a child in any reachable state takes sends again or
    /// has been replaced. A running turn is waited for, never cut.
    #[test]
    fn an_omp_that_answers_always_settles(
        steps in history(), lands in any::<bool>(), marks in any::<bool>()
    ) {
        let mut world = World::new(marks);
        for step in &steps {
            world.apply(step);
        }
        while !world.queue.is_empty() {
            world.run(lands);
        }
        world.let_deadlines_pass();
        for turn_over in [false, true] {
            world.turn &= !turn_over;
            for _ in 0..3 {
                world.ask();
                while !world.queue.is_empty() {
                    world.run(lands);
                }
            }
            prop_assert!(
                world.usable() || world.retired || (world.turn && !world.gate.binding_known()),
                "still shut: turn {}, phase {:?}", world.turn, world.gate.phase
            );
        }
        prop_assert!(!world.gate.unanswered() || world.retired);
    }

    /// Once the deadline passes without an answer, the same holds.
    #[test]
    fn an_omp_that_never_answers_always_settles(steps in history(), marks in any::<bool>()) {
        let mut world = World::new(marks);
        for step in &steps {
            world.apply(step);
        }
        // omp hangs here: nothing in the queue ever runs.
        while world.gate.pending.values().any(|rpc| {
            rpc.call == Call::Waiting && rpc.token != world.gate.asked
        }) {
            world.expire_one(|waiting| waiting.first().cloned());
        }
        world.let_deadlines_pass();
        for turn_over in [false, true] {
            world.turn &= !turn_over;
            world.ask();
            world.ask_goes_unanswered();
            prop_assert!(
                world.usable() || world.retired || (world.turn && !world.gate.binding_known()),
                "still shut: turn {}, phase {:?}", world.turn, world.gate.phase
            );
        }
    }
}
