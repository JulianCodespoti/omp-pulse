use super::*;

fn temp_path() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("omp-pulse-inbox-{}", rand::random::<u64>()));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("notifications.json")
}

fn payload(n: usize) -> Value {
    json!({
        "title": "T",
        "body": format!("body {n}"),
        "sessionPath": "/s/one.jsonl",
        "kind": "agent_end",
        "tag": "omp-agent_end-1",
    })
}

fn id_of(view: &Value) -> String {
    view["notificationId"].as_str().unwrap().to_string()
}

async fn next(sub: &mut Subscription) -> Delivery {
    tokio::time::timeout(Duration::from_millis(500), sub.next())
        .await
        .expect("a delivery was owed")
        .expect("stream open")
}

async fn assert_quiet(sub: &mut Subscription) {
    let more = tokio::time::timeout(Duration::from_millis(100), sub.next()).await;
    assert!(more.is_err(), "nothing more was owed: {more:?}");
}

/// Identity, sequence and state are what a restart must not change: clients
/// persist a `daemonId` and a cursor, and a counter that restarted would
/// silence every new notification below a stale cursor.
#[tokio::test]
async fn identity_sequence_and_state_survive_a_restart() {
    let path = temp_path();
    let first = Inbox::open(path.clone());
    let daemon_id = first.daemon_id();
    let a = id_of(&first.record(payload(1)).await.unwrap());
    let b = id_of(&first.record(payload(2)).await.unwrap());
    first
        .acknowledge(&daemon_id, std::slice::from_ref(&a), AckState::Read)
        .await
        .unwrap();
    let before = first.snapshot();
    drop(first);

    let second = Inbox::open(path);
    assert_eq!(second.daemon_id(), daemon_id);
    assert_eq!(
        second.snapshot(),
        before,
        "records, flags and cursor recovered"
    );
    let c = id_of(&second.record(payload(3)).await.unwrap());
    let rev = |id: &str| id.rsplit('-').next().unwrap().parse::<u64>().unwrap();
    assert!(rev(&c) > rev(&b) && rev(&b) > rev(&a), "ids keep ascending");
}

/// A daemon that never raised anything still presents one identity.
#[test]
fn an_idle_daemon_keeps_its_identity_across_restarts() {
    let path = temp_path();
    let id = Inbox::open(path.clone()).daemon_id();
    assert_eq!(Inbox::open(path).daemon_id(), id);
}

/// The first revision is wall-clock seeded, so a numeric `Last-Event-ID`
/// persisted by an older phone (also wall-clock seeded) stays below every id
/// this daemon will hand out.
#[tokio::test]
async fn a_new_inbox_numbers_above_ids_older_phones_hold() {
    let inbox = Inbox::memory();
    let view = inbox.record(payload(1)).await.unwrap();
    let rev: u64 = id_of(&view).rsplit('-').next().unwrap().parse().unwrap();
    assert!(rev > 1_600_000_000_000, "seeded from the clock: {rev}");
}

/// A question whose alert was replaced on the phone is told again once the later
/// one is answered. Clients alert for an id once, so it takes a new one, and it
/// never comes back to someone who has read it.
#[tokio::test]
async fn an_unread_notification_can_be_announced_again() {
    let inbox = Inbox::open(temp_path());
    let first = id_of(&inbox.record(payload(1)).await.unwrap());
    let second = id_of(&inbox.record(payload(2)).await.unwrap());
    let mut phone = inbox.subscribe(Mode::Inbox, Some(&inbox.cursor()));

    let again = inbox.announce(&first).await.unwrap().unwrap();
    assert_eq!(again["body"], "body 1");
    let told = next(&mut phone).await;
    assert_eq!((told.event, &told.data), ("notify", &again));
    let again = id_of(&again);
    let listed = inbox.snapshot();
    let listed: Vec<_> = listed["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .map(id_of)
        .collect();
    assert_eq!(listed, [second.clone(), again.clone()]);
    assert!(inbox.standing(&again).latest && !inbox.standing(&second).latest);

    inbox
        .acknowledge(
            &inbox.daemon_id(),
            std::slice::from_ref(&again),
            AckState::Read,
        )
        .await
        .unwrap();
    assert_eq!(next(&mut phone).await.event, "state");
    for gone in [&again, &first] {
        assert!(inbox.announce(gone).await.unwrap().is_none());
    }
    assert_quiet(&mut phone).await;
}

/// A question that was told again and then answered while a phone was away
/// stayed on it for good: the phone knows it by its first id only.
#[tokio::test]
async fn a_phone_that_was_away_takes_down_what_it_knows_by_an_older_id() {
    let inbox = Inbox::open(temp_path());
    let before = inbox.cursor();
    let mut id = id_of(&inbox.record(payload(1)).await.unwrap());
    let first = id.clone();
    let had_it = inbox.cursor();
    for _ in 0..2 {
        id = id_of(&inbox.announce(&id).await.unwrap().unwrap());
    }
    let settled = std::slice::from_ref(&id);
    inbox
        .acknowledge(&inbox.daemon_id(), settled, AckState::Dismissed)
        .await
        .unwrap();

    let mut phone = inbox.subscribe(Mode::Inbox, Some(&had_it));
    let gone = next(&mut phone).await;
    assert_eq!((gone.event, id_of(&gone.data)), ("state", first));
    assert_eq!(gone.data["dismissed"], true);
    assert_quiet(&mut phone).await;
    // One that never had it has nothing to take down.
    let mut phone = inbox.subscribe(Mode::Inbox, Some(&before));
    assert_quiet(&mut phone).await;
}

/// A turn that ended while its owner sat at the computer is listed, and no phone
/// alerts for it: not at once, not when it reconnects, and not an older app
/// that knows nothing of this. Then somebody has to be told after all.
#[tokio::test]
async fn a_quiet_record_alerts_nobody_until_it_is_announced() {
    let path = temp_path();
    let inbox = Inbox::open(path.clone());
    let told = id_of(&inbox.record(payload(1)).await.unwrap());
    let cursor = inbox.cursor();
    let number = cursor.rsplit('.').next().unwrap().to_owned();
    let mut current = inbox.subscribe(Mode::Inbox, Some(&cursor));
    let mut older = inbox.subscribe(Mode::Legacy, Some(&number));

    let quiet = id_of(&inbox.record_quietly(payload(2)).await.unwrap());
    let listed = next(&mut current).await;
    assert_eq!(
        (listed.event, id_of(&listed.data)),
        ("state", quiet.clone())
    );
    assert_eq!(listed.data["read"], false);
    assert_quiet(&mut older).await;
    // It has not taken the place of what the phone shows.
    assert!(inbox.standing(&told).latest && !inbox.standing(&quiet).latest);

    // The daemon restarts, and the phones come back.
    let inbox = Inbox::open(path);
    let mut current = inbox.subscribe(Mode::Inbox, Some(&cursor));
    let mut older = inbox.subscribe(Mode::Legacy, Some(&number));
    assert_quiet(&mut current).await;
    assert_quiet(&mut older).await;

    let announced = id_of(&inbox.announce(&quiet).await.unwrap().unwrap());
    for phone in [&mut current, &mut older] {
        let told = next(phone).await;
        assert_eq!(
            (told.event, id_of(&told.data)),
            ("notify", announced.clone())
        );
    }
    assert!(inbox.standing(&announced).latest);
}

/// Only what nobody has decided about is left for the next daemon to tell.
#[tokio::test]
async fn what_was_held_back_is_known_after_a_restart() {
    let path = temp_path();
    let inbox = Inbox::open(path.clone());
    let mut ids = Vec::new();
    for n in 0..4 {
        ids.push(id_of(&inbox.record_quietly(payload(n)).await.unwrap()));
    }
    let [undecided, kept, told, read] = &ids[..] else {
        unreachable!()
    };
    inbox.keep_quiet(kept).await.unwrap();
    inbox.announce(told).await.unwrap();
    inbox
        .acknowledge(
            &inbox.daemon_id(),
            std::slice::from_ref(read),
            AckState::Read,
        )
        .await
        .unwrap();
    let held_back = Inbox::open(path.clone()).held_back();
    let [(id, age)] = &held_back[..] else {
        panic!("{held_back:?}")
    };
    assert_eq!(id, undecided);
    assert!(*age < Duration::from_secs(3600));

    // A file from before the time was kept is read, and what it holds is old.
    let mut saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    for record in saved["notifications"].as_array_mut().unwrap() {
        record.as_object_mut().unwrap().remove("at");
    }
    std::fs::write(&path, saved.to_string()).unwrap();
    let updated = Inbox::open(path);
    assert_eq!(updated.daemon_id(), inbox.daemon_id());
    let [(id, age)] = &updated.held_back()[..] else {
        panic!("{:?}", updated.held_back())
    };
    assert_eq!(id, undecided);
    assert!(*age > Duration::from_secs(365 * 24 * 3600));
}

/// Unreadable state starts a new identity (so clients resynchronise silently)
/// instead of failing startup, and the bad file is kept for inspection.
#[test]
fn a_corrupt_file_is_set_aside_and_replaced() {
    let path = temp_path();
    let good = Inbox::open(path.clone()).daemon_id();
    std::fs::write(&path, "{ not json").unwrap();
    let fresh = Inbox::open(path.clone());
    assert_ne!(fresh.daemon_id(), good);
    assert!(path.with_file_name("notifications.json.corrupt").exists());
    assert_eq!(Inbox::open(path).daemon_id(), fresh.daemon_id());
}

/// Storage is bounded in memory and on disk; an evicted id is simply unknown.
#[tokio::test]
async fn the_inbox_is_bounded_and_evicted_ids_are_ignored() {
    let path = temp_path();
    let inbox = Inbox::open(path.clone());
    let daemon_id = inbox.daemon_id();
    let first = id_of(&inbox.record(payload(0)).await.unwrap());
    for n in 1..INBOX_CAPACITY + 5 {
        inbox.record(payload(n)).await.unwrap();
    }
    let snapshot = inbox.snapshot();
    assert_eq!(
        snapshot["notifications"].as_array().unwrap().len(),
        INBOX_CAPACITY
    );
    let ack = inbox
        .acknowledge(&daemon_id, &[first], AckState::Dismissed)
        .await
        .unwrap();
    assert!(ack.updated.is_empty(), "an evicted id changes nothing");
    let reopened = Inbox::open(path).snapshot();
    assert_eq!(
        reopened["notifications"].as_array().unwrap().len(),
        INBOX_CAPACITY,
        "the file is bounded too"
    );
}

/// The chats that wait to be checked, as the app lists them.
fn to_check(inbox: &Inbox) -> Vec<String> {
    let listed = inbox.snapshot();
    let listed = listed["notifications"].as_array().unwrap().iter();
    let open = listed.filter(|n| n["toCheck"] == true);
    open.map(|n| n["sessionPath"].as_str().unwrap().to_owned())
        .collect()
}

/// A busy day brings more notifications than are kept, and work nobody has
/// checked is not what goes. A chat waits once, for its latest turn.
#[tokio::test]
async fn unchecked_work_outlives_history() {
    let inbox = Inbox::memory();
    let end_of = |session: String, n| {
        let mut payload = payload(n);
        payload["sessionPath"] = json!(session);
        payload
    };
    let waits = || "/waits".to_string();
    inbox.record(end_of(waits(), 0)).await.unwrap();
    let latest = id_of(&inbox.record(end_of(waits(), 1)).await.unwrap());
    for n in 0..INBOX_CAPACITY + 5 {
        inbox.record(end_of("/busy".into(), n)).await.unwrap();
    }
    assert_eq!(to_check(&inbox), ["/waits", "/busy"]);
    assert_eq!(inbox.to_check(&[latest]), ["/waits"]);

    for n in 0..INBOX_CAPACITY + 5 {
        inbox.record(end_of(format!("/{n}"), n)).await.unwrap();
    }
    let kept = &inbox.snapshot()["notifications"];
    assert_eq!(kept.as_array().unwrap().len(), INBOX_CAPACITY);
}

/// Acknowledgement is exact, idempotent and distinct per state: reading the
/// earlier of two replies with the same tag must not clear the later one.
#[tokio::test]
async fn acknowledgement_is_exact_idempotent_and_keeps_read_and_dismissed_apart() {
    let inbox = Inbox::memory();
    let daemon_id = inbox.daemon_id();
    let first = id_of(&inbox.record(payload(1)).await.unwrap());
    let second = id_of(&inbox.record(payload(2)).await.unwrap());

    let read = inbox
        .acknowledge(
            &daemon_id,
            &[first.clone(), "unknown-1".to_string(), first.clone()],
            AckState::Read,
        )
        .await
        .unwrap();
    assert_eq!(
        read.updated.len(),
        1,
        "duplicates and unknown ids are ignored"
    );
    assert_eq!(read.updated[0]["read"], true);
    assert_eq!(read.updated[0]["dismissed"], false, "read is not dismissed");
    let by_id = |inbox: &Inbox, id: &str| -> Value {
        inbox.snapshot()["notifications"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["notificationId"] == id)
            .unwrap()
            .clone()
    };
    assert_eq!(
        by_id(&inbox, &second)["read"],
        false,
        "the later reply stays unread"
    );

    let repeat = inbox
        .acknowledge(&daemon_id, std::slice::from_ref(&first), AckState::Read)
        .await
        .unwrap();
    assert!(repeat.updated.is_empty());
    assert_eq!(repeat.cursor, read.cursor, "a repeat creates no revision");

    inbox
        .acknowledge(
            &daemon_id,
            std::slice::from_ref(&second),
            AckState::Dismissed,
        )
        .await
        .unwrap();
    let dismissed = by_id(&inbox, &second);
    assert_eq!(
        (dismissed["read"].clone(), dismissed["dismissed"].clone()),
        (json!(true), json!(true))
    );
    assert!(matches!(
        inbox
            .acknowledge("another-daemon", &[first], AckState::Read)
            .await,
        Err(AckError::DaemonMismatch)
    ));
}

/// Make every write to `path` fail: the tmp file it renames into place is
/// blocked by a directory. Returns the blocker, to be removed to heal the disk.
fn break_writes(path: &std::path::Path) -> PathBuf {
    let blocker = path.with_file_name("notifications.json.tmp");
    std::fs::create_dir(&blocker).unwrap();
    blocker
}

/// A notification whose write fails does not exist: no id is issued, no
/// stream or invalidation event is sent, and the id it would have had is
/// never seen by a client, so reusing it later (even after a restart) cannot
/// collide with anything a client holds.
#[tokio::test]
async fn a_failed_write_issues_no_id_and_sends_nothing() {
    let path = temp_path();
    let inbox = Inbox::open(path.clone());
    let first = id_of(&inbox.record(payload(1)).await.unwrap());
    let mut stream = inbox.subscribe(Mode::Inbox, None);
    assert_eq!(next(&mut stream).await.event, "snapshot");
    let mut changes = inbox.subscribe_changes();
    let before = inbox.snapshot();

    let blocker = break_writes(&path);
    assert!(inbox.record(payload(2)).await.is_err());
    assert_eq!(inbox.snapshot(), before, "memory did not run ahead of disk");
    assert_quiet(&mut stream).await;
    assert!(changes.try_recv().is_err(), "no invalidation for a phantom");
    assert_eq!(
        Inbox::open(path.clone()).snapshot(),
        before,
        "nor did the file"
    );

    std::fs::remove_dir(&blocker).unwrap();
    let third = id_of(&inbox.record(payload(3)).await.unwrap());
    drop(inbox);
    let restarted = Inbox::open(path);
    let ids: Vec<String> = restarted.snapshot()["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .map(id_of)
        .collect();
    assert_eq!(ids, [first, third.clone()], "no phantom survives a restart");
    let fourth = id_of(&restarted.record(payload(4)).await.unwrap());
    assert!(
        !ids.contains(&fourth),
        "a restart never hands out an id a client already holds"
    );
}

/// The same for state: an acknowledgement that cannot be saved is reported
/// and shares nothing, neither flags, cursor nor event.
#[tokio::test]
async fn an_acknowledgement_that_cannot_be_saved_changes_nothing() {
    let path = temp_path();
    let inbox = Inbox::open(path.clone());
    let daemon_id = inbox.daemon_id();
    let id = id_of(&inbox.record(payload(1)).await.unwrap());
    let before = inbox.snapshot();
    let mut changes = inbox.subscribe_changes();

    let blocker = break_writes(&path);
    let result = inbox
        .acknowledge(&daemon_id, std::slice::from_ref(&id), AckState::Read)
        .await;
    assert!(matches!(result, Err(AckError::Persist(_))));
    assert_eq!(inbox.snapshot(), before);
    assert!(changes.try_recv().is_err());

    std::fs::remove_dir(&blocker).unwrap();
    let retry = inbox
        .acknowledge(&daemon_id, std::slice::from_ref(&id), AckState::Read)
        .await
        .unwrap();
    assert_eq!(retry.updated.len(), 1, "the retry is a real change");
}

/// A caller that gives up mid-write cannot strand the change: it is still
/// applied (or not) as a whole, and memory matches the file.
#[tokio::test]
async fn an_abandoned_change_still_completes_consistently() {
    let path = temp_path();
    let inbox = Inbox::open(path.clone());
    let pending = inbox.record(payload(1));
    // Polled once so the commit task is spawned, then dropped.
    let _ = tokio::time::timeout(Duration::from_millis(0), pending).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(Inbox::open(path).snapshot(), inbox.snapshot());
}

/// Recorded bytes are bounded: oversize payloads are refused, and clipping
/// never splits a character.
#[tokio::test]
async fn recorded_payloads_are_bounded_in_real_bytes() {
    let inbox = Inbox::memory();
    let huge = json!({"title": "T", "body": "x".repeat(MAX_RECORD_BYTES), "sessionPath": "/s"});
    assert!(inbox.record(huge).await.is_err());
    assert!(
        inbox.snapshot()["notifications"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    let text = "é".repeat(10);
    assert_eq!(
        clip(&text, 5),
        "éé",
        "cut at a character boundary, within the limit"
    );
    assert_eq!(clip("short", 100), "short");
}

/// The file holds push-related session paths and titles: owner only.
#[cfg(unix)]
#[test]
fn the_inbox_file_is_private() {
    use std::os::unix::fs::PermissionsExt;
    let path = temp_path();
    // Start from a world-readable file, as an older daemon left it.
    std::fs::write(&path, "{ not json").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    drop(Inbox::open(path.clone()));
    let mode = std::fs::metadata(&path).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
}

/// A new installation (no cursor) is given a silent snapshot of history, not
/// an alert per retained row, and then live events.
#[tokio::test]
async fn a_new_client_gets_a_silent_snapshot_then_live_events() {
    let inbox = Inbox::memory();
    inbox.record(payload(1)).await.unwrap();
    inbox.record(payload(2)).await.unwrap();
    let mut sub = inbox.subscribe(Mode::Inbox, None);
    let snapshot = next(&mut sub).await;
    assert_eq!(snapshot.event, "snapshot");
    assert_eq!(snapshot.data, inbox.snapshot());
    assert_eq!(
        snapshot.id,
        inbox.cursor(),
        "the stream id is the snapshot's cursor"
    );
    assert_quiet(&mut sub).await;

    let live = inbox.record(payload(3)).await.unwrap();
    let delivery = next(&mut sub).await;
    assert_eq!((delivery.event, &delivery.data), ("notify", &live));
}

/// Cursors the daemon cannot honour get a snapshot, never a guess: another
/// daemon's, garbage, from the future, and older than what eviction forgot.
#[tokio::test]
async fn cursors_the_daemon_cannot_honour_get_a_snapshot() {
    let inbox = Inbox::memory();
    let daemon_id = inbox.daemon_id();
    inbox.record(payload(1)).await.unwrap();
    let current = inbox.cursor();
    let rev: u64 = current.rsplit('.').next().unwrap().parse().unwrap();
    for stale in [
        cursor_for("a-different-daemon", rev),
        "garbage".to_string(),
        "v2.x.1".to_string(),
        rev.to_string(),
        cursor_for(&daemon_id, rev + 1_000),
    ] {
        let mut sub = inbox.subscribe(Mode::Inbox, Some(&stale));
        assert_eq!(next(&mut sub).await.event, "snapshot", "cursor {stale}");
    }

    let early = inbox.cursor();
    for n in 0..INBOX_CAPACITY + 1 {
        inbox.record(payload(n)).await.unwrap();
    }
    let mut sub = inbox.subscribe(Mode::Inbox, Some(&early));
    assert_eq!(
        next(&mut sub).await.event,
        "snapshot",
        "eviction forgot changes the cursor may have missed"
    );
}

/// Resuming from a valid cursor: silent state for what the client already
/// knew, an alert only for what is new AND still unread, nothing for what was
/// read or dismissed before the client ever heard of it.
#[tokio::test]
async fn resuming_never_alerts_for_read_or_dismissed_items() {
    let inbox = Inbox::memory();
    let daemon_id = inbox.daemon_id();
    let known = id_of(&inbox.record(payload(0)).await.unwrap());
    let cursor = inbox.cursor();
    let read_unseen = id_of(&inbox.record(payload(1)).await.unwrap());
    let dismissed_unseen = id_of(&inbox.record(payload(2)).await.unwrap());
    let unread = id_of(&inbox.record(payload(3)).await.unwrap());
    inbox
        .acknowledge(&daemon_id, std::slice::from_ref(&known), AckState::Read)
        .await
        .unwrap();
    inbox
        .acknowledge(
            &daemon_id,
            std::slice::from_ref(&read_unseen),
            AckState::Read,
        )
        .await
        .unwrap();
    inbox
        .acknowledge(
            &daemon_id,
            std::slice::from_ref(&dismissed_unseen),
            AckState::Dismissed,
        )
        .await
        .unwrap();

    let mut sub = inbox.subscribe(Mode::Inbox, Some(&cursor));
    let mut seen = Vec::new();
    for _ in 0..2 {
        let delivery = next(&mut sub).await;
        seen.push((delivery.event, id_of(&delivery.data)));
    }
    assert_eq!(
        seen,
        vec![("notify", unread), ("state", known)],
        "in revision order: the one new unread alert, then the known item's silent state"
    );
    assert_quiet(&mut sub).await;
}

/// An acknowledgement that lands while a backlog is queued wins: the item is
/// checked when it is sent, not when the backlog was computed.
#[tokio::test]
async fn a_later_ack_inside_the_same_backlog_suppresses_its_alert() {
    let inbox = Inbox::memory();
    let daemon_id = inbox.daemon_id();
    let cursor = inbox.cursor();
    let first = id_of(&inbox.record(payload(1)).await.unwrap());
    let second = id_of(&inbox.record(payload(2)).await.unwrap());
    let mut sub = inbox.subscribe(Mode::Inbox, Some(&cursor));
    inbox
        .acknowledge(&daemon_id, std::slice::from_ref(&second), AckState::Read)
        .await
        .unwrap();

    let a = next(&mut sub).await;
    assert_eq!((a.event, id_of(&a.data)), ("notify", first));
    let b = next(&mut sub).await;
    assert_eq!(
        (b.event, id_of(&b.data), b.data["read"].clone()),
        ("state", second, json!(true)),
        "the acked item arrives as silent state, never as an alert"
    );
    assert_quiet(&mut sub).await;
}

/// The same for an alert already queued on the live fan-out.
#[tokio::test]
async fn an_ack_beating_a_queued_live_alert_suppresses_it() {
    let inbox = Inbox::memory();
    let daemon_id = inbox.daemon_id();
    let mut sub = inbox.subscribe(Mode::Inbox, None);
    assert_eq!(next(&mut sub).await.event, "snapshot");
    let id = id_of(&inbox.record(payload(1)).await.unwrap());
    inbox
        .acknowledge(&daemon_id, std::slice::from_ref(&id), AckState::Dismissed)
        .await
        .unwrap();
    let only = next(&mut sub).await;
    assert_eq!(only.event, "state");
    assert_quiet(&mut sub).await;
}

/// An event's id is the cursor for that moment, so reconnecting from it owes
/// exactly what came after it.
#[tokio::test]
async fn a_delivered_cursor_resumes_exactly_after_it() {
    let inbox = Inbox::memory();
    let mut sub = inbox.subscribe(Mode::Inbox, None);
    assert_eq!(next(&mut sub).await.event, "snapshot");
    inbox.record(payload(1)).await.unwrap();
    let delivered = next(&mut sub).await;
    drop(sub);
    let missed = id_of(&inbox.record(payload(2)).await.unwrap());

    let mut again = inbox.subscribe(Mode::Inbox, Some(&delivered.id));
    let d = next(&mut again).await;
    assert_eq!((d.event, id_of(&d.data)), ("notify", missed));
    assert_quiet(&mut again).await;
}

/// A subscriber that falls behind the live fan-out recovers every unread
/// alert exactly once, in order, instead of silently skipping the gap.
#[tokio::test]
async fn a_lagging_subscriber_recovers_each_alert_once() {
    let inbox = Inbox::memory();
    let mut sub = inbox.subscribe(Mode::Inbox, None);
    assert_eq!(next(&mut sub).await.event, "snapshot");
    let burst = EVENT_CHANNEL_CAPACITY + 8;
    let mut ids = Vec::new();
    for n in 0..burst {
        ids.push(id_of(&inbox.record(payload(n)).await.unwrap()));
    }

    let mut got = Vec::new();
    for _ in 0..burst {
        let d = next(&mut sub).await;
        assert_eq!(d.event, "notify");
        got.push(id_of(&d.data));
    }
    assert_eq!(got, ids);
    assert_quiet(&mut sub).await;
}

/// Pre-inbox phones keep their contract: numeric ids, only `notify`, never an
/// alert for an item already read, and no state or snapshot events they would
/// not understand.
#[tokio::test]
async fn legacy_streams_keep_numeric_ids_and_only_alert_for_unread() {
    let inbox = Inbox::memory();
    let daemon_id = inbox.daemon_id();
    let old = id_of(&inbox.record(payload(1)).await.unwrap());
    let unread = id_of(&inbox.record(payload(2)).await.unwrap());
    inbox
        .acknowledge(&daemon_id, std::slice::from_ref(&old), AckState::Read)
        .await
        .unwrap();

    let mut fresh = inbox.subscribe(Mode::Legacy, None);
    let d = next(&mut fresh).await;
    assert_eq!((d.event, id_of(&d.data)), ("notify", unread.clone()));
    assert!(d.id.parse::<u64>().is_ok(), "numeric id: {}", d.id);
    assert_quiet(&mut fresh).await;

    // A phone holding an older (or newer, after a clock step) numeric id.
    let mut stale = inbox.subscribe(Mode::Legacy, Some("1"));
    assert_eq!(id_of(&next(&mut stale).await.data), unread);
    let mut future = inbox.subscribe(Mode::Legacy, Some("99999999999999"));
    assert_eq!(id_of(&next(&mut future).await.data), unread);

    // Resuming from the delivered id owes only what is newer; acks are silent.
    let mut resumed = inbox.subscribe(Mode::Legacy, Some(&d.id));
    inbox
        .acknowledge(&daemon_id, std::slice::from_ref(&unread), AckState::Read)
        .await
        .unwrap();
    let newest = id_of(&inbox.record(payload(3)).await.unwrap());
    let next_alert = next(&mut resumed).await;
    assert_eq!(
        (next_alert.event, id_of(&next_alert.data)),
        ("notify", newest)
    );
}

/// Every change reaches the web invalidation channel, whoever made it.
#[tokio::test]
async fn every_change_is_announced_for_web_invalidation() {
    let inbox = Inbox::memory();
    let daemon_id = inbox.daemon_id();
    let mut changes = inbox.subscribe_changes();
    let id = id_of(&inbox.record(payload(1)).await.unwrap());
    inbox
        .acknowledge(&daemon_id, &[id], AckState::Read)
        .await
        .unwrap();
    let kinds: Vec<EventKind> = vec![
        changes.recv().await.unwrap().kind,
        changes.recv().await.unwrap().kind,
    ];
    assert_eq!(kinds, [EventKind::New, EventKind::State]);
}
