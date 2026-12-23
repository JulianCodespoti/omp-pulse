//! Chats made here that have no file yet.
//!
//! omp up to 18.8 wrote a session file with its first message only, so a chat
//! that is not on disk is either brand new or gone. The difference matters:
//! told to open a file that is not there, omp starts an empty session under
//! that name, and a chat that was deleted or moved seemed to have lost
//! everything.

use super::*;
use std::path::Path;

/// More than anybody leaves unused at once.
const MAX_FRESH: usize = 64;

impl ChildManager {
    pub(super) fn note_fresh(&self, session: &str, cwd: &str) {
        if Path::new(session).exists() {
            return;
        }
        let mut fresh = lock_poisoned(&self.fresh);
        fresh.retain(|(file, _)| !Path::new(file).exists());
        if fresh.len() >= MAX_FRESH {
            fresh.remove(0);
        }
        fresh.push((session.to_string(), cwd.to_string()));
    }

    pub(super) fn forget_fresh(&self, session: &str) {
        lock_poisoned(&self.fresh).retain(|(file, _)| file != session);
    }

    /// The folder of a new chat that has no file yet.
    pub(super) fn fresh_cwd(&self, session: &str) -> Option<String> {
        lock_poisoned(&self.fresh)
            .iter()
            .find(|(file, _)| file == session)
            .map(|(_, cwd)| cwd.clone())
    }

    /// Whether a chat without a file was made here and just has none yet.
    pub fn is_fresh(&self, session: &str) -> bool {
        self.fresh_cwd(session).is_some()
    }
}
