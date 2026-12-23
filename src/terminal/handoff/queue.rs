//! Bounded desktop handoffs that outlive the HTTP request, not the daemon.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::watch;

use super::{Opened, Refusal, open_on_laptop, refusal};
use crate::omp::child::Chat;
use crate::server::http::AppState;

const MAX_QUEUED: usize = 32;
const MAX_RECORDS: usize = 64;
const WAIT_LIMIT: Duration = Duration::from_secs(2 * 60 * 60);
const RESULT_TTL: Duration = Duration::from_secs(10 * 60);
const RETRY_INTERVAL: Duration = Duration::from_millis(500);

/// At most one pending desktop handoff per session, with a short result history.
#[derive(Default)]
pub struct DesktopHandoffs(Mutex<HashMap<String, watch::Receiver<Progress>>>);

#[derive(Clone)]
pub(crate) enum Progress {
    Opening,
    Waiting,
    Finished(Instant, Result<Opened, Refusal>),
}

fn completed_at(entry: &watch::Receiver<Progress>) -> Option<Instant> {
    match &*entry.borrow() {
        Progress::Finished(at, _) => Some(*at),
        Progress::Opening | Progress::Waiting => None,
    }
}

fn pending(entry: &watch::Receiver<Progress>) -> bool {
    completed_at(entry).is_none() && entry.has_changed().is_ok()
}

fn status_of(entry: &watch::Receiver<Progress>) -> Option<Progress> {
    let closed = entry.has_changed().is_err();
    match &*entry.borrow() {
        Progress::Finished(at, _) if at.elapsed() >= RESULT_TTL => None,
        Progress::Opening | Progress::Waiting if closed => None,
        progress => Some(progress.clone()),
    }
}

impl DesktopHandoffs {
    /// The chats that open once their turn is over.
    #[cfg(unix)]
    pub(crate) fn waiting(&self) -> Vec<String> {
        let requests = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let waiting = requests.iter().filter(|(_, entry)| pending(entry));
        waiting.map(|(session, _)| session.clone()).collect()
    }

    /// Whether a chat is being opened on the computer, or closed there.
    #[cfg(unix)]
    pub(crate) fn opening(&self) -> bool {
        super::SERIAL.try_lock().is_err()
    }

    /// Report an in-flight or recently completed open without starting anything.
    pub(crate) fn status(&self, session: &str) -> Option<Progress> {
        let requests = self.0.lock().unwrap_or_else(|p| p.into_inner());
        status_of(requests.get(session)?)
    }
}

/// Go on waiting for the chats that the last daemon was waiting for.
#[cfg(unix)]
pub fn wait_again(state: &Arc<AppState>, sessions: Vec<String>) {
    for session in sessions {
        if let Err(refusal) = enqueue(state, session) {
            tracing::warn!(
                reason = refusal.message,
                "a chat will not open on the computer"
            );
        }
    }
}

/// Join a pending request for this session, or enqueue one. A disconnected
/// phone does not cancel a move it already requested.
pub(crate) async fn request(state: &Arc<AppState>, session: String) -> Progress {
    let mut rx = match enqueue(state, session) {
        Ok(rx) => rx,
        Err(error) => return Progress::Finished(Instant::now(), Err(error)),
    };
    match rx
        .wait_for(|progress| !matches!(progress, Progress::Opening))
        .await
    {
        Ok(progress) => progress.clone(),
        Err(_) => Progress::Finished(
            Instant::now(),
            Err(refusal(
                "handoff_not_pending",
                "The computer did not finish opening this chat. Try again.",
            )),
        ),
    }
}

fn enqueue(state: &Arc<AppState>, session: String) -> Result<watch::Receiver<Progress>, Refusal> {
    let mut requests = state
        .desktop_handoffs
        .0
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    if let Some(existing) = requests.get(&session).filter(|entry| pending(entry)) {
        return Ok(existing.clone());
    }
    requests.retain(|_, entry| match completed_at(entry) {
        Some(at) => at.elapsed() < RESULT_TTL,
        None => entry.has_changed().is_ok(),
    });
    if requests.values().filter(|entry| pending(entry)).count() >= MAX_QUEUED {
        return Err(refusal(
            "handoff_queue_full",
            "Too many chats are waiting to open on the computer. Try again later.",
        ));
    }
    if requests.len() >= MAX_RECORDS
        && let Some(oldest) = requests
            .iter()
            .filter_map(|(path, entry)| completed_at(entry).map(|at| (at, path)))
            .min()
    {
        let path = oldest.1.clone();
        requests.remove(&path);
    }
    let (tx, rx) = watch::channel(Progress::Opening);
    requests.insert(session.clone(), rx.clone());
    drop(requests);
    let state = Arc::clone(state);
    crate::task::spawn(async move {
        let result = move_when_idle(&state, &session, &tx).await;
        tx.send_replace(Progress::Finished(Instant::now(), result));
    });
    Ok(rx)
}

async fn move_when_idle(
    state: &Arc<AppState>,
    session: &str,
    tx: &watch::Sender<Progress>,
) -> Result<Opened, Refusal> {
    let deadline = tokio::time::Instant::now() + WAIT_LIMIT;
    loop {
        // Anew each time: the turn it waits for may have gone on in a copy.
        let chat = Chat::act(&state.children, session).await;
        match open_on_laptop(state, &chat).await {
            Err(error) if error.code == "turn_running" => {
                tx.send_if_modified(|current| {
                    if matches!(current, Progress::Opening) {
                        *current = Progress::Waiting;
                        true
                    } else {
                        false
                    }
                });
            }
            result => return result,
        }
        loop {
            tokio::time::sleep(RETRY_INTERVAL).await;
            if tokio::time::Instant::now() >= deadline {
                return Err(refusal(
                    "handoff_expired",
                    "This chat did not become idle. Open it on the computer again when it finishes.",
                ));
            }
            // Retry ownership only when something can change. While waiting,
            // do not hold the handoff lock or repeatedly probe terminals.
            let working = state.children.working_file(&chat);
            if !state.children.handoff_busy(&working) {
                break;
            }
        }
    }
}
