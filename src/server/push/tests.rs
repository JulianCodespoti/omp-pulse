use super::*;
use axum::body::Bytes;
use axum::http::{HeaderMap, StatusCode};
use p256::ecdsa::SigningKey;

/// A push service on loopback: gives every message the same answer and keeps
/// what it was sent, decrypted the way the subscribed browser would.
struct Provider {
    origin: String,
    received: Arc<Mutex<Vec<Received>>>,
}

struct Received {
    headers: HeaderMap,
    payload: Value,
}

impl Provider {
    async fn answering(status: StatusCode, body: &'static str) -> Self {
        let received = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&received);
        let app = axum::Router::new().fallback(move |headers: HeaderMap, sent: Bytes| {
            let browser = SigningKey::from_slice(&BROWSER_KEY).unwrap();
            let payload = decrypt_body(&browser, BROWSER_SECRET, &sent).unwrap();
            log.lock().unwrap().push(Received {
                headers,
                payload: serde_json::from_slice(&payload).unwrap(),
            });
            async move { (status, body) }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self { origin, received }
    }

    /// A browser subscribed here under `device`, a capability only it and we know.
    fn subscription(&self, device: &str) -> Value {
        test_subscription(&format!("{}/{device}", self.origin))
    }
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
    fn capture() -> (Self, tracing::subscriber::DefaultGuard) {
        let log = Self::default();
        let writer = log.clone();
        let guard = tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::TRACE)
                .with_ansi(false)
                .with_writer(move || writer.clone())
                .finish(),
        );
        (log, guard)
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
    assert_eq!(delivery.data, retained[0]);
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
    assert!(
        !subscription_inbox_capable(&stored(&push)),
        "browser JSON cannot grant the capability"
    );

    push.subscribe(&smuggled, &PushPrincipal::Owner, Some(1))
        .unwrap();
    assert!(subscription_inbox_capable(&stored(&push)));

    push.subscribe(&smuggled, &PushPrincipal::Owner, None)
        .unwrap();
    assert!(
        !subscription_inbox_capable(&stored(&push)),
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
