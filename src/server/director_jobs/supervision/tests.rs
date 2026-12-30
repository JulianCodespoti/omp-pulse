//! The owner sets the limits. Changing text or restarting the daemon cannot grant a move.
use super::*;
use crate::server::director_jobs::{Book, Schedule, Wish};
use crate::sessions::jsonl::{Said, StoryTurn};
use proptest::prelude::*;

fn policy(mode: Mode) -> Policy {
    Policy {
        mode,
        events: true,
        project: std::env::temp_dir().to_string_lossy().into_owned(),
        budget: 200,
        deadline: 5_000,
        limit: 2,
        moves: vec![Move::Verify, Move::Recover],
        ..Policy::default()
    }
}

fn running() -> Job {
    let mut job = Book::default()
        .create(
            Wish {
                title: Some("Overnight".into()),
                task: Some("Check the export".into()),
                schedule: Some(Schedule {
                    every: Some(30),
                    ..Schedule::default()
                }),
                watch: Some(Watch::Chats(vec![])),
            },
            String::new(),
            10,
        )
        .unwrap();
    job.configure(policy(Mode::Supervise), 100).unwrap();
    job.begin("run".into(), Default::default(), 200);
    job
}

proptest! {
    #[test]
    fn watch_has_no_authority_even_with_a_forged_list(index in 0..6_usize, limit in 1..255_u8) {
        let mut p = policy(Mode::Watch);
        let action = [Move::Verify, Move::Redirect, Move::Alternative, Move::Recover, Move::Launch, Move::Model][index];
        p.moves = vec![action];
        p.limit = limit;
        prop_assert!(!p.permits(action));
        prop_assert!(p.check(100).is_err());
    }
}

#[test]
fn manager_only_moves_and_limits_are_not_advice() {
    for action in [Move::Model, Move::Launch] {
        let mut p = policy(Mode::Supervise);
        p.moves.push(action);
        assert!(!p.permits(action));
        assert!(p.check(0).is_err());
        p.mode = Mode::Manage;
        assert!(p.check(0).is_err(), "no approved model or brief");
        p.model = "provider/id".into();
        p.brief = "Write a separate draft".into();
        assert!(p.check(0).is_ok());
        assert!(p.check(5_000).is_err());
        p.budget = 0;
        assert!(p.check(0).is_err());
    }
    let mut job = running();
    assert_eq!(job.limit(4999), None);
    assert!(job.limit(5000).is_some());
    job.cost = 2.0;
    assert!(job.limit(201).is_some());
    job.cost = 1.5;
    job.shift.as_mut().unwrap().workers = 0.5;
    assert!(job.limit(201).is_some());
}

#[test]
fn no_repeated_charge_for_a_streaming_tool_or_a_second_screenshot() {
    let mut chat = Chat {
        running: true,
        ..Chat::default()
    };
    let mut story = Story {
        turns: vec![StoryTurn {
            at: Some(10),
            request: "Build an export".into(),
            ..StoryTurn::default()
        }],
        ..Story::default()
    };
    assert!(checkpoint(&chat, &story).is_none());
    story.turns[0].first = Some(Said {
        text: "I will build a preview".into(),
        ..Said::default()
    });
    let plan = checkpoint(&chat, &story).unwrap();
    story.turns[0].tool_calls = 32;
    chat.active_at += 100;
    assert_eq!(checkpoint(&chat, &story).unwrap(), plan);
    story.turns[0].pictures = 1;
    let proof = checkpoint(&chat, &story).unwrap();
    assert_ne!(proof, plan);
    story.turns[0].pictures = 2;
    assert_eq!(checkpoint(&chat, &story).unwrap(), proof);
    chat.awaiting = true;
    let blocked = checkpoint(&chat, &story).unwrap();
    assert_ne!(blocked, proof);
    chat.awaiting = false;
    chat.running = false;
    story.standing = jsonl::Standing::Ended;
    assert_ne!(checkpoint(&chat, &story).unwrap(), blocked);
}

#[test]
fn reservation_survives_a_restart_and_an_approval_is_never_a_recovery() {
    let mut job = running();
    let mut chat = Chat {
        path: "target".into(),
        running: true,
        ..Chat::default()
    };
    let mut story = Story {
        turns: vec![StoryTurn {
            at: Some(10),
            request: "Check the export".into(),
            ..StoryTurn::default()
        }],
        ..Story::default()
    };
    let mut case = Case::capture(200, &chat, &story, "their plan");
    case.baseline = Some(1.0);
    job.shift.as_mut().unwrap().cases.push(case);
    chat.awaiting = true;
    assert!(
        job.reserve(Move::Verify, Some((&chat, &story)), 201)
            .is_err()
    );
    chat.awaiting = false;
    assert!(
        job.reserve(Move::Recover, Some((&chat, &story)), 201)
            .is_err()
    );
    story.turns[0].at = Some(202);
    assert!(
        job.reserve(Move::Verify, Some((&chat, &story)), 203)
            .is_err()
    );
    story.turns[0].at = Some(10);
    story.turns[0].request = "Something else".into();
    assert!(
        job.reserve(Move::Verify, Some((&chat, &story)), 203)
            .is_err()
    );
    story.turns[0].request = "Check the export".into();
    job.reserve(Move::Verify, Some((&chat, &story)), 204)
        .unwrap();
    let mut restored: Job = serde_json::from_slice(&serde_json::to_vec(&job).unwrap()).unwrap();
    assert!(
        restored
            .reserve(Move::Verify, Some((&chat, &story)), 205)
            .is_err()
    );
    restored.pause("");
    assert!(
        restored
            .reserve(Move::Verify, Some((&chat, &story)), 206)
            .is_err()
    );
}

#[test]
fn trial_input_never_contains_the_answer_or_another_arms_work() {
    let mut case = Case::capture(200, &Chat::default(), &Story::default(), "the old plan");
    case.next = "secret correction".into();
    case.reply = "secret result".into();
    case.suggestion = "secret advice".into();
    let first = case.trial_prompt(0);
    case.trials.push(Trial {
        text: "secret previous attempt".into(),
        cost: 0.3,
        elapsed: 1500,
    });
    let second = case.trial_prompt(1);
    for text in [&first, &second] {
        assert!(text.contains("the old plan"));
        assert!(!text.contains("secret"));
    }
    assert_ne!(first, second);
}

#[test]
fn a_recovery_needs_a_known_interruption_and_an_idle_worker() {
    let mut job = running();
    let mut chat = Chat {
        path: "target".into(),
        cut_off: true,
        ..Chat::default()
    };
    let story = Story {
        turns: vec![StoryTurn {
            at: Some(12),
            request: "Build".into(),
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut case = Case::capture(200, &chat, &story, "agent exited");
    case.baseline = Some(1.0);
    job.shift.as_mut().unwrap().cases.push(case);
    chat.running = true;
    assert!(
        job.reserve(Move::Recover, Some((&chat, &story)), 201)
            .is_err()
    );
    chat.running = false;
    chat.approval = "Publish".into();
    assert!(
        job.reserve(Move::Recover, Some((&chat, &story)), 202)
            .is_err()
    );
    chat.approval.clear();
    let permit = job
        .reserve(Move::Recover, Some((&chat, &story)), 203)
        .unwrap();
    assert!(permit.text.starts_with(PREFIX));
    assert!(!permit.text.contains("Build"));
}

#[test]
fn outcome_records_the_next_person_not_directors_own_message() {
    let mut story = Story::default();
    let mut case = Case::capture(100, &Chat::default(), &story, "Their first cut");
    let frozen = case.trial_prompt(0);
    story.turns.push(StoryTurn {
        at: Some(110),
        generated: true,
        request: "Get proof".into(),
        ..Default::default()
    });
    story.turns.push(StoryTurn {
        at: Some(120),
        request: "Show more features".into(),
        reply_at: Some(170),
        reply: "Two cuts".into(),
        ..Default::default()
    });
    case.follow(&story);
    assert_eq!(
        (case.next.as_str(), case.reply.as_str(), case.elapsed),
        ("Show more features", "Two cuts", Some(70))
    );
    assert_eq!(case.trial_prompt(0), frozen);
    assert!(!excerpt("token=fixture", 20).contains("fixture"));
}

#[test]
fn an_event_matches_the_same_checkpoint_until_the_worker_has_a_result() {
    use crate::server::director_jobs::look::look;
    let mut job = running();
    job.running = None;
    job.next = 3000;
    job.shift.as_mut().unwrap().policy = Policy {
        events: true,
        ..Default::default()
    };
    let mut chat = Chat {
        running: true,
        path: "a".into(),
        active_at: 200,
        ..Default::default()
    };
    let mut story = Story {
        turns: vec![StoryTurn {
            at: Some(150),
            first: Some(Said::default()),
            ..Default::default()
        }],
        ..Default::default()
    };
    let check = |job: &Job, chat: &Chat, s: &Story, now| {
        look(
            job,
            std::slice::from_ref(chat),
            false,
            Moment {
                now,
                ..Default::default()
            },
            |_, read| read(s),
        )
    };
    let first = check(&job, &chat, &story, 300);
    assert!(first.news.is_some());
    job.seen = first.seen;
    chat.active_at = 350;
    assert!(check(&job, &chat, &story, 400).news.is_none());
    assert!(
        check(&job, &chat, &story, 3000).news.is_some(),
        "the regular fallback still sees progress"
    );
    story.turns[0].pictures += 1;
    assert!(check(&job, &chat, &story, 500).news.is_some());
}

#[test]
fn push_is_a_bounded_named_grant_not_a_project_wildcard() {
    let mut p = policy(Mode::Supervise);
    p.moves = vec![Move::Verify];
    let lane = |path: &str, integration| Lane {
        path: path.into(),
        check: "cargo test".into(),
        integration,
    };
    p.push = vec![lane("a", false), lane("b", true)];
    let named = Watch::Chats(vec!["a".into(), "b".into()]);
    assert!(p.check_push(&named).is_ok());
    assert!(p.check_push(&Watch::Chats(vec![])).is_err());
    p.push[0].integration = true;
    assert!(p.check_push(&named).is_err());
    p.push[0] = lane("b", false);
    assert!(p.check_push(&named).is_err());
    p.push[0] = lane("a", false);
    p.push[0].check = "cargo test\nmake deploy".into();
    assert!(p.check_push(&named).is_err());
    p.push[0] = lane("a", false);
    p.mode = Mode::Watch;
    assert!(p.check_push(&named).is_err());
}

proptest! {
    #[test]
    fn release_only_after_every_current_receipt(times in prop::collection::vec(1u64..1_000_000, 1..9), at in 1u64..1_000_000) {
        use push::Progress;
        let proved:Vec<_>=times.iter().map(|t|Progress::Passed(*t)).collect();
        let expected=if times.iter().all(|t|*t<at){Progress::Passed(at)}else{Progress::Missing};
        prop_assert_eq!(push::integration(Progress::Passed(at),proved.iter().copied()),expected);
        for blocker in [Progress::Working,Progress::Stalled,Progress::Decision,Progress::Failed,Progress::Changed,Progress::Unknown] {
            prop_assert_eq!(push::integration(Progress::Missing,proved.iter().copied().chain([blocker])),Progress::Waiting);
        }
    }
}

#[test]
fn silence_does_not_need_another_worker_event_and_sleep_does_not_count() {
    let chat = Chat {
        running: true,
        active_at: 1,
        ..Default::default()
    };
    let mut moment = Moment {
        now: 300_001,
        ..Default::default()
    };
    assert!(silent(&chat, &Story::default(), &moment));
    let tool = Story {
        open: vec![jsonl::OpenCall::default()],
        ..Default::default()
    };
    assert!(!silent(&chat, &tool, &moment));
    assert!(silent(
        &chat,
        &tool,
        &Moment {
            now: 1_800_001,
            ..Default::default()
        }
    ));
    moment.here.asleep = vec![(50, 5000)];
    assert!(!silent(&chat, &Story::default(), &moment));
    moment.here.asleep.clear();
    assert!(!silent(
        &chat,
        &Story {
            alive_at: Some(290_000),
            ..Default::default()
        },
        &moment
    ));
    assert!(!silent(
        &Chat { agents: 1, ..chat },
        &Story::default(),
        &moment
    ));
}

#[test]
fn only_a_delivered_move_reopens_the_other_unanswered_checkpoints() {
    let mut job = running();
    let story = Story {
        turns: vec![StoryTurn {
            at: Some(21),
            request: "Implement".into(),
            ..Default::default()
        }],
        ..Default::default()
    };
    for path in ["one", "two", "decision"] {
        let chat = Chat {
            path: path.into(),
            awaiting: path == "decision",
            ..Default::default()
        };
        job.running
            .as_mut()
            .unwrap()
            .seen
            .insert(path.into(), "stage".into());
        job.shift
            .as_mut()
            .unwrap()
            .cases
            .push(Case::capture(200, &chat, &story, "packet"));
    }
    assert!(!job.more_workers());
    job.shift.as_mut().unwrap().actions.push(Intervention {
        at: 200,
        action: Move::Verify,
        path: "one".into(),
        turn: 21,
        result: Delivery::Unknown,
        baseline: 1.0,
    });
    assert!(!job.more_workers());
    job.shift.as_mut().unwrap().actions[0].result = Delivery::Arrived;
    assert!(job.more_workers());
    assert!(!job.more_workers());
    let seen = &job.running.as_ref().unwrap().seen;
    assert!(seen.contains_key("one") && seen.contains_key("decision"));
    assert!(!seen.contains_key("two"));
}
