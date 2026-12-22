//! Whole histories of one child, with the test playing omp: it answers, or
//! does not, what the daemon wrote to the pipe.

use super::*;
use crate::omp::child::tests::{fixture_manager, stand_in_child};

const MINUTE: Duration = Duration::from_secs(60);

/// A registered child and its settler. The clock is paused, so a deadline
/// passes as soon as nothing else can happen.
struct Omp {
    manager: Arc<ChildManager>,
    child: Arc<Child>,
    session: String,
}

impl Omp {
    fn new() -> Self {
        let manager = Arc::new(fixture_manager());
        let child = stand_in_child();
        let session = lock_poisoned(&child.session).clone();
        lock_poisoned(&manager.children).insert(session.clone(), Arc::clone(&child));
        start_settler(&manager, &child);
        Self {
            manager,
            child,
            session,
        }
    }

    /// Answer the next `command` the daemon sends.
    async fn answer(&self, command: &str, reply: Value) {
        let sent = async {
            loop {
                let id = lock_poisoned(&self.child.gate)
                    .pending
                    .iter()
                    .filter(|(_, rpc)| rpc.command == command)
                    .max_by_key(|(_, rpc)| rpc.token)
                    .map(|(id, _)| id.clone());
                match id {
                    Some(id) => break id,
                    None => tokio::time::sleep(Duration::from_millis(10)).await,
                }
            }
        };
        let id = tokio::time::timeout(10 * MINUTE, sent)
            .await
            .unwrap_or_else(|_| panic!("omp was never sent {command}"));
        let mut frame = json!({"type": "response", "id": id, "command": command});
        for (key, value) in reply.as_object().unwrap() {
            frame[key] = value.clone();
        }
        dispatch_value(&self.manager.tx, &self.child, &frame);
    }

    fn event(&self, event: Value) {
        dispatch_value(&self.manager.tx, &self.child, &event);
    }

    /// Where the settler finds the child when it asks.
    async fn says_it_is_on(&self, file: &str) {
        self.answer(
            "get_state",
            json!({"success": true, "data": {"sessionFile": file, "isStreaming": false}}),
        )
        .await;
    }

    async fn call(&self, command: &str) -> Result<Value, String> {
        self.manager
            .rpc_on_bound(
                &self.child,
                &self.session,
                command,
                Value::Null,
                Duration::from_secs(30),
            )
            .await
    }

    async fn send(&self, id: &str) -> Result<(), DispatchError> {
        self.manager
            .prompt(&self.session, id, "hello", &[], PromptDelivery::Steer)
            .await
            .map(drop)
    }

    /// A send that omp takes, or the reason it was refused.
    async fn sends(&self, id: &str) -> Result<(), DispatchError> {
        let taken = async {
            self.answer("prompt", json!({"success": true, "data": {}}))
                .await;
            std::future::pending::<()>().await;
        };
        tokio::select! {
            sent = self.send(id) => sent,
            () = taken => unreachable!(),
        }
    }

    fn hosted(&self) -> bool {
        self.manager.has_child(&self.session)
    }
}

fn start_settler(manager: &ChildManager, child: &Arc<Child>) {
    tokio::spawn(settler(
        manager.tx.clone(),
        Arc::clone(&manager.children),
        Arc::clone(child),
    ));
}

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
    assert!(omp.manager.abort(&omp.session, false).await.is_err());
    let stop = omp.manager.abort(&omp.session, false);
    let stopped = json!({"success": true, "data": {"stopped": true}});
    let (stop, ()) = tokio::join!(stop, omp.answer("abort", stopped));
    assert_eq!(stop.unwrap(), Some(json!({"stopped": true})));
}

#[tokio::test(start_paused = true)]
async fn opening_a_silent_chat_does_not_call_it_open() {
    let omp = Omp::new();
    assert!(omp.call("set_model").await.is_err());
    let opened = omp.manager.open(&omp.session).await;
    assert!(
        opened.is_err() && !omp.hosted(),
        "no agent took its place, so nothing can be sent: {opened:?}"
    );

    // One that answers is open, and takes a send at once.
    let omp = Omp::new();
    let session = omp.session.clone();
    let (opened, ()) = tokio::join!(omp.manager.open(&session), omp.says_it_is_on(&session));
    opened.unwrap();
    omp.sends("c1").await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn an_agent_found_on_another_file_takes_nothing_more_and_is_replaced() {
    let omp = Omp::new();
    // A routine state poll is what notices.
    let poll = omp.call("get_state");
    let (state, ()) = tokio::join!(poll, omp.says_it_is_on("/synthetic/elsewhere.jsonl"));
    state.unwrap();
    assert!(!lock_poisoned(&omp.child.gate).ordinary_ready());
    omp.says_it_is_on("/synthetic/elsewhere.jsonl").await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!omp.hosted());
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
    let (reused, ()) = tokio::join!(
        omp.manager.retarget_idle(target, "/synthetic"),
        omp.answer("switch_session", reply)
    );
    reused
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
async fn a_switch_that_lands_late_costs_the_agent_not_the_chat() {
    let omp = Omp::new();
    let target = "/synthetic/other.jsonl";
    assert!(!omp.manager.retarget_idle(target, "/synthetic").await);
    assert!(
        lock_poisoned(&omp.child.gate).may_be_on(target),
        "nobody may open the target while this agent might be on it"
    );
    omp.says_it_is_on(target).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!omp.hosted() && !omp.manager.has_child(target));
}
