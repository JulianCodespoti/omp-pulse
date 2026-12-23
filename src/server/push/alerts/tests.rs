use super::*;
use crate::authority::session_state::SourceKind;
use crate::server::push::{AckState, Mode, Subscription};
use serde_json::json;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

const CHAT: &str = "/sessions/chat.jsonl";

fn owner(kind: SourceKind) -> SourceIdentity {
    SourceIdentity {
        kind,
        source_id: 1,
        binding_epoch: 1,
        pid: None,
        process_start: None,
    }
}

fn child() -> SourceIdentity {
    owner(SourceKind::Child)
}

fn asks(id: &str) -> Value {
    json!({"type": "extension_ui_request", "id": id, "method": "confirm", "title": id})
}

fn withdrawn(id: &str) -> Value {
    json!({"type": "extension_ui_request", "method": "cancel", "targetId": id})
}

/// Every alert the phone gets until nothing more is under way.
async fn alerts(phone: &mut Subscription) -> Vec<Value> {
    let mut alerts = Vec::new();
    while let Ok(delivery) = tokio::time::timeout(Duration::from_millis(100), phone.next()).await {
        let delivery = delivery.expect("the stream stays open");
        assert_eq!(delivery.event, "notify");
        alerts.push(delivery.data);
    }
    alerts
}

fn message(stop: &str, text: &str) -> Value {
    json!({"type": "message_end", "commandId": "c1", "message": {"role": "assistant",
        "stopReason": stop, "content": [{"type": "text", "text": text}]}})
}

/// A turn as omp sends it is one alert, quoting its last reply: not one per
/// request, and nothing for a turn that was stopped, failed or cut off with
/// the computer.
#[tokio::test(start_paused = true)]
async fn a_turn_is_one_alert_that_quotes_its_reply() {
    let push = Push::for_test();
    let mut phone = push.inbox().subscribe(Mode::Legacy, None);
    let send = |event: Value| push.observe(CHAT, &child(), &event, Vec::new);
    let end = json!({"type": "agent_end", "isTerminal": true, "commandId": "c1"});

    send(json!({"type": "agent_start"}));
    send(message("toolUse", "Running the tests."));
    send(json!({"type": "agent_end", "isTerminal": false, "yielded": false}));
    send(message("stop", "**Tests** pass."));
    // What the user says next is not the agent's reply.
    send(json!({"type": "message_end", "message": {"role": "user", "content": "Thanks"}}));
    send(end.clone());
    let told = alerts(&mut phone).await;
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0]["kind"], KIND_AGENT_END);
    assert_eq!(told[0]["body"], "Tests pass.");
    assert_eq!(told[0]["sessionPath"], CHAT);
    assert_eq!(told[0]["title"], "chat.jsonl");

    for (stop, end) in [
        ("aborted", end.clone()),
        ("error", end.clone()),
        ("stop", json!({"type": "agent_end", "bridgeLost": true})),
        // It would not stop, and was killed.
        (
            "stop",
            json!({"type": "session_settled", "synthetic": true}),
        ),
    ] {
        send(json!({"type": "agent_start"}));
        send(message(stop, "Half an answer"));
        send(end);
        assert_eq!(alerts(&mut phone).await, [Value::Null; 0], "{stop}");
    }
}

/// The alert for a dialog asks its question and can be answered from the
/// shade; drawing requests are not questions.
#[tokio::test(start_paused = true)]
async fn a_dialog_is_an_alert_that_asks_its_question() {
    let push = Push::for_test();
    let mut phone = push.inbox().subscribe(Mode::Legacy, None);
    let send = |event: Value| push.observe(CHAT, &child(), &event, Vec::new);

    send(json!({"type": "extension_ui_request", "id": "7", "method": "setStatus"}));
    send(
        json!({"type": "extension_ui_request", "id": "00000000000000ff", "method": "confirm",
        "title": format!("Deploy?{}", "!".repeat(200))}),
    );
    let told = alerts(&mut phone).await;
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0]["kind"], KIND_NEEDS_INPUT);
    assert_eq!(told[0]["body"], format!("Deploy?{}", "!".repeat(113)));
    assert_eq!(told[0]["reqId"], 255);
    assert_eq!(told[0]["quickActions"]["requestId"], "00000000000000ff");

    send(json!({"type": "extension_ui_request", "method": "cancel",
        "targetId": "00000000000000ff"}));
    // Already answered from another phone, and listed until omp moves on.
    send(
        json!({"type": "extension_ui_request", "id": "8", "method": "input",
        "pulseDelivery": "handoff"}),
    );
    send(json!({"type": "extension_ui_request", "id": "not a number", "method": "input"}));
    let told = alerts(&mut phone).await;
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0]["body"], "agent needs your input");
    assert_eq!(told[0].get("reqId"), None);
}

/// A daemon on a computer whose keyboard the test holds.
fn at_the_computer() -> (Arc<Push>, impl Fn()) {
    let mut push = Push::for_test();
    let touched = Arc::new(Mutex::new(Instant::now()));
    let seen = Arc::clone(&touched);
    Arc::get_mut(&mut push).unwrap().idle = Box::new(move || Some(seen.lock().unwrap().elapsed()));
    (push, move || *touched.lock().unwrap() = Instant::now())
}

/// The unread notifications the app lists, alerted or not.
fn listed(push: &Push) -> Vec<Value> {
    let listed = push.inbox().snapshot();
    let listed = listed["notifications"].as_array().unwrap().iter();
    let unread = listed.filter(|n| n["read"] == false && n["dismissed"] == false);
    unread.map(|n| n["body"].clone()).collect()
}

const SECOND: Duration = Duration::from_secs(1);

/// The phone kept quiet about a turn in a terminal because someone had touched
/// the computer within the last minute, which its owner had: on the way out.
#[tokio::test(start_paused = true)]
async fn a_turn_in_a_terminal_is_told_unless_its_owner_is_still_there() {
    let (push, touch) = at_the_computer();
    let mut phone = push.inbox().subscribe(Mode::Legacy, None);
    let send = |kind, event: Value| push.observe(CHAT, &owner(kind), &event, Vec::new);
    let turn = |kind, text| {
        send(kind, json!({"type": "agent_start"}));
        send(kind, message("stop", text));
        send(kind, json!({"type": "agent_end", "isTerminal": true}));
    };

    // A chat that Pulse hosts is on the phone and nowhere else.
    turn(SourceKind::Child, "Hosted.");
    assert_eq!(alerts(&mut phone).await[0]["body"], "Hosted.");

    touch();
    turn(SourceKind::Desktop, "Got up.");
    tokio::time::sleep(28 * SECOND).await;
    assert_eq!(alerts(&mut phone).await, [Value::Null; 0]);
    assert_eq!(listed(&push), ["Hosted.", "Got up."]);
    tokio::time::sleep(2 * SECOND).await;
    let told = alerts(&mut phone).await;
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0]["body"], "Got up.");
    assert_eq!(listed(&push), ["Hosted.", "Got up."]);

    touch();
    turn(SourceKind::Desktop, "Still there.");
    tokio::time::sleep(SECOND).await;
    touch();
    tokio::time::sleep(3600 * SECOND).await;
    assert_eq!(alerts(&mut phone).await, [Value::Null; 0]);
    assert_eq!(listed(&push), ["Hosted.", "Got up.", "Still there."]);

    // Read in the app before its time was up.
    touch();
    turn(SourceKind::Desktop, "Seen.");
    tokio::time::sleep(SECOND).await;
    let inbox = push.inbox();
    let unread = inbox.unread(KIND_AGENT_END);
    inbox
        .acknowledge(&inbox.daemon_id(), &unread, AckState::Read)
        .await
        .unwrap();
    tokio::time::sleep(3600 * SECOND).await;
    assert_eq!(alerts(&mut phone).await, [Value::Null; 0]);
    assert!(push.alerts().records.is_empty(), "nothing is kept for good");
}

/// A finished turn is there to check until somebody says it is right, sends the
/// agent on, or was at the computer to see it. Reading the reply is not enough,
/// unless the reply is all there is.
#[tokio::test(start_paused = true)]
async fn a_finished_turn_stays_to_check_until_it_is_checked() {
    let (push, touch) = at_the_computer();
    let inbox = push.inbox();
    let daemon = inbox.daemon_id();
    let folder = std::env::temp_dir().join(format!("omp-pulse-to-check-{}", rand::random::<u64>()));
    std::fs::create_dir_all(&folder).unwrap();
    let chat = |name: &str, tool: &str| {
        let path = folder.join(name);
        let call = json!([{"type": "toolCall", "id": "1", "name": tool, "arguments": {}}]);
        let lines = [
            json!({"type": "message", "message": {"role": "user", "content": "go"}}),
            json!({"type": "message", "message": {"role": "assistant", "content": call}}),
        ];
        std::fs::write(&path, lines.map(|line| format!("{line}\n")).concat()).unwrap();
        path.to_string_lossy().into_owned()
    };
    let (edited, answered) = (chat("edited", "edit"), chat("answered", "read"));
    let turn = |session: &str, kind| {
        for event in [
            json!({"type": "agent_start"}),
            message("stop", "Done."),
            json!({"type": "agent_end", "isTerminal": true}),
        ] {
            push.observe(session, &owner(kind), &event, Vec::new);
        }
    };
    let settle = || tokio::time::sleep(SECOND);
    let left = || {
        let listed = inbox.snapshot();
        let listed = listed["notifications"].as_array().unwrap().iter();
        let open = listed.filter(|n| n["toCheck"] == true);
        open.map(|n| {
            if n["sessionPath"] == edited {
                "edited"
            } else {
                "answered"
            }
        })
        .collect::<Vec<_>>()
    };

    turn(&edited, SourceKind::Child);
    turn(&answered, SourceKind::Child);
    settle().await;
    assert_eq!(left(), ["edited", "answered"]);

    let unread = inbox.unread(KIND_AGENT_END);
    push.read_through(&unread).await;
    let read = inbox.acknowledge(&daemon, &unread, AckState::Read);
    assert_eq!(read.await.unwrap().updated.len(), 2);
    assert_eq!(left(), ["edited"], "an answer that was read is done");

    // Sent on, so it has been seen. The phones hear of that with the turn's end:
    // each change makes every one of them ask.
    let told = inbox.cursor();
    push.observe(&edited, &child(), &json!({"type": "agent_start"}), Vec::new);
    settle().await;
    assert!(left().is_empty() && inbox.cursor() == told);

    touch();
    turn(&edited, SourceKind::Desktop);
    settle().await;
    touch();
    tokio::time::sleep(3600 * SECOND).await;
    assert!(left().is_empty(), "seen at the computer");

    turn(&edited, SourceKind::Child);
    settle().await;
    assert_eq!(left(), ["edited"]);
    let ids = inbox.unread(KIND_AGENT_END);
    let done = inbox.acknowledge(&daemon, &ids, AckState::Checked);
    assert_eq!(
        done.await.unwrap().updated.last().unwrap()["toCheck"],
        false
    );
    assert!(left().is_empty());
    let _ = std::fs::remove_dir_all(folder);
}

/// A display server that hangs must not keep an alert waiting for its answer.
/// Nor may it be asked again meanwhile: each look left a thread and a process
/// behind, until the daemon could neither save nor send anything.
#[tokio::test(start_paused = true)]
async fn a_computer_that_does_not_answer_holds_nothing_back() {
    let mut push = Push::for_test();
    let (answer, never) = std::sync::mpsc::channel::<Duration>();
    let never = Mutex::new(never);
    let looks = Arc::new(AtomicUsize::new(0));
    let looked = Arc::clone(&looks);
    Arc::get_mut(&mut push).unwrap().idle = Box::new(move || {
        looked.fetch_add(1, Ordering::SeqCst);
        never.lock().unwrap().recv().ok()
    });
    let mut phone = push.inbox().subscribe(Mode::Legacy, None);
    let end = json!({"type": "agent_end", "isTerminal": true});
    // The real wait is in real time: a blocking thread stops the test's clock.
    tokio::time::resume();
    for _ in 0..2 {
        push.observe(CHAT, &owner(SourceKind::Desktop), &end, Vec::new);
        let told = tokio::time::timeout(10 * SECOND, phone.next()).await;
        assert_eq!(told.unwrap().unwrap().data["body"], "agent finished");
    }
    assert_eq!(looks.load(Ordering::SeqCst), 1);
    drop(answer);
}

/// Somebody who reads a question in the app has no use for its alert, and that
/// one went on covering the next.
#[tokio::test(start_paused = true)]
async fn a_question_read_in_the_app_covers_no_other() {
    let push = Push::for_test();
    let mut phone = push.inbox().subscribe(Mode::Legacy, None);
    let send = |event: Value| push.observe(CHAT, &child(), &event, Vec::new);
    let mut told = Vec::new();
    for question in ["Which port?", "Deploy?"] {
        send(asks(question));
        told.extend(alerts(&mut phone).await);
        tokio::time::sleep(30 * SECOND).await;
    }
    assert_eq!(told.len(), 2, "{told:?}");
    let read = told[0]["notificationId"].as_str().unwrap().to_owned();
    let inbox = push.inbox();
    let daemon = inbox.snapshot()["daemonId"].as_str().unwrap().to_owned();
    inbox
        .acknowledge(&daemon, &[read], AckState::Read)
        .await
        .unwrap();
    send(withdrawn("Deploy?"));
    tokio::time::sleep(5 * SECOND).await;
    assert_eq!(alerts(&mut phone).await, [Value::Null; 0]);
    send(asks("Tag it?"));
    assert_eq!(alerts(&mut phone).await[0]["body"], "Tag it?");
}

/// An update while an alert was being held back lost it.
#[tokio::test(start_paused = true)]
async fn a_daemon_that_stops_sends_what_it_was_holding_back() {
    let (push, _touch) = at_the_computer();
    let mut phone = push.inbox().subscribe(Mode::Legacy, None);
    let end = json!({"type": "agent_end", "isTerminal": true});
    push.observe(CHAT, &owner(SourceKind::Desktop), &end, Vec::new);
    assert_eq!(alerts(&mut phone).await, [Value::Null; 0]);
    push.close();
    push.closed().await;
    assert_eq!(alerts(&mut phone).await.len(), 1);

    // A push service that does not answer cannot hold up the restart.
    push.send(std::future::pending());
    let closing = Instant::now();
    push.closed().await;
    assert_eq!(closing.elapsed(), CLOSE_TIMEOUT);
}

/// A question in a terminal is first asked there, while someone is using the
/// computer: the phone buzzed in the pocket of the person reading it.
#[tokio::test(start_paused = true)]
async fn someone_at_the_computer_answers_there_undisturbed() {
    let (push, touch) = at_the_computer();
    let mut phone = push.inbox().subscribe(Mode::Legacy, None);
    let send = |kind, event: Value| push.observe(CHAT, &owner(kind), &event, Vec::new);

    send(SourceKind::Desktop, asks("answered there"));
    tokio::time::sleep(29 * SECOND).await;
    send(SourceKind::Desktop, withdrawn("answered there"));
    touch();
    send(SourceKind::Desktop, asks("left alone"));
    tokio::time::sleep(29 * SECOND).await;
    assert_eq!(alerts(&mut phone).await, [Value::Null; 0]);
    tokio::time::sleep(SECOND).await;
    assert_eq!(alerts(&mut phone).await[0]["body"], "left alone");

    // A chat that Pulse hosts is not on that screen.
    send(SourceKind::Child, asks("hosted"));
    assert_eq!(alerts(&mut phone).await[0]["body"], "hosted");
}

/// A daemon that starts finds the last one's questions unread in its inbox. Its
/// agents are gone and their questions with them; a finished turn stays news.
#[tokio::test(start_paused = true)]
async fn the_last_daemons_questions_are_taken_off_the_phone() {
    let push = Push::for_test();
    push.notify(CHAT, "T", "Deploy?", KIND_NEEDS_INPUT).await;
    push.notify(CHAT, "T", "Tests pass.", KIND_AGENT_END).await;
    push.take_over();
    push.observe(CHAT, &child(), &asks("Tag it?"), Vec::new);
    tokio::time::sleep(SECOND).await;
    assert_eq!(listed(&push), ["Tests pass.", "Tag it?"]);
}
