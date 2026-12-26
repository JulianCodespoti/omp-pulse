use super::*;
use crate::omp::child::tests::{open, scripted::Scripted};
use std::path::Path;

async fn eventually(what: &str, holds: impl Fn() -> bool) {
    let wait = async {
        while !holds() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), wait)
        .await
        .unwrap_or_else(|_| panic!("never: {what}"));
}

fn new_chat(omp: &Scripted) -> String {
    omp.manager
        .name_chat(omp.home(), None, StartWith::default())
}

fn chats(omp: &Scripted) -> usize {
    session_files(&Path::new(omp.home()).join("sessions"))
}

fn session_files(folder: &Path) -> usize {
    std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| match entry.path() {
            path if path.is_dir() => session_files(&path),
            path => usize::from(path.extension().is_some_and(|it| it == "jsonl")),
        })
        .sum()
}

#[tokio::test]
async fn the_agent_that_waits_takes_the_next_new_chat() {
    let omp = Scripted::new("spare-used", 2);
    omp.manager.keep_ready(omp.home());
    omp.reads("get_state").await;
    // Said again while the person writes. It is the same one.
    omp.manager.keep_ready(omp.home());
    assert_eq!(chats(&omp), 0, "nobody has begun a chat");
    assert_eq!(omp.manager.live_count(), 0);

    let chat = new_chat(&omp);
    omp.send(&chat, "c1").await.unwrap();
    assert!(omp.manager.has_child(&chat));
    assert_eq!(omp.calls("negotiate_protocol").len(), 1);
    assert!(!omp.manager.has_spare());
    // It is an agent like any other from here: stopped, it frees its slot.
    omp.manager.shutdown().await;
    omp.gone().await;
}

#[tokio::test]
async fn a_message_sent_during_the_boot_waits_for_that_boot() {
    let omp = Scripted::new("spare-booting", 2);
    omp.hold("negotiate_protocol");
    omp.manager.keep_ready(omp.home());
    let chat = new_chat(&omp);
    let sending = tokio::spawn({
        let (manager, chat) = (Arc::clone(&omp.manager), chat.clone());
        async move { crate::omp::child::tests::send(&manager, &chat, "c1").await }
    });
    eventually("the message took the spare", || !omp.manager.has_spare()).await;
    omp.reads("negotiate_protocol").await;
    omp.release("negotiate_protocol");
    sending.await.unwrap().unwrap();
    assert_eq!(omp.calls("negotiate_protocol").len(), 1);
}

#[tokio::test]
async fn the_spare_says_the_commands_so_that_no_agent_is_started_to_ask() {
    let omp = Scripted::new("spare-commands", 2);
    omp.hold("negotiate_protocol");
    omp.manager.keep_ready(omp.home());
    omp.reads("negotiate_protocol").await;
    let asked = tokio::spawn({
        let (manager, cwd) = (Arc::clone(&omp.manager), omp.home().to_string());
        async move { manager.catalogue_rpc(&cwd, "get_available_commands").await }
    });
    omp.release("negotiate_protocol");
    asked.await.unwrap().unwrap();
    assert_eq!(omp.calls("get_available_commands").len(), 1);
    assert_eq!(omp.calls("negotiate_protocol").len(), 1);
}

#[tokio::test]
async fn a_sender_that_leaves_during_the_boot_frees_the_slot() {
    let omp = Scripted::new("spare-left", 1);
    omp.hold("negotiate_protocol");
    omp.manager.keep_ready(omp.home());
    let chat = new_chat(&omp);
    {
        let sending = open(&omp.manager, &chat);
        tokio::pin!(sending);
        while omp.manager.has_spare() {
            assert!(futures_util::poll!(&mut sending).is_pending());
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    omp.release("negotiate_protocol");
    omp.gone().await;
}

#[tokio::test]
async fn a_spare_never_costs_a_chat_its_agent() {
    let omp = Scripted::new("spare-yields", 1);
    omp.manager.keep_ready(omp.home());
    omp.reads("get_state").await;
    let session = omp.session(1, "a", json!({}), &["t1"]);
    let elsewhere = omp.other_project();
    let other = json!({"cwd": elsewhere});
    std::fs::write(&session, omp.content(1, "a", other, &["t1"])).unwrap();
    open(&omp.manager, &session).await.unwrap();
    assert!(!omp.manager.has_spare(), "the only slot was needed");
    assert_eq!(omp.calls("negotiate_protocol").len(), 2);

    // Whoever waits for an agent is told to try while there is a spare.
    omp.manager.keep_ready(omp.home());
    assert!(!omp.manager.has_spare(), "no slot for one");

    // And none is started where that would take a slot from a chat in use.
    let on_screen = Arc::new(AtomicBool::new(true));
    let watching = Arc::clone(&on_screen);
    omp.manager
        .set_viewers(Arc::new(move |_| watching.load(Ordering::SeqCst)));
    let agent = omp.manager.child(&session).unwrap();
    omp.manager.keep_ready(omp.home());
    assert!(!omp.manager.has_spare(), "it has only just started");
    agent.spawned_at.store(0, Ordering::SeqCst);
    omp.manager.keep_ready(omp.home());
    assert!(!omp.manager.has_spare(), "somebody looks at it");
    on_screen.store(false, Ordering::SeqCst);
    agent.streaming.store(true, Ordering::SeqCst);
    omp.manager.keep_ready(omp.home());
    assert!(!omp.manager.has_spare(), "it is at work");
    assert!(omp.manager.has_child(&session));

    // The message itself would take this one.
    agent.streaming.store(false, Ordering::SeqCst);
    omp.manager.keep_ready(omp.home());
    assert!(!omp.manager.has_child(&session));
    let chat = new_chat(&omp);
    omp.send(&chat, "c1").await.unwrap();
    assert_eq!(omp.calls("negotiate_protocol").len(), 3);
}

/// A message that waits asks `can_admit` before it tries. With the last slot taken
/// by a spare and every chat at work it waited on, for as long as a draft was open.
#[tokio::test]
async fn a_message_that_waits_gets_the_slot_of_the_spare() {
    let omp = Scripted::new("spare-waited", 2);
    let busy = omp.session(1, "a", json!({}), &["t1"]);
    open(&omp.manager, &busy).await.unwrap();
    let agent = omp.manager.child(&busy).unwrap();
    agent.streaming.store(true, Ordering::SeqCst);
    omp.manager.keep_ready(omp.home());
    assert!(omp.manager.has_spare());

    let waiting = omp.session(2, "b", json!({"cwd": omp.other_project()}), &["t1"]);
    assert!(omp.manager.can_admit(&waiting));
    omp.send(&waiting, "c1").await.unwrap();
    assert!(omp.manager.has_child(&busy));
}

#[tokio::test]
async fn a_spare_goes_when_nobody_writes_or_memory_is_short() {
    let omp = Scripted::new("spare-goes", 2);
    let wait = Duration::from_secs(omp.manager.config.child_unwatched_secs);
    omp.manager.keep_ready(omp.home());
    omp.manager.tend_spare(false);
    assert!(omp.manager.has_spare());
    if let Some(spare) = lock_poisoned(&omp.manager.spare).as_mut() {
        spare.wanted = Instant::now().checked_sub(wait).unwrap();
    }
    omp.manager.tend_spare(false);
    assert!(!omp.manager.has_spare());
    omp.gone().await;

    omp.manager.keep_ready(omp.home());
    omp.reads("get_state").await;
    omp.manager.tend_spare(true);
    omp.gone().await;
    assert_eq!(chats(&omp), 0);
}

#[tokio::test]
async fn a_chat_in_another_folder_does_not_take_the_spare() {
    let omp = Scripted::new("spare-folder", 3);
    omp.manager.keep_ready(omp.home());
    omp.reads("get_state").await;
    let elsewhere = omp.other_project();
    let chat = omp
        .manager
        .name_chat(elsewhere.to_str().unwrap(), None, StartWith::default());
    omp.send(&chat, "c1").await.unwrap();
    assert!(omp.manager.has_spare());
    // The person changed the project: the one for the old folder is no use.
    omp.manager.keep_ready(elsewhere.to_str().unwrap());
    eventually("a spare in the new folder", || {
        omp.calls("negotiate_protocol").len() == 3
    })
    .await;
    let next = new_chat(&omp);
    omp.send(&next, "c2").await.unwrap();
    assert!(omp.manager.has_spare(), "that one is for the other folder");
}

#[tokio::test]
async fn a_spare_that_died_is_not_given_to_a_chat() {
    let omp = Scripted::new("spare-died", 2);
    omp.manager.keep_ready(omp.home());
    omp.reads("get_state").await;
    let dead = lock_poisoned(&omp.manager.spare)
        .as_ref()
        .and_then(|spare| spare.child.get().cloned())
        .unwrap();
    // SAFETY: a process this test has just started.
    unsafe { libc::kill(dead.pid, libc::SIGKILL) };
    let chat = new_chat(&omp);
    omp.send(&chat, "c1").await.unwrap();
    assert_ne!(omp.manager.child(&chat).unwrap().pid, dead.pid);
}

#[tokio::test]
async fn a_spare_lost_during_open_must_not_cost_the_first_send_or_repeat_it() {
    for command in ["switch_session", "prompt"] {
        let omp = Scripted::new("spare-lost", 1);
        omp.hold(command);
        omp.manager.keep_ready(omp.home());
        omp.reads("get_state").await;
        let spare = lock_poisoned(&omp.manager.spare)
            .as_ref()
            .and_then(|spare| spare.child.get().cloned())
            .unwrap();
        let chat = new_chat(&omp);
        let crash = async {
            omp.reads(command).await;
            let owner = spare.physical.as_ref().unwrap();
            assert!(owner.request_stop(|process| process.start_kill().is_ok()));
            eventually("the spare gave up its slot", || owner.reaped()).await;
            omp.release(command);
        };
        let (sent, ()) = tokio::join!(omp.send(&chat, "c1"), crash);
        if command == "switch_session" {
            assert!(sent.is_ok(), "lost before dispatch: {sent:?}");
            assert_eq!(omp.calls("negotiate_protocol").len(), 2);
            assert_ne!(omp.manager.child(&chat).unwrap().pid, spare.pid);
        } else {
            // No receipt is not proof of non-delivery.
            assert!(matches!(sent, Err(DispatchError::Unconfirmed(_))));
            assert_eq!(omp.calls("negotiate_protocol").len(), 1);
        }
        assert_eq!(omp.calls("prompt"), ["pulse-prompt:c1"]);
        assert_eq!(chats(&omp), 1);
        omp.manager.shutdown().await;
        omp.gone().await;
    }

    // A live agent that refuses to switch is not a crash.
    let omp = Scripted::new("spare-refusal", 1);
    omp.manager.keep_ready(omp.home());
    omp.refuse("switch_session", true);
    let sent = omp.send(&new_chat(&omp), "c1").await;
    assert!(matches!(sent, Err(DispatchError::Unsent(e)) if e.contains("no switch_session today")));
    assert_eq!(omp.calls("negotiate_protocol").len(), 1);
    assert!(omp.calls("prompt").is_empty());
    omp.gone().await;
}
