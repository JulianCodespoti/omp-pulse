use super::*;
use crate::omp::child::tests::{open, scripted::Scripted};

const TOLD: [&str; 5] = [
    "new_session",
    "switch_session",
    "set_model",
    "set_thinking_level",
    "prompt",
];

fn on_sonnet() -> StartWith {
    StartWith {
        model: Some(StartModel {
            provider: "anthropic".into(),
            id: "sonnet".into(),
        }),
        thinking_level: Some("high".into()),
        speed: None,
    }
}

fn header(file: &str) -> Value {
    let text = std::fs::read_to_string(file).unwrap();
    serde_json::from_str(text.lines().next().unwrap()).unwrap()
}

#[tokio::test]
async fn a_new_chat_gets_its_file_and_agent_with_the_first_message() {
    let omp = Scripted::new("fresh-first", 2);
    let chat = omp
        .manager
        .name_chat(omp.home(), None, StartWith::default());
    assert!(!Path::new(&chat).exists(), "nobody has written in it yet");
    assert!(omp.calls("negotiate_protocol").is_empty());

    omp.send(&chat, "c1").await.unwrap();
    let written = header(&chat);
    // The phone has the id from the name, and omp names its artifacts by the
    // one in the file.
    let name = Path::new(&chat).file_stem().unwrap().to_str().unwrap();
    assert!(name.ends_with(&format!("_{}", written["id"].as_str().unwrap())));
    assert_eq!(written["cwd"], omp.home());
    assert!(omp.manager.has_child(&chat));
    assert!(!omp.manager.is_fresh(&chat));
    // omp opens a file at the effort `auto`, and a new chat of its own at the
    // default one.
    assert_eq!(
        omp.told(&TOLD),
        ["switch_session", "set_thinking_level", "prompt"]
    );
    let row = Chat::row(&chat);
    let state = omp.manager.rpc(&row, "get_state", Value::Null).await;
    assert_eq!(state.unwrap()["configuredThinkingLevel"], "xhigh");

    // The second message starts nothing.
    omp.send(&chat, "c2").await.unwrap();
    assert_eq!(omp.told(&TOLD).len(), 4);
}

#[tokio::test]
async fn a_new_chat_is_on_the_chosen_model_before_its_first_message() {
    let omp = Scripted::new("fresh-model", 2);
    let chat = omp.manager.name_chat(omp.home(), None, on_sonnet());
    assert_eq!(
        omp.manager.fresh_model(&chat).unwrap(),
        json!({"model": {"provider": "anthropic", "id": "sonnet"}, "configuredThinkingLevel": "high"})
    );
    omp.send(&chat, "c1").await.unwrap();
    let told = omp.told(&TOLD);
    assert_eq!(told.last().unwrap(), "prompt", "{told:?}");
    let row = Chat::row(&chat);
    let state = omp.manager.rpc(&row, "get_state", Value::Null).await;
    let state = state.unwrap();
    assert_eq!(state["model"]["id"], "sonnet");
    assert_eq!(state["configuredThinkingLevel"], "high");
    assert!(omp.manager.fresh_model(&chat).is_none(), "omp says it now");
}

/// The chat is on the phone's screen by then. It has to say what is wrong, and
/// choosing another model in it has to be a way out.
#[tokio::test]
async fn a_model_that_omp_refuses_stops_the_message_and_not_the_look() {
    let omp = Scripted::new("fresh-refused", 2);
    let chat = omp.manager.name_chat(omp.home(), None, on_sonnet());
    omp.refuse("set_model", true);
    let refused = omp.send(&chat, "c1").await;
    assert!(
        matches!(&refused, Err(DispatchError::Unsent(e)) if e.contains("no set_model today")),
        "{refused:?}"
    );
    let look = Chat::look(&omp.manager, &chat).await;
    let state = omp.manager.rpc(&look, "get_state", Value::Null).await;
    assert_eq!(state.unwrap()["model"]["id"], "default");
    // Not on another model than the person chose, without a word.
    assert!(omp.send(&chat, "c1").await.is_err());
    assert!(omp.calls("prompt").is_empty());

    // Renaming and deleting it needs an agent, and no model.
    let row = Chat::row(&chat);
    let named = json!({"name": "Later"});
    omp.manager
        .rpc(&row, "set_session_name", named)
        .await
        .unwrap();

    omp.refuse("set_model", false);
    let act = Chat::act(&omp.manager, &chat).await;
    let other = json!({"provider": "anthropic", "modelId": "opus"});
    omp.manager.rpc(&act, "set_model", other).await.unwrap();
    omp.send(&chat, "c1").await.unwrap();
    let state = omp.manager.rpc(&row, "get_state", Value::Null).await;
    let state = state.unwrap();
    assert_eq!(state["model"]["id"], "opus");
    assert_eq!(state["configuredThinkingLevel"], "high", "chosen before");
}

/// The phone says that the model could not be changed. The message that waits
/// for an agent ran on omp's default then, which nobody had chosen.
#[tokio::test]
async fn a_choice_that_reaches_no_agent_changes_nothing() {
    let omp = Scripted::new("fresh-busy", 1);
    let session = omp.session(1, "a", json!({}), &["t1"]);
    open(&omp.manager, &session).await.unwrap();
    let agent = omp.manager.child(&session).unwrap();
    agent.streaming.store(true, Ordering::SeqCst);
    let chat = omp.manager.name_chat(omp.home(), None, on_sonnet());
    let act = Chat::act(&omp.manager, &chat).await;
    for (command, params) in [
        (
            "set_model",
            json!({"provider": "anthropic", "modelId": "opus"}),
        ),
        ("set_thinking_level", json!({"level": "low"})),
    ] {
        let refused = omp.manager.rpc(&act, command, params).await.unwrap_err();
        assert!(agents_busy_message(&refused).is_some(), "{refused}");
        assert_eq!(omp.manager.starts_with(&chat), Some(on_sonnet()));
    }
}

#[tokio::test]
async fn a_name_is_kept_for_the_phone_until_it_is_used() {
    let omp = Scripted::new("fresh-kept", 2);
    let manager = &omp.manager;
    let other = omp.other_project();
    let other = other.to_str().unwrap();
    let plain = StartWith::default();

    let chat = manager.name_chat(omp.home(), None, plain.clone());
    assert!(manager.keep_name(&chat, omp.home(), &on_sonnet()));
    assert_eq!(manager.starts_with(&chat), Some(on_sonnet()));
    assert!(!manager.keep_name(&chat, other, &plain), "another folder");
    omp.send(&chat, "c1").await.unwrap();
    assert!(
        !manager.keep_name(&chat, omp.home(), &plain),
        "it is in use"
    );

    // The phone knows only the folder that it asked for.
    let worktree = manager.name_chat(other, Some(omp.home()), plain.clone());
    assert!(manager.keep_name(&worktree, omp.home(), &plain));
    assert_eq!(manager.fresh_cwd(&worktree).as_deref(), Some(other));
}

#[tokio::test]
async fn a_name_outlives_the_daemon_with_what_the_chat_starts_with() {
    let omp = Scripted::new("fresh-restart", 2);
    let chat = omp.manager.name_chat(omp.home(), None, on_sonnet());
    let read = load(&omp.manager.config.state_dir);
    assert_eq!((&read[0].file, &read[0].start), (&chat, &on_sonnet()));

    // An update in place hands over the names alone, after the next daemon has
    // read the list. The person chose the model in between.
    lock_poisoned(&omp.manager.fresh).clear();
    omp.manager
        .take_fresh(vec![(chat.clone(), omp.home().to_string())]);
    assert_eq!(omp.manager.starts_with(&chat), Some(on_sonnet()));

    omp.send(&chat, "c1").await.unwrap();
    assert!(load(&omp.manager.config.state_dir).is_empty());

    // One that an older daemon opened, and did not cross off.
    let begun = omp.session(1, "a", json!({}), &["t1"]);
    omp.manager
        .take_fresh(vec![(begun.clone(), omp.home().into())]);
    omp.manager.name_chat(omp.home(), None, on_sonnet());
    let named = load(&omp.manager.config.state_dir);
    assert!(named.iter().all(|chat| chat.file != begun), "{named:?}");
}

/// Until somebody spoke in it, a reset of the Director was undone by a restart.
#[tokio::test]
async fn a_new_conversation_of_the_director_is_there_before_a_word_is_said() {
    let omp = Scripted::new("fresh-director", 2);
    let first = omp.manager.name_director();
    assert_eq!(header(&first)["cwd"], omp.home());
    let sessions = &omp.manager.config.sessions_root;
    let found = jsonl::latest_director_session(sessions).unwrap();
    assert_eq!(follow::canonical(&found.to_string_lossy()), first);
}

#[tokio::test]
async fn opening_a_new_chat_again_does_not_write_it_again() {
    let omp = Scripted::new("fresh-written", 2);
    let chat = omp
        .manager
        .name_chat(omp.home(), None, StartWith::default());
    omp.refuse("switch_session", true);
    assert!(open(&omp.manager, &chat).await.is_err());
    let made = std::fs::read_to_string(&chat).unwrap();
    omp.refuse("switch_session", false);
    omp.gone().await;
    open(&omp.manager, &chat).await.unwrap();
    assert!(std::fs::read_to_string(&chat).unwrap().starts_with(&made));
}
