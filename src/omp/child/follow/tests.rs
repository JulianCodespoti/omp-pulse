use super::*;
use crate::omp::child::tests::{played::Omp, scripted::Scripted};

fn continues(id: &str) -> Value {
    json!({"parentSession": id, "continuationOf": id})
}

/// Where phones looking at `session` were sent.
fn led(events: &mut broadcast::Receiver<ChildEvent>, from: &str) -> Vec<String> {
    let mut led = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let ChildEvent::Continued { session, copy, .. } = event
            && session == from
        {
            led.push(copy);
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
    assert_eq!(omp.manager.open(&original).await.unwrap(), copy);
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

#[tokio::test]
async fn an_agent_reused_for_a_held_chat_is_filed_under_the_copy() {
    let omp = Scripted::new("follow-retarget", 1);
    let first = omp.session(1, "w", json!({}), &["w1"]);
    omp.manager.open(&first).await.unwrap();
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
                ChildEvent::Continued { copy, .. } => taken.push(copy),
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
            omp.manager.abort(&original, false),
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
