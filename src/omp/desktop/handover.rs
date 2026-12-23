//! The desktop links, for a daemon that takes over (src/swap.rs). Their sockets
//! end with the program, and each terminal dials the next one within moments. To
//! that one they are links that have just dropped: for as long as any reconnect
//! may take, the turn goes on and its questions stay open.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

use super::*;

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Links {
    links: Vec<CarriedLink>,
    /// A new link must not pass for one of these.
    next_generation: u64,
    next_binding_epoch: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CarriedLink {
    pid: i32,
    session: String,
    streaming: bool,
    identity: SourceIdentity,
    sequence: u64,
    dialogs: dialogs::Dialogs,
}

impl Links {
    pub fn sessions(&self) -> HashSet<String> {
        let links = self.links.iter();
        links.map(|link| link.session.clone()).collect()
    }
}

pub fn carry() -> Links {
    let reg = registry();
    let open = reg.links.iter().map(|(pid, link)| CarriedLink {
        pid: *pid,
        session: link.session.clone(),
        streaming: link.run.is_streaming(),
        identity: link.identity.clone(),
        sequence: link.sequence,
        dialogs: link.dialogs.clone(),
    });
    let dropped = reg.lost.iter().map(|(session, lost)| CarriedLink {
        pid: lost.pid,
        session: session.clone(),
        streaming: lost.ended.streaming,
        identity: lost.ended.identity.clone(),
        sequence: lost.ended.sequence,
        dialogs: lost.ended.dialogs.clone(),
    });
    Links {
        links: open.chain(dropped).collect(),
        next_generation: NEXT_GENERATION.load(Ordering::Relaxed),
        next_binding_epoch: NEXT_BINDING_EPOCH.load(Ordering::Relaxed),
    }
}

/// Before the first terminal can dial.
pub fn take(state: &Arc<AppState>, from: Links) {
    let at = Instant::now();
    for (pid, session, generation) in hold(from, at) {
        expect_back(state, pid, session, generation, at);
    }
}

/// Enter them as links that dropped at `at`.
pub(super) fn hold(from: Links, at: Instant) -> Vec<(i32, String, u64)> {
    NEXT_GENERATION.fetch_max(from.next_generation, Ordering::Relaxed);
    NEXT_BINDING_EPOCH.fetch_max(from.next_binding_epoch, Ordering::Relaxed);
    let mut reg = registry();
    let links = from.links.into_iter().map(|link| {
        let held = (link.pid, link.session.clone(), link.identity.source_id);
        let ended = Ended {
            session: link.session,
            streaming: link.streaming,
            identity: link.identity,
            sequence: link.sequence,
            dialogs: link.dialogs,
        };
        let pid = link.pid;
        reg.lost.insert(held.1.clone(), Lost { pid, at, ended });
        held
    });
    links.collect()
}
