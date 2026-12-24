//! "Show this chat on the phone", asked by another screen of the same person.
//!
//! Not a notification: it is neither recorded in the inbox nor replayed. A
//! phone that was away must not jump to a chat somebody pointed at an hour ago.
//! It rides the native stream as its own event without an SSE id, like
//! `push::progress`, and an app that predates it ignores the unknown name.
//!
//! The phone answers, because a stream does not tell: one whose phone lost the
//! network looks open until a write fails, much later.

use super::*;
use std::collections::HashMap;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::{broadcast, oneshot};

/// A phone in a pocket takes a moment. Whoever asked is looking at it, though.
const PATIENCE: Duration = Duration::from_secs(4);

struct Phones {
    wishes: broadcast::Sender<Value>,
    waiting: Mutex<HashMap<u64, oneshot::Sender<String>>>,
    last: AtomicU64,
}
static PHONES: LazyLock<Phones> = LazyLock::new(|| Phones {
    wishes: broadcast::channel(8).0,
    waiting: Mutex::default(),
    last: AtomicU64::new(0),
});

impl Phones {
    fn waiting(&self) -> std::sync::MutexGuard<'_, HashMap<u64, oneshot::Sender<String>>> {
        self.waiting.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// Forgotten with the request that made it, also when that is given up.
struct Wish(u64);
impl Drop for Wish {
    fn drop(&mut self) {
        PHONES.waiting().remove(&self.0);
    }
}

/// Live receiver, for one phone's stream.
pub fn subscribe() -> broadcast::Receiver<Value> {
    PHONES.wishes.subscribe()
}

/// Ask every listening phone to show `session`, which `computer` has when it is
/// not this one. What the first phone to answer did, or `None` without any.
pub async fn show(session: &str, computer: Option<&str>, title: &str) -> Option<String> {
    let wish = Wish(PHONES.last.fetch_add(1, Ordering::Relaxed));
    let (answer, answered) = oneshot::channel();
    PHONES.waiting().insert(wish.0, answer);
    let title = inbox::clip(title, 256);
    let mut event = json!({ "id": wish.0, "sessionPath": session, "title": title });
    if let Some(computer) = computer {
        event["computer"] = json!(computer);
    }
    PHONES.wishes.send(event).ok()?;
    tokio::time::timeout(PATIENCE, answered).await.ok()?.ok()
}

/// A phone says what it did with wish `id`. False when nobody waits for it.
pub fn shown(id: u64, how: &str) -> bool {
    let waiting = PHONES.waiting().remove(&id);
    waiting.is_some_and(|answer| answer.send(how.to_owned()).is_ok())
}
