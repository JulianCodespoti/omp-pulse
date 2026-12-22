//! Finding out what became of a call omp never answered.
//!
//! The gate refuses new work while an unanswered call could still move the
//! child to another file or write to it. It used to stay shut until omp
//! answered that exact call, so one that never came left a chat that could
//! send nothing, and a child nobody could reap. Each registered child now has
//! a settler: it asks omp which file it is on, and reopens the gate or
//! replaces the child, in bounded time. [`ChildGate::judge`] holds the rules;
//! this module only asks, waits and stops the process.

use super::*;
use crate::{metrics, types::ChildEvent};
use tokio::time::Instant;

/// How long omp may take to say where it is. A swapped-out omp on a phone
/// needs seconds to wake, and replacing it costs a whole boot.
const ANSWER_TIMEOUT: Duration = GET_STATE_TIMEOUT;
/// Pause between questions while work keeps a child from being replaced.
const ASK_AGAIN: Duration = Duration::from_secs(2);
/// How long the plan extension may hold the gate while it creates a session.
const PLAN_TRANSITION_MAX: Duration = Duration::from_secs(120);
/// How long a send waits for a child in doubt: one question, and a retarget
/// or fork that was under way before it.
pub(super) const READY_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a stopped child may take to exit before it is killed.
const EXIT_GRACE: Duration = Duration::from_secs(20);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Readiness {
    Ready,
    /// It ended, or it now serves another session.
    Gone,
    Unsettled,
}

/// Wait until nothing about `child` is in doubt.
///
/// Waiting costs a send nothing: omp takes calls in order, so inside omp the
/// send would sit behind the same unanswered call.
pub(super) async fn ready(child: &Child, session: &str, until: Instant) -> Readiness {
    loop {
        let changed = child.settled.notified();
        {
            let gate = lock_poisoned(&child.gate);
            if !child.alive.load(Ordering::SeqCst)
                || lock_poisoned(&child.session).as_str() != session
            {
                return Readiness::Gone;
            }
            if gate.phase == ChildPhase::Active && !gate.in_doubt() {
                return Readiness::Ready;
            }
        }
        if tokio::time::timeout_at(until, changed).await.is_err() {
            return if lock_poisoned(&child.gate).ordinary_ready() {
                Readiness::Ready
            } else {
                Readiness::Unsettled
            };
        }
    }
}

/// Two names for one session file: omp reports the path it was given, which
/// can differ from the registry's canonical one by a symlink or, on Windows,
/// by its `\\?\` prefix.
fn same_file(a: &str, b: &str) -> bool {
    a == b
        || matches!(
            (std::fs::canonicalize(a), std::fs::canonicalize(b)),
            (Ok(a), Ok(b)) if a == b
        )
}

/// The file a `get_state` answer names, when it is not `session`.
pub(super) fn other_file<'a>(state: &'a Value, session: &str) -> Option<&'a str> {
    state
        .get("sessionFile")
        .and_then(Value::as_str)
        .filter(|file| !same_file(file, session))
}

/// One per registered child, for as long as its process lives.
pub(super) async fn settler(
    tx: broadcast::Sender<ChildEvent>,
    children: Arc<Mutex<HashMap<String, Arc<Child>>>>,
    child: Arc<Child>,
) {
    while child.alive.load(Ordering::SeqCst) {
        match settle(&tx, &children, &child).await {
            // `notify_one` keeps a permit, so a doubt raised since is not lost.
            None => child.doubt.notified().await,
            Some(pause) => tokio::time::sleep(pause).await,
        }
    }
    // A stuck omp never runs its SIGTERM handler. Left alone it held its slot,
    // and one unfinished retirement refuses every further eviction.
    if let Some(owner) = &child.physical
        && !ensure_exited(owner, EXIT_GRACE).await
    {
        warn!("omp child pid={} survived SIGKILL", child.pid);
    }
}

/// Ask once. `None` when there is nothing to ask about, else when to look again.
async fn settle(
    tx: &broadcast::Sender<ChildEvent>,
    children: &Arc<Mutex<HashMap<String, Arc<Child>>>>,
    child: &Arc<Child>,
) -> Option<Duration> {
    let (phase, session, epoch, token) = {
        let mut gate = lock_poisoned(&child.gate);
        let asking = gate.phase == ChildPhase::Active
            && gate.unanswered()
            // An unregistered boot belongs to its opener, which gives up on it.
            && !child.unrouted_work.load(Ordering::SeqCst);
        if !asking && !matches!(gate.phase, ChildPhase::PlanTransition(_)) {
            return None;
        }
        (
            gate.phase,
            lock_poisoned(&child.session).clone(),
            child.binding_epoch.load(Ordering::SeqCst),
            gate.token().ok()?,
        )
    };
    if let ChildPhase::PlanTransition(transition) = phase {
        let ended = async {
            while lock_poisoned(&child.gate).phase == phase {
                child.doubt.notified().await;
            }
        };
        if tokio::time::timeout(PLAN_TRANSITION_MAX, ended)
            .await
            .is_err()
        {
            warn!("the plan extension never finished moving {session}");
            lock_poisoned(&child.gate).expire_plan_transition(transition);
        }
        return Some(Duration::ZERO);
    }
    let answer = ChildManager::dispatch_rpc(
        child,
        &format!("pulse-settle:{token}"),
        "get_state",
        Value::Null,
        ANSWER_TIMEOUT,
        RpcAccess::Ask(&session, epoch),
    )
    .await;
    let mut elsewhere = answer
        .as_ref()
        .ok()
        .and_then(|state| other_file(state, &session));
    // The same conversation in another file: everything goes along.
    let mut epoch = epoch;
    if let Some(copy) = elsewhere
        && follow::is_copy(copy, &session).await
        && follow::follow_copy(tx, children, child, epoch, copy)
    {
        elsewhere = None;
        epoch += 1;
    }
    {
        let mut gate = lock_poisoned(&child.gate);
        if !child.alive.load(Ordering::SeqCst)
            || gate.phase != ChildPhase::Active
            || child.binding_epoch.load(Ordering::SeqCst) != epoch
        {
            return Some(Duration::ZERO);
        }
        let whereabouts = match &answer {
            _ if elsewhere.is_some() => Whereabouts::Elsewhere,
            Ok(state) if state.get("sessionFile").is_some_and(Value::is_string) => {
                Whereabouts::Bound
            }
            // It answers, in order, but does not name a file.
            Ok(_) | Err(DispatchError::Rejected(_)) if gate.binding_known() => Whereabouts::Bound,
            _ => Whereabouts::Silent,
        };
        if whereabouts == Whereabouts::Bound {
            // This proves the file, not that a prompt it never acknowledged
            // will not start. Keep the child for it.
            let mut active = lock_poisoned(&child.active_prompt);
            for command_id in gate.unanswered_prompts() {
                active.reserve(command_id, now_ms());
            }
        }
        let working = child_working_locked(child, &gate, now_ms())
            || lock_poisoned(&child.retained_agents).running() > 0;
        match gate.judge(whereabouts, working) {
            Verdict::Settled => {
                metrics::inc("child_doubt_settled");
                busy::start_maintenance_probe(child, &mut gate);
                child.gate_changed();
                return Some(Duration::ZERO);
            }
            Verdict::AskAgain => {
                child.gate_changed();
                return Some(ASK_AGAIN);
            }
            Verdict::Retire => {
                let _ = term_proc(child);
            }
        }
    }
    metrics::inc("child_doubt_retired");
    warn!(
        ?elsewhere,
        "replacing the omp child of {session}: it did not come back from an unanswered call"
    );
    finish_child(
        tx,
        children,
        child,
        "terminated (stopped answering)",
        Exit::Planned,
    );
    Some(Duration::ZERO)
}

// Every test drives a real `cat` process.
#[cfg(all(test, unix))]
mod tests;
