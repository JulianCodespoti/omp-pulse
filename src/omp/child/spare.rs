//! The spare agent: one omp that has started and opened nothing yet, for the
//! chat that somebody is about to begin.
//!
//! A boot takes 0.5 s on a quiet computer and up to 10 s on a busy one. The
//! phone says when a person begins to write a new chat, and most write for
//! longer than that. The boot has not opened a session, so one that is never
//! used leaves no empty chat behind.
//!
//! INVARIANT: a spare is worth nothing next to a chat in use. It takes a free
//! slot, or that of an idle chat nobody looks at, which the message would take
//! anyway. It gives it back as soon as somebody else needs one, memory runs
//! short, an update wants to go ahead, or nobody has written for a while.

use super::*;
use std::sync::OnceLock;

/// How long a message may wait for the commands to be read. It takes 20 ms.
const LEARN_TIMEOUT: Duration = Duration::from_millis(300);

pub(super) struct Spare {
    cwd: String,
    /// When somebody was last about to begin a chat here.
    wanted: Instant,
    /// Empty until the process has started, and once it is taken.
    child: Arc<OnceLock<Arc<Child>>>,
    /// Whether it got through its boot.
    boot: tokio::task::JoinHandle<bool>,
}

impl Drop for Spare {
    fn drop(&mut self) {
        // One that is still booting is stopped by its `BootGuard`.
        self.boot.abort();
        if let Some(child) = self.child.get() {
            stop_unrouted(child);
        }
    }
}

impl Spare {
    fn usable(&self, model_inputs: u64) -> bool {
        let Some(child) = self.child.get() else {
            return !self.boot.is_finished();
        };
        child.alive.load(Ordering::SeqCst)
            && child.helper == extension::version(false)
            // Signed in or out since: it would not know the models.
            && child.model_inputs_at_spawn == Some(model_inputs)
    }
}

impl ChildManager {
    /// Somebody is about to begin a chat in `cwd`. Called again as long as they
    /// are at it.
    pub fn keep_ready(self: &Arc<Self>, cwd: &str) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let model_inputs = self.model_inputs();
        let mut spare = lock_poisoned(&self.spare);
        if let Some(spare) = spare.as_mut()
            && spare.cwd == cwd
            && spare.usable(model_inputs)
        {
            spare.wanted = Instant::now();
            return;
        }
        // The one for another folder, or that ended.
        drop(spare.take());
        if !reap::room_for_another() {
            return;
        }
        let (reserved, leaving) = match self.reserve_free_slot() {
            Some(reserved) => (Some(reserved), None),
            None => match self.retire_unwatched() {
                Some(child) => (None, child.physical.clone()),
                None => return,
            },
        };
        let child = Arc::new(OnceLock::new());
        let boot = tokio::spawn({
            let (manager, child, cwd) = (Arc::clone(self), Arc::clone(&child), cwd.to_string());
            async move {
                if let Some(leaving) = leaving {
                    let _ =
                        tokio::time::timeout(Duration::from_secs(2), leaving.wait_reaped()).await;
                }
                let Some(reserved) = reserved.or_else(|| manager.reserve_free_slot()) else {
                    return false;
                };
                match manager.boot_spare(&cwd, reserved, &child).await {
                    Ok(()) => {
                        metrics::inc("child_spare_ready");
                        true
                    }
                    Err(error) => {
                        debug!(cwd, %error, "no spare agent");
                        false
                    }
                }
            }
        });
        *spare = Some(Spare {
            cwd: cwd.to_string(),
            wanted: Instant::now(),
            child,
            boot,
        });
        metrics::inc("child_spare");
        // Maintenance sleeps while there are no agents.
        self.child_added.notify_one();
    }

    async fn boot_spare(
        &self,
        cwd: &str,
        reserved: Reservation,
        booting: &OnceLock<Arc<Child>>,
    ) -> Result<(), String> {
        let asking = self.reserve_commands(cwd);
        let child = self.spawn(cwd, String::new(), reserved)?;
        let guard = BootGuard(&child);
        let _ = booting.set(Arc::clone(&child));
        self.introduce(&child).await?;
        // What omp starts with by itself, for `do_open` to compare with.
        self.rpc_on(&child, "get_state", Value::Null, GET_STATE_TIMEOUT)
            .await?;
        // A chat reads the commands as it opens. Without this it had a second
        // agent started, to ask it for them, just when it needed its own.
        if let Some(asking) = asking {
            let learn = self.learn_commands(&child, cwd, "", asking);
            let _ = tokio::time::timeout(LEARN_TIMEOUT, learn).await;
        }
        // It waits, and no longer keeps the computer awake.
        child.unrouted_work.store(false, Ordering::SeqCst);
        child.busy_may_have_changed();
        drop(guard);
        Ok(())
    }

    /// The spare for `cwd`, if there is one. One that is still booting is
    /// further than one that would start now.
    ///
    /// The caller's [`BootGuard`] has it from here.
    pub(super) async fn take_spare(&self, cwd: &str) -> Option<Arc<Child>> {
        let mut spare = {
            let mut slot = lock_poisoned(&self.spare);
            match &*slot {
                Some(spare) if spare.cwd == cwd => slot.take()?,
                _ => return None,
            }
        };
        let booted = (&mut spare.boot).await.unwrap_or(false);
        if !booted || !spare.usable(self.model_inputs()) {
            return None;
        }
        // No longer the spare's to stop.
        let child = Arc::clone(std::mem::take(&mut spare.child).get()?);
        child.unrouted_work.store(true, Ordering::SeqCst);
        child.busy_may_have_changed();
        metrics::inc("child_spare_used");
        Some(child)
    }

    /// Stop the spare, and wait until its slot is free.
    pub(super) async fn give_up_spare(&self) {
        let Some(mut spare) = lock_poisoned(&self.spare).take() else {
            return;
        };
        spare.boot.abort();
        let _ = (&mut spare.boot).await;
        let owner = spare.child.get().and_then(|child| child.physical.clone());
        drop(spare);
        if let Some(owner) = owner {
            let _ = tokio::time::timeout(Duration::from_secs(2), owner.wait_reaped()).await;
        }
    }

    /// Stop the spare, if there is one, without waiting for it.
    pub(super) fn drop_spare(&self) {
        drop(lock_poisoned(&self.spare).take());
    }

    pub(super) fn has_spare(&self) -> bool {
        lock_poisoned(&self.spare).is_some()
    }

    /// The maintenance pass: kept no longer than an agent nobody looks at.
    pub(super) fn tend_spare(&self, short_of_memory: bool) {
        let kept = match self.config.child_unwatched_secs {
            0 => self.config.child_idle_secs,
            secs => secs,
        };
        let model_inputs = self.model_inputs();
        let mut spare = lock_poisoned(&self.spare);
        if spare.as_ref().is_some_and(|spare| {
            short_of_memory
                || !spare.usable(model_inputs)
                || (kept > 0 && spare.wanted.elapsed() >= Duration::from_secs(kept))
        }) {
            drop(spare.take());
        }
    }
}

// The tests drive a real process through a script.
#[cfg(all(test, unix))]
mod tests;
