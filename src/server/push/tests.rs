use super::*;
use p256::ecdsa::SigningKey;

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

fn test_subscription(endpoint: &str) -> Value {
    json!({
        "endpoint": endpoint,
        "keys": {
            "p256dh": b64url_encode(
                SigningKey::from_slice(&[11u8; 32])
                    .unwrap()
                    .verifying_key()
                    .to_encoded_point(false)
                    .as_bytes()
            ),
            "auth": b64url_encode(b"authsecret123456"),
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

/// A subscription added while one session is open is sent from the
/// device bucket for a never-opened session, and a simulated provider 410
/// removes it durably rather than retrying it forever.
#[test]
fn device_scope_encrypts_and_prunes_gone_endpoint() {
    let push = Push::for_test();
    let endpoint = "https://fcm.example/device";
    let subscription = test_subscription(endpoint);
    push.subscribe(&subscription, &PushPrincipal::Owner, None)
        .expect("device subscription persists");

    let payload = push_payload(
        "Never opened",
        "Reply summary",
        "/sessions/never-opened.jsonl",
        KIND_AGENT_END,
        None,
    );
    let payload_bytes = serde_json::to_vec(&payload).unwrap();
    let (_, p256dh, auth) = subscription_keys(&subscription).unwrap();
    let encrypted = encrypt_payload(&p256dh, &auth, &payload_bytes).expect("payload encrypts");
    assert!(encrypted.len() > payload_bytes.len());
    assert_eq!(payload["sessionPath"], "/sessions/never-opened.jsonl");

    assert!(push.prune_if_dead(endpoint, 410));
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

/// A 403 from Apple used to log its status alone, which hid the reason.
#[test]
fn a_refused_push_reports_what_the_provider_said_without_the_endpoint() {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/capability", listener.local_addr().unwrap());
    let body = format!("{{\"reason\":\"BadJwtToken\",\"at\":\"{endpoint}\"}}");
    let provider = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let _ = socket.read(&mut [0; 4096]).unwrap();
        let head = "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length:";
        write!(socket, "{head} {}\r\n\r\n{body}", body.len()).unwrap();
    });
    let request = ureq::get(&endpoint).config().http_status_as_error(false);
    let answer = sent(request.build().call().unwrap(), &endpoint);
    provider.join().unwrap();
    let said = r#"{"reason":"BadJwtToken","at":"<endpoint>"}"#;
    assert_eq!(answer, (403, Some(said.to_owned())));
}
