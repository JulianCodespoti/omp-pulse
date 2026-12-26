//! Messages on their way to an agent, for an update of the daemon (src/swap.rs):
//! it waits for those that are being handed over, and the next daemon sends the
//! ones that wait for a free agent.

use super::*;
use crate::omp::child::PromptDelivery;
use serde::{Deserialize, Serialize};
use std::sync::Weak;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::Notify;

/// A message as the phone sent it.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::server::http) struct Sending {
    /// The chat, by the path the phone has for it.
    pub named: String,
    pub session: String,
    pub command_id: String,
    pub text: String,
    pub images: Vec<Value>,
    pub delivery: PromptDelivery,
    /// It waits for its turn or for a free agent, and nobody has been given it.
    #[serde(skip)]
    held: AtomicBool,
    #[serde(skip)]
    done: Arc<Notify>,
}

/// In the order they came. Each lasts for as long as somebody is sending it.
static SENDS: Mutex<Vec<Weak<Sending>>> = Mutex::new(Vec::new());

impl Sending {
    pub fn new(
        [named, session, command_id, text]: [&str; 4],
        images: Vec<Value>,
        delivery: PromptDelivery,
    ) -> Self {
        Self {
            named: named.to_owned(),
            session: session.to_owned(),
            command_id: command_id.to_owned(),
            text: text.to_owned(),
            images,
            delivery,
            held: AtomicBool::new(false),
            done: Arc::default(),
        }
    }

    pub fn begin(self) -> Arc<Self> {
        let sending = Arc::new(self);
        let mut sends = SENDS.lock().unwrap_or_else(|p| p.into_inner());
        sends.retain(|send| send.strong_count() > 0);
        sends.push(Arc::downgrade(&sending));
        sending
    }

    // Registering a send, not reaching the writer, gives it its place.
    // Otherwise a phone can beat the task that resumes a whole chat's
    // waiting sends after an update. A replay can leave the line early, so
    // check again after each wake. Never keep the earlier send alive here.
    fn previous(&self) -> Option<tokio::sync::futures::OwnedNotified> {
        let sends = SENDS.lock().unwrap_or_else(|p| p.into_inner());
        let here = sends.iter().position(|s| std::ptr::eq(s.as_ptr(), self))?;
        sends[..here]
            .iter()
            .rev()
            .filter_map(Weak::upgrade)
            .find(|other| other.session == self.session)
            .map(|other| Arc::clone(&other.done).notified_owned())
    }

    pub(super) async fn wait_for_turn(&self) {
        while let Some(done) = self.previous() {
            self.is_held(true);
            done.await;
        }
        self.is_held(false);
    }

    /// To be said once its receipt says so, and taken back before that changes.
    pub fn is_held(&self, held: bool) {
        self.held.store(held, Ordering::SeqCst);
    }
}

impl Drop for Sending {
    fn drop(&mut self) {
        self.done.notify_waiters();
    }
}

#[cfg(unix)]
fn sends() -> Vec<Arc<Sending>> {
    let sends = SENDS.lock().unwrap_or_else(|p| p.into_inner());
    sends.iter().filter_map(Weak::upgrade).collect()
}

/// Whether a message is being handed over.
#[cfg(unix)]
pub(crate) fn sends_under_way() -> bool {
    let held = |send: &Arc<Sending>| send.held.load(Ordering::SeqCst);
    !sends().iter().all(held)
}

/// The messages that wait, for [`Unfinished::listen`].
#[cfg(unix)]
pub(crate) fn held_sends() -> Value {
    let held = sends().into_iter();
    held.filter(|send| send.held.load(Ordering::SeqCst))
        .filter_map(|send| serde_json::to_value(&*send).ok())
        .collect()
}

/// What the last daemon had begun with messages, and this one goes on with.
#[cfg(unix)]
pub struct Unfinished {
    /// Those an agent has: command, session file, and what the agents say.
    taken: Vec<(
        String,
        String,
        tokio::sync::broadcast::Receiver<crate::types::ChildEvent>,
    )>,
    held: Vec<Sending>,
}

#[cfg(unix)]
impl Unfinished {
    /// Before the agents are heard: one of them may be about to say that it is
    /// done with a message.
    pub fn listen(state: &AppState, held: Value) -> Self {
        let taken = state.commands.under_way().into_iter();
        let mut sends = Vec::new();
        for send in held.as_array().into_iter().flatten() {
            match serde_json::from_value(send.clone()) {
                Ok(send) => sends.push(send),
                Err(error) => {
                    tracing::warn!(%error, "a message that waited for an agent is lost");
                    let _ = state.commands.update(
                        send["commandId"].as_str().unwrap_or(""),
                        ReceiptState::Failed,
                        Some(crate::omp::child::AGENTS_BUSY),
                        Some(crate::authority::command_ledger::HELD_SEND_RESTARTED),
                    );
                }
            }
        }
        Self {
            taken: taken
                .map(|(command, file)| (command, file, state.children.subscribe()))
                .collect(),
            held: sends,
        }
    }

    /// Once the agents are here.
    pub fn go_on(self, state: &Arc<AppState>) {
        for (command, file, events) in self.taken {
            match state.children.identity(&file) {
                Some(source) => {
                    crate::task::spawn(watch_child_receipt(
                        Arc::clone(&state.commands),
                        events,
                        command,
                        file,
                        source,
                        Arc::clone(&state.session_states),
                    ));
                }
                None => {
                    let _ = state.commands.update(
                        &command,
                        ReceiptState::Forwarded,
                        Some(crate::authority::command_ledger::ACCEPTED_OUTCOME_UNTRACKED),
                        None,
                    );
                }
            }
        }
        // Reserve all their places before accepting requests. A second
        // update can take even the ones this task hasn't reached yet.
        let mut chats: HashMap<String, Vec<Arc<Sending>>> = HashMap::new();
        for sending in self.held {
            let chat = chats.entry(sending.session.clone()).or_default();
            sending.is_held(true);
            chat.push(sending.begin());
        }
        for sends in chats.into_values() {
            let state = Arc::clone(state);
            crate::task::spawn(async move {
                for sending in sends {
                    sending.is_held(false);
                    let id = &sending.command_id;
                    let begun = state
                        .commands
                        .update(id, ReceiptState::Dispatching, None, None);
                    if let Err(error) = begun {
                        tracing::warn!(%error, "a message that waited for an agent is not sent");
                        continue;
                    }
                    if let Err(error) = prompt_route(&state, &sending).await {
                        tracing::warn!(%error, "could not record the outcome of a waiting message");
                    }
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_later_send_waits_even_if_a_replay_between_them_returns_early() {
        let begin = |session: &str, id: &str| {
            Sending::new(
                [session, session, id, "test"],
                vec![],
                PromptDelivery::Queue,
            )
            .begin()
        };
        let first = begin("reserved", "1");
        let replay = begin("reserved", "1");
        let last = begin("reserved", "2");
        let other = begin("unrelated", "3");
        let wait = last.wait_for_turn();
        tokio::pin!(wait);
        assert!(futures_util::poll!(&mut wait).is_pending());
        assert!(last.held.load(Ordering::SeqCst));
        let other_wait = other.wait_for_turn();
        tokio::pin!(other_wait);
        assert!(futures_util::poll!(&mut other_wait).is_ready());
        drop(replay);
        assert!(futures_util::poll!(&mut wait).is_pending());
        drop(first);
        assert!(futures_util::poll!(&mut wait).is_ready());
        assert!(!last.held.load(Ordering::SeqCst));
    }
}
