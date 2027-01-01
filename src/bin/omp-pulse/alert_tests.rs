//! What reaches a phone from the events the router is handed, on a clock the
//! test turns.

use std::collections::BTreeMap;
use std::path::PathBuf;

use omp_pulse::authority::command_ledger::CommandLedger;
use omp_pulse::authority::session_state::{
    Confidence, Connection, Seed, SourceIdentity, SourceKind, SourceStamp, Turn,
};
use omp_pulse::server::push::{Mode, Subscription};
use serde_json::{Value, json};
use tokio::time::sleep;

use super::*;

/// A daemon's router and the phone that listens to it.
struct Daemon {
    root: PathBuf,
    /// Its one chat. No two tests share a path, as some state is per process.
    chat: String,
    state: Arc<AppState>,
    delta: Arc<DeltaEncoder>,
    owner: SourceIdentity,
    sequence: u64,
    phone: Phone,
}

impl Daemon {
    fn new() -> Self {
        Self::at_a_computer(|| None)
    }

    /// `idle` is how long nobody has touched the computer.
    fn at_a_computer(idle: fn() -> Option<Duration>) -> Self {
        Self::start(own_folder(), idle)
    }

    /// The daemon is killed, and another starts `later` with the inbox it has
    /// saved.
    fn killed(self, later: Duration) -> Self {
        // The tasks of the old one live on in the test, so it is a copy.
        let root = own_folder();
        let inbox = "notifications.json";
        let saved = std::fs::read_to_string(self.root.join(inbox)).unwrap();
        let mut saved: Value = serde_json::from_str(&saved).unwrap();
        for record in saved["notifications"].as_array_mut().unwrap() {
            record["at"] = json!(record["at"].as_u64().unwrap() - later.as_millis() as u64);
        }
        std::fs::write(root.join(inbox), saved.to_string()).unwrap();
        let next = Self::start(root, || None);
        next.state.push.take_over();
        next
    }

    fn start(root: PathBuf, idle: fn() -> Option<Duration>) -> Self {
        // The process has one turn journal, whichever test comes first.
        let _ = interrupted::init(&root, &Default::default());
        let cfg: SharedConfig = Arc::new(Config {
            host: "127.0.0.1".into(),
            port: 0,
            sessions_root: root.join("sessions"),
            omp_bin: root.join("no-omp"),
            public_dir: None,
            token_hash: None,
            max_children: 0,
            push_store_path: root.join("push.json"),
            vapid_path: root.join("vapid.json"),
            state_dir: root.join("state"),
            home: root.clone(),
            watch_interval_ms: 250,
            ws_queue_cap: 4,
            ws_queue_bytes: 1 << 20,
            child_idle_secs: 900,
            child_unwatched_secs: 300,
            child_recent_secs: 0,
            child_rss_mb: 0,
            child_lean_js: false,
            prewarm_on_attach: false,
            owner_cache_ms: 3000,
            ws_deflate_min: 4096,
            paths: Arc::new(paths_under(&root)),
            asr_python: None,
            asr_model_dir: None,
            asr_threads: 1,
            terminal: Default::default(),
            saved_images: Default::default(),
            previews: Default::default(),
        });
        let devices = Arc::new(DeviceRegistry::open(&cfg.state_dir).unwrap());
        let push = Push::load(cfg.clone(), Arc::clone(&devices), idle).unwrap();
        let phone = Phone {
            stream: push.inbox().subscribe(Mode::Inbox, None),
            shade: BTreeMap::new(),
        };
        let state = Arc::new(AppState {
            children: ChildManager::new(cfg.clone()),
            desktop_handoffs: Default::default(),
            session_states: Default::default(),
            commands: Arc::new(CommandLedger::open(&cfg.state_dir).unwrap()),
            devices: Arc::clone(&devices),
            hub: WsHub::new(cfg.clone()),
            watcher: Watcher::new(
                cfg.clone(),
                broadcast::channel(1).0,
                Arc::new(|_: &str| false),
            ),
            push,
            asr: omp_pulse::server::asr::Asr::new(cfg.clone(), None),
            https_origin: Default::default(),
            preview: omp_pulse::server::preview::Preview::new(cfg.clone(), Arc::clone(&devices)),
            #[cfg(unix)]
            swap: Default::default(),
            saved_images: omp_pulse::server::saved_images::SavedImages::new(
                &cfg.state_dir,
                cfg.saved_images.clone(),
            ),
            computers: Arc::new(omp_pulse::server::computers::Computers::open(
                &cfg.state_dir,
            )),
            cfg,
        });
        Self {
            chat: root.join("chat.jsonl").to_str().unwrap().to_owned(),
            root,
            state,
            delta: DeltaEncoder::new(),
            owner: owner(SourceKind::Child, 1),
            sequence: 0,
            phone,
        }
    }

    /// The chat's owner reports `event`.
    fn send(&mut self, event: Value) {
        let source = self.stamp();
        self.route(ChildEvent::Event {
            session: self.chat.clone(),
            event,
            source: Some(source),
        });
    }

    fn stamp(&mut self) -> SourceStamp {
        self.sequence += 1;
        SourceStamp {
            identity: self.owner.clone(),
            sequence: self.sequence,
        }
    }

    fn route(&self, event: ChildEvent) {
        let state = &self.state;
        handle_child_event(event, &state.hub, &self.delta, &state.push, state);
    }

    /// The router falls behind, and part of what was reported never arrives.
    async fn loses_events(&self) {
        let (events, router) = broadcast::channel(1);
        for _ in 0..2 {
            let _ = events.send(ChildEvent::Stopped {
                session: String::new(),
                why: String::new(),
                source: None,
            });
        }
        drop(events);
        let state = &self.state;
        let (_watcher, watch) = broadcast::channel(1);
        router_task(
            router,
            watch,
            Arc::clone(&state.hub),
            Arc::clone(&self.delta),
            Arc::clone(&state.push),
            Arc::clone(state),
        )
        .await;
    }

    /// The agent's process dies.
    fn agent_dies(&mut self) {
        let source = Some(self.stamp());
        self.route(ChildEvent::Exited {
            session: self.chat.clone(),
            message: "killed".into(),
            source,
        });
    }

    /// A phone loads the chat, and is shown a turn that is over ahead of the
    /// events that say so.
    fn is_shown_at_rest(&mut self) {
        let source = self.stamp();
        let states = &self.state.session_states;
        let shown = Seed {
            owner: states.current(&self.chat).unwrap().owner,
            turn: Turn::Idle,
            confidence: Confidence::Confirmed,
            connection: Connection::Connected,
            activity: None,
            active_agents: 0,
            capabilities: Default::default(),
            source: Some(source.identity),
            sequence: source.sequence,
        };
        assert_eq!(states.project(&self.chat, shown).turn, Turn::Idle);
    }

    /// What buzzed the phone once `secs` have gone by.
    async fn buzzes_after(&mut self, secs: u64) -> Vec<String> {
        sleep(Duration::from_secs(secs)).await;
        self.phone.buzzes().await
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// A phone's notification shade, kept the way the app keeps it: an alert takes
/// the slot its tag names and buzzes, and one that is read or dismissed
/// anywhere is taken down by its id.
struct Phone {
    stream: Subscription,
    shade: BTreeMap<String, Value>,
}

impl Phone {
    /// Take in everything sent so far; the bodies of what buzzed.
    async fn buzzes(&mut self) -> Vec<String> {
        let mut buzzed = Vec::new();
        while let Ok(sent) =
            tokio::time::timeout(Duration::from_millis(100), self.stream.next()).await
        {
            let sent = sent.expect("the stream stays open");
            let slot = sent.data["tag"].as_str().unwrap_or_default().to_owned();
            if sent.event == "notify" {
                buzzed.push(sent.data["body"].as_str().unwrap().to_owned());
                self.shade.insert(slot, sent.data);
            } else if sent.event == "state"
                && (sent.data["read"] == true || sent.data["dismissed"] == true)
            {
                let id = &sent.data["notificationId"];
                self.shade.retain(|_, shown| shown["notificationId"] != *id);
            }
        }
        buzzed
    }

    fn shows(&self) -> Vec<&str> {
        let bodies = self.shade.values().map(|shown| &shown["body"]);
        bodies.filter_map(Value::as_str).collect()
    }
}

fn own_folder() -> PathBuf {
    let root = std::env::temp_dir().join(format!("pulse-alerts-{}", rand::random::<u64>()));
    std::fs::create_dir_all(root.join("sessions")).unwrap();
    root
}

/// Every path the daemon might use, in the test's own folder.
fn paths_under(root: &Path) -> paths::Paths {
    let at = |name: &str| root.join(name);
    paths::Paths {
        config_file: at("config.toml"),
        state_dir: at("state"),
        token_file: at("token"),
        vapid_file: at("vapid.json"),
        push_file: at("push.json"),
        log_dir: at("logs"),
        runtime_file: at("daemon.json"),
        plugins_dir: at("plugins"),
        plugins_state_file: at("plugins.json"),
        sessions_root: at("sessions"),
        omp_sessions_root: Ok(at("sessions")),
        home: root.to_path_buf(),
    }
}

/// `process` told apart from any other by its pid and start time.
fn owner(kind: SourceKind, process: u64) -> SourceIdentity {
    SourceIdentity {
        kind,
        source_id: process,
        binding_epoch: 1,
        pid: Some(1_000_000 + process as i32),
        process_start: Some(process),
    }
}

fn reply(text: &str) -> Value {
    json!({"type": "message_end", "message": {"role": "assistant", "stopReason": "stop",
        "content": [{"type": "text", "text": text}]}})
}

fn stops_with_background_work() -> Value {
    json!({"type": "agent_end", "isTerminal": false, "yielded": true, "awaitingAsyncWork": true})
}

fn turn_ends() -> Value {
    json!({"type": "agent_end", "isTerminal": true, "yielded": true})
}

fn asks(id: &str) -> Value {
    json!({"type": "extension_ui_request", "id": id, "method": "confirm", "title": id})
}

/// The answer a phone gave has reached the daemon's own agent.
fn answered_on_a_phone(id: &str) -> Value {
    json!({"type": "extension_ui_response_ack", "id": id, "phase": "handoff"})
}

/// Answered at the computer, or given up on.
fn withdrawn(id: &str) -> Value {
    json!({"type": "extension_ui_request", "method": "cancel", "targetId": id})
}

const NOTHING: [&str; 0] = [];

/// An agent that left a dev server running stopped without a word: its turn
/// never ends, and only the end of a turn was told.
#[tokio::test]
async fn an_event_is_let_go_of_once_the_router_has_read_it() {
    let daemon = Daemon::new();
    let state = &daemon.state;
    let (events, router) = broadcast::channel(16);
    let listen = {
        let events = events.clone();
        move || events.subscribe()
    };
    let supervisor = omp_pulse::task::spawn(supervise_router(
        router,
        listen,
        broadcast::channel(1).0,
        Arc::clone(&state.hub),
        Arc::clone(&daemon.delta),
        Arc::clone(&state.push),
        Arc::clone(state),
    ));
    // Once the first is read, the router runs and whoever else listens is there.
    for _ in 0..2 {
        let stopped = ChildEvent::Stopped {
            session: String::new(),
            why: String::new(),
            source: None,
        };
        assert!(events.send(stopped).is_ok());
        let read = async {
            while !events.is_empty() {
                sleep(Duration::from_millis(5)).await;
            }
        };
        let read = tokio::time::timeout(Duration::from_secs(5), read).await;
        assert!(read.is_ok(), "an event that was read is still kept");
    }
    supervisor.abort();
}

#[tokio::test(start_paused = true)]
async fn an_agent_that_stops_with_background_work_running_is_told_once() {
    let mut daemon = Daemon::new();
    daemon.send(json!({"type": "agent_start"}));
    daemon.send(reply("The dev server is up."));
    daemon.send(stops_with_background_work());
    assert_eq!(daemon.buzzes_after(119).await, NOTHING);
    assert_eq!(
        daemon.buzzes_after(1).await,
        ["Background work is still running. The dev server is up."]
    );
    assert_eq!(daemon.buzzes_after(24 * 3600).await, NOTHING);

    // Its end is the end of the turn, and is told like any other.
    daemon.send(turn_ends());
    assert_eq!(daemon.buzzes_after(0).await, ["The dev server is up."]);

    // Work that is done within the two minutes is told as the end of the turn
    // and nothing else; work that wakes the agent is not told at all.
    daemon.send(json!({"type": "agent_start"}));
    daemon.send(reply("The tests are running."));
    daemon.send(stops_with_background_work());
    assert_eq!(daemon.buzzes_after(60).await, NOTHING);
    daemon.send(json!({"type": "agent_start"}));
    assert_eq!(daemon.buzzes_after(200).await, NOTHING);
    daemon.send(reply("The tests pass."));
    daemon.send(stops_with_background_work());
    assert_eq!(daemon.buzzes_after(60).await, NOTHING);
    daemon.send(turn_ends());
    assert_eq!(daemon.buzzes_after(200).await, ["The tests pass."]);
}

/// A new daemon hears about every chat that is waiting as its desktops link up
/// again. None of that is new, and an update must not buzz once per dev server.
/// The end of that work is, also when an idle desktop is all that shows it.
#[tokio::test(start_paused = true)]
async fn a_restarted_daemon_says_nothing_about_old_waits() {
    let idle = json!({"type": "agent_end", "isTerminal": false, "bridgeResumed": true});
    for end in [turn_ends(), idle] {
        let mut daemon = Daemon::new();
        daemon.owner = owner(SourceKind::Desktop, 2);
        let mut resumed = stops_with_background_work();
        resumed["bridgeResumed"] = json!(true);
        daemon.send(resumed);
        assert_eq!(daemon.buzzes_after(24 * 3600).await, NOTHING);
        daemon.send(end);
        assert_eq!(daemon.buzzes_after(0).await, ["agent finished"]);
    }
}

/// The second question of a chat was swallowed when it came within half a
/// minute of the first, and the agent waited for an answer nobody knew of.
#[tokio::test(start_paused = true)]
async fn a_second_question_is_told() {
    for answered in [answered_on_a_phone, withdrawn] {
        let mut daemon = Daemon::new();
        daemon.send(json!({"type": "agent_start"}));
        daemon.send(asks("Deploy?"));
        assert_eq!(daemon.buzzes_after(5).await, ["Deploy?"]);
        daemon.send(answered("Deploy?"));
        daemon.send(asks("To staging?"));
        assert_eq!(daemon.buzzes_after(5).await, ["To staging?"]);

        // Two at once are one interruption, until the first is answered.
        daemon.send(asks("And tag it?"));
        assert_eq!(daemon.buzzes_after(5).await, NOTHING);
        daemon.send(answered("To staging?"));
        assert_eq!(daemon.buzzes_after(5).await, ["And tag it?"]);
        assert_eq!(daemon.phone.shows(), ["And tag it?"]);
    }
}

/// A question stayed on every phone after it had been answered.
#[tokio::test(start_paused = true)]
async fn an_answered_question_leaves_the_phone() {
    for answered in [answered_on_a_phone, withdrawn] {
        let mut daemon = Daemon::new();
        daemon.send(json!({"type": "agent_start"}));
        daemon.send(asks("Deploy?"));
        assert_eq!(daemon.buzzes_after(300).await, ["Deploy?"]);
        assert_eq!(daemon.phone.shows(), ["Deploy?"]);
        daemon.send(answered("Deploy?"));
        assert_eq!(daemon.buzzes_after(5).await, NOTHING);
        assert_eq!(daemon.phone.shows(), NOTHING);
    }
}

/// omp says nothing about each question that goes with its turn or its process.
#[tokio::test(start_paused = true)]
async fn a_question_leaves_the_phone_with_whoever_asked_it() {
    for gone in ["turn", "agent", "chat", "events"] {
        let mut daemon = Daemon::new();
        daemon.send(json!({"type": "agent_start"}));
        daemon.send(asks("Deploy?"));
        assert_eq!(daemon.buzzes_after(5).await, ["Deploy?"], "{gone}");
        match gone {
            "turn" => daemon.send(json!({"type": "prompt_result", "status": "error"})),
            "agent" => daemon.agent_dies(),
            "chat" => daemon.send(json!({"type": "session_binding_retired"})),
            // The answer was among what the router missed.
            _ => daemon.loses_events().await,
        }
        assert_eq!(daemon.buzzes_after(5).await, NOTHING, "{gone}");
        assert_eq!(daemon.phone.shows(), NOTHING, "{gone}");
    }
}

/// The end of the turn was among what the router missed, and nobody asked how
/// the run stood.
#[tokio::test(start_paused = true)]
async fn a_turn_that_ended_among_lost_events_is_told() {
    let mut daemon = Daemon::new();
    daemon.send(json!({"type": "agent_start"}));
    daemon.loses_events().await;
    assert_eq!(daemon.buzzes_after(5).await, NOTHING);
    // Nothing runs the chat any more.
    assert_eq!(daemon.buzzes_after(5).await, ["agent finished"]);

    // The end was still to come, and says it better.
    daemon.send(json!({"type": "agent_start"}));
    daemon.loses_events().await;
    daemon.send(reply("Tests pass."));
    daemon.send(turn_ends());
    assert_eq!(daemon.buzzes_after(3600).await, ["Tests pass."]);
}

/// A phone that loads the chat just then is shown how it stands, ahead of the
/// events that say so. Those were dropped, and the alert with them. The turn was
/// also still written down as running, and was called cut off when its agent or
/// the daemon went, hours later.
#[tokio::test(start_paused = true)]
async fn a_turn_that_ends_as_a_phone_opens_the_chat_is_told() {
    let mut daemon = Daemon::new();
    // As a transcript looks before the last reply is in it.
    let asked = json!({"type": "message", "message": {"role": "user", "content": "go"}});
    std::fs::write(&daemon.chat, format!("{asked}\n")).unwrap();
    daemon.send(json!({"type": "agent_start"}));
    daemon.send(reply("Tests pass."));
    let end = daemon.stamp();
    let settled = daemon.stamp();
    daemon.is_shown_at_rest();
    for (event, source) in [
        (turn_ends(), end),
        (json!({"type": "session_settled"}), settled),
    ] {
        daemon.route(ChildEvent::Event {
            session: daemon.chat.clone(),
            event,
            source: Some(source),
        });
    }
    assert_eq!(daemon.buzzes_after(3600).await, ["Tests pass."]);
    daemon.agent_dies();
    assert_eq!(daemon.buzzes_after(5).await, NOTHING);

    // One that nobody was shown the end of is.
    daemon.owner = owner(SourceKind::Child, 2);
    daemon.send(json!({"type": "agent_start"}));
    daemon.agent_dies();
    assert_eq!(
        daemon.buzzes_after(5).await,
        ["The agent stopped while it was working."]
    );
}

/// The background work of an agent dies with it, and nobody was told that the
/// agent would never go on.
#[tokio::test(start_paused = true)]
async fn background_work_that_dies_with_its_agent_is_told() {
    let waits = |daemon: &mut Daemon| {
        daemon.send(json!({"type": "agent_start"}));
        daemon.send(reply("The dev server is up."));
        daemon.send(stops_with_background_work());
        daemon.send(json!({"type": "prompt_result", "sessionSettled": false}));
    };
    let mut daemon = Daemon::new();
    waits(&mut daemon);
    assert_eq!(daemon.buzzes_after(120).await.len(), 1);
    daemon.agent_dies();
    assert_eq!(
        daemon.buzzes_after(5).await,
        ["The agent stopped, and its background work with it."]
    );

    // Not when it was done by then, whoever heard of that.
    for over in ["done", "done as a phone opened the chat", "events", "agent"] {
        let mut daemon = Daemon::new();
        waits(&mut daemon);
        let done = json!({"type": "session_settled"});
        match over {
            "done" => daemon.send(done),
            "events" => daemon.loses_events().await,
            "agent" => {
                let source = Some(daemon.stamp());
                daemon.route(ChildEvent::Stopped {
                    session: daemon.chat.clone(),
                    why: "idle".into(),
                    source,
                });
            }
            _ => {
                let source = daemon.stamp();
                daemon.is_shown_at_rest();
                daemon.route(ChildEvent::Event {
                    session: daemon.chat.clone(),
                    event: done,
                    source: Some(source),
                });
            }
        }
        daemon.buzzes_after(20).await;
        daemon.agent_dies();
        assert_eq!(daemon.buzzes_after(5).await, NOTHING, "{over}");
    }
}

/// A finished turn is held back while someone uses the computer. Nobody was
/// told of it when the daemon was killed within that half minute. It is no news
/// on Monday when that was on Friday, and the app lists it all the same.
#[tokio::test(start_paused = true)]
async fn a_turn_that_was_held_back_is_told_by_the_next_daemon() {
    for (minutes, told) in [(9, &["Tests pass."][..]), (11, &NOTHING)] {
        let mut daemon = Daemon::at_a_computer(|| Some(Duration::ZERO));
        daemon.owner = owner(SourceKind::Desktop, 2);
        daemon.send(reply("Tests pass."));
        daemon.send(turn_ends());
        assert_eq!(daemon.buzzes_after(5).await, NOTHING);
        let mut daemon = daemon.killed(Duration::from_secs(60 * minutes));
        assert_eq!(daemon.buzzes_after(5).await, told, "{minutes} minutes");
        let mut daemon = daemon.killed(Duration::ZERO);
        assert_eq!(daemon.buzzes_after(5).await, NOTHING);
        let listed = daemon.state.push.inbox().unread(push::KIND_AGENT_END);
        assert_eq!(listed.len(), 1, "{minutes} minutes");
    }
}
