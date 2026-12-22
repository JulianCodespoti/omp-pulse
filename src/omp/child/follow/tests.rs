use super::*;
use crate::omp::child::tests::{open, played::Omp, scripted::Scripted, stop};
use std::io::Write as _;

fn continues(id: &str) -> Value {
    json!({"parentSession": id, "continuationOf": id})
}

/// Where phones looking at `session` were sent.
fn led(events: &mut broadcast::Receiver<ChildEvent>, from: &str) -> Vec<String> {
    let mut led = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let ChildEvent::Continued { session, file, .. } = event
            && session == from
        {
            led.push(file);
        }
    }
    led
}

#[tokio::test]
async fn a_message_for_a_chat_another_omp_holds_lands_once_in_the_copy() {
    let omp = Scripted::new("follow-switch", 2);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    let before = std::fs::read(&original).unwrap();
    let copy = omp.path(2, "b");
    omp.moves_at(
        "switch_session",
        &copy,
        &omp.content(2, "b", continues("a"), &["t1"]),
    );
    let mut events = omp.manager.subscribe();

    omp.send(&original, "c1").await.unwrap();
    assert_eq!(omp.calls("prompt"), ["pulse-prompt:c1"]);
    assert!(omp.manager.has_child(&copy) && !omp.manager.has_child(&original));
    assert_eq!(led(&mut events, &original), [copy.as_str()]);
    assert!(crate::authority::owner::lookup(&original).is_none());
    assert!(crate::authority::owner::lookup(&copy).is_some());

    // The phone has not followed yet. The same agent takes the next one.
    omp.send(&original, "c2").await.unwrap();
    assert_eq!(omp.calls("prompt"), ["pulse-prompt:c1", "pulse-prompt:c2"]);
    assert_eq!(omp.calls("switch_session").len(), 1);
    assert_eq!(std::fs::read(&original).unwrap(), before);
}

/// An agent speaks for the file it was asked to open while it starts. The next
/// one that opened the original used to be a second owner, and no message could
/// be sent there any more.
#[tokio::test]
async fn an_agent_that_went_on_in_a_copy_no_longer_owns_the_original() {
    let omp = Scripted::new("follow-owner", 3);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    let owners = crate::authority::session_state::SessionStateRegistry::default();
    for (hour, id) in [(2, "b"), (3, "c")] {
        let mut events = omp.manager.subscribe();
        let copy = omp.path(hour, id);
        let made = omp.content(hour, id, continues("a"), &["t1"]);
        omp.moves_at("switch_session", &copy, &made);
        open(&omp.manager, &original).await.unwrap();
        assert!(omp.manager.has_child(&copy));
        // As the event router does it.
        while let Ok(event) = events.try_recv() {
            let ChildEvent::Event {
                session,
                event,
                source: Some(source),
            } = event
            else {
                continue;
            };
            if event["type"] == "session_binding_retired" {
                owners.retire_source(&session, &source.identity);
            } else {
                assert!(owners.observe_event(&session, &source, &event), "{event}");
            }
        }
        assert_ne!(owners.current(&original).unwrap().owner.kind, "ambiguous");
        written_by_another(&original, "user", &format!("after-{id}"));
    }
}

#[tokio::test]
async fn opening_a_chat_takes_nobody_to_a_copy_until_something_is_sent() {
    let omp = Scripted::new("follow-open", 2);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    let copy = omp.path(2, "b");
    omp.moves_at(
        "switch_session",
        &copy,
        &omp.content(2, "b", continues("a"), &["t1"]),
    );
    let mut events = omp.manager.subscribe();
    assert_eq!(open(&omp.manager, &original).await.unwrap(), copy);
    assert!(led(&mut events, &original).is_empty());
    omp.send(&original, "c1").await.unwrap();
    assert_eq!(led(&mut events, &original), [copy.as_str()]);
    assert_eq!(omp.calls("switch_session").len(), 1);
}

#[tokio::test]
async fn an_agent_that_opened_something_else_is_never_sent_anything() {
    let omp = Scripted::new("follow-wrong", 2);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    let other = omp.session(2, "z", json!({}), &["z1"]);
    omp.moves_at(
        "switch_session",
        &other,
        &omp.content(2, "z", json!({}), &["z1"]),
    );
    let refused = omp.send(&original, "c1").await;
    assert!(matches!(refused, Err(DispatchError::Unsent(_))));
    assert!(omp.calls("prompt").is_empty());
    assert!(!omp.manager.has_child(&original) && !omp.manager.has_child(&other));
}

/// The chat went on in a copy earlier, perhaps under another daemon or in a
/// terminal. Its next message belongs after those turns.
#[tokio::test]
async fn a_chat_that_went_on_in_a_copy_is_opened_there() {
    let omp = Scripted::new("follow-disk", 2);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    let copy = omp.session(2, "b", continues("a"), &["t1", "b1"]);
    let mut events = omp.manager.subscribe();
    omp.send(&original, "c1").await.unwrap();
    assert!(omp.manager.has_child(&copy) && !omp.manager.has_child(&original));
    assert_eq!(led(&mut events, &original), [copy.as_str()]);
}

/// Somebody went on at the computer while our agent sat idle on the original.
#[tokio::test]
async fn an_agent_on_the_original_does_not_get_what_belongs_after_a_copy() {
    let omp = Scripted::new("follow-idle-original", 2);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    open(&omp.manager, &original).await.unwrap();
    let copy = omp.session(2, "b", continues("a"), &["t1", "b1"]);
    omp.send(&original, "c1").await.unwrap();
    assert!(omp.manager.has_child(&copy));
    assert_eq!(omp.calls("switch_session").len(), 2);
}

#[tokio::test]
async fn an_agent_reused_for_a_held_chat_is_filed_under_the_copy() {
    let omp = Scripted::new("follow-retarget", 1);
    let first = omp.session(1, "w", json!({}), &["w1"]);
    open(&omp.manager, &first).await.unwrap();
    let original = omp.session(2, "a", json!({}), &["t1"]);
    let copy = omp.path(3, "b");
    omp.moves_at(
        "switch_session",
        &copy,
        &omp.content(3, "b", continues("a"), &["t1"]),
    );
    omp.send(&original, "c1").await.unwrap();
    assert!(omp.manager.has_child(&copy));
    assert!(!omp.manager.has_child(&original) && !omp.manager.has_child(&first));
    assert_eq!(
        omp.calls("negotiate_protocol").len(),
        1,
        "one agent did both"
    );
}

/// omp's own notice, as 18.10.4 to 19.8.9 word it.
fn moved_notice() -> Value {
    json!({"type": "notice", "level": "warning", "source": "session-persistence",
        "message": "Session ~/a.jsonl is open for writing in another omp process, so this session now saves to ~/b.jsonl instead of mixing its entries into that file."})
}

/// Before 19.x omp only finds the file held as it writes the first message, so
/// the turn is already running when the chat moves.
#[tokio::test(start_paused = true)]
async fn a_turn_that_moves_to_a_copy_keeps_running_there() {
    for link in [continues("a"), json!({"parentSession": "a"})] {
        let files = Scripted::new("follow-mid-turn", 2);
        let original = files.session(1, "a", json!({}), &["t1"]);
        let omp = Omp::on(&original);
        let mut events = omp.manager.subscribe();
        omp.sends("c1").await.unwrap();
        omp.event(json!({"type": "agent_start"}));
        let copy = files.session(2, "b", link, &["t1", "hello"]);
        omp.event(moved_notice());
        assert!(
            !lock_poisoned(&omp.child.gate).ordinary_ready(),
            "nothing may be sent until it is known where it goes"
        );
        omp.settles_on(&copy).await;

        assert!(omp.manager.has_child(&copy) && !omp.hosted());
        assert!(
            omp.child.alive.load(Ordering::SeqCst),
            "the turn was not cut"
        );
        let mut on_copy = Vec::new();
        let mut taken = Vec::new();
        while let Ok(event) = events.try_recv() {
            match event {
                ChildEvent::Continued { file, .. } => taken.push(file),
                ChildEvent::Event { session, event, .. } if session == copy => on_copy.push(event),
                _ => {}
            }
        }
        assert_eq!(taken, [copy.as_str()]);
        assert_eq!(
            on_copy,
            [json!({"type": "agent_start", "commandId": "c1"})],
            "whoever opens the copy sees the turn, and the raw notice reaches nobody"
        );

        // A phone still on the original can stop it, and its next message
        // goes after the turn it saw start.
        let (stopped, ()) = tokio::join!(
            stop(&omp.manager, &original),
            omp.answer("abort", json!({"success": true, "data": {}}))
        );
        assert!(stopped.unwrap().is_some());
        omp.event(json!({"type": "agent_end"}));
        omp.while_on(&copy, omp.sends("c2")).await.unwrap();
        assert_eq!(led(&mut events, &original), [copy.as_str()]);
    }
}

#[tokio::test(start_paused = true)]
async fn a_move_for_omps_own_bookkeeping_takes_nobody_along() {
    let files = Scripted::new("follow-idle", 2);
    let original = files.session(1, "a", json!({}), &["t1"]);
    let omp = Omp::on(&original);
    let mut events = omp.manager.subscribe();
    let copy = files.session(2, "b", continues("a"), &["t1"]);
    omp.event(moved_notice());
    omp.settles_on(&copy).await;
    assert!(omp.manager.has_child(&copy) && !omp.hosted());
    assert!(led(&mut events, &original).is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_failed_save_is_still_shown() {
    let omp = Omp::new();
    let mut events = omp.manager.subscribe();
    let failure = json!({"type": "notice", "level": "error", "source": "session-persistence",
        "message": "Session persistence failed: disk full."});
    omp.event(failure.clone());
    let ChildEvent::Event { event, .. } = events.try_recv().unwrap() else {
        panic!("expected the notice itself");
    };
    assert_eq!(event, failure);
    assert!(lock_poisoned(&omp.child.gate).ordinary_ready());
}

/// Another omp adds a line to a chat it holds.
fn written_by_another(session: &str, role: &str, entry: &str) {
    let line = json!({"type": "message", "id": entry, "timestamp": "2026-09-05T13:00:00.000Z",
        "message": {"role": role, "content": [{"type": "text", "text": entry}]}});
    let file = std::fs::OpenOptions::new().append(true).open(session);
    writeln!(file.unwrap(), "{line}").unwrap();
}

/// The phone sends twice before it is taken to the copy, and the omp that has
/// the original was in the middle of a turn all along.
#[tokio::test]
async fn two_messages_in_a_row_end_up_in_one_copy() {
    let omp = Scripted::new("follow-twice", 3);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    let copy = omp.path(2, "b");
    let made = omp.content(2, "b", continues("a"), &["t1"]);
    omp.moves_at("switch_session", &copy, &made);
    omp.send(&original, "c1").await.unwrap();
    written_by_another(&original, "assistant", "t1-answer");
    omp.send(&original, "c2").await.unwrap();
    assert_eq!(omp.calls("switch_session").len(), 1);
    assert_eq!(omp.calls("prompt"), ["pulse-prompt:c1", "pulse-prompt:c2"]);

    // Somebody has written to the original since. The copy lacks that.
    written_by_another(&original, "user", "t2");
    let newer = omp.path(3, "c");
    omp.moves_at(
        "switch_session",
        &newer,
        &omp.content(3, "c", continues("a"), &["t1", "t1-answer", "t2"]),
    );
    omp.send(&original, "c3").await.unwrap();
    assert!(omp.manager.has_child(&newer));
}

#[tokio::test]
async fn a_call_for_an_older_chat_reaches_the_newest_agent_that_came_from_it() {
    let omp = Scripted::new("follow-newest", 2);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    for hour in 2..10 {
        let child = crate::omp::child::tests::stand_in_child();
        let copy = omp.path(hour, "b");
        *lock_poisoned(&child.session) = copy.clone();
        note_copy(&child, &original, &copy);
        lock_poisoned(&omp.manager.children).insert(copy, child);
    }
    let chat = Chat::act(&omp.manager, &original).await;
    assert_eq!(omp.manager.working_file(&chat), omp.path(9, "b"));
}

/// The conversation went on in a copy. Its original is still a row in the list.
#[tokio::test]
async fn what_is_done_to_a_row_does_not_reach_the_copy_the_chat_went_on_in() {
    let omp = Scripted::new("follow-row", 2);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    let copy = omp.session(2, "b", continues("a"), &["t1", "b1"]);
    let before = std::fs::read(&copy).unwrap();
    let mut events = omp.manager.subscribe();
    omp.manager
        .rpc(
            &Chat::row(&original),
            "set_session_name",
            json!({"name": "x"}),
        )
        .await
        .unwrap();
    assert!(omp.manager.has_child(&original) && !omp.manager.has_child(&copy));

    omp.manager
        .delete_session(&original)
        .await
        .unwrap()
        .unwrap();
    assert!(!Path::new(&original).exists());
    assert_eq!(std::fs::read(&copy).unwrap(), before);
    assert!(led(&mut events, &original).is_empty());
    omp.gone().await;
}

#[tokio::test]
async fn a_row_another_omp_holds_is_not_deleted_nor_copied() {
    // Known before the file is opened, or only by where omp ends up.
    for known in [true, false] {
        let omp = Scripted::new("follow-row-held", 2);
        let original = omp.session(1, "a", json!({}), &["t1"]);
        let copy = omp.path(2, "b");
        let made = omp.content(2, "b", continues("a"), &["t1"]);
        omp.moves_at("switch_session", &copy, &made);
        if known {
            omp.held_elsewhere(Some("a"));
        }
        let refused = omp.manager.delete_session(&original).await.unwrap_err();
        assert!(crate::authority::guard::owned_by_terminal(&refused));
        assert!(Path::new(&original).exists());
        assert_eq!(Path::new(&copy).exists(), !known);
        assert!(omp.calls("prompt").is_empty());
        omp.gone().await;
    }
}

/// `/move`, `/cd` and `/wt` file a chat under its new folder.
#[tokio::test(start_paused = true)]
async fn a_chat_that_moves_to_another_folder_takes_everybody_along() {
    let files = Scripted::new("follow-moved", 2);
    let original = files.session(1, "a", json!({}), &["t1"]);
    let omp = Omp::on(&original);
    let mut events = omp.manager.subscribe();
    let moved = files
        .other_project()
        .join(Path::new(&original).file_name().unwrap());
    let moved = moved.to_str().unwrap();
    std::fs::rename(&original, moved).unwrap();
    // The read after the command is what finds it.
    let (state, ()) = tokio::join!(omp.call("get_state"), omp.says_it_is_on(moved));
    state.unwrap();
    omp.settles_on(moved).await;

    assert!(omp.manager.has_child(moved) && !omp.hosted());
    assert!(omp.child.alive.load(Ordering::SeqCst));
    assert_eq!(led(&mut events, &original), [moved]);
    // A phone that was away sends to where the chat used to be.
    omp.while_on(moved, omp.sends("c1")).await.unwrap();
}

/// It started with what belongs to the old folder, and works in the new one.
#[tokio::test]
async fn the_agent_of_a_moved_chat_is_not_reused_for_another() {
    let omp = Scripted::new("follow-moved-agent", 1);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    open(&omp.manager, &original).await.unwrap();
    let moved = omp
        .other_project()
        .join(Path::new(&original).file_name().unwrap());
    let moved = moved.to_str().unwrap();
    std::fs::rename(&original, moved).unwrap();
    omp.moves_at("prompt", moved, &std::fs::read_to_string(moved).unwrap());
    let chat = Chat::row(&original);
    omp.manager.run_command(&chat, "/move x").await.unwrap();
    let follows = async {
        while !omp.manager.has_child(moved) || omp.manager.any_busy() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), follows)
        .await
        .unwrap();

    // Old enough to make room for another.
    let agent = omp.manager.child(moved).unwrap();
    agent.spawned_at.store(0, Ordering::SeqCst);
    let neighbour = omp.session(2, "n", json!({}), &["n1"]);
    open(&omp.manager, &neighbour).await.unwrap();
    assert_eq!(omp.calls("negotiate_protocol").len(), 2);
}

#[tokio::test]
async fn a_message_for_a_chat_that_was_moved_before_reaches_it() {
    let omp = Scripted::new("follow-moved-before", 2);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    let moved = omp
        .other_project()
        .join(Path::new(&original).file_name().unwrap());
    std::fs::rename(&original, &moved).unwrap();
    let mut events = omp.manager.subscribe();
    omp.send(&original, "c1").await.unwrap();
    assert!(omp.manager.has_child(moved.to_str().unwrap()));
    assert!(!Path::new(&original).exists());
    assert_eq!(led(&mut events, &original), [moved.to_str().unwrap()]);
}

#[tokio::test]
async fn a_chat_whose_file_is_gone_is_refused_and_not_started_anew() {
    let omp = Scripted::new("follow-gone", 2);
    let session = omp.path(1, "a");
    let refused = omp.send(&session, "c1").await;
    assert!(
        matches!(&refused, Err(DispatchError::Unsent(e)) if e.contains("no longer on the computer")),
        "{refused:?}"
    );
    assert!(omp.calls("negotiate_protocol").is_empty());
    // A new one has no file yet either.
    let folder = omp.manager.config.home.to_str().unwrap().to_string();
    omp.manager.note_fresh(&session, &folder);
    omp.send(&session, "c2").await.unwrap();
}

/// The phone leaves while omp forks. A fork names its source as an older omp's
/// copy does, and the next message for the chat went into it.
#[tokio::test]
async fn a_fork_nobody_waited_for_is_not_the_chat() {
    let omp = Scripted::new("follow-fork", 2);
    let original = omp.session(1, "a", json!({}), &["t1"]);
    open(&omp.manager, &original).await.unwrap();
    let fork = omp.path(2, "f");
    let made = omp.content(2, "f", json!({"parentSession": "a"}), &["t1"]);
    omp.moves_at("fork", &fork, &made);
    omp.hold("fork");
    let request = tokio::spawn({
        let (manager, original) = (Arc::clone(&omp.manager), original.clone());
        async move { manager.fork_session(&original).await }
    });
    omp.reads("fork").await;
    request.abort();
    let mut events = omp.manager.subscribe();
    omp.release("fork");

    omp.send(&original, "c1").await.unwrap();
    assert!(
        omp.manager.has_child(&original),
        "it has an agent of its own"
    );
    assert!(
        omp.manager.has_child(&fork),
        "nothing was running to be cut"
    );
    assert!(led(&mut events, &original).is_empty());
}

#[tokio::test]
async fn a_chat_made_under_a_linked_folder_goes_by_its_real_path() {
    let omp = Scripted::new("follow-symlink", 2);
    let name = |file: &str| Path::new(file).file_name().unwrap().to_owned();
    let folder = omp.linked_sessions().join("-proj");
    let made = omp.path(1, "n");
    let named = folder.join(name(&made));
    omp.moves_at(
        "new_session",
        named.to_str().unwrap(),
        &omp.content(1, "n", json!({}), &[]),
    );
    let home = omp.manager.config.home.to_str().unwrap().to_string();
    assert_eq!(omp.manager.new_session(&home).await.unwrap(), made);
    assert!(omp.manager.has_child(&made));

    let fork = omp.path(2, "f");
    let named = folder.join(name(&fork));
    omp.moves_at(
        "fork",
        named.to_str().unwrap(),
        &omp.content(2, "f", json!({"parentSession": "n"}), &[]),
    );
    assert_eq!(
        omp.manager.fork_session(&made).await.unwrap(),
        Some(fork.clone())
    );
    assert!(omp.manager.has_child(&fork) && !omp.manager.has_child(&made));
}

/// Waiting for an agent takes minutes when all of them work, and their events
/// come through the same channel.
#[tokio::test]
async fn whoever_watches_a_message_sees_everything_since_it_was_written() {
    let omp = Scripted::new("follow-events", 2);
    let session = omp.session(1, "a", json!({}), &["t1"]);
    omp.hold("negotiate_protocol");
    let sending = tokio::spawn({
        let (manager, session) = (Arc::clone(&omp.manager), session.clone());
        async move { crate::omp::child::tests::send(&manager, &session, "c1").await }
    });
    omp.reads("negotiate_protocol").await;
    for _ in 0..300 {
        let _ = omp.manager.tx.send(ChildEvent::BashOutput {
            session: "/another/chat.jsonl".into(),
            id: "r1".into(),
            text: "line".into(),
            source: None,
        });
    }
    omp.release("negotiate_protocol");
    let mut sent = sending.await.unwrap().unwrap();
    while let Ok(event) = sent.events.try_recv() {
        assert!(!matches!(event, ChildEvent::BashOutput { .. }));
    }
    assert_eq!(
        sent.events.try_recv().unwrap_err(),
        broadcast::error::TryRecvError::Empty,
        "nothing was missed"
    );
}
