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
    /// A supervisor send must still have a grant when it reaches the writer.
    /// It never waits in, or migrates with, the phone outbox.
    #[serde(skip)]
    pub grant: Option<Grant>,
    /// It waits for its turn or for a free agent, and nobody has been given it.
    #[serde(skip)]
    held: AtomicBool,
    #[serde(skip)]
    changed: Arc<Notify>,
}

struct Place {
    send: Weak<Sending>,
    /// None until we know which file this send is heading for. The other
    /// phone may already show the copy while this one names the original.
    file: Option<String>,
}

/// In the order they came. Each lasts for as long as somebody is sending it.
static SENDS: Mutex<Vec<Place>> = Mutex::new(Vec::new());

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
            grant: None,
            held: AtomicBool::new(false),
            changed: Arc::default(),
        }
    }

    /// Waiting for a free slot, including when an update passed the line
    /// on to us. Only `written_in` can say it is this command's turn.
    pub(super) fn record_wait(
        &self,
        ledger: &CommandLedger,
        cap: usize,
    ) -> Result<CommandReceipt, String> {
        let waiting = crate::omp::child::agents_busy_waiting_sentence(cap);
        ledger.update(
            &self.command_id,
            ReceiptState::Accepted,
            Some(crate::omp::child::AGENTS_BUSY),
            Some(&waiting),
        )
    }

    pub fn begin(self) -> Arc<Self> {
        let sending = Arc::new(self);
        let mut sends = SENDS.lock().unwrap_or_else(|p| p.into_inner());
        sends.retain(|place| place.send.strong_count() > 0);
        sends.push(Place {
            send: Arc::downgrade(&sending),
            file: None,
        });
        sending
    }

    // Registering a send, not reaching the writer, gives it its place.
    // Wait for the earlier sends to name their files, but only those to
    // this chat to finish. Subscribe while holding both the lock and the
    // earlier send, then release both before waiting for it to go away.
    pub(super) fn previous(&self, file: &str) -> Option<tokio::sync::futures::OwnedNotified> {
        let mut sends = SENDS.lock().unwrap_or_else(|p| p.into_inner());
        let here = sends
            .iter()
            .position(|p| std::ptr::eq(p.send.as_ptr(), self))?;
        if sends[here].file.as_deref() != Some(file) {
            sends[here].file = Some(file.to_owned());
            self.changed.notify_waiters();
        }
        sends[..here].iter().rev().find_map(|place| {
            let other = place.send.upgrade()?;
            (other.session == self.session || place.file.as_deref().is_none_or(|f| f == file))
                .then(|| Arc::clone(&other.changed).notified_owned())
        })
    }

    pub(super) async fn wait_for_turn<F: Future<Output = Chat>>(
        &self,
        locate: impl Fn() -> F,
    ) -> Chat {
        // A replay may have left the line early. And a prompt given to
        // omp while we waited can itself have started a new copy.
        loop {
            let chat = locate().await;
            let Some(changed) = self.previous(chat.file()) else {
                self.is_held(false);
                return chat;
            };
            self.is_held(true);
            changed.await;
        }
    }

    /// To be said once its receipt says so, and taken back before that changes.
    pub fn is_held(&self, held: bool) {
        self.held.store(held, Ordering::SeqCst);
    }
}

impl Drop for Sending {
    fn drop(&mut self) {
        self.changed.notify_waiters();
    }
}

#[cfg(unix)]
fn sends() -> Vec<Arc<Sending>> {
    let sends = SENDS.lock().unwrap_or_else(|p| p.into_inner());
    sends
        .iter()
        .filter_map(|place| place.send.upgrade())
        .collect()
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
        // Reserve each place before accepting requests. Every send must
        // be able to name its file without waiting for an earlier agent:
        // otherwise even unrelated chats could wait behind a full pool.
        for sending in self.held {
            sending.is_held(true);
            let sending = sending.begin();
            let state = Arc::clone(state);
            crate::task::spawn(async move {
                if let Err(error) = prompt_route(&state, &sending, true).await {
                    tracing::warn!(%error, "could not record the outcome of a waiting message");
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::ready;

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
        let last = begin("copy", "2");
        let other = begin("unrelated", "3");
        let file = std::cell::Cell::new("copy");
        let wait = last.wait_for_turn(|| ready(Chat::row(file.get())));
        tokio::pin!(wait);
        assert!(futures_util::poll!(&mut wait).is_pending());
        assert!(last.held.load(Ordering::SeqCst));
        // The second phone resolves first. Then we learn which two
        // sends were for the same file, which one can go straight away.
        let other_wait = other.wait_for_turn(|| ready(Chat::row("unrelated")));
        tokio::pin!(other_wait);
        assert!(futures_util::poll!(&mut other_wait).is_pending());
        assert!(replay.previous("copy").is_some());
        first.wait_for_turn(|| ready(Chat::row("copy"))).await;
        assert!(futures_util::poll!(&mut other_wait).is_ready());
        assert!(futures_util::poll!(&mut wait).is_pending());
        drop(replay);
        assert!(futures_util::poll!(&mut wait).is_pending());
        file.set("another copy");
        drop(first);
        assert_eq!(wait.await.file(), "another copy");
        assert!(!last.held.load(Ordering::SeqCst));
    }
}
