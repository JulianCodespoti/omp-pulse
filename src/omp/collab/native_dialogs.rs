//! Dialog-only collab attach for a session a verified desktop bridge owns.
//!
//! The bridge carries the desktop's turn events, prompts and Stop, and no
//! dialogs: an `ask`, a tool approval or an extension prompt is raised in the
//! owner's collab host and reaches the phone only through a guest in that room.
//! Nothing used to join for a bridged session (the write path hands those to the
//! bridge before it ever looks for a host, and viewing never adopts), so with
//! `collab.autoStart: control` every desktop question was invisible. This asks
//! omp's own registry for the exact session's host, without any terminal input,
//! and joins it as a mirror: the bridge keeps events and writes, the guest only
//! delivers and answers the host's dialogs (see `CollabEventSource::dialogs_current`).

use super::*;
use crate::omp::native_collab::{Discovery, discover, registry_may_have_hosts};
use crate::sessions::jsonl;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tracing::{debug, info};

/// Waits before each discovery attempt of a patient probe. A desktop omp
/// publishes its collab host about a second after it starts, so its bridge can
/// connect before the host is listed.
const PATIENT_DELAYS: [Duration; 4] = [
    Duration::ZERO,
    Duration::from_secs(2),
    Duration::from_secs(8),
    Duration::from_secs(30),
];
/// A session is not probed again for this long after a probe started.
const PROBE_COOLDOWN: Duration = Duration::from_secs(90);
/// Each probe that finds nothing doubles the cooldown, up to `2^MAX_DOUBLINGS`
/// times: a session whose desktop does not host costs a handful of `omp` starts
/// an hour, not one per tool call.
const MAX_DOUBLINGS: u32 = 4;

/// The desktop process a probe was made for: the bridge's verified `(pid, start)`.
type Owner = (Option<i32>, Option<u64>);

struct Probe {
    running: bool,
    until: Instant,
    misses: u32,
    /// What the probe learned (and its cooldown) is about this process only.
    owner: Owner,
}

/// Session -> its probe. Holds only live bridged sessions and running probes,
/// so it, and the tasks it admits (one per session), are bounded by the number
/// of desktop omps the bridge is connected to.
static PROBES: LazyLock<Mutex<HashMap<String, Probe>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// `omp collab list` and `omp collab link` each start a full omp, so probes run
/// one at a time instead of one burst per bridged desktop when the daemon starts.
static DISCOVERY_SLOT: LazyLock<tokio::sync::Semaphore> =
    LazyLock::new(|| tokio::sync::Semaphore::new(1));

/// Admit a probe of `session` for `owner`: none running for it, cooldown over.
/// Forgets sessions that are no longer live. A different desktop process owning
/// the session starts from nothing: neither the previous owner's cooldown nor a
/// probe still running for it applies to the new one.
fn reserve(
    probes: &mut HashMap<String, Probe>,
    session: &str,
    owner: Owner,
    now: Instant,
    is_live: impl Fn(&str) -> bool,
) -> bool {
    probes.retain(|path, probe| probe.running || is_live(path));
    let probe = probes.entry(session.to_owned()).or_insert(Probe {
        running: false,
        until: now,
        misses: 0,
        owner,
    });
    if probe.owner != owner {
        *probe = Probe {
            running: false,
            until: now,
            misses: 0,
            owner,
        };
    }
    if probe.running || now < probe.until {
        return false;
    }
    probe.running = true;
    true
}

/// Record a finished probe. A probe made for a process that has since been
/// replaced no longer speaks for the session and changes nothing.
fn finish(
    probes: &mut HashMap<String, Probe>,
    session: &str,
    owner: Owner,
    attached: bool,
    now: Instant,
) {
    if let Some(probe) = probes.get_mut(session).filter(|probe| probe.owner == owner) {
        probe.running = false;
        probe.misses = if attached {
            0
        } else {
            probe.misses.saturating_add(1)
        };
        probe.until = now + PROBE_COOLDOWN * (1 << probe.misses.min(MAX_DOUBLINGS));
    }
}

/// Let the next bridge connect or tool start discover afresh: an attachment just
/// ended, so its cooldown (earned by a successful join) no longer applies. A probe
/// still running is left to finish.
pub(super) fn forget_probe(session: &str) {
    let mut probes = PROBES.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(probe) = probes.get_mut(session).filter(|probe| !probe.running) {
        probe.until = Instant::now();
        probe.misses = 0;
    }
}

/// The desktop omp the bridge currently reports for `session`.
fn bridge_owner(session: &str) -> Option<Owner> {
    let (stamp, _) = crate::omp::bridge::authority_snapshot(session)?;
    Some((stamp.identity.pid, stamp.identity.process_start))
}

/// Join `session`'s native collab host, if the desktop omp the bridge verified
/// is hosting one. Cheap and idempotent: attached sessions and sessions probed
/// recently return at once.
///
/// `patient` is for a bridge that just connected, whose host may not be listed
/// yet: it retries over about 40 s, even while the registry is empty. A tool
/// start (`patient == false`) probes once, and only when the registry lists
/// something; that is what notices a host started later (`/collab` mid-session)
/// or a room that ended.
///
/// A session already mirrored for this same desktop process is covered. One
/// mirrored for a process that no longer owns it is not: that room can only
/// deliver the old owner's questions, so it is detached (retiring them) and the
/// new owner is discovered afresh, whatever the cooldown the old one earned.
pub fn ensure_dialog_attach(collab: &Arc<CollabManager>, session: &str, patient: bool) {
    let Some(owner) = bridge_owner(session) else {
        return;
    };
    if covered_by_attachment(collab, session, owner) {
        return;
    }
    if !(patient || registry_may_have_hosts()) {
        return;
    }
    let admitted = {
        let mut probes = PROBES.lock().unwrap_or_else(|p| p.into_inner());
        reserve(&mut probes, session, owner, Instant::now(), |path| {
            crate::omp::bridge::live_pid(path).is_some()
        })
    };
    if !admitted {
        return;
    }
    let collab = Arc::clone(collab);
    let session = session.to_owned();
    tokio::spawn(async move {
        let attached = attach_when_hosted(&collab, &session, owner, patient).await;
        let mut probes = PROBES.lock().unwrap_or_else(|p| p.into_inner());
        finish(&mut probes, &session, owner, attached, Instant::now());
    });
}

/// Whether `session` already has an attachment that covers `owner`. An
/// attachment that is the dialog mirror of a different desktop process does not:
/// it is detached here, which retires the questions of a room the new owner is
/// not in, so a stale mirror can neither block discovery nor answer into it.
pub(super) fn covered_by_attachment(collab: &CollabManager, session: &str, owner: Owner) -> bool {
    if !collab.is_attached(session) {
        return false;
    }
    if !collab.mirrors_other_process(session, owner) {
        return true;
    }
    collab.detach(session);
    false
}

/// Whether the session's host was found and joined. The owner must be fully
/// verified (pid AND start time): a pid alone is reusable, and the join is pinned
/// to exactly this process.
async fn attach_when_hosted(
    collab: &Arc<CollabManager>,
    session: &str,
    owner: Owner,
    patient: bool,
) -> bool {
    let (Some(pid), Some(process_start)) = owner else {
        return false;
    };
    let Some(session_id) = jsonl::parse_header(std::path::Path::new(session))
        .id
        .filter(|id| !id.is_empty())
    else {
        return false;
    };
    let delays: &[Duration] = if patient {
        &PATIENT_DELAYS
    } else {
        &PATIENT_DELAYS[..1]
    };
    for delay in delays {
        tokio::time::sleep(*delay).await;
        // The desktop that asked for this probe still owns the session, and
        // nothing else joined meanwhile.
        if collab.is_attached(session) || bridge_owner(session) != Some(owner) {
            return false;
        }
        let found = {
            let Ok(_slot) = DISCOVERY_SLOT.acquire().await else {
                return false;
            };
            discover(&session_id, Some(pid), None).await
        };
        match found {
            // Discovery is slow: the bridge may have been replaced meanwhile.
            Discovery::Link(link) => {
                if collab.is_attached(session) || bridge_owner(session) != Some(owner) {
                    return false;
                }
                return match collab
                    .attach_mirror(session, &link, pid, process_start)
                    .await
                {
                    Ok(()) => {
                        info!(%session, "desktop dialogs: joined the bridged session's collab host");
                        true
                    }
                    Err(error) => {
                        debug!(%session, %error, "desktop dialogs: attach failed");
                        false
                    }
                };
            }
            // View-only, ambiguous or another owner: omp-pulse never upgrades or guesses.
            Discovery::Refused(reason) => {
                debug!(%session, reason, "desktop dialogs: host refused");
                return false;
            }
            Discovery::NoHost => {}
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: Owner = (Some(41), Some(7));

    #[test]
    fn probes_are_single_flight_cooled_down_and_bounded_by_live_sessions() {
        let t0 = Instant::now();
        let live = |path: &str| path.starts_with("live-");
        let mut probes = HashMap::new();
        // A burst of sessions, most of which die: only live ones are kept.
        for index in 0..1000 {
            let session = format!("gone-{index}");
            assert!(reserve(&mut probes, &session, OWNER, t0, live));
            finish(&mut probes, &session, OWNER, false, t0);
        }
        assert!(reserve(&mut probes, "live-a", OWNER, t0, live));
        assert_eq!(
            probes.len(),
            1,
            "dead sessions are forgotten, running ones kept"
        );
        // One probe per session at a time, and none during the cooldown.
        assert!(!reserve(&mut probes, "live-a", OWNER, t0, live));
        finish(&mut probes, "live-a", OWNER, false, t0);
        assert!(!reserve(
            &mut probes,
            "live-a",
            OWNER,
            t0 + PROBE_COOLDOWN,
            live
        ));
        assert!(reserve(
            &mut probes,
            "live-a",
            OWNER,
            t0 + PROBE_COOLDOWN * 2,
            live
        ));
        // A probe that finds nothing backs off; a join resets it.
        finish(&mut probes, "live-a", OWNER, false, t0);
        assert!(probes["live-a"].until >= t0 + PROBE_COOLDOWN * 4);
        probes.get_mut("live-a").unwrap().running = true;
        finish(&mut probes, "live-a", OWNER, true, t0);
        assert_eq!(probes["live-a"].until, t0 + PROBE_COOLDOWN);
    }

    /// What a probe earned belongs to the desktop process it probed: a new owner
    /// is discovered at once, a probe still running for the old one neither blocks
    /// it nor, finishing late, resets its record.
    #[test]
    fn a_new_desktop_process_is_discovered_afresh_despite_the_old_owners_cooldown() {
        let t0 = Instant::now();
        let live = |_: &str| true;
        let new_owner: Owner = (Some(42), Some(9));
        let reused_pid: Owner = (Some(41), Some(8));
        let mut probes = HashMap::new();
        assert!(reserve(&mut probes, "s", OWNER, t0, live));
        finish(&mut probes, "s", OWNER, true, t0);
        assert!(
            !reserve(&mut probes, "s", OWNER, t0 + PROBE_COOLDOWN / 2, live),
            "the same owner is still cooling down"
        );
        assert!(reserve(
            &mut probes,
            "s",
            new_owner,
            t0 + PROBE_COOLDOWN / 2,
            live
        ));
        // The old owner's slow probe finishes after the new owner's started.
        finish(&mut probes, "s", OWNER, false, t0 + PROBE_COOLDOWN / 2);
        assert!(
            probes["s"].running,
            "a stale probe cannot end the new one's"
        );
        assert_eq!(probes["s"].misses, 0);
        // A pid reused by a later process (different start time) is a new owner too.
        finish(&mut probes, "s", new_owner, true, t0 + PROBE_COOLDOWN / 2);
        assert!(reserve(
            &mut probes,
            "s",
            reused_pid,
            t0 + PROBE_COOLDOWN / 2,
            live
        ));
    }

    /// An attachment that ended (bye, replaced owner) clears the cooldown its join
    /// earned, but never cuts short a probe that is still running.
    #[test]
    fn ending_an_attachment_reopens_discovery_without_cutting_a_probe_short() {
        let session = "/synthetic/forget-probe.jsonl";
        let t0 = Instant::now();
        {
            let mut probes = PROBES.lock().unwrap_or_else(|p| p.into_inner());
            probes.insert(
                session.to_owned(),
                Probe {
                    running: false,
                    until: t0 + PROBE_COOLDOWN,
                    misses: 3,
                    owner: OWNER,
                },
            );
        }
        forget_probe(session);
        {
            let mut probes = PROBES.lock().unwrap_or_else(|p| p.into_inner());
            let probe = probes.get_mut(session).unwrap();
            assert!(probe.until <= Instant::now());
            assert_eq!(probe.misses, 0);
            probe.running = true;
            probe.until = t0 + PROBE_COOLDOWN;
        }
        forget_probe(session);
        let mut probes = PROBES.lock().unwrap_or_else(|p| p.into_inner());
        let probe = probes.remove(session).unwrap();
        assert!(probe.running && probe.until == t0 + PROBE_COOLDOWN);
    }
}
