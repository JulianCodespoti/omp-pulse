//! Whole histories of one child, with the test playing omp.

use super::*;
use crate::omp::child::tests::{
    open,
    played::{MINUTE, Omp},
};

#[tokio::test(start_paused = true)]
async fn a_read_omp_never_answered_does_not_stop_the_next_send() {
    let omp = Omp::new();
    omp.child.streaming.store(true, Ordering::SeqCst);
    assert!(omp.call("get_messages").await.is_err());
    omp.sends("c1").await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_write_omp_never_answered_is_settled_by_asking_which_file_it_is_on() {
    let omp = Omp::new();
    assert!(omp.call("set_model").await.is_err());
    let session = omp.session.clone();
    let (sent, ()) = tokio::join!(omp.sends("c1"), omp.says_it_is_on(&session));
    sent.unwrap();
    assert!(omp.hosted(), "the agent that answered is kept");
}

#[tokio::test(start_paused = true)]
async fn a_dropped_phone_request_leaves_its_call_to_omp() {
    let omp = Omp::new();
    {
        let request = omp.call("set_model");
        tokio::pin!(request);
        assert!(futures_util::poll!(&mut request).is_pending());
    }
    assert!(!lock_poisoned(&omp.child.gate).in_doubt());
    omp.sends("c1").await.unwrap();
    // And the answer still finds its call.
    omp.answer("set_model", json!({"success": true, "data": {}}))
        .await;
    assert!(
        !lock_poisoned(&omp.child.gate)
            .pending
            .values()
            .any(|rpc| rpc.command == "set_model")
    );
}

#[tokio::test(start_paused = true)]
async fn a_silent_idle_agent_is_replaced_by_the_next_send() {
    let omp = Omp::new();
    assert!(omp.call("set_model").await.is_err());
    // No omp binary is installed here, so booting another one is as far as it
    // gets. What matters is that the send got that far.
    omp.manager
        .take_fresh(vec![(omp.session.clone(), "/".into())]);
    let refused = omp.sends("c1").await.unwrap_err();
    assert!(
        matches!(&refused, DispatchError::Unsent(why) if why.contains("failed to spawn")),
        "{refused:?}"
    );
    assert!(!omp.hosted());
    assert!(!omp.child.alive.load(Ordering::SeqCst));
}

#[tokio::test(start_paused = true)]
async fn a_running_turn_is_never_cut_and_does_not_lock_the_chat() {
    let omp = Omp::new();
    omp.event(json!({"type": "agent_start"}));
    assert!(omp.call("set_model").await.is_err());
    omp.sends("steer").await.unwrap();
    tokio::time::sleep(10 * MINUTE).await;
    assert!(omp.hosted(), "omp is silent, but its turn is running");
    omp.event(json!({"type": "agent_end"}));
    tokio::time::sleep(2 * MINUTE).await;
    assert!(!omp.hosted(), "nothing is left to wait for");
}

#[tokio::test(start_paused = true)]
async fn stop_reaches_omp_past_every_unanswered_call() {
    let omp = Omp::new();
    omp.event(json!({"type": "agent_start"}));
    assert!(omp.call("set_model").await.is_err());
    // The first Stop is lost too.
    let chat = Chat::row(&omp.session);
    assert!(omp.manager.abort(&chat, false).await.is_err());
    let stopping = omp.manager.abort(&chat, false);
    let stopped = json!({"success": true, "data": {"stopped": true}});
    let (stop, ()) = tokio::join!(stopping, omp.answer("abort", stopped));
    assert_eq!(stop.unwrap(), Some(json!({"stopped": true})));
}

#[tokio::test(start_paused = true)]
async fn opening_a_silent_chat_does_not_call_it_open() {
    let omp = Omp::new();
    assert!(omp.call("set_model").await.is_err());
    let opened = open(&omp.manager, &omp.session).await;
    assert!(
        opened.is_err() && !omp.hosted(),
        "no agent took its place, so nothing can be sent: {opened:?}"
    );

    // One that answers is open, and takes a send at once.
    let omp = Omp::new();
    let session = omp.session.clone();
    let (opened, ()) = tokio::join!(open(&omp.manager, &session), omp.says_it_is_on(&session));
    opened.unwrap();
    omp.sends("c1").await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn an_agent_found_on_another_file_leaves_the_chat_free_at_once() {
    let elsewhere = "/synthetic/elsewhere.jsonl";
    for waits_for_a_job in [false, true] {
        let omp = Omp::new();
        if waits_for_a_job {
            omp.child.background_since.store(now_ms(), Ordering::SeqCst);
        }
        // A routine state poll is what notices.
        let (state, ()) = tokio::join!(omp.call("get_state"), omp.says_it_is_on(elsewhere));
        state.unwrap();
        assert!(!lock_poisoned(&omp.child.gate).ordinary_ready());
        omp.says_it_is_on(elsewhere).await;
        tokio::time::sleep(Duration::from_secs(15)).await;
        assert!(!omp.hosted());
        assert!(omp.manager.has_child(elsewhere), "its work is not cut");
    }
}

/// Two agents of ours must not write one file.
#[tokio::test(start_paused = true)]
async fn an_agent_found_on_a_file_somebody_else_has_is_replaced() {
    let elsewhere = "/synthetic/elsewhere.jsonl";
    let omp = Omp::new();
    let other = crate::omp::child::tests::stand_in_child();
    lock_poisoned(&omp.manager.children).insert(elsewhere.to_string(), Arc::clone(&other));
    let (state, ()) = tokio::join!(omp.call("get_state"), omp.says_it_is_on(elsewhere));
    state.unwrap();
    omp.says_it_is_on(elsewhere).await;
    tokio::time::sleep(Duration::from_secs(15)).await;
    assert!(!omp.hosted() && !omp.child.alive.load(Ordering::SeqCst));
    assert!(other.alive.load(Ordering::SeqCst));
}

#[tokio::test(start_paused = true)]
async fn a_plan_that_never_finishes_moving_does_not_lock_the_chat() {
    let omp = Omp::new();
    let begin = json!({"phase": "begin", "from": omp.session, "to": omp.session});
    let frame = json!({"type": "extension_ui_request", "method": "confirm", "id": "plan",
        "title": "omp-pulse-plan-transition", "message": format!("omp-pulse:{begin}")});
    assert!(plan_transition::consume(
        &omp.manager.tx,
        &omp.manager.children,
        &omp.child,
        &frame
    ));
    assert!(!lock_poisoned(&omp.child.gate).ordinary_ready());
    let session = omp.session.clone();
    let (sent, ()) = tokio::join!(
        async {
            tokio::time::sleep(PLAN_TRANSITION_MAX).await;
            omp.sends("c1").await
        },
        omp.says_it_is_on(&session)
    );
    sent.unwrap();
}

/// An idle agent is reused for another chat when every slot is taken.
async fn switch_to(omp: &Omp, target: &str, reply: Value) -> bool {
    let chat = Chat::row(target);
    let (reused, ()) = tokio::join!(
        omp.manager.retarget_idle(&chat, target, "/synthetic"),
        omp.answer("switch_session", reply)
    );
    reused.unwrap().is_some()
}

#[tokio::test(start_paused = true)]
async fn a_switch_omp_refused_leaves_the_agent_where_it_was() {
    let omp = Omp::new();
    let refusal = json!({"success": false, "error": "Could not restore model gone/model"});
    assert!(!switch_to(&omp, "/synthetic/other.jsonl", refusal).await);
    assert!(lock_poisoned(&omp.child.gate).ordinary_ready());
    omp.sends("c1").await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_switch_that_lands_late_takes_the_agent_along() {
    let omp = Omp::new();
    let target = "/synthetic/other.jsonl";
    assert!(
        omp.manager
            .retarget_idle(&Chat::row(target), target, "/synthetic")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        lock_poisoned(&omp.child.gate).may_be_on(target),
        "nobody may open the target while this agent might be on it"
    );
    omp.says_it_is_on(target).await;
    tokio::time::sleep(Duration::from_secs(15)).await;
    assert!(!omp.hosted() && omp.manager.has_child(target));
}
