use super::*;
use crate::omp::child::tests::fixture_manager;

/// A manager whose omp is a shell script, and one agent of it at work on
/// `session`.
async fn agent(name: &str, script: &str) -> (Arc<ChildManager>, Arc<Child>, String) {
    use std::os::unix::fs::PermissionsExt as _;
    let mut manager = fixture_manager();
    let root = std::env::temp_dir().join(format!("pulse-handover-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let omp = root.join("omp");
    std::fs::write(&omp, format!("#!/bin/sh\n{script}\n")).unwrap();
    std::fs::set_permissions(&omp, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut config = crate::types::Config::clone(&manager.config);
    config.omp_bin = omp;
    config.sessions_root = root.join("sessions");
    manager.config = Arc::new(config);
    let session = root.join("chat.jsonl").to_str().unwrap().to_string();
    let reserved = manager.try_reserve(None).await.expect("a free slot");
    let child = manager
        .spawn(root.to_str().unwrap(), session.clone(), reserved)
        .expect("start the script");
    child.unrouted_work.store(false, Ordering::SeqCst);
    lock_poisoned(&manager.children).insert(session.clone(), Arc::clone(&child));
    (Arc::new(manager), child, session)
}

/// What becomes of the last program at exec(2): nothing of it runs any more, and
/// its files stay open. Returns what the next one reads.
fn vanish(manager: Arc<ChildManager>, handed: HandedOver) -> Agents {
    let text = serde_json::to_string(&handed.agents).unwrap();
    std::mem::forget(handed);
    std::mem::forget(manager);
    let mut agents: Agents = serde_json::from_str(&text).unwrap();
    // This runtime still watches the files under their old numbers, as the one
    // of the last program would not.
    // SAFETY: dup(2) takes a plain integer and touches no memory.
    let again = |file| unsafe { libc::dup(file) };
    for pipes in agents.agents.iter_mut().filter_map(|a| a.pipes.as_mut()) {
        pipes.stdin = again(pipes.stdin);
        pipes.stdout = again(pipes.stdout);
        pipes.stderr = again(pipes.stderr);
    }
    agents
}

async fn next_event(events: &mut broadcast::Receiver<ChildEvent>, kind: &str) -> Value {
    let wanted = async {
        loop {
            match events.recv().await.expect("the channel stays open") {
                ChildEvent::Event { event, .. } if event["type"] == kind => return event,
                ChildEvent::Exited { message, .. } if kind == "exited" => return json!(message),
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(10), wanted)
        .await
        .unwrap_or_else(|_| panic!("no {kind}"))
}

/// Until the monitor has read `text` of a line that has not ended.
async fn heard(child: &Arc<Child>, manager: &ChildManager, text: &str) -> HandedOver {
    for _ in 0..200 {
        let handed = manager.hand_over().await.expect("nothing in transit");
        let unread = lock_poisoned(&child.gate).phase == ChildPhase::HandingOver
            && handed.agents.agents[0].known.heard.contains(text);
        if unread {
            return handed;
        }
        manager.keep(handed);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never read {text}");
}

#[tokio::test]
async fn an_agent_goes_on_in_the_middle_of_a_line_and_answers_the_next_daemon() {
    let (first, child, session) = agent(
        "line",
        r#"printf '{"type":"note","text":"on'
           read _
           printf 'e line"}\n'
           read line
           printf '{"type":"echo","line":%s}\n' "$line"
           read _"#,
    )
    .await;
    child.streaming.store(true, Ordering::SeqCst);
    lock_poisoned(&child.active_prompt).reserve("c1", 5);
    lock_poisoned(&child.retained_agents).observe(
        1,
        1,
        &json!({"type": "subagent_lifecycle", "payload": {"id": "a", "status": "started"}}),
    );
    first.next_id.store(40, Ordering::SeqCst);
    let handed = heard(&child, &first, r#""text":"on"#).await;
    let agents = vanish(first, handed);

    let second = Arc::new(fixture_manager());
    let mut events = second.subscribe();
    second.take(agents);
    let taken = second.child(&session).expect("the same chat");
    assert_eq!((taken.pid, taken.source_id), (child.pid, child.source_id));
    assert_eq!(second.live_count(), 1);
    assert_eq!(second.occupied.load(Ordering::SeqCst), 1);
    assert!(second.is_streaming(&session), "its turn goes on");
    assert_eq!(
        lock_poisoned(&taken.active_prompt).command_id(),
        Some("c1"),
        "the end of the turn is still that message's"
    );
    assert_eq!(second.next_id.load(Ordering::SeqCst), 40);

    write_ui_line(&taken, "\n".to_string()).await.unwrap();
    assert_eq!(next_event(&mut events, "note").await["text"], "one line");
    write_ui_line(&taken, "{\"n\":7}\n".to_string())
        .await
        .unwrap();
    assert_eq!(next_event(&mut events, "echo").await["line"]["n"], 7);

    // It is ours to wait for as well.
    write_ui_line(&taken, "\n".to_string()).await.unwrap();
    next_event(&mut events, "exited").await;
    let owner = taken.physical.as_ref().unwrap();
    tokio::time::timeout(Duration::from_secs(10), owner.wait_reaped())
        .await
        .expect("its exit is seen");
    assert_eq!(second.occupied.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_call_under_way_holds_the_handover_back_and_changes_nothing() {
    let (manager, child, session) = agent("call", "read _; read _").await;
    assert_eq!(manager.in_transit(), None);
    let call = ChildManager::dispatch_rpc(
        &child,
        "r1",
        "set_model",
        json!({}),
        Duration::from_secs(5),
        RpcAccess::Bound(&session, 1),
    );
    tokio::pin!(call);
    while manager.in_transit().is_none() {
        assert!(futures_util::poll!(&mut call).is_pending());
        tokio::task::yield_now().await;
    }
    assert!(manager.in_transit().unwrap().contains("set_model"));
    assert!(manager.hand_over().await.is_err());
    assert_eq!(lock_poisoned(&child.gate).phase, ChildPhase::Active);
    assert!(
        manager.try_reserve(None).await.is_some(),
        "others may start"
    );
}

/// omp does not always read: a large photo then waits in its pipe, and whoever
/// sent it has given up. Nobody may wait for that once the agents are silenced.
#[tokio::test]
async fn an_agent_that_does_not_read_its_message_is_not_handed_over_yet() {
    let (manager, child, _) = agent("photo", "sleep 1; cat >/dev/null").await;
    let writing = tokio::spawn({
        let child = Arc::clone(&child);
        async move { write_ui_line(&child, format!("{}\n", "x".repeat(1 << 20))).await }
    });
    while child.stdin.try_lock().is_ok() {
        tokio::task::yield_now().await;
    }
    assert!(manager.in_transit().is_some());
    let refused = tokio::time::timeout(Duration::from_millis(500), manager.hand_over()).await;
    assert!(refused.expect("nobody waits").is_err());
    writing.await.unwrap().unwrap();
    let handed = manager.hand_over().await.expect("it has read it");
    manager.keep(handed);
}

#[tokio::test]
async fn an_agent_that_stays_after_all_is_heard_again() {
    let (manager, child, session) =
        agent("stays", r#"read _; echo '{"type":"note"}'; read _"#).await;
    let mut events = manager.subscribe();
    let handed = manager.hand_over().await.expect("nothing in transit");
    assert!(
        manager.try_reserve(None).await.is_none(),
        "nothing starts now"
    );
    assert!(
        !lock_poisoned(&child.gate).ordinary_ready(),
        "nothing is sent to it"
    );
    manager.keep(handed);
    assert_eq!(manager.in_transit(), None);
    write_ui_line(&child, "\n".to_string()).await.unwrap();
    next_event(&mut events, "note").await;
    assert!(manager.has_child(&session));
    assert!(manager.try_reserve(None).await.is_some());
}

/// omp may still answer it, and until then nothing may overtake it.
#[test]
fn a_call_that_was_given_up_on_is_still_unanswered_for_the_next_daemon() {
    let mut gate = ChildGate::default();
    let call = |gate: &mut ChildGate, id: &str| {
        gate.admit_rpc(
            id,
            "set_model",
            1,
            oneshot::channel().0,
            RpcAccess::Bound("/s", 1),
        )
    };
    let token = call(&mut gate, "r9").unwrap();
    gate.fail_rpc("r9", token, false);
    assert!(!gate.in_transit(), "nobody waits for it");
    let carried = serde_json::to_string(&gate.carry()).unwrap();
    let mut next = ChildGate::from_carried(serde_json::from_str(&carried).unwrap());
    assert!(next.in_doubt() && !next.ordinary_ready());
    assert!(call(&mut next, "r10").is_err());
    assert!(next.complete_rpc("r9").unwrap().overdue());
    assert!(call(&mut next, "r10").unwrap() > token);
}

/// A later build adds fields, and an earlier one, which a rollback goes back to,
/// does not know them.
#[test]
fn what_another_version_adds_or_lacks_stops_nothing() {
    let agent = json!({
        "pid": 7, "processStart": 1, "session": "/s", "cwd": "/", "sourceId": 1,
        "bindingEpoch": 1, "sourceSequence": 1, "gate": {"fromTheFuture": true},
        "pipes": null, "known": {"streaming": true, "alsoNew": 1},
    });
    let agents: Agents = serde_json::from_value(json!({"agents": [agent], "new": 1})).unwrap();
    assert!(agents.agents[0].known.streaming);
    assert_eq!(agents.sessions().len(), 1);
}
