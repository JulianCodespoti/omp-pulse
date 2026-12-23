//! Another process takes a session while an agent of ours is on its way to it.
//! Each test puts the takeover at a different point between the first ownership
//! check and the first write.

use super::*;
use crate::omp::child::tests::{played::Omp, scripted::Scripted};
use crate::omp::desktop::tests::Linked;
use crate::terminal::handoff::Claim;

fn opening(omp: &Scripted, session: &str) -> tokio::task::JoinHandle<Result<(), String>> {
    let manager = Arc::clone(&omp.manager);
    let path = session.to_string();
    tokio::spawn(async move { open(&manager, &path).await.map(drop) })
}

/// Open `session` and take it over while omp works on `during`.
async fn opened_across<T>(
    omp: &Scripted,
    session: &str,
    during: &str,
    take: impl FnOnce() -> T,
) -> (Result<(), String>, T) {
    omp.hold(during);
    let opening = opening(omp, session);
    omp.reads(during).await;
    let taken = take();
    omp.release(during);
    (opening.await.unwrap(), taken)
}

fn assert_refused(omp: &Scripted, session: &str, opened: Result<(), String>) {
    let error = opened.expect_err("the session has another writer");
    assert!(
        crate::authority::guard::owned_by_terminal(&error),
        "{error}"
    );
    assert!(!omp.manager.has_child(session));
    assert_eq!(omp.manager.live_count(), 0, "the agent is gone");
}

#[tokio::test]
async fn a_desktop_that_links_while_the_agent_starts_keeps_its_file_unopened() {
    let omp = Scripted::new("takeover-boot", 2);
    let session = omp.session(1, "a", json!({}), &["t1"]);
    let (opened, _desktop) = opened_across(&omp, &session, "negotiate_protocol", || {
        Linked::to(&session)
    })
    .await;
    assert_refused(&omp, &session, opened);
    assert!(omp.calls("switch_session").is_empty());
}

#[tokio::test]
async fn a_desktop_that_links_while_omp_opens_the_file_stays_its_only_writer() {
    let omp = Scripted::new("takeover-switch", 2);
    let session = omp.session(1, "a", json!({}), &["t1"]);
    let before = std::fs::read(&session).unwrap();
    let (opened, _desktop) =
        opened_across(&omp, &session, "switch_session", || Linked::to(&session)).await;
    assert_refused(&omp, &session, opened);
    // Not even the line omp adds as it exits: the desktop's omp would find its
    // file changed and leave it for a copy.
    omp.gone().await;
    assert_eq!(std::fs::read(&session).unwrap(), before);
}

#[tokio::test]
async fn a_chat_being_moved_to_the_computer_gets_no_agent_of_ours() {
    for during in ["negotiate_protocol", "switch_session"] {
        let omp = Scripted::new("takeover-handoff", 2);
        let session = omp.session(1, "a", json!({}), &["t1"]);
        let (opened, _claim) = opened_across(&omp, &session, during, || Claim::new(&session)).await;
        assert_refused(&omp, &session, opened);
    }
}

/// A plain terminal omp has no link. Only the process scan finds it.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_terminal_that_opens_the_chat_while_the_agent_starts_keeps_its_file_unopened() {
    let omp = Scripted::new("takeover-terminal", 2);
    let session = omp.session(1, "a", json!({}), &["t1"]);
    // The scan goes by the name of the binary, so this has to be called omp.
    let binary = std::path::Path::new(&session).with_file_name("omp");
    std::fs::copy("/bin/cat", &binary).unwrap();
    let (opened, terminal) = opened_across(&omp, &session, "negotiate_protocol", || {
        std::process::Command::new(&binary)
            .args([&session, "-"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap()
    })
    .await;
    assert_refused(&omp, &session, opened);
    assert!(omp.calls("switch_session").is_empty());
    let mut terminal = terminal;
    terminal.kill().unwrap();
    terminal.wait().unwrap();
}

/// The link retires our agent a moment after it appears. A message written in
/// between would start a turn that is cut with the agent.
#[tokio::test]
async fn nothing_is_sent_to_an_agent_whose_chat_a_desktop_has_just_linked() {
    let omp = Scripted::new("takeover-write", 2);
    let session = omp.session(1, "a", json!({}), &["t1"]);
    open(&omp.manager, &session).await.unwrap();
    let desktop = Linked::to(&session);
    let refused = omp.send(&session, "c1").await;
    assert!(
        matches!(&refused, Err(DispatchError::Unsent(e))
            if crate::authority::guard::owned_by_terminal(e)),
        "{refused:?}"
    );
    assert!(omp.calls("prompt").is_empty());
    // Reads are answered, and so is a send once the desktop has left.
    omp.manager
        .rpc(&Chat::row(&session), "get_state", Value::Null)
        .await
        .unwrap();
    drop(desktop);
    omp.send(&session, "c2").await.unwrap();
    assert_eq!(omp.calls("prompt"), ["pulse-prompt:c2"]);
}

#[tokio::test]
async fn a_desktop_that_links_while_an_idle_agent_is_reused_stays_the_only_writer() {
    let omp = Scripted::new("takeover-retarget", 1);
    let first = omp.session(1, "w", json!({}), &["w1"]);
    open(&omp.manager, &first).await.unwrap();
    let session = omp.session(2, "a", json!({}), &["t1"]);
    let switches = omp.calls("switch_session").len();
    omp.hold("switch_session");
    let opening = opening(&omp, &session);
    tokio::time::timeout(Duration::from_secs(20), async {
        while omp.calls("switch_session").len() == switches {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the idle agent is told to switch");
    let _desktop = Linked::to(&session);
    omp.release("switch_session");
    assert_refused(&omp, &session, opening.await.unwrap());
}

/// The terminal that holds a chat is back on its link a moment after a daemon
/// restart. Until then only omp's lease shows that it is there.
#[tokio::test]
async fn a_held_chat_goes_to_the_terminal_that_links_in_time() {
    for warm in [false, true] {
        let omp = Scripted::new("takeover-lease-link", 1);
        let first = omp.session(1, "w", json!({}), &["w1"]);
        if warm {
            open(&omp.manager, &first).await.unwrap();
        }
        let switches = omp.calls("switch_session").len();
        let asked = omp.calls("get_session_lease").len();
        let session = omp.session(2, "a", json!({}), &["t1"]);
        omp.held_elsewhere(Some("a"));
        let opening = opening(&omp, &session);
        tokio::time::timeout(Duration::from_secs(20), async {
            while omp.calls("get_session_lease").len() == asked {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("omp is asked about the lease");
        let _desktop = Linked::to(&session);
        let refused = opening.await.unwrap().unwrap_err();
        assert!(crate::authority::guard::owned_by_terminal(&refused));
        assert_eq!(omp.calls("switch_session").len(), switches);
        assert_eq!(omp.manager.has_child(&first), warm, "nobody else paid");
    }
}

/// The terminal's time starts when omp says that the chat is held. An answer
/// that took as long left it none, and the message went on in a copy.
#[tokio::test]
async fn a_slow_answer_leaves_the_terminal_its_time_to_link() {
    let files = Scripted::new("takeover-lease-slow", 1);
    let session = files.session(1, "a", json!({}), &["t1"]);
    let omp = Omp::new();
    let switching = tokio::spawn({
        let (manager, session) = (Arc::clone(&omp.manager), session.clone());
        async move {
            let chat = Chat::act(&manager, &session).await;
            manager.retarget_idle(&chat, &session, "/synthetic").await
        }
    });
    let held = json!({"success": true, "data": {"held": ["a"], "unknown": []}});
    tokio::time::sleep(spawn::HOLDER_GRACE).await;
    omp.answer("get_session_lease", held.clone()).await;
    let asked_again = omp.answer("get_session_lease", held);
    tokio::time::timeout(Duration::from_secs(20), asked_again)
        .await
        .expect("it gives the terminal time, and asks again");
    let _desktop = Linked::to(&session);
    assert!(switching.await.unwrap().unwrap().is_none());
    assert!(omp.hosted(), "the agent stays with its own chat");
    omp.sends("c1").await.unwrap();
}

#[tokio::test]
async fn a_chat_that_comes_free_is_opened_itself() {
    let omp = Scripted::new("takeover-lease-free", 2);
    let session = omp.session(1, "a", json!({}), &["t1"]);
    omp.held_elsewhere(Some("a"));
    let opening = opening(&omp, &session);
    omp.reads("get_session_lease").await;
    assert!(omp.calls("switch_session").is_empty());
    omp.held_elsewhere(None);
    opening.await.unwrap().unwrap();
    assert!(omp.manager.has_child(&session));
    assert_eq!(omp.calls("switch_session").len(), 1);
}

/// Refusing here would lock the chat for as long as a forgotten terminal has it
/// open. omp goes on in a copy instead.
#[tokio::test]
async fn a_message_for_a_chat_that_stays_held_goes_on_in_a_copy() {
    let omp = Scripted::new("takeover-lease-held", 2);
    let session = omp.session(1, "a", json!({}), &["t1"]);
    omp.held_elsewhere(Some("a"));
    let copy = omp.path(2, "b");
    omp.moves_at(
        "switch_session",
        &copy,
        &omp.content(
            2,
            "b",
            json!({"parentSession": "a", "continuationOf": "a"}),
            &["t1"],
        ),
    );
    omp.send(&session, "c1").await.unwrap();
    assert!(omp.manager.has_child(&copy) && !omp.manager.has_child(&session));
    assert_eq!(omp.calls("prompt"), ["pulse-prompt:c1"]);
}

/// A copy is made for a message. The composer getting focus, or somebody
/// opening the settings, used to leave an empty one behind each time.
#[tokio::test]
async fn looking_at_a_held_chat_makes_no_copy_and_starts_one_agent_at_most() {
    let omp = Scripted::new("takeover-look", 2);
    let session = omp.session(1, "a", json!({}), &["t1"]);
    omp.held_elsewhere(Some("a"));
    for _ in 0..3 {
        let chat = Chat::look(&omp.manager, &session).await;
        let refused = omp.manager.open(&chat).await.unwrap_err();
        assert!(crate::authority::guard::owned_by_terminal(&refused));
    }
    assert!(omp.calls("switch_session").is_empty());
    assert_eq!(omp.calls("negotiate_protocol").len(), 1);
    assert_eq!(omp.manager.live_count(), 0);
    // What a person does there is tried each time: the other one may have left.
    omp.held_elsewhere(None);
    omp.manager.delete_session(&session).await.unwrap().unwrap();
}

/// The phone gave up while the agent was starting, and the agent takes no notice
/// of being told to stop. It has said that it owns the file, and the next
/// message was refused as if another program had it.
#[tokio::test]
async fn a_boot_nobody_waits_for_any_more_does_not_stand_in_the_way() {
    let omp = Scripted::new("takeover-cancelled", 1);
    let session = omp.session(1, "a", json!({}), &["t1"]);
    omp.stubborn();
    omp.hold("negotiate_protocol");
    let opening = opening(&omp, &session);
    omp.reads("negotiate_protocol").await;
    opening.abort();
    assert!(opening.await.unwrap_err().is_cancelled());
    omp.release("negotiate_protocol");
    omp.send(&session, "c1").await.unwrap();
    assert!(omp.manager.has_child(&session));
    assert_eq!(omp.calls("prompt"), ["pulse-prompt:c1"]);
}

#[tokio::test]
async fn an_agent_that_will_not_make_way_for_the_desktop_is_killed() {
    let omp = Scripted::new("takeover-stubborn", 1);
    let session = omp.session(1, "a", json!({}), &["t1"]);
    open(&omp.manager, &session).await.unwrap();
    omp.stubborn();
    let retired = omp
        .manager
        .retire_for_handoff(&session, Duration::from_millis(50))
        .await;
    assert!(matches!(retired, HandoffRetirement::NotExited));
    omp.gone().await;
}
