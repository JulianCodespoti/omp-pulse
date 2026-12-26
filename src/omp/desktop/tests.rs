use super::rpc::OutboundQueue;
use super::*;
#[cfg(unix)]
use std::sync::atomic::AtomicI32;

/// Base of the pids these tests register. No link here has a process behind
/// it; the base sits far above any real pid, so no test can collide with one.
const FAKE_PID: i32 = 2_091_000_000;

fn test_identity(source_id: u64, pid: i32) -> SourceIdentity {
    SourceIdentity {
        kind: SourceKind::Desktop,
        source_id,
        binding_epoch: source_id,
        pid: Some(pid),
        process_start: Some(42),
    }
}

/// Register a link as a hello would, without a socket or a live process.
fn link(
    session: &str,
    pid: i32,
    generation: u64,
    capabilities: &[&str],
) -> (Binding, OutboundQueue) {
    let (outbound, queue) = rpc::outbound();
    registry().links.insert(
        pid,
        Link {
            session: session.into(),
            run: RunState::Idle,
            watching: true,
            outdated: false,
            identity: test_identity(generation, pid),
            sequence: 0,
            feedback: crate::omp::ui_feedback::Feedback::default(),
            dialogs: dialogs::Dialogs::default(),
            agents: agents::Roster::default(),
            capabilities: capabilities
                .iter()
                .map(|name| (*name).to_string())
                .collect(),
            owner: rpc::Owner::new(outbound),
        },
    );
    BOUND.notify_waiters();
    (
        Binding {
            pid,
            session: session.into(),
            generation,
            assistant_open: false,
            stream: None,
            resync_asked: false,
        },
        queue,
    )
}

fn unlink(pid: i32, session: &str) {
    let mut reg = registry();
    reg.links.remove(&pid);
    reg.lost.remove(session);
}

/// A desktop omp linked to `session`, for tests of other modules. It leaves on
/// drop. Its users play omp with a shell script, so they are Unix only.
#[cfg(unix)]
pub(crate) struct Linked(i32, String);

#[cfg(unix)]
impl Linked {
    pub(crate) fn to(session: &str) -> Self {
        static PIDS: AtomicI32 = AtomicI32::new(FAKE_PID + 100_000);
        let pid = PIDS.fetch_add(1, Ordering::Relaxed);
        let _ = link(
            session,
            pid,
            NEXT_GENERATION.fetch_add(1, Ordering::Relaxed),
            &[],
        );
        Self(pid, session.into())
    }
}

#[cfg(unix)]
impl Drop for Linked {
    fn drop(&mut self) {
        unlink(self.0, &self.1);
    }
}

/// Answer the request the owner was sent, as the extension would.
async fn answer(queue: &mut OutboundQueue, pid: i32, body: Value) -> Value {
    let request: Value =
        serde_json::from_str(&queue.next().await.expect("a request frame")).unwrap();
    let reply = json!({"type": "rpc_result", "id": request["id"], "body": body});
    let bytes = reply.to_string().len();
    registry()
        .links
        .get_mut(&pid)
        .expect("the owner is linked")
        .owner
        .resolve(reply, bytes);
    request
}

#[test]
fn continuation_stays_running_until_the_owner_ends_the_turn() {
    let session = "/tmp/link-continuation.jsonl";
    let pid = FAKE_PID + 36;
    let (mut binding, _queue) = link(session, pid, 9_123_600, &[]);
    let (tx, mut rx) = broadcast::channel(8);
    let events = [
        json!({"type": "agent_start"}),
        json!({"type": "agent_end", "messages": [], "willContinue": true, "isTerminal": false}),
        json!({"type": "auto_compaction_start", "reason": "overflow"}),
        json!({"type": "auto_retry_start", "attempt": 1}),
        json!({"type": "agent_end", "messages": [], "isTerminal": true}),
    ];
    for (index, event) in events.iter().enumerate() {
        assert!(forward_event(&tx, &mut binding, event.clone()));
        let ChildEvent::Event {
            session: emitted_session,
            event: emitted,
            source: Some(stamp),
        } = rx.try_recv().unwrap()
        else {
            panic!("expected a source-stamped link event");
        };
        assert_eq!(emitted_session, session);
        assert_eq!(&emitted, event);
        assert_eq!(stamp.sequence, u64::try_from(index).unwrap() + 1);
        assert_eq!(stamp.identity.source_id, binding.generation);
        crate::authority::activity::observe(session, &emitted);
        if index < 4 {
            assert!(is_streaming(session));
            assert!(!is_idle(session));
            assert!(!crate::authority::activity::current(session).is_null());
        } else {
            assert!(is_idle(session));
            assert!(crate::authority::activity::current(session).is_null());
        }
    }
    assert!(rx.try_recv().is_err(), "no synthetic completion events");

    // A newer connection from the same omp supersedes this one: the old
    // connection can neither end the turn nor publish more events.
    let (_newer, _newer_queue) = link(session, pid, 9_123_601, &[]);
    assert!(!forward_event(
        &tx,
        &mut binding,
        json!({"type": "agent_end", "isTerminal": true}),
    ));
    assert!(rx.try_recv().is_err());
    unlink(pid, session);
    crate::authority::activity::end(session);
}

/// A turn that ended while the daemon restarted was told by nobody: a hello
/// said that the owner was idle, and nothing more.
#[test]
fn a_hello_brings_the_end_that_the_daemon_was_not_there_to_hear() {
    let events = |hello: Value, reconnecting| {
        let mut full = json!({"protocol": PROTOCOL, "pid": 1, "sessionPath": "/s.jsonl"});
        let fields = hello.as_object().unwrap().clone();
        full.as_object_mut().unwrap().extend(fields);
        let hello: Hello = serde_json::from_value(full).unwrap();
        let run = if hello.is_streaming {
            RunState::Streaming
        } else {
            RunState::Idle
        };
        run_events(run, reconnecting, hello.missed)
    };
    let reply = json!({"type": "message_end", "message": {"role": "assistant"}});
    let end = json!({"type": "agent_end", "messages": [], "isTerminal": true});
    for reconnecting in [true, false] {
        // The end itself, and no guess that it must have come beside it.
        let hello = json!({"missed": [reply, end]});
        assert_eq!(events(hello, reconnecting), [reply.clone(), end.clone()]);
    }
    // The turn goes on. What it said meanwhile is not to be lost.
    let resumed = json!({"type": "agent_start", "bridgeResumed": true});
    let hello = json!({"isStreaming": true, "missed": [reply]});
    assert_eq!(events(hello, true), [resumed, reply]);
    // Nothing was missed, or the extension is from before it could say so.
    assert_eq!(events(json!({}), false), [Value::Null; 0]);
}

#[test]
fn a_background_pause_is_not_streaming_or_terminal_and_can_wake() {
    let session = "/tmp/link-background-pause.jsonl";
    let pid = FAKE_PID + 52;
    let (mut binding, _queue) = link(session, pid, 9_124_700, &[]);
    let (tx, mut rx) = broadcast::channel(8);
    let pause = json!({
        "type": "agent_end", "messages": [], "isTerminal": false,
        "yielded": true, "awaitingAsyncWork": true,
    });
    for (event, streaming, waiting) in [
        (json!({"type": "agent_start"}), true, false),
        (pause.clone(), false, true),
        (json!({"type": "agent_start"}), true, false),
        (pause, false, true),
        (
            json!({"type": "agent_end", "isTerminal": true}),
            false,
            false,
        ),
    ] {
        assert!(forward_event(&tx, &mut binding, event.clone()));
        let ChildEvent::Event {
            event: forwarded,
            source: Some(forwarded_source),
            ..
        } = rx.try_recv().unwrap()
        else {
            panic!("expected the owner event");
        };
        assert_eq!(forwarded, event);
        assert_eq!(authority_snapshot(session).unwrap().1, streaming);
        crate::authority::activity::observe(session, &forwarded);
        assert_eq!(
            !crate::authority::activity::current(session).is_null(),
            streaming
        );

        registry()
            .links
            .get_mut(&pid)
            .unwrap()
            .send_current_run(&tx);
        let ChildEvent::Event {
            event: replay,
            source: Some(replay_source),
            ..
        } = rx.try_recv().unwrap()
        else {
            panic!("expected the current run after owner takeover");
        };
        assert_eq!(replay_source.identity, forwarded_source.identity);
        assert_eq!(replay_source.sequence, forwarded_source.sequence + 1);
        assert_eq!(replay["bridgeResumed"], true);
        assert_eq!(
            replay["type"],
            if streaming {
                "agent_start"
            } else {
                "agent_end"
            }
        );
        assert_eq!(replay["awaitingAsyncWork"].as_bool() == Some(true), waiting);
        if !streaming {
            assert_eq!(
                replay["isTerminal"], false,
                "replay must not cause a completion"
            );
        }
    }
    assert!(rx.try_recv().is_err());
    unlink(pid, session);
}
#[test]
fn idle_owner_overrules_stale_activity_without_expiring_live_turns() {
    let session = "/tmp/link-idle-activity.jsonl";
    let pid = FAKE_PID + 34;
    let generation = 9_123_400;
    let token = json!({"type":"message_update", "message":{"role":"assistant"},
        "assistantMessageEvent":{"type":"text_delta"}});
    crate::authority::activity::observe(session, &token);
    assert_eq!(
        crate::authority::activity::current(session)["state"],
        "writing"
    );
    let (binding, _queue) = link(session, pid, generation, &[]);
    assert!(crate::authority::activity::current(session).is_null());
    crate::authority::activity::observe(session, &token);
    assert!(
        !crate::authority::activity::snapshot()
            .iter()
            .any(|(path, _)| path == session)
    );
    registry().links.get_mut(&pid).unwrap().run = RunState::Streaming;
    crate::authority::activity::observe(session, &json!({"type":"agent_start"}));
    crate::authority::activity::observe(session, &token);
    assert_eq!(
        crate::authority::activity::current(session)["state"],
        "writing"
    );
    // A reconnecting owner keeps the state it had when its socket closed.
    let (tx, _) = broadcast::channel(8);
    disconnect(&mut registry(), &binding, &tx, false);
    assert_eq!(
        crate::authority::activity::current(session)["state"],
        "writing"
    );
    registry().lost.get_mut(session).unwrap().ended.streaming = false;
    assert!(crate::authority::activity::current(session).is_null());
    unlink(pid, session);
    crate::authority::activity::end(session);
}

#[test]
fn authority_is_the_open_socket_of_the_current_generation() {
    let session = "/tmp/link-authority-snapshot.jsonl";
    let pid = FAKE_PID + 35;
    let (binding, _queue) = link(session, pid, 9_123_500, &[]);
    registry().links.get_mut(&pid).unwrap().run = RunState::Streaming;

    assert_eq!(next_source_stamp(&binding).unwrap().sequence, 1);
    let (stamp, streaming, active_agents) = authority_snapshot(session).unwrap();
    assert_eq!(stamp.identity, test_identity(9_123_500, pid));
    assert_eq!(stamp.sequence, 1);
    assert!(streaming);
    assert_eq!(active_agents, 0);
    assert!(authority_snapshot("/tmp/other-session.jsonl").is_none());

    // Superseded: the newer connection is the authority, the older stamps nothing.
    let (newer, _newer_queue) = link(session, pid, 9_123_501, &[]);
    assert!(next_source_stamp(&binding).is_none());
    assert_eq!(
        authority_snapshot(session).unwrap().0.identity.source_id,
        newer.generation
    );

    // Reconnect grace keeps the write route, but is not a connected source.
    let (tx, _) = broadcast::channel(8);
    disconnect(&mut registry(), &newer, &tx, false);
    assert!(authority_snapshot(session).is_none());
    assert_eq!(live_pid(session), Some(pid));
    unlink(pid, session);
    assert_eq!(live_pid(session), None);
}

#[test]
fn feedback_replay_is_owner_scoped_filtered_and_authoritative() {
    let session = "/tmp/link-feedback.jsonl";
    let pid = FAKE_PID + 39;
    let (mut binding, _queue) = link(session, pid, 9_123_900, &[]);
    let (tx, mut rx) = broadcast::channel(16);
    let status = json!({"type":"extension_ui_request","method":"setStatus","id":"owner-status","statusKey":"git","statusText":"main"});
    assert!(forward_event(&tx, &mut binding, status.clone()));
    match rx.try_recv().unwrap() {
        ChildEvent::Event { event, .. } => assert_eq!(event, status),
        other => panic!("expected untouched feedback, got {other:?}"),
    }
    assert!(!is_streaming(session));
    assert_eq!(
        feedback_snapshot(session).unwrap()["requests"],
        json!([status])
    );
    assert!(feedback_snapshot("/tmp/unrelated-feedback.jsonl").is_none());
    assert!(forward_event(
        &tx,
        &mut binding,
        json!({"type":"extension_ui_request","method":"notify","message":"omp-pulse:secret","id":"hidden"})
    ));
    assert!(rx.try_recv().is_err());
    assert!(forward_event(
        &tx,
        &mut binding,
        json!({"type":"extension_ui_snapshot","requests":[]})
    ));
    assert_eq!(feedback_snapshot(session).unwrap()["requests"], json!([]));
    // A gone owner replays nothing and can publish nothing late.
    registry().links.remove(&pid);
    assert!(feedback_snapshot(session).is_none());
    assert!(!forward_event(
        &tx,
        &mut binding,
        json!({"type":"extension_ui_request","method":"notify","message":"late","id":"late"})
    ));
    unlink(pid, session);
}

#[tokio::test]
async fn cancelled_desktop_request_releases_its_pending_slot() {
    let session = "/tmp/link-cancelled-reader.jsonl";
    let pid = FAKE_PID + 875;
    let (_binding, mut queue) = link(session, pid, 9_124_875, &["prompt"]);
    let task = tokio::spawn(rpc::send_prompt(session, pid, json!({"message":"hi"})));
    tokio::time::timeout(std::time::Duration::from_secs(2), queue.next())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(registry().links.get(&pid).unwrap().owner.pending_count(), 1);
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(registry().links.get(&pid).unwrap().owner.pending_count(), 0);
    unlink(pid, session);
}

#[tokio::test]
async fn requests_outside_the_closed_set_never_reach_an_owner() {
    let session = "/tmp/link-rpc-allowlist.jsonl";
    let pid = FAKE_PID + 40;
    let (_binding, mut queue) = link(session, pid, 9_124_000, &["prompt"]);
    let error = call(session, pid, "bogus", json!({})).await.unwrap_err();
    assert!(error.contains("is not allowed"), "{error}");
    let error = call(session, pid, "get_state", json!([]))
        .await
        .unwrap_err();
    assert!(error.contains("JSON object"), "{error}");
    let oversized = json!({"provider": "x".repeat(70 * 1024), "modelId": "m"});
    let error = call(session, pid, "set_model", oversized)
        .await
        .unwrap_err();
    assert!(error.contains("too large"), "{error}");
    drop(registry().links.remove(&pid));
    assert!(
        queue.next().await.is_none(),
        "nothing was sent to the owner"
    );
    unlink(pid, session);
}

#[tokio::test]
async fn an_owner_without_the_capability_is_refused_before_dispatch() {
    let session = "/tmp/link-rpc-capability.jsonl";
    let pid = FAKE_PID + 41;
    // An old extension that can stop but not restore: sending it the request
    // could stop the turn and lose the queued photos.
    let (_binding, mut queue) = link(session, pid, 9_124_100, &["control", "abort"]);
    for method in ["abort_and_restore_queue", "remove_queued_message"] {
        let error = call(session, pid, method, json!({})).await.unwrap_err();
        assert!(error.contains("cannot recover queued photos"), "{error}");
    }
    let error = call("/tmp/another-session.jsonl", pid, "abort", json!({}))
        .await
        .unwrap_err();
    assert!(error.contains("different session"), "{error}");
    drop(registry().links.remove(&pid));
    assert!(
        queue.next().await.is_none(),
        "nothing was sent to the owner"
    );
    unlink(pid, session);
}

#[tokio::test]
async fn queue_replies_keep_photos_larger_than_the_settings_limit() {
    let session = "/tmp/link-rpc-queue.jsonl";
    let pid = FAKE_PID + 42;
    let (_binding, mut queue) = link(
        session,
        pid,
        9_124_200,
        &["abort_and_restore_queue", "remove_queued_message"],
    );
    let image =
        json!({"type": "image", "data": "original".repeat(80_000), "mimeType": "image/png"});
    let recovered = json!({"ok": true, "data": {"removed": true, "images": [image]}});

    let (reply, request) = tokio::join!(
        call(
            session,
            pid,
            "remove_queued_message",
            json!({"itemId": "a", "queue": "steering"})
        ),
        answer(&mut queue, pid, recovered.clone()),
    );
    assert_eq!(request["method"], "remove_queued_message");
    assert_eq!(request["sessionPath"], session);
    assert_eq!(reply.unwrap(), recovered);

    // The same bytes answering a settings read are refused, not buffered on.
    let (reply, _) = tokio::join!(
        call(session, pid, "get_state", json!({})),
        answer(&mut queue, pid, recovered.clone()),
    );
    assert!(reply.unwrap_err().contains("too large"));

    let (reply, _) = tokio::join!(
        call(session, pid, "get_state", json!({})),
        answer(&mut queue, pid, json!({"data": "no ok flag"})),
    );
    assert!(reply.unwrap_err().contains("invalid response envelope"));
    unlink(pid, session);
}

#[tokio::test(start_paused = true)]
async fn a_request_during_a_reconnect_waits_for_the_owner_then_is_delivered() {
    let session = "/tmp/link-rpc-reconnect.jsonl";
    let pid = FAKE_PID + 43;
    let (binding, _old_queue) = link(session, pid, 9_124_300, &["abort"]);
    let (tx, _) = broadcast::channel(8);
    disconnect(&mut registry(), &binding, &tx, false);
    let waiting = tokio::spawn(call(session, pid, "abort", json!({})));
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(!waiting.is_finished(), "the gap is not a refusal");

    let (_binding, mut queue) = link(session, pid, 9_124_301, &["abort"]);
    registry().lost.remove(session);
    let request = answer(&mut queue, pid, json!({"ok": true, "data": {}})).await;
    assert_eq!(request["method"], "abort");
    assert_eq!(waiting.await.unwrap().unwrap()["ok"], true);

    // An owner that is simply gone is refused at once.
    unlink(pid, session);
    let error = call(session, pid, "abort", json!({})).await.unwrap_err();
    assert!(error.contains("unavailable"), "{error}");
}

#[tokio::test]
async fn a_lost_owner_fails_its_waiting_requests() {
    let session = "/tmp/link-rpc-lost.jsonl";
    let pid = FAKE_PID + 44;
    let (_binding, mut queue) = link(session, pid, 9_124_400, &["prompt"]);
    let waiting = tokio::spawn(call(session, pid, "prompt", json!({"text": "hello"})));
    let sent: Value = serde_json::from_str(&queue.next().await.unwrap()).unwrap();
    assert_eq!(sent["method"], "prompt");
    // The socket closes with the prompt handed over and no answer.
    drop(registry().links.remove(&pid));
    let error = waiting.await.unwrap().unwrap_err();
    assert!(error.contains("nothing confirms"), "{error}");
    unlink(pid, session);
}

#[tokio::test]
async fn a_rebind_keeps_the_requests_already_waiting_on_the_socket() {
    let before = "/tmp/link-rebind-before.jsonl";
    let after = "/tmp/link-rebind-after.jsonl";
    let pid = FAKE_PID + 45;
    let (binding, mut queue) = link(before, pid, 9_124_500, &["prompt"]);
    // A prompt is in flight when omp moves to another conversation.
    let waiting = tokio::spawn(call(before, pid, "prompt", json!({"text": "hello"})));
    let sent: Value = serde_json::from_str(&queue.next().await.unwrap()).unwrap();

    let ended = {
        let mut reg = registry();
        let (owner, ended) = take_over(&mut reg, pid, Arrival::Rebound(&binding)).unwrap();
        reg.links.insert(
            pid,
            Link {
                session: after.into(),
                run: RunState::Idle,
                watching: true,
                outdated: false,
                identity: test_identity(9_124_501, pid),
                sequence: 0,
                feedback: crate::omp::ui_feedback::Feedback::default(),
                dialogs: dialogs::Dialogs::default(),
                agents: agents::Roster::default(),
                capabilities: vec!["prompt".into()],
                owner,
            },
        );
        ended.expect("the previous binding ended")
    };
    assert_eq!(ended.session, before);
    assert_eq!(live_pid(before), None);
    assert_eq!(live_pid(after), Some(pid));

    // The owner still answers the prompt it was sent, on the same socket.
    let reply = json!({"type": "rpc_result", "id": sent["id"], "body": {"ok": false, "code": "session_mismatch"}});
    let bytes = reply.to_string().len();
    registry()
        .links
        .get_mut(&pid)
        .unwrap()
        .owner
        .resolve(reply, bytes);
    assert_eq!(waiting.await.unwrap().unwrap()["code"], "session_mismatch");

    // The connection that was rebound is not the current one any more.
    let mut reg = registry();
    let refused = take_over(&mut reg, pid, Arrival::Rebound(&binding)).err();
    assert_eq!(refused.as_deref(), Some(SUPERSEDED));
    assert_eq!(
        reg.links.get(&pid).map(|link| link.session.as_str()),
        Some(after),
        "a refused rebind leaves the current link in place"
    );
    drop(reg);
    unlink(pid, after);
}

#[tokio::test]
async fn a_new_connection_from_the_same_omp_fails_the_old_ones_waiters() {
    let session = "/tmp/link-replaced.jsonl";
    let pid = FAKE_PID + 46;
    let (_binding, mut queue) = link(session, pid, 9_124_600, &["abort"]);
    let waiting = tokio::spawn(call(session, pid, "abort", json!({})));
    assert!(queue.next().await.is_some());

    let (outbound, _newer_queue) = rpc::outbound();
    let (owner, ended) = {
        let mut reg = registry();
        take_over(&mut reg, pid, Arrival::Connected(outbound)).unwrap()
    };
    assert_eq!(ended.map(|ended| ended.session).as_deref(), Some(session));
    assert!(
        waiting
            .await
            .unwrap()
            .unwrap_err()
            .contains("nothing confirms")
    );
    assert!(
        queue.next().await.is_none(),
        "the old socket's queue is closed"
    );
    drop(owner);
    unlink(pid, session);
}

fn next_event(rx: &mut broadcast::Receiver<ChildEvent>) -> Value {
    match rx.try_recv().expect("an event was published") {
        ChildEvent::Event { event, .. } => event,
        other => panic!("expected an event, got {other:?}"),
    }
}

#[tokio::test]
async fn a_terminal_dialog_reaches_the_phone_and_the_phones_answer_reaches_the_owner() {
    let session = "/tmp/link-dialog.jsonl";
    let pid = FAKE_PID + 47;
    let (mut binding, mut queue) = link(session, pid, 9_124_700, &[]);
    let (tx, mut rx) = broadcast::channel(16);
    let request = json!({
        "type": "extension_ui_request", "id": "pulse-dialog:a:1", "method": "select",
        "title": "Allow tool: bash", "options": ["Approve", "Deny"],
    });
    assert!(forward_event(&tx, &mut binding, request.clone()));
    assert_eq!(next_event(&mut rx), request);
    assert_eq!(pending_dialogs(session), std::slice::from_ref(&request));
    assert!(sessions_awaiting_dialog().contains(&session.to_string()));

    // A validation refusal does not close the question or prevent correction.
    let stored = stored_dialogs(session);
    let reply = crate::omp::ui_dialog::reply_frame(&stored[0], &json!({"value": "Approve"}))
        .expect("a valid answer");
    let invalid = {
        let reply = reply.clone();
        tokio::spawn(async move { answer_dialog(session, &reply).await })
    };
    let sent = answer(
        &mut queue,
        pid,
        json!({"ok": false, "error": "pick an available option", "code": "invalid_answer"}),
    )
    .await;
    assert_eq!(sent["method"], "answer_dialog");
    assert_eq!(sent["params"]["response"], reply);
    assert_eq!(
        invalid.await.unwrap(),
        Err(AnswerError::Invalid("pick an available option".into()))
    );

    let accepted = {
        let reply = reply.clone();
        tokio::spawn(async move { answer_dialog(session, &reply).await })
    };
    answer(
        &mut queue,
        pid,
        json!({"ok": true, "data": {"answered": true}}),
    )
    .await;
    assert_eq!(accepted.await.unwrap(), Ok(()));

    // The owner withdraws the dialog once it settles; a notice's cancel is
    // not mistaken for it.
    let withdrawal = json!({
        "type": "extension_ui_request", "id": "pulse-dialog:a:1:end",
        "method": "cancel", "targetId": "pulse-dialog:a:1",
    });
    assert!(forward_event(&tx, &mut binding, withdrawal.clone()));
    assert_eq!(next_event(&mut rx), withdrawal);
    assert!(pending_dialogs(session).is_empty());
    assert_eq!(
        answer_dialog(session, &reply).await,
        Err(AnswerError::Refused(
            "that question is no longer waiting".into()
        ))
    );
    unlink(pid, session);
}

#[test]
fn a_form_dialog_is_published_as_an_ask_and_closes_on_explicit_exit() {
    let session = "/tmp/link-dialog-form.jsonl";
    let pid = FAKE_PID + 48;
    let (mut binding, _queue) = link(session, pid, 9_124_800, &[]);
    let (tx, mut rx) = broadcast::channel(16);
    assert!(forward_event(
        &tx,
        &mut binding,
        json!({
            "type": "extension_ui_request", "id": "pulse-dialog:a:2", "method": "form",
            "html": r#"<form><label><input type="radio" name="go" value="y"> Yes</label><label><input type="radio" name="go" value="n"> No</label></form>"#,
        }),
    ));
    let shown = next_event(&mut rx);
    assert_eq!(shown["method"], "ask");
    assert_eq!(
        shown["questions"][0]["options"],
        json!([{"label": "Yes"}, {"label": "No"}])
    );
    // A form that asks nothing a phone can answer stays in the terminal.
    assert!(forward_event(
        &tx,
        &mut binding,
        json!({"type": "extension_ui_request", "id": "pulse-dialog:a:3", "method": "form", "html": "<form></form>"}),
    ));
    assert!(rx.try_recv().is_err());

    assert!(matches!(
        disconnect(&mut registry(), &binding, &tx, true),
        Departure::Exited
    ));
    assert_eq!(next_event(&mut rx)["type"], "extension_ui_snapshot");
    assert_eq!(
        next_event(&mut rx),
        json!({
            "type": "extension_ui_request", "id": "pulse-dialog:a:2:end",
            "method": "cancel", "targetId": "pulse-dialog:a:2",
        })
    );
    assert_eq!(next_event(&mut rx)["type"], "session_binding_retired");
    assert!(pending_dialogs(session).is_empty());
    assert_eq!(
        live_pid(session),
        None,
        "an exit does not start reconnect grace"
    );
}

#[tokio::test(start_paused = true)]
async fn an_answer_waits_through_reconnect_and_uses_the_new_native_id() {
    let session = "/tmp/link-dialog-reconnect.jsonl";
    let pid = FAKE_PID + 201;
    let (mut binding, _old_queue) = link(session, pid, 9_125_100, &[]);
    let (tx, mut rx) = broadcast::channel(16);
    let request = json!({
        "type": "extension_ui_request", "id": "question", "method": "confirm",
        "title": "Continue?",
    });
    assert!(forward_event(&tx, &mut binding, request.clone()));
    next_event(&mut rx);
    assert!(matches!(
        disconnect(&mut registry(), &binding, &tx, false),
        Departure::Reconnecting(_)
    ));
    assert!(
        rx.try_recv().is_err(),
        "a reconnect does not cancel the question"
    );
    assert_eq!(pending_dialogs(session), std::slice::from_ref(&request));
    assert!(sessions_awaiting_dialog().contains(&session.to_owned()));
    let reply = json!({"type": "extension_ui_response", "id": "question", "confirmed": true});
    let waiting = tokio::spawn(async move { answer_dialog(session, &reply).await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(!waiting.is_finished());

    let (mut current, mut queue) = link(session, pid, 9_125_101, &[]);
    {
        let mut reg = registry();
        let mut dialogs = reg.lost.remove(session).unwrap().ended.dialogs;
        let mut reoffered = request.clone();
        reoffered["id"] = json!("native-reconnect-id");
        reoffered["dialogKey"] = json!("question");
        assert!(dialogs.reconcile(&json!([reoffered]), 0).is_empty());
        reg.links.get_mut(&pid).unwrap().dialogs = dialogs;
    }
    let sent = answer(&mut queue, pid, json!({"ok": true})).await;
    assert_eq!(sent["method"], "answer_dialog");
    assert_eq!(sent["params"]["response"]["id"], "native-reconnect-id");
    assert_eq!(sent["params"]["response"]["confirmed"], true);
    assert_eq!(waiting.await.unwrap(), Ok(()));
    assert_eq!(pending_dialogs(session), [request]);
    assert!(forward_event(
        &tx,
        &mut current,
        json!({"type": "extension_ui_request", "method": "cancel", "targetId": "native-reconnect-id"}),
    ));
    assert_eq!(next_event(&mut rx)["targetId"], "question");
    assert!(pending_dialogs(session).is_empty());
    unlink(pid, session);
}

/// An update of the daemon is a reconnect to the terminal, and must be one to the
/// next daemon as well.
#[cfg(unix)]
#[tokio::test]
async fn the_next_daemon_takes_a_link_for_one_that_has_just_dropped() {
    let session = "/tmp/link-handover.jsonl";
    let pid = FAKE_PID + 210;
    let (mut binding, _queue) = link(session, pid, 9_125_900, &[]);
    let (tx, mut rx) = broadcast::channel(16);
    let request = json!({
        "type": "extension_ui_request", "id": "question", "method": "confirm",
        "title": "Continue?",
    });
    assert!(forward_event(&tx, &mut binding, request.clone()));
    let asked = next_event(&mut rx);
    assert!(set_run(&binding, RunState::Streaming));

    let links = handover::carry();
    assert!(links.sessions().contains(session));
    let mut carried = serde_json::to_value(&links).unwrap();
    // The registry is this whole process's: take only what is this test's.
    let all = carried["links"].as_array_mut().unwrap();
    all.retain(|link| link["session"] == session);
    unlink(pid, session);
    assert_eq!(live_pid(session), None);

    let next = carried["nextGeneration"].as_u64().unwrap();
    let held = handover::hold(serde_json::from_value(carried).unwrap(), Instant::now());
    assert_eq!(held, [(pid, session.to_owned(), 9_125_900)]);
    assert_eq!(live_pid(session), Some(pid));
    assert!(is_streaming(session), "its turn goes on");
    assert_eq!(pending_dialogs(session), [request], "{asked}");
    assert!(NEXT_GENERATION.load(Ordering::Relaxed) >= next);
    unlink(pid, session);
}

#[tokio::test(start_paused = true)]
async fn an_unsent_answer_can_be_retried_but_a_missing_receipt_is_uncertain() {
    let session = "/tmp/link-dialog-retry.jsonl";
    let pid = FAKE_PID + 202;
    let (mut binding, mut queue) = link(session, pid, 9_125_200, &[]);
    let (tx, _) = broadcast::channel(16);
    let request = json!({"type": "extension_ui_request", "id": "retry", "method": "confirm"});
    assert!(forward_event(&tx, &mut binding, request.clone()));
    let queued = {
        let reg = registry();
        let owner = &reg.links[&pid].owner;
        (0..64)
            .take_while(|_| owner.tell("watch".to_owned()))
            .count()
    };
    let reply = json!({"type": "extension_ui_response", "id": "retry", "confirmed": true});
    assert!(matches!(
        answer_dialog(session, &reply).await,
        Err(AnswerError::Retryable(_))
    ));
    assert_eq!(pending_dialogs(session), std::slice::from_ref(&request));

    for _ in 0..queued {
        assert_eq!(queue.next().await.as_deref(), Some("watch"));
    }
    let waiting = tokio::spawn(async move { answer_dialog(session, &reply).await });
    let sent: Value = serde_json::from_str(&queue.next().await.unwrap()).unwrap();
    assert_eq!(sent["params"]["response"]["id"], "retry");
    disconnect(&mut registry(), &binding, &tx, false);
    assert!(matches!(
        waiting.await.unwrap(),
        Err(AnswerError::Undelivered(_))
    ));
    assert_eq!(pending_dialogs(session), [request]);
    unlink(pid, session);
}

#[tokio::test(start_paused = true)]
async fn an_expired_reconnect_closes_only_its_own_pending_dialog() {
    let session = "/tmp/link-dialog-expiry.jsonl";
    let pid = FAKE_PID + 203;
    let (mut binding, _queue) = link(session, pid, 9_125_300, &[]);
    let (tx, mut rx) = broadcast::channel(16);
    let request = json!({"type": "extension_ui_request", "id": "expiring", "method": "confirm"});
    assert!(forward_event(&tx, &mut binding, request));
    next_event(&mut rx);
    disconnect(&mut registry(), &binding, &tx, false);
    assert!(!expire_loss(
        &mut registry(),
        session,
        binding.generation - 1,
        &tx
    ));
    assert_eq!(pending_dialogs(session)[0]["id"], "expiring");

    tokio::time::advance(RECONNECT_GRACE).await;
    assert!(expire_loss(
        &mut registry(),
        session,
        binding.generation,
        &tx
    ));
    assert_eq!(next_event(&mut rx)["type"], "extension_ui_snapshot");
    assert_eq!(next_event(&mut rx)["targetId"], "expiring");
    assert_eq!(next_event(&mut rx)["bridgeLost"], true);
    assert!(pending_dialogs(session).is_empty());
    assert_eq!(live_pid(session), None);
}

#[tokio::test(start_paused = true)]
async fn a_waiting_stop_cannot_cross_a_reused_pid() {
    let session = "/tmp/link-stop-reused-pid.jsonl";
    let pid = FAKE_PID + 204;
    let (binding, _queue) = link(session, pid, 9_125_400, &["abort"]);
    let (tx, _) = broadcast::channel(8);
    disconnect(&mut registry(), &binding, &tx, false);
    let stop = tokio::spawn(call(session, pid, "abort", json!({})));
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(!stop.is_finished());

    let (_binding, mut queue) = link(session, pid, 9_125_401, &["abort"]);
    registry()
        .links
        .get_mut(&pid)
        .unwrap()
        .identity
        .process_start = Some(43);
    assert!(stop.await.unwrap().unwrap_err().contains("unavailable"));
    assert!(
        tokio::time::timeout(Duration::from_millis(1), queue.next())
            .await
            .is_err()
    );
    unlink(pid, session);
}

#[tokio::test(start_paused = true)]
async fn idle_close_never_chooses_between_owners_or_retargets_after_rebind() {
    let session = "/tmp/link-idle-close-pin.jsonl";
    let first = FAKE_PID + 205;
    let other = FAKE_PID + 206;
    let (_binding, mut first_queue) = link(session, first, 9_125_500, &["close_if_idle"]);
    let selected = owners(session).pop().unwrap();
    let (_binding, mut other_queue) = link(session, other, 9_125_600, &["close_if_idle"]);
    let refused = selected.close_if_idle(session).await.unwrap_err();
    assert!(
        refused.contains("conflicting live session owners"),
        "{refused}"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(1), first_queue.next())
            .await
            .is_err()
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(1), other_queue.next())
            .await
            .is_err()
    );
    unlink(other, session);

    let (_binding, mut new_queue) = link(session, first, 9_125_501, &["close_if_idle"]);
    assert!(
        selected
            .close_if_idle(session)
            .await
            .unwrap_err()
            .contains("unavailable")
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(1), new_queue.next())
            .await
            .is_err()
    );
    unlink(first, session);
}

#[tokio::test]
async fn a_linked_omps_subagents_are_listed_read_and_messaged_through_the_link() {
    let root = std::env::temp_dir().join(format!("pulse-link-agents-{}", std::process::id()));
    let agent_dir = root.join("2026-01-01_parent");
    std::fs::create_dir_all(&agent_dir).unwrap();
    let transcript = agent_dir.join("Helper.jsonl");
    std::fs::write(&transcript, "{\"type\":\"session\"}\n").unwrap();
    let session = root.join("2026-01-01_parent.jsonl");
    let session = session.to_str().expect("a UTF-8 temp path");
    let pid = FAKE_PID + 49;
    let (mut binding, mut queue) = link(session, pid, 9_124_900, &["agents"]);
    let (tx, mut rx) = broadcast::channel(16);
    let row = json!({
        "id": "Helper", "displayName": "Helper", "kind": "sub", "status": "running",
        "hasSessionFile": true, "createdAt": 5, "lastActivity": 6,
        "sessionFile": transcript.to_string_lossy(),
    });
    assert!(forward_event(
        &tx,
        &mut binding,
        json!({"type": "live_agents", "agents": [row]}),
    ));
    let listed = next_event(&mut rx);
    assert_eq!(listed["type"], "live_agents");
    assert_eq!(listed["agents"][0]["id"], "Helper");
    assert!(listed["agents"][0].get("sessionFile").is_none());

    let roster = agent_roster(session).expect("a linked roster");
    let connection = roster["connectionId"].as_str().expect("an id").to_owned();
    let chunk = agent_transcript(session, "Helper", 0, Some(5.0), Some(&connection))
        .await
        .expect("the transcript");
    assert_eq!(chunk.text, "{\"type\":\"session\"}\n");
    assert_eq!(
        agent_transcript(session, "Helper", 0, Some(5.0), Some("link-1")).await,
        Err(TranscriptError::AgentChanged)
    );

    assert_eq!(agent_follow_up(session, "Helper", 5.0, &connection), Ok(()));
    let sent = tokio::spawn({
        let session = session.to_owned();
        async move { agent_command(&session, "chat", "Helper", Some("look again")).await }
    });
    let request = answer(
        &mut queue,
        pid,
        json!({"ok": true, "data": {"delivered": true}}),
    )
    .await;
    assert_eq!(request["method"], "agent_command");
    assert_eq!(
        request["params"],
        json!({"cmd": "chat", "agentId": "Helper", "text": "look again"})
    );
    assert_eq!(sent.await.unwrap(), Ok(json!({"delivered": true})));

    unlink(pid, session);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn active_agents_follow_the_desktop_roster_independently_of_its_turn() {
    use crate::authority::session_state::{SessionStateRegistry, Turn};

    let session = "/tmp/link-active-agents.jsonl";
    let pid = FAKE_PID + 53;
    let (mut binding, _queue) = link(session, pid, 9_125_100, &[]);
    let (tx, mut rx) = broadcast::channel(16);
    let registry = SessionStateRegistry::default();
    let roster = |status| {
        json!({"type":"live_agents","agents":[{
            "id":"a","kind":"sub","displayName":"Worker","status":status,
            "createdAt":1,"lastActivity":2,"hasSessionFile":false,
        }]})
    };
    for (event, count, turn) in [
        (json!({"type":"agent_start"}), 0, Turn::Running),
        (roster("running"), 1, Turn::Running),
        (
            json!({"type":"agent_end","isTerminal":false,"awaitingAsyncWork":true}),
            1,
            Turn::Idle,
        ),
        (roster("idle"), 0, Turn::Idle),
        (roster("running"), 1, Turn::Idle),
    ] {
        assert!(forward_event(&tx, &mut binding, event));
        let ChildEvent::Event {
            event,
            source: Some(source),
            ..
        } = rx.try_recv().unwrap()
        else {
            panic!("expected a roster or turn event");
        };
        assert!(registry.observe_event(session, &source, &event));
        let current = registry.current(session).unwrap();
        assert_eq!(current.turn, turn);
        assert_eq!(current.active_agents, count);
        assert_eq!(authority_snapshot(session).unwrap().2, count);
    }

    let source = next_source_stamp(&binding).unwrap().identity;
    registry.suspend_source(session, &source);
    assert_eq!(registry.current(session).unwrap().active_agents, 1);
    assert!(registry.retire_source(session, &source));
    let current = registry.current(session).unwrap();
    assert_eq!(current.active_agents, 0);
    assert_eq!(current.turn, Turn::Idle);
    unlink(pid, session);
}

#[tokio::test]
async fn source_deltas_rebuild_the_full_message_and_a_gap_asks_for_one_resync() {
    let session = "/tmp/link-deltas.jsonl";
    let pid = FAKE_PID + 50;
    let (mut binding, mut queue) = link(session, pid, 9_125_000, &[]);
    let (tx, mut rx) = broadcast::channel(16);

    let initial = json!({
        "role": "assistant",
        "content": [{"type": "text", "text": "Hello"}],
    });
    assert!(forward_event(
        &tx,
        &mut binding,
        json!({
            "type": "message_update",
            "linkSeq": 1,
            "message": initial,
            "assistantMessageEvent": {"type": "text_delta", "delta": "Hello", "partial": initial},
        }),
    ));
    // Mid-stream join synthesises message_start first, then message_update without linkSeq.
    assert_eq!(next_event(&mut rx)["type"], "message_start");
    let snap_out = next_event(&mut rx);
    assert_eq!(snap_out["type"], "message_update");
    assert!(snap_out.get("linkSeq").is_none());
    assert_eq!(snap_out["message"]["content"][0]["text"], "Hello");

    // Contiguous delta (linkSeq 2) appends ", world!" and reconstructs partial.
    assert!(forward_event(
        &tx,
        &mut binding,
        json!({
            "type": "message_delta",
            "linkSeq": 2,
            "partial": true,
            "patch": {"o": {"content": {"a": {"0": {"o": {"text": {"+": ", world!"}}}}}}},
            "event": {"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "delta": ", world!"}},
        }),
    ));
    let rebuilt = next_event(&mut rx);
    assert_eq!(rebuilt["type"], "message_update");
    assert_eq!(rebuilt["message"]["content"][0]["text"], "Hello, world!");
    assert_eq!(
        rebuilt["assistantMessageEvent"]["partial"]["content"][0]["text"],
        "Hello, world!"
    );

    // A sequence gap (linkSeq 4 instead of 3) drops the frame and sends one resync request.
    for skipped in [4_u64, 5] {
        assert!(forward_event(
            &tx,
            &mut binding,
            json!({
                "type": "message_delta",
                "linkSeq": skipped,
                "patch": {"o": {}},
                "event": {"type": "message_update"},
            }),
        ));
    }
    assert!(
        rx.try_recv().is_err(),
        "corrupted deltas are never published"
    );
    let resync: Value =
        serde_json::from_str(&queue.next().await.expect("resync requested")).unwrap();
    assert_eq!(resync, json!({"type": "resync"}));

    // A fresh snapshot re-establishes the chain and clears resync_asked.
    let recovered = json!({
        "role": "assistant",
        "content": [{"type": "text", "text": "Hello, world! Recovered"}],
    });
    assert!(forward_event(
        &tx,
        &mut binding,
        json!({
            "type": "message_update",
            "linkSeq": 6,
            "message": recovered,
            "assistantMessageEvent": {"type": "text_delta", "delta": " Recovered"},
        }),
    ));
    assert_eq!(
        next_event(&mut rx)["message"]["content"][0]["text"],
        "Hello, world! Recovered"
    );
    unlink(pid, session);
}

#[tokio::test]
async fn audience_changes_send_watch_frames_and_marks_keep_activity_fresh() {
    let session = "/tmp/link-audience.jsonl";
    let pid = FAKE_PID + 51;
    let (mut binding, mut queue) = link(session, pid, 9_125_100, &[]);
    let (tx, mut rx) = broadcast::channel(16);

    audience_changed(session, || 0);
    let off: Value = serde_json::from_str(&queue.next().await.expect("watch false")).unwrap();
    assert_eq!(off, json!({"type": "watch", "watching": false}));
    // Repeated 0-viewer notifications are deduplicated.
    audience_changed(session, || 0);

    assert!(forward_event(
        &tx,
        &mut binding,
        json!({"type": "message_mark", "assistantMessageEvent": {"type": "thinking_delta"}}),
    ));
    assert_eq!(next_event(&mut rx)["type"], "message_start");
    let mark = next_event(&mut rx);
    assert_eq!(mark["type"], "message_update");
    assert_eq!(mark["assistantMessageEvent"]["type"], "thinking_delta");

    audience_changed(session, || 1);
    let on: Value = serde_json::from_str(&queue.next().await.expect("watch true")).unwrap();
    assert_eq!(on, json!({"type": "watch", "watching": true}));

    unlink(pid, session);
}

#[test]
fn first_turn_keeps_the_same_desktop_owner_after_the_file_appears() {
    let root = crate::paths::testenv::scratch("desktop-first-knowledge");
    let alias = root.join("folder");
    std::fs::create_dir_all(&alias).unwrap();
    let name = alias.join("..").join("new.jsonl");
    let hello = binding_path(name.to_string_lossy().into_owned());
    std::fs::write(&name, b"{}\n").unwrap();
    let saved = crate::paths::canonicalize_plain(&name).unwrap();
    assert_eq!(hello, saved.to_string_lossy());
    std::fs::remove_dir_all(root).unwrap();
}
