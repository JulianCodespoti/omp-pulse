use super::*;
use crate::authority::session_state::SourceKind;
use crate::server::push::{Mode, Subscription};
use serde_json::json;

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

/// A question in a terminal is first asked there, while someone is using the
/// computer: the phone buzzed in the pocket of the person reading it.
#[tokio::test(start_paused = true)]
async fn someone_at_the_computer_answers_there_undisturbed() {
    let mut push = Push::for_test();
    Arc::get_mut(&mut push).unwrap().idle = Box::new(|| Some(Duration::from_secs(5)));
    let mut phone = push.inbox().subscribe(Mode::Legacy, None);
    let send = |kind, event: Value| push.observe(CHAT, &owner(kind), &event, Vec::new);

    send(SourceKind::Desktop, asks("answered there"));
    tokio::time::sleep(Duration::from_secs(29)).await;
    send(SourceKind::Desktop, withdrawn("answered there"));
    send(SourceKind::Desktop, asks("left alone"));
    tokio::time::sleep(Duration::from_secs(29)).await;
    assert_eq!(alerts(&mut phone).await, [Value::Null; 0]);
    tokio::time::sleep(Duration::from_secs(1)).await;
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
    push.withdraw_old_questions();
    push.observe(CHAT, &child(), &asks("Tag it?"), Vec::new);
    tokio::time::sleep(Duration::from_secs(1)).await;

    let listed = push.inbox().snapshot();
    let listed = listed["notifications"].as_array().unwrap();
    let open: Vec<_> = listed
        .iter()
        .filter(|notification| notification["dismissed"] == false)
        .map(|notification| notification["body"].as_str().unwrap())
        .collect();
    assert_eq!(open, ["Tests pass.", "Tag it?"]);
}
