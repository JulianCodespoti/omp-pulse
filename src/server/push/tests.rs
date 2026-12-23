use super::*;
use axum::body::Bytes;
use axum::http::{HeaderMap, StatusCode};
use p256::ecdsa::SigningKey;
use tracing::{Dispatch, subscriber::NoSubscriber};

use crate::authority::session_state::{SourceIdentity, SourceKind};

/// A push service on loopback: gives every message the same answer and keeps
/// what it was sent, decrypted the way the subscribed browser would.
struct Provider {
    origin: String,
    received: Arc<Mutex<Vec<Received>>>,
    /// Answers it gives before the usual one, the last first: a status, and how
    /// many seconds it asks for.
    first: Arc<Mutex<Vec<(u16, u64)>>>,
    /// Taken while an answer is on its way.
    line: Arc<tokio::sync::Mutex<()>>,
}

struct Received {
    headers: HeaderMap,
    payload: Value,
}

impl Provider {
    async fn answering(status: StatusCode, body: &'static str) -> Self {
        Self::start(status, body, Duration::ZERO).await
    }

    /// `state_delay` holds up state changes on their way in, as a network does.
    async fn start(status: StatusCode, body: &'static str, state_delay: Duration) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        Self::listen(listener, status, body, state_delay)
    }

    fn listen(
        listener: tokio::net::TcpListener,
        status: StatusCode,
        body: &'static str,
        state_delay: Duration,
    ) -> Self {
        let received = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&received);
        let first = Arc::new(Mutex::new(Vec::new()));
        let answers = Arc::clone(&first);
        let line = Arc::new(tokio::sync::Mutex::new(()));
        let wire = Arc::clone(&line);
        let app = axum::Router::new().fallback(move |headers: HeaderMap, sent: Bytes| {
            let log = Arc::clone(&log);
            let wire = Arc::clone(&wire);
            let answer: Option<(u16, u64)> = answers.lock().unwrap().pop();
            async move {
                let browser = SigningKey::from_slice(&BROWSER_KEY).unwrap();
                let payload = decrypt_body(&browser, BROWSER_SECRET, &sent).unwrap();
                let payload: Value = serde_json::from_slice(&payload).unwrap();
                if payload["type"] == "notification_state" {
                    tokio::time::sleep(state_delay).await;
                }
                log.lock().unwrap().push(Received { headers, payload });
                drop(wire.lock().await);
                let (status, wait) = match answer {
                    Some((status, wait)) => (StatusCode::from_u16(status).unwrap(), wait),
                    None => (status, 0),
                };
                (status, [("retry-after", wait.to_string())], body)
            }
        });
        let origin = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            origin,
            received,
            first,
            line,
        }
    }

    /// A browser subscribed here under `device`, a capability only it and we know.
    fn subscription(&self, device: &str) -> Value {
        test_subscription(&format!("{}/{device}", self.origin))
    }

    /// Wait until `count` messages have come in, and none more than that.
    async fn has_received(&self, count: usize) {
        let received = || self.received.lock().unwrap().len();
        until(|| received() >= count).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(received(), count);
    }

    /// The alerts a phone that was off all night finds in the morning. A push
    /// service holds one message per topic (RFC 8030 §5.4), each until its TTL
    /// is up (§5.2).
    fn waiting_after_a_night(&self) -> Vec<String> {
        let received = self.received.lock().unwrap();
        let mut held: Vec<&Received> = Vec::new();
        for message in received.iter() {
            if let Some(topic) = message.headers.get("topic") {
                held.retain(|earlier| earlier.headers.get("topic") != Some(topic));
            }
            held.push(message);
        }
        held.iter()
            .filter(|message| {
                let ttl = message.headers["ttl"].to_str().unwrap();
                ttl.parse::<u64>().unwrap() > 8 * 3600
            })
            .map(|message| message.payload["body"].as_str().unwrap().to_string())
            .collect()
    }
}

/// Give `done` as long as a busy machine needs.
async fn until(done: impl Fn() -> bool) {
    for _ in 0..3000 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Dismiss the alert that said `body` the way a paired device does.
async fn dismiss(push: &Push, body: &str) {
    let inbox = push.inbox();
    let snapshot = inbox.snapshot();
    let ids: Vec<String> = snapshot["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|notification| notification["body"] == body)
        .map(|notification| notification["notificationId"].as_str().unwrap().to_string())
        .collect();
    let ack = inbox
        .acknowledge(&inbox.daemon_id(), &ids, AckState::Dismissed)
        .await
        .unwrap();
    assert_eq!(ack.updated.len(), 1);
    push.push_state(&ack.updated).await;
}

/// Alerts expired on the push service after a minute, so a phone that was off
/// when a turn finished never heard about it. Now they wait, and it is told
/// the latest of each chat and kind rather than everything it missed.
#[tokio::test]
async fn a_phone_that_was_off_hears_the_latest_of_each_chat_and_kind() {
    let push = Push::for_test();
    let provider = Provider::answering(StatusCode::CREATED, "").await;
    push.subscribe(&provider.subscription("phone"), &PushPrincipal::Owner, None)
        .unwrap();
    let (a, b) = ("/sessions/a.jsonl", "/sessions/b.jsonl");
    push.notify(a, "A", "first reply", KIND_AGENT_END).await;
    push.notify(b, "B", "other chat", KIND_AGENT_END).await;
    push.notify(a, "A", "question", KIND_NEEDS_INPUT).await;
    push.notify(a, "A", "latest reply", KIND_AGENT_END).await;

    assert_eq!(
        provider.waiting_after_a_night(),
        ["other chat", "question", "latest reply"]
    );
    for message in provider.received.lock().unwrap().iter() {
        let topic = message.headers["topic"].to_str().unwrap();
        let url_safe = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
        assert!(topic.len() <= 32 && topic.chars().all(url_safe), "{topic}");
    }
}

/// An alert that waits a day can go stale. Dismissing it elsewhere takes it
/// back from a phone that is still off, and never a later one along with it.
#[tokio::test]
async fn dismissing_an_alert_takes_it_back_from_a_phone_that_is_off() {
    let push = Push::for_test();
    let provider = Provider::answering(StatusCode::CREATED, "").await;
    push.subscribe(
        &provider.subscription("phone"),
        &PushPrincipal::Owner,
        Some(1),
    )
    .unwrap();
    let chat = "/sessions/chat.jsonl";
    push.notify(chat, "T", "first", KIND_AGENT_END).await;
    dismiss(&push, "first").await;
    assert_eq!(provider.waiting_after_a_night(), [""; 0]);

    push.notify(chat, "T", "second", KIND_AGENT_END).await;
    push.notify(chat, "T", "third", KIND_AGENT_END).await;
    dismiss(&push, "second").await;
    assert_eq!(provider.waiting_after_a_night(), ["third"]);
}

/// One failure lost an alert for good: a laptop that wakes up has no network
/// for a moment, and a push service that is busy says when to come back.
#[tokio::test]
async fn an_alert_that_did_not_get_through_is_tried_again() {
    const PATIENTLY: [Duration; 200] = [Duration::from_millis(50); 200];
    const TWICE: [Duration; 2] = [Duration::from_millis(1); 2];
    let mut push = Push::for_test();
    Arc::get_mut(&mut push).unwrap().retries = &PATIENTLY;
    // Where nobody answers yet.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let phone = test_subscription(&format!("http://{address}/phone"));
    push.subscribe(&phone, &PushPrincipal::Owner, Some(1))
        .unwrap();
    let back = async {
        tokio::time::sleep(PATIENTLY[0] / 2).await;
        let listener = tokio::net::TcpListener::bind(address).await.unwrap();
        Provider::listen(listener, StatusCode::CREATED, "", Duration::ZERO)
    };
    let (provider, ()) = tokio::join!(back, push.notify(CHAT, "T", "one", KIND_AGENT_END));
    provider.has_received(1).await;

    Arc::get_mut(&mut push).unwrap().retries = &TWICE;
    let started = std::time::Instant::now();
    *provider.first.lock().unwrap() = vec![(503, 0), (429, 1)];
    push.notify(CHAT, "T", "two", KIND_AGENT_END).await;
    provider.has_received(4).await;
    assert!(
        started.elapsed() >= Duration::from_secs(1),
        "it asked for one"
    );

    // Then it is given up. So is what would fail again, or in hours.
    for (answers, tries) in [
        (vec![(500, 0); 9], 3),
        (vec![(400, 0); 9], 1),
        (vec![(429, 7 * 3600); 9], 1),
    ] {
        provider.received.lock().unwrap().clear();
        *provider.first.lock().unwrap() = answers;
        push.notify(CHAT, "T", "three", KIND_AGENT_END).await;
        provider.has_received(tries).await;
    }
}

/// What a phone is told late has to be true by then.
#[tokio::test]
async fn an_alert_that_was_read_meanwhile_is_not_tried_again() {
    const ONCE: [Duration; 1] = [Duration::from_millis(1)];
    let mut push = Push::for_test();
    Arc::get_mut(&mut push).unwrap().retries = &ONCE;
    let provider = Provider::answering(StatusCode::CREATED, "").await;
    push.subscribe(&provider.subscription("phone"), &PushPrincipal::Owner, None)
        .unwrap();
    *provider.first.lock().unwrap() = vec![(503, 0)];
    let line = provider.line.lock().await;
    let read = async {
        provider.has_received(1).await;
        dismiss(&push, "read").await;
        drop(line);
    };
    tokio::join!(push.notify(CHAT, "T", "read", KIND_AGENT_END), read);
    provider.has_received(1).await;

    // Nor does it come after the next one of its chat.
    *provider.first.lock().unwrap() = vec![(503, 0)];
    let line = provider.line.lock().await;
    let next = async {
        provider.has_received(2).await;
        push.notify(CHAT, "T", "newer", KIND_AGENT_END).await;
    };
    let recorded = async {
        until(|| push.inbox().unread(KIND_AGENT_END).len() == 2).await;
        drop(line);
    };
    let older = push.notify(CHAT, "T", "older", KIND_AGENT_END);
    tokio::join!(older, next, recorded);
    provider.has_received(3).await;
    assert_eq!(provider.waiting_after_a_night(), ["newer"]);
}

/// The withdrawal and the next alert of a chat share a topic, so the one that
/// reaches the push service last is the one it keeps.
#[tokio::test]
async fn a_withdrawal_held_up_on_its_way_cannot_replace_the_next_alert() {
    let push = Push::for_test();
    let slow = Duration::from_millis(200);
    let provider = Provider::start(StatusCode::CREATED, "", slow).await;
    push.subscribe(
        &provider.subscription("phone"),
        &PushPrincipal::Owner,
        Some(1),
    )
    .unwrap();
    let chat = "/sessions/chat.jsonl";
    push.notify(chat, "T", "answered", KIND_NEEDS_INPUT).await;
    let next = async {
        tokio::time::sleep(slow / 4).await;
        push.notify(chat, "T", "asked next", KIND_NEEDS_INPUT).await;
    };
    tokio::join!(dismiss(&push, "answered"), next);
    assert_eq!(provider.waiting_after_a_night(), ["asked next"]);
}

/// A question answered at the computer stayed on the phone. The browser on it
/// may sleep for a while yet, and is told once: by its answer, or before that by
/// someone who has read it elsewhere. That used to be worth a minute only.
#[tokio::test]
async fn an_answered_question_is_taken_back_from_a_browser() {
    let push = Push::for_test();
    let provider = Provider::answering(StatusCode::CREATED, "").await;
    push.subscribe(
        &provider.subscription("phone"),
        &PushPrincipal::Owner,
        Some(1),
    )
    .unwrap();
    let send = |event: Value| push.observe(CHAT, &agent(), &event, Vec::new);

    for read_first in [false, true] {
        provider.received.lock().unwrap().clear();
        send(asks("Which port?"));
        provider.has_received(1).await;
        if read_first {
            let ids = push.inbox().unread(KIND_NEEDS_INPUT);
            let daemon = push.inbox().daemon_id();
            let ack = push.inbox().acknowledge(&daemon, &ids, AckState::Read);
            push.push_state(&ack.await.unwrap().updated).await;
            provider.has_received(2).await;
        }
        send(answered("Which port?"));
        provider.has_received(2).await;
        send(json!({"type": "session_binding_retired"}));
        push.owner_gone(CHAT, &agent());

        let received = provider.received.lock().unwrap();
        let (alert, taken_back) = (&received[0], &received[1]);
        assert_eq!(taken_back.payload["type"], "notification_state");
        assert_eq!(taken_back.payload["dismissed"], !read_first);
        assert_eq!(
            taken_back.payload["notificationId"],
            alert.payload["notificationId"]
        );
        assert_eq!(alert.headers["urgency"], "high");
        assert_eq!(taken_back.headers["urgency"], "very-low");
        assert_eq!(taken_back.headers["ttl"], "3600");
        assert_eq!(taken_back.headers["topic"], alert.headers["topic"]);
    }
}

/// The daemon ends, and another one starts `later` with what it has saved.
fn next_daemon(push: &Push, later: Duration) -> Arc<Push> {
    let inbox = |push: &Push| push.store_path.with_file_name(INBOX_FILE);
    let mut saved: Value = serde_json::from_str(&fs::read_to_string(inbox(push)).unwrap()).unwrap();
    for record in saved["notifications"].as_array_mut().unwrap() {
        record["at"] = json!(record["at"].as_u64().unwrap() - later.as_millis() as u64);
    }
    let mut next = Push::for_test();
    fs::write(inbox(&next), saved.to_string()).unwrap();
    let reopened = Inbox::open(inbox(&next));
    Arc::get_mut(&mut next).unwrap().inbox = reopened;
    next
}

/// The tries that were still to come ended with the daemon, and the next one
/// took the alert for told. A browser never heard of a turn that finished just
/// before a restart, while the network was out.
#[tokio::test]
async fn an_alert_that_had_not_been_sent_is_sent_by_the_next_daemon() {
    const LATER: [Duration; 1] = [LONGEST_RETRY];
    let minutes = |n: u64| Duration::from_secs(60 * n);
    let provider = Provider::answering(StatusCode::CREATED, "").await;
    let phone = provider.subscription("phone");
    let mut sent = 0;
    for (is_out, read, off_for, comes) in [
        (true, false, minutes(1), true),
        // By then it is no news, or no longer true.
        (true, false, minutes(11), false),
        (true, true, minutes(1), false),
        (false, false, minutes(1), false),
    ] {
        let mut push = Push::for_test();
        Arc::get_mut(&mut push).unwrap().retries = &LATER;
        push.subscribe(&phone, &PushPrincipal::Owner, Some(1))
            .unwrap();
        if is_out {
            *provider.first.lock().unwrap() = vec![(503, 0)];
        }
        let told = Arc::clone(&push);
        let telling = tokio::spawn(async move {
            told.notify(CHAT, "T", "Tests pass.", KIND_AGENT_END).await;
        });
        sent += 1;
        provider.has_received(sent).await;
        if is_out {
            assert!(!telling.is_finished(), "it is to be tried again");
        } else {
            telling.await.unwrap();
        }
        if read {
            let ids = push.inbox().unread(KIND_AGENT_END);
            let daemon = push.inbox().daemon_id();
            let ack = push.inbox().acknowledge(&daemon, &ids, AckState::Read);
            ack.await.unwrap();
        }

        let next = next_daemon(&push, off_for);
        next.subscribe(&phone, &PushPrincipal::Owner, Some(1))
            .unwrap();
        next.take_over();
        next.closed().await;
        sent += usize::from(comes);
        provider.has_received(sent).await;
        if comes {
            let received = provider.received.lock().unwrap();
            let [.., first, again] = &received[..] else {
                panic!("sent once");
            };
            // The worker of a browser that did get it stays silent.
            assert_eq!(first.payload, again.payload);
        }
        let next = next_daemon(&next, Duration::ZERO);
        next.subscribe(&phone, &PushPrincipal::Owner, Some(1))
            .unwrap();
        next.take_over();
        next.closed().await;
        assert_eq!(provider.received.lock().unwrap().len(), sent, "once");
    }
}

/// A push service that was out held up every other browser: each question that
/// was settled waited until the one before it had been given up on, a quarter
/// of an hour later.
#[tokio::test]
async fn a_push_service_that_is_out_holds_up_no_other_browser() {
    const LATER: [Duration; 1] = [LONGEST_RETRY];
    let mut push = Push::for_test();
    Arc::get_mut(&mut push).unwrap().retries = &LATER;
    let out = Provider::answering(StatusCode::SERVICE_UNAVAILABLE, "").await;
    let well = Provider::answering(StatusCode::CREATED, "").await;
    for provider in [&out, &well] {
        let phone = provider.subscription("phone");
        push.subscribe(&phone, &PushPrincipal::Owner, Some(1))
            .unwrap();
    }
    let both_chats = |event: Value| {
        for chat in ["/sessions/a.jsonl", "/sessions/b.jsonl"] {
            push.observe(chat, &agent(), &event, Vec::new);
        }
    };
    both_chats(asks("Which port?"));
    well.has_received(2).await;
    // The next daemon after a restart, which has none of these agents.
    push.resume(json!({ "policy": policy::Policy::default(), "records": [] }));
    push.take_over();
    well.has_received(4).await;

    both_chats(answered("Which port?"));
    both_chats(asks("Which host?"));
    well.has_received(6).await;
    let ids = push.inbox().unread(KIND_NEEDS_INPUT);
    let daemon = push.inbox().daemon_id();
    let ack = push.inbox().acknowledge(&daemon, &ids, AckState::Read);
    let read = ack.await.unwrap().updated;
    let telling = Arc::clone(&push);
    tokio::spawn(async move { telling.push_state(&read).await });
    well.has_received(8).await;
}

/// WebKit ends an iPhone's subscription at the third push that shows nothing.
/// Reading three replies with the app open was enough, and it was never told
/// anything again. It still gets every alert. That a question is settled it
/// hears once its worker shows a note for that: an iPhone that was off while one
/// was asked and answered used to ring for it when it came back.
#[tokio::test]
async fn an_iphone_is_sent_nothing_that_would_show_nothing() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    // Stands where the network would be, and sees who is called.
    let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", proxy.local_addr().unwrap());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&calls);
    tokio::spawn(async move {
        loop {
            let (caller, _) = proxy.accept().await.unwrap();
            let mut caller = BufReader::new(caller);
            let mut line = String::new();
            caller.read_line(&mut line).await.unwrap();
            log.lock().unwrap().push(line);
            let _ = caller.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n").await;
        }
    });
    let made = || calls.lock().unwrap().len();
    let mut push = Push::for_test();
    Arc::get_mut(&mut push).unwrap().agent = ureq::Agent::config_builder()
        .proxy(Some(ureq::Proxy::new(&address).unwrap()))
        .build()
        .new_agent();
    let iphone = test_subscription("https://web.push.apple.com/QOexample");
    let mut sent = 0;
    for (version, question) in [(1, "Which port?"), (2, "Which host?")] {
        push.subscribe(&iphone, &PushPrincipal::Owner, Some(version))
            .unwrap();
        for _ in 0..4 {
            push.notify(CHAT, "omp", "reply", KIND_AGENT_END).await;
            sent += 1;
            assert_eq!(made(), sent, "an alert always goes out");
            dismiss(&push, "reply").await;
            assert_eq!(made(), sent, "what was read is not worth it");
        }
        let send = |event: Value| push.observe(CHAT, &agent(), &event, Vec::new);
        send(asks(question));
        sent += 1;
        until(|| made() == sent).await;
        assert_eq!(push.inbox().unread(KIND_NEEDS_INPUT).len(), 1);
        send(answered(question));
        sent += usize::from(version == 2);
        until(|| push.inbox().unread(KIND_NEEDS_INPUT).is_empty() && made() == sent).await;
        push.closed().await;
        assert_eq!(made(), sent, "a settled question, version {version}");
    }
    let calls = calls.lock().unwrap();
    assert!(
        calls.iter().all(|call| call.contains("web.push.apple.com")),
        "{calls:?}"
    );
}

const CHAT: &str = "/sessions/chat.jsonl";

fn agent() -> SourceIdentity {
    SourceIdentity {
        kind: SourceKind::Child,
        source_id: 1,
        binding_epoch: 1,
        pid: None,
        process_start: None,
    }
}

fn asks(id: &str) -> Value {
    json!({"type": "extension_ui_request", "id": id, "method": "input", "title": id})
}

fn answered(id: &str) -> Value {
    json!({"type": "extension_ui_response_ack", "id": id, "phase": "handoff"})
}

/// Everything this thread logs while [`Log::capture`]'s guard lives.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl Write for Log {
    fn write(&mut self, line: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().write(line)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Log {
    fn capture() -> (Self, impl Sized) {
        // While there is one subscriber, tracing asks only the thread that gets
        // to a log line first whether anyone wants it. That was another test
        // at times, and this log stayed empty.
        let second = Dispatch::new(NoSubscriber::new());
        let log = Self::default();
        let writer = log.clone();
        let guard = tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::TRACE)
                .with_ansi(false)
                .with_writer(move || writer.clone())
                .finish(),
        );
        (log, (guard, second))
    }

    fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }
}

/// Apple turned away every iPhone alert and all the log kept was "403": the
/// reason was in a body nobody read. The endpoint and our signed token are
/// capabilities, so they stay out of it.
#[tokio::test]
async fn a_refused_push_is_logged_with_its_reason_and_without_secrets() {
    let push = Push::for_test();
    let apple = Provider::answering(StatusCode::FORBIDDEN, r#"{"reason":"BadJwtToken"}"#).await;
    let subscription = apple.subscription("secret-device-token");
    push.subscribe(&subscription, &PushPrincipal::Owner, None)
        .unwrap();

    let (log, guard) = Log::capture();
    push.notify("/sessions/refused.jsonl", "T", "B", KIND_AGENT_END)
        .await;
    drop(guard);

    let log = log.text();
    assert!(log.contains("status=403"), "{log}");
    assert!(log.contains("BadJwtToken"), "{log}");
    let received = apple.received.lock().unwrap();
    let token = received[0].headers["authorization"].to_str().unwrap();
    for secret in ["secret-device-token", token] {
        assert!(!log.contains(secret), "{log}");
    }
    assert!(
        push.has_device_subscription(),
        "a refused message is no reason to forget the device"
    );
}

/// One notification, one inbox record: the same notification is what Web Push
/// encrypts and what the SSE stream delivers, and it is retained even with no
/// Web Push subscription and no stream open.
#[tokio::test]
async fn notify_records_one_notification_that_every_transport_shares() {
    let push = Push::for_test();
    let mut live = push.inbox().subscribe(Mode::Legacy, None);
    let session = format!("/tmp/inbox-{}.jsonl", rand::random::<u32>());
    push.notify(&session, "T", "B", KIND_AGENT_END).await;

    let snapshot = push.inbox().snapshot();
    let retained = snapshot["notifications"].as_array().unwrap();
    assert_eq!(
        retained.len(),
        1,
        "recorded without any Web Push subscriber"
    );
    assert_eq!(retained[0]["kind"], KIND_AGENT_END);
    assert_eq!(retained[0]["sessionPath"], session);
    assert_eq!(retained[0]["daemonId"], snapshot["daemonId"]);
    assert_eq!(retained[0]["read"], false);
    assert_eq!(retained[0]["dismissed"], false);

    let delivery = tokio::time::timeout(Duration::from_millis(500), live.next())
        .await
        .expect("the stream delivers it")
        .expect("stream open");
    assert_eq!(delivery.event, "notify");
    // A list says when, too; an alert is always now.
    let mut listed = retained[0].clone();
    assert!(listed.as_object_mut().unwrap().remove("at").is_some());
    assert_eq!(delivery.data, listed);
    let nothing_else = tokio::time::timeout(Duration::from_millis(100), live.next()).await;
    assert!(
        nothing_else.is_err(),
        "exactly one delivery per notification"
    );
}

/// The inbox capability is metadata, not authority: it is stored server-side,
/// replaced by each subscribe, and a browser cannot smuggle one in through the
/// subscription object itself.
#[test]
fn inbox_capability_is_declared_by_the_request_and_never_by_the_subscription() {
    let push = Push::for_test();
    let mut smuggled = test_subscription("https://fcm.example/capable");
    smuggled[SUBSCRIPTION_INBOX_VERSION] = json!(1);
    push.subscribe(&smuggled, &PushPrincipal::Owner, None)
        .unwrap();
    let stored =
        |push: &Push| push.store.lock().unwrap_or_else(|p| p.into_inner())[DEVICE_SCOPE][0].clone();
    let told = |push: &Push| takes(&stored(push), Purpose::State);
    assert!(!told(&push), "browser JSON cannot grant the capability");

    push.subscribe(&smuggled, &PushPrincipal::Owner, Some(1))
        .unwrap();
    assert!(told(&push));

    push.subscribe(&smuggled, &PushPrincipal::Owner, None)
        .unwrap();
    assert!(
        !told(&push),
        "a client that stops declaring support stops receiving silent state"
    );
}

const BROWSER_KEY: [u8; 32] = [11; 32];
const BROWSER_SECRET: &[u8; 16] = b"authsecret123456";

fn test_subscription(endpoint: &str) -> Value {
    json!({
        "endpoint": endpoint,
        "keys": {
            "p256dh": b64url_encode(
                SigningKey::from_slice(&BROWSER_KEY)
                    .unwrap()
                    .verifying_key()
                    .to_encoded_point(false)
                    .as_bytes()
            ),
            "auth": b64url_encode(BROWSER_SECRET),
        }
    })
}

/// Legacy session buckets contain no authenticated binding and are
/// discarded rather than copied into the current store.
#[test]
fn legacy_store_discards_unbound_endpoints() {
    let first = test_subscription("https://fcm.example/one");
    let second = test_subscription("https://fcm.example/two");
    let duplicate = test_subscription("https://fcm.example/one");
    let legacy = json!({
        "/sessions/one.jsonl": [first],
        "/sessions/two.jsonl": [second, duplicate],
    });
    let (store, migrated) = parse_store(&legacy.to_string()).expect("legacy store parses");
    assert!(migrated);
    assert!(
        store
            .get(DEVICE_SCOPE)
            .is_none_or(|devices| devices.is_empty()),
        "unbound legacy endpoints must not survive migration"
    );

    let current = serialise_store(&store);
    assert_eq!(current["version"], PUSH_STORE_VERSION);
    assert!(current["devices"].as_array().unwrap().is_empty());
    assert!(current.get("/sessions/one.jsonl").is_none());
}

/// A subscription added while one session is open is sent alerts for a
/// never-opened session too, and a provider's 410 removes it durably rather
/// than retrying it forever.
#[tokio::test]
async fn a_device_hears_about_every_chat_until_its_endpoint_is_gone() {
    let push = Push::for_test();
    let provider = Provider::answering(StatusCode::GONE, "").await;
    push.subscribe(
        &provider.subscription("device"),
        &PushPrincipal::Owner,
        None,
    )
    .expect("device subscription persists");

    let session = "/sessions/never-opened.jsonl";
    push.notify(session, "Never opened", "Reply summary", KIND_AGENT_END)
        .await;
    {
        let received = provider.received.lock().unwrap();
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].payload["sessionPath"], session);
        assert_eq!(received[0].payload["body"], "Reply summary");
    }

    assert!(!push.has_device_subscription());
    let persisted: Value =
        serde_json::from_str(&fs::read_to_string(&push.store_path).unwrap()).unwrap();
    assert_eq!(persisted["version"], PUSH_STORE_VERSION);
    assert!(persisted["devices"].as_array().unwrap().is_empty());
}

/// Browser metadata cannot choose its owner. Active endpoint conflicts are
/// rejected, while a revoked previous device permits deliberate
/// same-browser re-enrollment; revoked devices become ineligible without
/// any provider call.
#[test]
fn subscription_identity_is_authenticated_and_revocation_gates_delivery() {
    let registry_dir =
        std::env::temp_dir().join(format!("omp-pulse-push-registry-{}", rand::random::<u64>()));
    let registry = Arc::new(DeviceRegistry::open(&registry_dir).unwrap());
    let code_a = registry
        .issue_pairing_code(crate::server::device_auth::DeviceRole::Control, Some("A"))
        .unwrap();
    let device_a = registry.redeem_pairing_code(&code_a.code, None).unwrap();
    let code_b = registry
        .issue_pairing_code(crate::server::device_auth::DeviceRole::Control, Some("B"))
        .unwrap();
    let device_b = registry.redeem_pairing_code(&code_b.code, None).unwrap();

    let mut push = Push::for_test();
    Arc::get_mut(&mut push)
        .expect("test Push has one owner")
        .devices = Arc::clone(&registry);
    let endpoint = "https://fcm.example/re-enroll";
    let mut subscription = test_subscription(endpoint);
    subscription[SUBSCRIPTION_DEVICE_ID] = json!(device_b.device.id.clone());
    subscription[SUBSCRIPTION_OWNER_HASH] = json!("attacker-controlled");
    let principal_a = PushPrincipal::Device(device_a.device.id.clone());
    let principal_b = PushPrincipal::Device(device_b.device.id.clone());

    push.subscribe(&subscription, &principal_a, None).unwrap();
    let saved = {
        let guard = push.store.lock().unwrap_or_else(|p| p.into_inner());
        guard[DEVICE_SCOPE][0].clone()
    };
    assert_eq!(saved["deviceId"], device_a.device.id);
    assert!(saved.get(SUBSCRIPTION_OWNER_HASH).is_none());

    assert_eq!(
        push.subscribe(&subscription, &principal_b, None)
            .unwrap_err(),
        SUBSCRIPTION_OWNERSHIP_CONFLICT
    );
    assert!(push.has_subscription(&principal_a));
    assert!(registry.revoke(&device_a.device.id).unwrap());
    assert!(!push.has_subscription(&principal_a));
    push.subscribe(&subscription, &principal_b, None)
        .expect("revoked endpoint may be re-enrolled");
    assert!(push.has_subscription(&principal_b));

    let _ = std::fs::remove_dir_all(registry_dir);
}
