//! Desktop-sourced dialogs against omp 19.x's collab host contract. No omp
//! process: a fixture host speaks the encrypted frames over a loopback socket,
//! and the bridge a mirror follows is published through the same registries the
//! daemon's reader and router fill.

use super::*;
use crate::omp::bridge::{clear_test_bridge, drop_test_bridge, publish_test_bridge};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use futures_util::{FutureExt, SinkExt, StreamExt};
use native_dialogs::covered_by_attachment;
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::protocol::Message;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};

type HostSocket = WebSocketStream<TcpStream>;

const ROOM_KEY: [u8; 32] = [7; 32];
/// Start time of the desktop process the fixture bridges belong to.
const START: u64 = 77;

fn desktop_bridge(pid: i32, process_start: u64, source_id: u64) -> SourceIdentity {
    SourceIdentity {
        kind: SourceKind::Bridge,
        source_id,
        binding_epoch: source_id,
        pid: Some(pid),
        process_start: Some(process_start),
        peer_id: None,
        room_id: None,
        can_write: Some(true),
    }
}

/// What the router does with a bridge reader's first events: the session
/// authority learns that reader.
fn project_bridge(
    registry: &SessionStateRegistry,
    session: &str,
    bridge: &SourceIdentity,
    sequence: u64,
) {
    registry.project(
        session,
        Seed {
            owner: bridge.wire_owner(),
            turn: Turn::Idle,
            confidence: Confidence::Confirmed,
            connection: Connection::Connected,
            activity: None,
            capabilities: SessionStateRegistry::capabilities_for(bridge),
            source: Some(bridge.clone()),
            sequence,
        },
    );
}

fn fixture_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "omp-pulse-desktop-dialogs-{label}-{}-{:x}",
        std::process::id(),
        rand::random::<u64>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn fixture_config(dir: &std::path::Path) -> SharedConfig {
    let mut cfg = test_config();
    cfg.state_dir = dir.to_path_buf();
    cfg.home = dir.to_path_buf();
    cfg.sessions_root = dir.to_path_buf();
    cfg.vapid_path = dir.join("vapid.json");
    cfg.push_store_path = dir.join("push.json");
    // No test here reads its hub clients under the default cap of four.
    cfg.ws_queue_cap = 64;
    Arc::new(cfg)
}

fn fixture_manager(cfg: &SharedConfig) -> Arc<CollabManager> {
    Arc::new(CollabManager {
        hub: WsHub::new(cfg.clone()),
        delta: DeltaEncoder::new(),
        push: test_push(cfg),
        sessions: Arc::new(Mutex::new(HashMap::new())),
        next_gen: AtomicU64::new(1),
        links: LinkRegistry::load(cfg),
        transcript_reads: Arc::new(transcript::Reads::default()),
    })
}

/// A full-control link to a fixture host on `port`, naming room `room`.
fn host_link_in(port: u16, room: u8) -> String {
    let mut secret = ROOM_KEY.to_vec();
    secret.extend_from_slice(&[9; 16]);
    format!(
        "ws://127.0.0.1:{port}/r/{}.{}",
        URL_SAFE_NO_PAD.encode([room; 16]),
        URL_SAFE_NO_PAD.encode(secret)
    )
}

fn host_link(port: u16) -> String {
    host_link_in(port, 5)
}

async fn host_send(socket: &mut HostSocket, frame: Value) {
    let codec = Codec::new(&ROOM_KEY).unwrap();
    socket
        .send(Message::binary(pack_envelope(
            HOST_PEER_ID,
            codec.seal(&frame).unwrap(),
        )))
        .await
        .unwrap();
}

async fn host_read(socket: &mut HostSocket) -> Value {
    let codec = Codec::new(&ROOM_KEY).unwrap();
    loop {
        match socket.next().await.expect("guest stays connected").unwrap() {
            Message::Binary(bytes) => {
                let (_, sealed) = unpack_envelope(&bytes).unwrap();
                return codec.open(sealed).unwrap();
            }
            _ => continue,
        }
    }
}

/// Read the guest's `hello` and answer it with an empty-snapshot welcome.
async fn host_welcome(socket: &mut HostSocket) {
    let hello = host_read(socket).await;
    assert_eq!(hello["t"], "hello");
    assert_eq!(hello["proto"], 3);
    assert!(
        hello["writeToken"].is_string(),
        "a full link says hello as a writer"
    );
    host_send(
        socket,
        json!({"t":"welcome","header":{"id":"desktop"},"agents":[],"entryCount":0}),
    )
    .await;
}

async fn host_close(socket: &mut HostSocket, code: u16) {
    socket
        .send(Message::Close(Some(CloseFrame {
            code: CloseCode::from(code),
            reason: "fixture".into(),
        })))
        .await
        .unwrap();
}

/// A fixture omp collab host. Like omp's, it keeps an ask until its writer
/// answers it or it ends, and replays what is still pending to every writer
/// that says `hello`; it forwards every frame the guest writes to `received`.
struct FixtureHost {
    link: String,
    commands: mpsc::UnboundedSender<Value>,
    received: mpsc::UnboundedReceiver<Value>,
    /// One signal per guest connection that ended.
    closed: mpsc::UnboundedReceiver<()>,
    /// Guest connections accepted so far.
    connections: Arc<AtomicUsize>,
}

impl FixtureHost {
    async fn start(room: u8) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let link = host_link_in(listener.local_addr().unwrap().port(), room);
        let (commands, mut command_rx) = mpsc::unbounded_channel::<Value>();
        let (received_tx, received) = mpsc::unbounded_channel::<Value>();
        let (closed_tx, closed) = mpsc::unbounded_channel::<()>();
        let connections = Arc::new(AtomicUsize::new(0));
        let accepted = Arc::clone(&connections);
        tokio::spawn(async move {
            let codec = Codec::new(&ROOM_KEY).unwrap();
            let mut pending: Vec<Value> = Vec::new();
            loop {
                let Ok((tcp, _)) = listener.accept().await else {
                    return;
                };
                let Ok(mut socket) = tokio_tungstenite::accept_async(tcp).await else {
                    continue;
                };
                accepted.fetch_add(1, Ordering::SeqCst);
                host_welcome(&mut socket).await;
                for ask in pending.clone() {
                    host_send(&mut socket, ask).await;
                }
                loop {
                    tokio::select! {
                        Some(frame) = command_rx.recv() => {
                            match frame["t"].as_str() {
                                Some("ui-request") => pending.push(frame.clone()),
                                Some("ui-request-end") => pending
                                    .retain(|ask| ask["request"]["reqId"] != frame["reqId"]),
                                _ => {}
                            }
                            host_send(&mut socket, frame).await;
                        }
                        message = socket.next() => match message {
                            Some(Ok(Message::Binary(bytes))) => {
                                let Some((_, sealed)) = unpack_envelope(&bytes) else {
                                    continue;
                                };
                                let Ok(frame) = codec.open(sealed) else {
                                    continue;
                                };
                                if frame["t"] == "ui-response" {
                                    pending.retain(|ask| ask["request"]["reqId"] != frame["reqId"]);
                                }
                                let _ = received_tx.send(frame);
                            }
                            Some(Ok(_)) => {}
                            _ => break,
                        },
                    }
                }
                let _ = closed_tx.send(());
            }
        });
        Self {
            link,
            commands,
            received,
            closed,
            connections,
        }
    }

    fn send(&self, frame: Value) {
        self.commands.send(frame).expect("the fixture host runs");
    }

    fn ask(&self, req_id: u64, title: &str) {
        self.send(json!({"t":"ui-request","request":{
            "reqId": req_id, "kind": "select", "title": title, "options": ["yes", "no"]
        }}));
    }

    async fn next_frame(&mut self) -> Value {
        tokio::time::timeout(Duration::from_secs(8), self.received.recv())
            .await
            .expect("the host receives a frame in time")
            .expect("the fixture host stays up")
    }

    /// Nothing reaches the host for `millis`.
    async fn silent_for(&mut self, millis: u64) -> bool {
        tokio::time::timeout(Duration::from_millis(millis), self.received.recv())
            .await
            .is_err()
    }

    async fn connection_closed(&mut self) {
        tokio::time::timeout(Duration::from_secs(8), self.closed.recv())
            .await
            .expect("the guest ends the connection")
            .expect("the fixture host stays up");
    }
}

fn answer(frame: &Value) -> (&str, u64, Option<&str>) {
    (
        frame["t"].as_str().unwrap_or(""),
        frame["reqId"].as_u64().unwrap_or(0),
        frame["value"].as_str(),
    )
}

async fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(8), async {
        while !done() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
}

async fn question_token(session: &str, req_id: u64) -> String {
    wait_until(&format!("question {req_id} to reach the phone"), || {
        collab_question_token(session, req_id).is_some()
    })
    .await;
    collab_question_token(session, req_id).unwrap()
}

/// A bridged session: its desktop omp `(pid, START)` has a verified bridge in
/// both the bridge's own registry and the session authority. Everything it
/// registers process-wide is removed when it drops.
struct Desktop {
    dir: PathBuf,
    session: String,
    registry: Arc<SessionStateRegistry>,
    pid: i32,
    pids: Vec<i32>,
    bridge: SourceIdentity,
    sequence: u64,
}

impl Desktop {
    fn new(label: &str, pid: i32) -> Self {
        let dir = fixture_dir(label);
        std::fs::create_dir_all(dir.join("proj")).unwrap();
        let file = dir.join("proj").join("session.jsonl");
        std::fs::write(
            &file,
            "{\"type\":\"session\",\"id\":\"desktop\",\"cwd\":\"/tmp\"}\n",
        )
        .unwrap();
        let session = std::fs::canonicalize(&file)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let registry = Arc::new(SessionStateRegistry::default());
        install_test_authority(&session, registry.clone());
        forget_collab_ui_session(&session);
        forget_pending_answers(&session);
        let bridge = desktop_bridge(pid, START, 100);
        publish_test_bridge(&session, bridge.clone());
        project_bridge(&registry, &session, &bridge, 1);
        Self {
            dir,
            session,
            registry,
            pid,
            pids: vec![pid],
            bridge,
            sequence: 1,
        }
    }

    /// The desktop's bridge reconnects: a new reader generation of the same
    /// process, known to the bridge registry and then to the authority.
    fn reconnect_reader(&mut self) -> SourceIdentity {
        let next = SourceIdentity {
            source_id: self.bridge.source_id + 1,
            binding_epoch: self.bridge.binding_epoch + 1,
            ..self.bridge.clone()
        };
        self.sequence += 1;
        publish_test_bridge(&self.session, next.clone());
        project_bridge(&self.registry, &self.session, &next, self.sequence);
        self.bridge = next.clone();
        next
    }

    /// The bridge's reader closed; `grace` leaves it inside the bridge's
    /// reconnect window.
    fn lose_bridge(&self, grace: bool) {
        drop_test_bridge(self.pid, grace);
        self.registry.retire_source(&self.session, &self.bridge);
    }

    /// Another desktop process (or a reused pid with a new start time) now owns
    /// the session.
    fn hand_over_to(&mut self, pid: i32, process_start: u64) -> SourceIdentity {
        self.lose_bridge(false);
        let next = desktop_bridge(pid, process_start, self.bridge.source_id + 1);
        self.sequence += 1;
        publish_test_bridge(&self.session, next.clone());
        project_bridge(&self.registry, &self.session, &next, self.sequence);
        if !self.pids.contains(&pid) {
            self.pids.push(pid);
        }
        self.pid = pid;
        self.bridge = next.clone();
        next
    }
}

impl Drop for Desktop {
    fn drop(&mut self) {
        for pid in &self.pids {
            clear_test_bridge(*pid);
        }
        TEST_AUTHORITIES
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.session);
        forget_collab_ui_session(&self.session);
        forget_pending_answers(&self.session);
        remove_link_state(&self.session);
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

#[tokio::test]
async fn bridge_mirror_forwards_the_hosts_dialogs_but_not_its_turn_events() {
    let mut desktop = Desktop::new("mirror", -81_020);
    let session = desktop.session.clone();
    let cfg = fixture_config(&desktop.dir);
    let push = test_push(&cfg);
    let hub = WsHub::new(cfg);
    let delta = DeltaEncoder::new();
    // A collab guest that joined while the verified bridge already owns the session.
    let mut source = CollabEventSource::begin_pinned(
        &session,
        "room",
        1,
        true,
        Some(desktop.registry.clone()),
        None,
    );
    assert!(!source.is_current());
    assert_eq!(source.mirror.as_ref(), Some(&desktop.bridge));
    assert_eq!(
        source.anchor,
        Some(MirrorAnchor {
            pid: -81_020,
            process_start: START
        })
    );
    let (_id, mut rx) = hub.attach(session.clone(), ClientCaps::default());
    let mut synced = false;
    let mut forward = |peer: u32, frame: Value| {
        forward_collab_frame(
            &mut source,
            peer,
            &delta,
            &hub,
            &push,
            &session,
            &frame,
            &mut synced,
        )
    };

    forward(
        HOST_PEER_ID,
        json!({"t":"event","event":{"type":"agent_end","isTerminal":true}}),
    );
    assert!(
        rx.recv().now_or_never().is_none(),
        "the bridge streams the turn; the mirror stays silent"
    );

    let ask = json!({"reqId": 4, "kind": "select", "title": "Pick", "options": ["a", "b"]});
    forward(2, json!({"t":"ui-request","request":ask}));
    assert!(
        rx.recv().now_or_never().is_none(),
        "only the host raises questions"
    );
    forward(HOST_PEER_ID, json!({"t":"ui-request","request":ask}));
    let raised: Value = serde_json::from_str(
        &rx.recv()
            .now_or_never()
            .expect("the question reaches the phone")
            .expect("frame"),
    )
    .unwrap();
    assert_eq!(raised["event"]["type"], "collab_ui_request");
    assert_eq!(raised["event"]["request"]["reqId"], 4);
    assert!(pending_collab_ui_request(&session));

    forward(HOST_PEER_ID, json!({"t":"ui-request-end","reqId":4}));
    let ended: Value = serde_json::from_str(
        &rx.recv()
            .now_or_never()
            .expect("the end reaches the phone")
            .expect("frame"),
    )
    .unwrap();
    assert_eq!(ended["event"]["type"], "collab_ui_request_end");
    assert!(!pending_collab_ui_request(&session));
    assert_eq!(
        desktop.registry.current(&session).unwrap().owner,
        desktop.bridge.wire_owner(),
        "delivering dialogs never rebinds the bridge-owned record"
    );
    drop(forward);

    // The bridge reconnects as a new reader generation of the SAME desktop
    // process. The mirror was bound to the old reader, so until it follows the
    // new one it can neither deliver nor answer dialogs...
    let replacement = desktop.reconnect_reader();
    let late = json!({"t":"ui-request","request":{"reqId":6,"kind":"select","title":"After"}});
    assert!(!source.dialogs_current());
    assert!(!source.accept_frame(HOST_PEER_ID, &late));
    // ...and it follows it in place, without touching the bridge's record.
    assert_eq!(source.mirror_standing(), MirrorStanding::Bound);
    assert_eq!(source.mirror.as_ref(), Some(&replacement));
    forward_collab_frame(
        &mut source,
        HOST_PEER_ID,
        &delta,
        &hub,
        &push,
        &session,
        &late,
        &mut synced,
    );
    let raised: Value = serde_json::from_str(
        &rx.recv()
            .now_or_never()
            .expect("the next question reaches the phone through the rebound mirror")
            .expect("frame"),
    )
    .unwrap();
    assert_eq!(raised["event"]["request"]["reqId"], 6);
    assert_eq!(
        desktop.registry.current(&session).unwrap().owner,
        replacement.wire_owner(),
        "still the bridge's record"
    );

    // Another desktop process owning the session is not followed.
    desktop.hand_over_to(-81_120, START);
    assert_eq!(
        source.standing_for_frame(Some("event")).await,
        MirrorStanding::Bound,
        "only dialog frames depend on the binding"
    );
    for frame_type in ["ui-request", "ui-request-end", "ui-response"] {
        assert_eq!(
            source.standing_for_frame(Some(frame_type)).await,
            MirrorStanding::Replaced,
            "{frame_type}"
        );
    }
    assert!(!source.accept_frame(
        HOST_PEER_ID,
        &json!({"t":"ui-request","request":{"reqId":7,"kind":"select"}})
    ));
    assert_eq!(
        source.mirror.as_ref(),
        Some(&replacement),
        "never rebound to the new owner"
    );
}

/// A reader change of the desktop's own process is followed; a gap is a gap; any
/// other process, and a pid reused with a new start time, is a different owner.
#[test]
fn a_mirror_follows_its_own_desktop_to_a_new_reader_and_nothing_else() {
    let mut desktop = Desktop::new("standing", -81_010);
    let session = desktop.session.clone();
    let mut source = CollabEventSource::begin_pinned(
        &session,
        "room",
        1,
        true,
        Some(desktop.registry.clone()),
        None,
    );
    assert_eq!(source.mirror_standing(), MirrorStanding::Bound);

    let next = desktop.reconnect_reader();
    assert!(!source.dialogs_current(), "bound to the previous reader");
    assert_eq!(source.mirror_standing(), MirrorStanding::Bound);
    assert_eq!(source.mirror.as_ref(), Some(&next));

    // No verified bridge at all: nothing to follow yet, and nothing is taken over.
    desktop.lose_bridge(false);
    assert_eq!(source.mirror_standing(), MirrorStanding::Gap);
    assert_eq!(source.mirror.as_ref(), Some(&next));

    // The same pid with a different start time is a different process.
    desktop.hand_over_to(-81_010, START + 1);
    assert_eq!(source.mirror_standing(), MirrorStanding::Replaced);
    desktop.hand_over_to(-81_110, START);
    assert_eq!(source.mirror_standing(), MirrorStanding::Replaced);
    assert_eq!(
        source.mirror.as_ref(),
        Some(&next),
        "a replaced mirror is never rebound"
    );
    // The original process, back with a newer reader, is followed again.
    desktop.hand_over_to(-81_010, START);
    assert_eq!(source.mirror_standing(), MirrorStanding::Bound);
    assert_eq!(source.mirror.as_ref(), Some(&desktop.bridge));
}

/// Without a start time a mirror cannot prove a new reader is the same process,
/// so it is bound to exactly the reader it joined under.
#[test]
fn a_mirror_without_a_process_start_time_never_rebinds() {
    let desktop = Desktop::new("unanchored", -81_011);
    let session = desktop.session.clone();
    // A desktop whose start time cannot be read: its first bridge replaces the
    // fixture's, as a reader change would.
    desktop.lose_bridge(false);
    let unknown_start = SourceIdentity {
        process_start: None,
        source_id: 200,
        binding_epoch: 200,
        ..desktop.bridge.clone()
    };
    publish_test_bridge(&session, unknown_start.clone());
    project_bridge(&desktop.registry, &session, &unknown_start, 2);
    let mut source = CollabEventSource::begin_pinned(
        &session,
        "room",
        1,
        true,
        Some(desktop.registry.clone()),
        None,
    );
    assert_eq!(source.mirror.as_ref(), Some(&unknown_start));
    assert_eq!(source.anchor, None);
    assert_eq!(source.mirror_standing(), MirrorStanding::Bound);

    // Its next reader may be any process with that pid: not followed.
    desktop.registry.retire_source(&session, &unknown_start);
    let newer = SourceIdentity {
        source_id: 201,
        binding_epoch: 201,
        ..unknown_start.clone()
    };
    publish_test_bridge(&session, newer.clone());
    project_bridge(&desktop.registry, &session, &newer, 3);
    assert_eq!(source.mirror_standing(), MirrorStanding::Gap);
    assert_eq!(source.mirror.as_ref(), Some(&unknown_start));
}

#[tokio::test]
async fn a_host_goodbye_reaches_a_mirror_that_the_ownership_gate_otherwise_silences() {
    let desktop = Desktop::new("bye-unit", -81_012);
    let session = desktop.session.clone();
    let cfg = fixture_config(&desktop.dir);
    let push = test_push(&cfg);
    let hub = WsHub::new(cfg);
    let delta = DeltaEncoder::new();
    let mut source = CollabEventSource::begin_pinned(
        &session,
        "room-a",
        1,
        true,
        Some(desktop.registry.clone()),
        None,
    );
    assert!(
        !source.is_current() && source.mirror.is_some(),
        "a mirror is not the session's event owner"
    );
    let (_id, mut rx) = hub.attach(session.clone(), ClientCaps::default());
    let mut synced = false;
    let mut forward = |peer: u32, frame: Value| {
        forward_collab_frame(
            &mut source,
            peer,
            &delta,
            &hub,
            &push,
            &session,
            &frame,
            &mut synced,
        )
    };
    forward(
        HOST_PEER_ID,
        json!({"t":"ui-request","request":{"reqId":4,"kind":"select","title":"Pick"}}),
    );
    assert!(collab_question_pending(&session, 4));
    // The same session also holds a question some other room raised.
    remember_collab_ui(
        &session,
        8,
        &json!({"reqId":8,"kind":"select","pulseRoomId":"room-b"}),
    );
    // A guest cannot end the room.
    assert!(forward(2, json!({"t":"bye","reason":"not the host"})).is_none());
    assert!(collab_question_pending(&session, 4));

    // The host's goodbye retires THIS room's questions at once, and ends the room.
    assert_eq!(
        forward(HOST_PEER_ID, json!({"t":"bye","reason":"host stopped"})).as_deref(),
        Some("host stopped")
    );
    assert!(!collab_question_pending(&session, 4));
    assert!(
        collab_question_pending(&session, 8),
        "another room's question is not this room's to retire"
    );
    let mut ended = Vec::new();
    while let Some(Some(frame)) = rx.recv().now_or_never() {
        ended.push(serde_json::from_str::<Value>(&frame).unwrap()["event"].clone());
    }
    assert!(
        ended
            .iter()
            .any(|event| event["type"] == "collab_ui_request_end" && event["reqId"] == 4),
        "the phone is told the card is gone: {ended:?}"
    );
}

#[tokio::test]
async fn retiring_one_rooms_questions_leaves_every_other_room_and_the_answer_fence_alone() {
    let dir = fixture_dir("retire");
    let cfg = fixture_config(&dir);
    let hub = WsHub::new(cfg);
    let delta = DeltaEncoder::new();
    let session = "/synthetic/room-scoped-retire.jsonl";
    forget_collab_ui_session(session);
    forget_pending_answers(session);
    for (req_id, room) in [
        (1, Some("room-a")),
        (2, Some("room-b")),
        (3, None),
        (4, Some("room-c")),
    ] {
        let mut request = json!({"reqId": req_id, "kind": "select"});
        if let Some(room) = room {
            request["pulseRoomId"] = json!(room);
        }
        remember_collab_ui(session, req_id, &request);
    }
    let token = collab_question_token(session, 1).unwrap();
    assert!(matches!(
        claim_collab_answer(session, 1, Some("x"), true),
        AnswerClaim::New
    ));
    queue_collab_answer(session, 1, Some("x"), &token);
    let (_id, mut rx) = hub.attach(session.to_string(), ClientCaps::default());

    retire_room_questions(&delta, &hub, session, "room-a", "host stopped");
    assert!(!collab_question_pending(session, 1));
    for kept in [2, 3, 4] {
        assert!(collab_question_pending(session, kept), "{kept}");
    }
    assert!(!collab_answer_in_flight(session, 1));
    assert!(
        take_pending_answers(session).0.is_empty(),
        "the retired question's queued answer dies with it"
    );
    let first: Value = serde_json::from_str(&rx.recv().now_or_never().unwrap().unwrap()).unwrap();
    assert_eq!(first["event"]["type"], "collab_ui_request_end");
    assert_eq!(first["event"]["reqId"], 1);

    // A transport taking over for room-b retires what room-a and room-c asked,
    // and leaves its own and any that name no room.
    retire_other_room_questions(&delta, &hub, session, "room-b", "room replaced");
    assert!(!collab_question_pending(session, 4));
    assert!(collab_question_pending(session, 2));
    assert!(collab_question_pending(session, 3));

    forget_collab_ui_session(session);
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn a_mirror_join_without_its_desktop_waits_but_never_for_another_owner() {
    assert!(matches!(
        mirror_join_refused(None, MirrorStanding::Gap),
        End::BridgeAbsent(_)
    ));
    assert!(matches!(
        mirror_join_refused(None, MirrorStanding::Replaced),
        End::Fatal(reason) if reason == OWNER_CHANGED
    ));
    let (first, mut reported) = oneshot::channel();
    assert!(matches!(
        mirror_join_refused(Some(first), MirrorStanding::Gap),
        End::Fatal(_)
    ));
    assert!(
        reported.try_recv().unwrap().is_err(),
        "the first join reports the refusal to its caller"
    );
}

/// Which attachments count as the dialog mirror of which desktop process, for the
/// Herdr close handoff and for discovery.
#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn mirror_attachments_are_told_apart_by_the_desktop_process() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let dir = fixture_dir("mirror-kinds");
    let cfg = fixture_config(&dir);
    let mgr = fixture_manager(&cfg);
    let session = "/synthetic/mirror-kinds.jsonl";
    forget_collab_ui_session(session);
    forget_pending_answers(session);
    remove_link_state(session);
    let (frame_tx, _frame_rx) = mpsc::unbounded_channel();
    let (shutdown_tx, _shutdown_rx) = watch::channel(false);
    let generation = register_tap_session(&mgr, session, Some("t".into()), frame_tx, shutdown_tx);
    let anchor = MirrorAnchor {
        pid: 4242,
        process_start: 7,
    };

    // An attachment that owns the session (no bridge) is no mirror of anything.
    assert!(!mgr.is_mirror_of(session, 4242, 7));
    assert!(!mgr.mirrors_other_process(session, (Some(1), Some(1))));
    assert!(covered_by_attachment(&mgr, session, (Some(1), Some(1))));

    mgr.set_mirror_anchor(session, generation, Some(anchor));
    assert!(mgr.is_mirror_of(session, 4242, 7));
    assert!(!mgr.is_mirror_of(session, 4243, 7), "another process");
    assert!(!mgr.is_mirror_of(session, 4242, 8), "a reused pid");
    // A newer attachment is never relabelled by a stale connection.
    mgr.set_mirror_anchor(session, generation + 1, None);
    assert!(mgr.is_mirror_of(session, 4242, 7));
    // Reconnecting is not live: it cannot vouch for anything.
    set_link_state(session, LinkState::Reconnecting);
    assert!(!mgr.is_mirror_of(session, 4242, 7));
    set_link_state(session, LinkState::Attached);

    // Discovery: the mirror of the verified owner covers the session...
    assert!(!mgr.mirrors_other_process(session, (Some(4242), Some(7))));
    assert!(covered_by_attachment(&mgr, session, (Some(4242), Some(7))));
    assert!(mgr.is_attached(session));
    // ...the mirror of a replaced process does not, and is detached with its questions.
    remember_collab_ui(session, 3, &json!({"reqId": 3, "pulseRoomId": "old-room"}));
    assert!(mgr.mirrors_other_process(session, (Some(9999), Some(7))));
    assert!(mgr.mirrors_other_process(session, (Some(4242), Some(8))));
    assert!(!covered_by_attachment(&mgr, session, (Some(9999), Some(7))));
    assert!(!mgr.is_attached(session));
    assert!(!collab_question_pending(session, 3));

    forget_collab_ui_session(session);
    forget_pending_answers(session);
    remove_link_state(session);
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn resync_is_recognised_only_from_the_host() {
    let resync = json!({"t":"error","message":"rejoin to resync","resync":true});
    assert!(is_resync_request(HOST_PEER_ID, &resync));
    assert!(!is_resync_request(2, &resync));
    assert!(!is_resync_request(
        HOST_PEER_ID,
        &json!({"t":"error","message":"prompting is disabled on a read-only link"})
    ));
    assert!(!is_resync_request(
        HOST_PEER_ID,
        &json!({"t":"error","message":"x","resync":false})
    ));
}

/// omp's host forgets a guest it shed or whose room was recreated, ignores its
/// frames and answers `{error, resync:true}`. The guest must join again, but an
/// answer already handed off is uncertain (nothing proves it did not land, and
/// a numeric request id can be reused), so it is never sent a second time.
#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn resync_rejoins_without_replaying_a_handed_off_answer() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(Duration::from_secs(15), async {
        let dir = fixture_dir("resync");
        let cfg = fixture_config(&dir);
        let mgr = fixture_manager(&cfg);
        let session = dir.join("resync.jsonl").to_string_lossy().into_owned();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let link = host_link(listener.local_addr().unwrap().port());
        let ask = json!({"t":"ui-request","request":{"reqId":5,"kind":"select","title":"Pick","options":["yes","no"]}});
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let (rejoined_tx, rejoined_rx) = tokio::sync::oneshot::channel::<()>();
        let host = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            host_welcome(&mut socket).await;
            host_send(&mut socket, ask.clone()).await;
            let first = host_read(&mut socket).await;
            assert_eq!(
                (first["t"].as_str(), first["reqId"].as_u64()),
                (Some("ui-response"), Some(5))
            );
            // The host no longer counts this guest: it dropped the answer.
            host_send(
                &mut socket,
                json!({"t":"error","message":"the host discarded your backlog; rejoin to resync","resync":true}),
            )
            .await;
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            host_welcome(&mut socket).await;
            host_send(&mut socket, ask).await;
            let _ = rejoined_tx.send(());
            // Whatever the guest sends next would be a duplicate of the answer.
            let duplicate = tokio::time::timeout(Duration::from_millis(700), host_read(&mut socket)).await;
            let _ = done_tx.send(duplicate.is_err());
        });
        mgr.attach(&session, &link).await.unwrap();
        let token = loop {
            if let Some(request) = collab_ui_snapshot(&session)["requests"].get(0) {
                break request["pulseQuestionToken"].as_str().unwrap().to_owned();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        mgr.send_ui_response(&session, 5, &token, Some("yes")).unwrap();
        rejoined_rx.await.expect("the guest rejoined after the resync");
        // The replayed ask is the same question; the fence still holds.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            collab_ui_snapshot(&session)["requests"][0]["pulseQuestionToken"],
            token.as_str()
        );
        mgr.send_ui_response(&session, 5, &token, Some("yes")).unwrap();
        assert!(done_rx.await.unwrap(), "no handed-off answer is sent again");
        host.await.unwrap();
        mgr.detach(&session);
        forget_collab_ui_session(&session);
        remove_link_state(&session);
        std::fs::remove_dir_all(dir).ok();
    })
    .await
    .expect("resync rejoin must finish");
}

/// A host whose own relay connection dropped is recreating its room: the relay
/// closes guests with 4001, answers "no such room" until the host is back, and
/// the host replays its pending asks to whoever says `hello` again. The guest
/// must wait for it instead of retiring every question.
#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn guest_waits_for_a_host_that_is_recreating_its_room() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(Duration::from_secs(20), async {
        let dir = fixture_dir("host-drop");
        let cfg = fixture_config(&dir);
        let mgr = fixture_manager(&cfg);
        let session = dir.join("host-drop.jsonl").to_string_lossy().into_owned();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let link = host_link(listener.local_addr().unwrap().port());
        let (back_tx, back_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let host = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            host_welcome(&mut socket).await;
            host_send(
                &mut socket,
                json!({"t":"ui-request","request":{"reqId":9,"kind":"select","title":"Pick","options":["a","b"]}}),
            )
            .await;
            socket
                .send(Message::text(json!({"t":"room-closed"}).to_string()))
                .await
                .unwrap();
            host_close(&mut socket, 4001).await;
            drop(socket);
            // The room does not exist yet while the host reconnects.
            let (tcp, _) = listener.accept().await.unwrap();
            let mut gone = tokio_tungstenite::accept_async(tcp).await.unwrap();
            host_close(&mut gone, 4004).await;
            drop(gone);
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            host_welcome(&mut socket).await;
            let _ = back_tx.send(());
            let _ = release_rx.await;
        });
        mgr.attach(&session, &link).await.unwrap();
        back_rx.await.expect("the guest rejoined the recreated room");
        assert!(
            pending_collab_ui_request(&session),
            "the host retained the ask for the rejoining writer; retiring it left the phone with nothing to answer"
        );
        assert!(mgr.is_attached(&session));
        let _ = release_tx.send(());
        host.await.unwrap();
        mgr.detach(&session);
        forget_collab_ui_session(&session);
        remove_link_state(&session);
        std::fs::remove_dir_all(dir).ok();
    })
    .await
    .expect("host-drop reconnect must finish");
}

/// The host refuses a `hello` while a session transition is applying and asks
/// the guest to join again afterwards; that is a wait, not a rejected link.
#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn guest_retries_a_join_the_host_deferred_for_a_session_transition() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(Duration::from_secs(20), async {
        let dir = fixture_dir("transition");
        let cfg = fixture_config(&dir);
        let mgr = fixture_manager(&cfg);
        let session = dir.join("transition.jsonl").to_string_lossy().into_owned();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let link = host_link(listener.local_addr().unwrap().port());
        let (back_tx, back_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let host = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            host_welcome(&mut socket).await;
            host_close(&mut socket, 1001).await;
            drop(socket);
            let (tcp, _) = listener.accept().await.unwrap();
            let mut busy = tokio_tungstenite::accept_async(tcp).await.unwrap();
            assert_eq!(host_read(&mut busy).await["t"], "hello");
            host_send(
                &mut busy,
                json!({"t":"error","message":"Session transition in progress; join again when it completes"}),
            )
            .await;
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            host_welcome(&mut socket).await;
            let _ = back_tx.send(());
            let _ = release_rx.await;
        });
        mgr.attach(&session, &link).await.unwrap();
        back_rx.await.expect("the guest joined once the transition settled");
        assert!(mgr.is_attached(&session));
        let _ = release_tx.send(());
        host.await.unwrap();
        mgr.detach(&session);
        forget_collab_ui_session(&session);
        remove_link_state(&session);
        std::fs::remove_dir_all(dir).ok();
    })
    .await
    .expect("deferred join must finish");
}

// ───────────────────────────────────────────────────────────────────────────
// A mirror guest against a fixture host
// ───────────────────────────────────────────────────────────────────────────

/// The desktop's bridge reconnects (a new reader generation of the same
/// process) while a question is outstanding. The mirror follows the new reader on
/// the host connection it already has: the outstanding answer reaches the same
/// owner exactly once, the connection is never dropped, and the next question
/// reaches the phone and can be answered.
#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn a_bridge_reader_change_keeps_the_mirror_and_delivers_an_answer_exactly_once() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut desktop = Desktop::new("reader-change", -81_001);
        let session = desktop.session.clone();
        let mgr = fixture_manager(&fixture_config(&desktop.dir));
        let mut host = FixtureHost::start(5).await;
        host.ask(5, "Pick");
        mgr.attach_mirror(&session, &host.link, desktop.pid, START)
            .await
            .unwrap();
        let token = question_token(&session, 5).await;
        wait_until("the mirror link", || {
            mgr.is_mirror_of(&session, desktop.pid, START)
        })
        .await;

        desktop.reconnect_reader();
        mgr.send_ui_response(&session, 5, &token, Some("yes"))
            .unwrap();
        let first = host.next_frame().await;
        assert_eq!(answer(&first), ("ui-response", 5, Some("yes")));
        // Tapping the same answer again is acknowledged without a second write.
        mgr.send_ui_response(&session, 5, &token, Some("yes"))
            .unwrap();
        assert!(
            host.silent_for(400).await,
            "the answer is written exactly once"
        );
        assert_eq!(
            host.connections.load(Ordering::SeqCst),
            1,
            "the host connection never dropped"
        );
        assert!(mgr.is_live(&session));

        // The next question reaches the phone through the rebound mirror and can be answered.
        host.send(json!({"t":"ui-request-end","reqId":5}));
        host.ask(6, "Next");
        let next = question_token(&session, 6).await;
        wait_until("question 5 to retire", || {
            !collab_question_pending(&session, 5)
        })
        .await;
        mgr.send_ui_response(&session, 6, &next, Some("no"))
            .unwrap();
        let second = host.next_frame().await;
        assert_eq!(answer(&second), ("ui-response", 6, Some("no")));
        assert!(host.silent_for(300).await);
        assert_eq!(host.connections.load(Ordering::SeqCst), 1);
        assert_eq!(
            desktop.registry.current(&session).unwrap().owner,
            desktop.bridge.wire_owner(),
            "the bridge keeps the session's record throughout"
        );
        mgr.detach(&session);
    })
    .await
    .expect("reader change must finish");
}

/// The authority learns the new reader a moment after the bridge closed the old
/// one. An answer written inside that window is waited for, not dropped.
#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn a_bridge_reconnect_inside_its_grace_is_waited_out_on_the_same_connection() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(Duration::from_secs(30), async {
        let desktop = Desktop::new("grace", -81_002);
        let session = desktop.session.clone();
        let mgr = fixture_manager(&fixture_config(&desktop.dir));
        let mut host = FixtureHost::start(5).await;
        host.ask(5, "Pick");
        mgr.attach_mirror(&session, &host.link, desktop.pid, START)
            .await
            .unwrap();
        let token = question_token(&session, 5).await;

        desktop.lose_bridge(true);
        mgr.send_ui_response(&session, 5, &token, Some("yes"))
            .unwrap();
        let reader = SourceIdentity {
            source_id: 101,
            binding_epoch: 101,
            ..desktop.bridge.clone()
        };
        let registry = desktop.registry.clone();
        let reconnecting = session.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            publish_test_bridge(&reconnecting, reader.clone());
            project_bridge(&registry, &reconnecting, &reader, 2);
        });
        let frame = host.next_frame().await;
        assert_eq!(answer(&frame), ("ui-response", 5, Some("yes")));
        assert!(host.silent_for(300).await);
        assert_eq!(
            host.connections.load(Ordering::SeqCst),
            1,
            "waited for, not rejoined"
        );
        mgr.detach(&session);
    })
    .await
    .expect("grace wait must finish");
}

/// The bridge is gone and not coming back inside its grace when the phone's
/// answer is taken off the channel. The answer never touched a socket, so it is
/// restored for the rejoin instead of staying reserved forever: it reaches the
/// same owner exactly once, and the next question still reaches the phone.
#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn an_answer_the_mirror_could_not_write_is_restored_and_delivered_once_after_the_rejoin() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut desktop = Desktop::new("restored-answer", -81_006);
        let session = desktop.session.clone();
        let mgr = fixture_manager(&fixture_config(&desktop.dir));
        let mut host = FixtureHost::start(5).await;
        host.ask(7, "Pick");
        mgr.attach_mirror(&session, &host.link, desktop.pid, START)
            .await
            .unwrap();
        let token = question_token(&session, 7).await;

        desktop.lose_bridge(false);
        mgr.send_ui_response(&session, 7, &token, Some("no"))
            .unwrap();
        host.connection_closed().await;
        assert!(
            host.received.try_recv().is_err(),
            "nothing was written to the connection that ended"
        );

        // The same desktop process is back with a new reader before the backoff ends.
        desktop.reconnect_reader();
        let frame = host.next_frame().await;
        assert_eq!(answer(&frame), ("ui-response", 7, Some("no")));
        assert!(host.silent_for(500).await, "delivered exactly once");
        assert_eq!(host.connections.load(Ordering::SeqCst), 2);
        assert_eq!(
            collab_question_token(&session, 7).as_deref(),
            Some(token.as_str()),
            "the replayed ask is the same question in the same room"
        );

        host.send(json!({"t":"ui-request-end","reqId":7}));
        host.ask(8, "Next");
        let next = question_token(&session, 8).await;
        wait_until("the rejoined mirror link", || {
            mgr.is_mirror_of(&session, desktop.pid, START)
        })
        .await;
        mgr.send_ui_response(&session, 8, &next, Some("yes"))
            .unwrap();
        let second = host.next_frame().await;
        assert_eq!(answer(&second), ("ui-response", 8, Some("yes")));
        mgr.detach(&session);
    })
    .await
    .expect("restored answer must finish");
}

/// The host stops sharing: its `bye` retires the room's questions at once, even
/// for a mirror, and an answer parked for that room can never reach a new owner
/// that reuses the same request ids in a room of its own.
#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn a_host_goodbye_retires_the_room_and_a_new_owner_cannot_be_answered_stale() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut desktop = Desktop::new("goodbye", -81_003);
        let session = desktop.session.clone();
        let mgr = fixture_manager(&fixture_config(&desktop.dir));
        let mut old_host = FixtureHost::start(5).await;
        old_host.ask(3, "The old owner's question");
        mgr.attach_mirror(&session, &old_host.link, desktop.pid, START)
            .await
            .unwrap();
        let old_token = question_token(&session, 3).await;
        // An answer parked during a gap, waiting for a flush.
        assert!(matches!(
            claim_collab_answer(&session, 3, Some("stale"), true),
            AnswerClaim::New
        ));
        queue_collab_answer(&session, 3, Some("stale"), &old_token);

        old_host.send(json!({"t":"bye","reason":"host stopped"}));
        wait_until("the goodbye to end the attachment", || {
            !mgr.is_attached(&session)
        })
        .await;
        assert!(
            !pending_collab_ui_request(&session),
            "its questions retire at once"
        );
        assert!(!collab_answer_in_flight(&session, 3));
        assert!(
            take_pending_answers(&session).0.is_empty(),
            "the parked answer died with its room"
        );
        assert_eq!(link_state(&session), LinkState::Lost);

        // A new desktop process owns the session and hosts a room of its own, whose
        // request ids restart.
        desktop.hand_over_to(-81_103, START + 1);
        let mut new_host = FixtureHost::start(6).await;
        new_host.ask(3, "The new owner's question");
        mgr.attach_mirror(&session, &new_host.link, -81_103, START + 1)
            .await
            .unwrap();
        let new_token = question_token(&session, 3).await;
        assert_ne!(
            new_token, old_token,
            "a reused request id is a new question"
        );
        wait_until("the new mirror link", || {
            mgr.is_mirror_of(&session, -81_103, START + 1)
        })
        .await;
        assert!(
            mgr.send_ui_response(&session, 3, &old_token, Some("stale"))
                .is_err(),
            "the old owner's question can no longer be answered"
        );
        assert!(
            new_host.silent_for(300).await,
            "a stale answer never reaches the new owner's host"
        );
        mgr.send_ui_response(&session, 3, &new_token, Some("fresh"))
            .unwrap();
        let frame = new_host.next_frame().await;
        assert_eq!(answer(&frame), ("ui-response", 3, Some("fresh")));
        assert!(new_host.silent_for(300).await);
        assert!(old_host.silent_for(100).await);
        mgr.detach(&session);
    })
    .await
    .expect("goodbye must finish");
}

/// A mirror is joined for exactly one desktop process: another owner, a reused
/// pid, or no verified bridge at all refuses the join, and a refused join never
/// takes the session over.
#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn a_mirror_join_is_refused_for_any_owner_but_the_one_it_was_pinned_to() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(Duration::from_secs(30), async {
        let desktop = Desktop::new("pinned-join", -81_004);
        let session = desktop.session.clone();
        let mgr = fixture_manager(&fixture_config(&desktop.dir));
        let host = FixtureHost::start(5).await;
        host.ask(2, "Pick");
        for (pid, start) in [(desktop.pid, START + 1), (desktop.pid - 1, START)] {
            assert!(
                mgr.attach_mirror(&session, &host.link, pid, start)
                    .await
                    .is_err(),
                "pid {pid} start {start}"
            );
            assert!(!mgr.is_attached(&session));
            assert!(
                !pending_collab_ui_request(&session),
                "a room of another process delivers nothing"
            );
        }
        assert_eq!(
            desktop.registry.current(&session).unwrap().owner,
            desktop.bridge.wire_owner(),
            "a refused join never takes the session over"
        );

        desktop.lose_bridge(false);
        let error = mgr
            .attach_mirror(&session, &host.link, desktop.pid, START)
            .await
            .unwrap_err();
        assert!(error.contains("bridge"), "{error}");
        assert!(!mgr.is_attached(&session));
        assert_eq!(
            desktop.registry.current(&session).unwrap().owner,
            desktop.bridge.wire_owner(),
            "no bridge verified is not a vacancy to take"
        );
    })
    .await
    .expect("pinned join must finish");
}

/// Another desktop process takes the session over while an old room still talks.
/// The old mirror ends without delivering a thing or restoring an answer.
async fn replaced_desktop_ends_the_mirror(label: &str, pid: i32, answer_first: bool) {
    let mut desktop = Desktop::new(label, pid);
    let session = desktop.session.clone();
    let mgr = fixture_manager(&fixture_config(&desktop.dir));
    let mut host = FixtureHost::start(5).await;
    host.ask(4, "Pick");
    mgr.attach_mirror(&session, &host.link, desktop.pid, START)
        .await
        .unwrap();
    let token = question_token(&session, 4).await;
    desktop.hand_over_to(pid - 100, START + 1);
    let new_owner = desktop.bridge.wire_owner();
    if answer_first {
        mgr.send_ui_response(&session, 4, &token, Some("old"))
            .unwrap();
    } else {
        host.ask(9, "Late question from the old room");
    }
    wait_until("the stale mirror to end", || !mgr.is_attached(&session)).await;
    assert!(
        !pending_collab_ui_request(&session),
        "neither the old nor a late question survives"
    );
    assert!(
        take_pending_answers(&session).0.is_empty(),
        "an answer is never restored for a room whose owner was replaced"
    );
    assert!(
        host.silent_for(200).await,
        "nothing was written to the old room"
    );
    assert_eq!(link_state(&session), LinkState::Lost);
    assert_eq!(
        desktop.registry.current(&session).unwrap().owner,
        new_owner,
        "the new owner's record was never touched"
    );
}

#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn a_replaced_desktop_ends_the_mirror_instead_of_writing_the_answer_into_its_room() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(
        Duration::from_secs(30),
        replaced_desktop_ends_the_mirror("replaced-answer", -81_005, true),
    )
    .await
    .expect("replacement must finish");
}

#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn a_replaced_desktop_ends_the_mirror_instead_of_delivering_its_rooms_questions() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(
        Duration::from_secs(30),
        replaced_desktop_ends_the_mirror("replaced-ask", -81_007, false),
    )
    .await
    .expect("replacement must finish");
}

// ───────────────────────────────────────────────────────────────────────────
// The self-hosted relay's tap, against the same fixture host
// ───────────────────────────────────────────────────────────────────────────

/// A tap running against a fixture host, registered with a live manager.
struct TapRun {
    mgr: Arc<CollabManager>,
    task: tokio::task::JoinHandle<()>,
}

/// Start `relay_tap_task` for `room` against `host`, as the relay does when a
/// host connects for a room whose link is stored. The caller holds the
/// link-state lock, which also keeps `CollabManager::current` this manager.
fn start_tap(desktop: &Desktop, host: &FixtureHost, room: u8) -> TapRun {
    let cfg = fixture_config(&desktop.dir);
    let hub = WsHub::new(cfg.clone());
    let delta = DeltaEncoder::new();
    let push = test_push(&cfg);
    let links = LinkRegistry::load(&cfg);
    let mgr = CollabManager::new(
        cfg.clone(),
        Arc::clone(&hub),
        Arc::clone(&delta),
        Arc::clone(&push),
    );
    let room_id = URL_SAFE_NO_PAD.encode([room; 16]);
    let (notify, _) = watch::channel(false);
    let (events, _) = mpsc::unbounded_channel();
    let rooms = Arc::new(Mutex::new(HashMap::from([(
        room_id.clone(),
        RelayRoom {
            generation: 1,
            session_path: None,
            notify,
            task: tokio::spawn(std::future::pending::<()>()),
            events,
            peers: HashMap::new(),
            tap_gen: 1,
        },
    )])));
    let task = tokio::spawn(relay_tap_task(
        room_id,
        host.link.clone(),
        hub,
        delta,
        push,
        links,
        rooms,
        cfg,
        1,
        1,
    ));
    TapRun { mgr, task }
}

impl Drop for TapRun {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// The same reader change as above, through the tap that feeds a bridged session
/// from the daemon's own relay. The tap used to end on the first dialog frame it
/// could not match to the old reader and never come back, dropping that question
/// and every later one.
#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn the_self_hosted_tap_follows_a_bridge_reader_change_and_keeps_dialogs_flowing() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut desktop = Desktop::new("tap-reader", -81_030);
        let session = desktop.session.clone();
        let mut host = FixtureHost::start(5).await;
        host.ask(5, "Pick");
        let tap = start_tap(&desktop, &host, 5);
        let mgr = Arc::clone(&tap.mgr);
        wait_until("the tap to mirror the verified owner", || {
            mgr.is_mirror_of(&session, desktop.pid, START)
        })
        .await;
        let token = question_token(&session, 5).await;

        desktop.reconnect_reader();
        mgr.send_ui_response(&session, 5, &token, Some("yes"))
            .unwrap();
        let first = host.next_frame().await;
        assert_eq!(answer(&first), ("ui-response", 5, Some("yes")));
        assert!(host.silent_for(300).await, "exactly once");
        assert!(
            mgr.is_mirror_of(&session, desktop.pid, START),
            "the tap is still running"
        );

        host.send(json!({"t":"ui-request-end","reqId":5}));
        host.ask(6, "Next");
        let next = question_token(&session, 6).await;
        mgr.send_ui_response(&session, 6, &next, Some("no"))
            .unwrap();
        let second = host.next_frame().await;
        assert_eq!(answer(&second), ("ui-response", 6, Some("no")));
        assert_eq!(
            host.connections.load(Ordering::SeqCst),
            1,
            "the tap never reconnected"
        );
        assert_eq!(
            desktop.registry.current(&session).unwrap().owner,
            desktop.bridge.wire_owner()
        );
        mgr.detach(&session);
    })
    .await
    .expect("tap reader change must finish");
}

/// A tap has no reconnect loop, so a mirror that can no longer prove its desktop
/// ends cleanly (questions retired, entry removed) rather than leaving a stale
/// attachment behind that would block discovery of the new owner.
#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn a_tap_whose_desktop_was_replaced_ends_and_leaves_the_session_free() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut desktop = Desktop::new("tap-replaced", -81_031);
        let session = desktop.session.clone();
        let mut host = FixtureHost::start(5).await;
        host.ask(5, "Pick");
        let tap = start_tap(&desktop, &host, 5);
        let mgr = Arc::clone(&tap.mgr);
        question_token(&session, 5).await;

        desktop.hand_over_to(-81_131, START);
        host.ask(9, "Late question from the old room");
        wait_until("the stale tap to end", || !mgr.is_attached(&session)).await;
        assert!(!pending_collab_ui_request(&session));
        assert_eq!(link_state(&session), LinkState::Lost);
        assert!(host.silent_for(200).await);
        assert_eq!(
            desktop.registry.current(&session).unwrap().owner,
            desktop.bridge.wire_owner()
        );
    })
    .await
    .expect("tap replacement must finish");
}

#[tokio::test]
// Held across awaits ON PURPOSE: see the link-state tests.
#[allow(clippy::await_holding_lock)]
async fn a_host_goodbye_ends_the_tap_and_retires_its_questions() {
    let _guard = LINK_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    tokio::time::timeout(Duration::from_secs(30), async {
        let desktop = Desktop::new("tap-bye", -81_032);
        let session = desktop.session.clone();
        let host = FixtureHost::start(5).await;
        host.ask(5, "Pick");
        let tap = start_tap(&desktop, &host, 5);
        let mgr = Arc::clone(&tap.mgr);
        question_token(&session, 5).await;
        host.send(json!({"t":"bye","reason":"host stopped"}));
        wait_until("the goodbye to end the tap", || !mgr.is_attached(&session)).await;
        assert!(!pending_collab_ui_request(&session));
        assert_eq!(link_state(&session), LinkState::Lost);
    })
    .await
    .expect("tap goodbye must finish");
}
