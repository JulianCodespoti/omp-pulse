use super::*;
use crate::authority::session_state::SourceKind;
use crate::server::push::{Mode, Subscription};
use serde_json::json;

const CHAT: &str = "/sessions/chat.jsonl";

fn child() -> SourceIdentity {
    SourceIdentity {
        kind: SourceKind::Child,
        source_id: 1,
        binding_epoch: 1,
        pid: None,
        process_start: None,
    }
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
    let send = |event: Value| push.observe(CHAT, &child(), &event);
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
    let send = |event: Value| push.observe(CHAT, &child(), &event);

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
    send(json!({"type": "extension_ui_request", "id": "not a number", "method": "input"}));
    let told = alerts(&mut phone).await;
    assert_eq!(told[0]["body"], "agent needs your input");
    assert_eq!(told[0].get("reqId"), None);
}
