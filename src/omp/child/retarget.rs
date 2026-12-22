//! Re-keying a live child to another file: retargeting an idle child at the
//! cap or following omp's fork, with an explicit stop before a busy fork.

use super::*;
use crate::metrics;

use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use tracing::{debug, info};

fn retarget_ready(child: &Child, gate: &ChildGate) -> bool {
    child.alive.load(Ordering::SeqCst)
        && !child_busy_locked(child, gate, now_ms())
        // A switch would queue behind a read omp has not answered.
        && gate.pending.is_empty()
        && lock_poisoned(&child.active_prompt).command_id().is_none()
        // A switch ends a waiting or paused loop, which only this omp holds.
        && !background_pending(child.loop_held_since.load(Ordering::SeqCst), now_ms())
}

#[derive(PartialEq, Eq)]
enum ForkMode {
    Idle,
    Stop,
}

impl ChildManager {
    /// Re-target the least-recently-active IDLE child to `session_path` when
    /// the pool is at the cap, instead of evicting it: switch_session on a
    /// warm child (59-444 ms measured) beats kill+spawn (1.3-2.7 s boot +
    /// 281 MiB) and adds zero memory. switch_session REPLACES the in-memory
    /// entry list and message array wholesale — no merge, no cross-session
    /// bleed — but retained RSS does NOT come back on switch, so the RSS
    /// recycler (`child_rss_mb`) remains the generational bound on a
    /// long-lived multiplexed child. Serialized by `retarget_lock` so two
    /// concurrent at-cap opens cannot both pick the same child; re-checks the
    /// pool and re-picks under the lock. Never touches a streaming child or
    /// one awaiting a phone answer (a switch would abort an in-flight turn).
    /// Any error falls back to evict+spawn — correctness beats the 444 ms.
    /// Only boot and this exclusive capability can switch; the generic RPC
    /// surface cannot move a child behind its registry key.
    ///
    /// Fails only when no other child could open it for `chat` either.
    pub(super) async fn retarget_idle(
        &self,
        chat: &Chat,
        session_path: &str,
        target_cwd: &str,
    ) -> Result<Option<Ready>, String> {
        // INVARIANT: Director children carry the Director extension and internal
        // bearer token; ordinary children must never inherit them, and Director
        // sessions must never be hosted inside an ordinary child.
        if crate::sessions::jsonl::is_director_session(std::path::Path::new(session_path)) {
            return Ok(None);
        }
        let _guard = self.retarget_lock.lock().await;
        if self.live_count() > self.config.max_children {
            return Ok(None);
        }
        // Only retarget an idle child booted in the SAME project directory:
        // `child.cwd` is immutable and fixes omp's process cwd, `.omp/` config,
        // local skills, command catalogue, and MCP servers. Retargeting across
        // projects silently ran Project B inside Project A's runtime context.
        // Selection and acquisition share registry -> gate ordering. Selection
        // is only a hint; recheck the winner before retaining its capability.
        let candidate = {
            let map = lock_poisoned(&self.children);
            let oldest = map
                .iter()
                .filter_map(|(path, child)| {
                    if crate::sessions::jsonl::is_director_session(std::path::Path::new(path)) {
                        return None;
                    }
                    if child.cwd != target_cwd {
                        return None;
                    }
                    let gate = lock_poisoned(&child.gate);
                    retarget_ready(child, &gate).then(|| (path.clone(), Arc::clone(child)))
                })
                .min_by_key(|(_, child)| child.last_active.load(Ordering::SeqCst));
            oldest.and_then(|(path, child)| {
                let lease = {
                    let mut gate = lock_poisoned(&child.gate);
                    if !retarget_ready(&child, &gate)
                        || lock_poisoned(&child.session).as_str() != path
                    {
                        return None;
                    }
                    let token = gate.token().ok()?;
                    gate.phase = ChildPhase::Retargeting(token);
                    child.busy_may_have_changed();
                    RetargetLease {
                        child: Arc::clone(&child),
                        token,
                        doing: Lost::Switch(session_path.to_string()),
                    }
                };
                let epoch = child.binding_epoch.load(Ordering::SeqCst);
                Some((path, child, epoch, lease))
            })
        };
        let Some((old_path, child, epoch, lease)) = candidate else {
            return Ok(None);
        };
        let exclusive = RpcAccess::Retarget(lease.token);
        let holder = self
            .await_holder(&child, chat, session_path, exclusive)
            .await;
        if let Err(held) = holder {
            lock_poisoned(&child.gate).end_retarget(lease.token);
            child.gate_changed();
            return Err(held);
        }
        // Waiting for `retarget_lock` alone can take as long as another switch.
        let switched = match self.refuse_foreign(session_path) {
            Err(refusal) => Err(refusal.into()),
            Ok(()) => {
                Self::dispatch_rpc(
                    &child,
                    &self.next_rpc_id(),
                    "switch_session",
                    json!({ "sessionPath": session_path }),
                    SWITCH_SESSION_TIMEOUT,
                    exclusive,
                )
                .await
            }
        };
        match switched {
            Ok(sw) if sw.get("cancelled").and_then(Value::as_bool) != Some(true) => {}
            // omp answered that it did not switch, or never got the call. A
            // failed switch restores the session it came from (its
            // switchSession, 18.10.4 to 19.8.9), so the child is as it was.
            // Treating that as unknown cost a healthy child every time a
            // chat's saved model was gone.
            Ok(_) | Err(DispatchError::Rejected(_) | DispatchError::Unsent(_)) => {
                debug!("the idle child could not switch; falling back to spawn");
                lock_poisoned(&child.gate).end_retarget(lease.token);
                child.gate_changed();
                return Ok(None);
            }
            Err(DispatchError::Unconfirmed(e)) => {
                debug!("retarget switch_session went unanswered ({e})");
                return Ok(None); // the lease leaves the settler to ask where it is
            }
        }
        // Hold exclusive ownership until omp has said where the switch ended.
        let landed = match Self::rpc_with_id(
            &child,
            &self.next_rpc_id(),
            "get_state",
            Value::Null,
            GET_STATE_TIMEOUT,
            exclusive,
        )
        .await
        {
            Ok(state) => follow::landing(&state, session_path).await,
            Err(e) => Err(e),
        };
        let session = match landed {
            Ok(session) => session,
            Err(e) => {
                debug!("the switched child's file is unknown: {e}");
                return Ok(None);
            }
        };
        let retired_source = {
            let mut map = lock_poisoned(&self.children);
            if spawn::refuse_linked(&session).is_err() {
                drop(map);
                self.discard(&child, "the chat is open elsewhere");
                return Ok(None);
            }
            let mut gate = lock_poisoned(&child.gate);
            if !child.alive.load(Ordering::SeqCst)
                || gate.phase != ChildPhase::Retargeting(lease.token)
                || child.binding_epoch.load(Ordering::SeqCst) != epoch
                || !map
                    .get(&old_path)
                    .is_some_and(|current| Arc::ptr_eq(current, &child))
                || map
                    .get(&session)
                    .is_some_and(|current| !Arc::ptr_eq(current, &child))
                || lock_poisoned(&child.session).as_str() != old_path
            {
                return Ok(None);
            }
            let retired = follow::rekey_locked(&self.tx, &mut map, &mut gate, &child, &session);
            lock_poisoned(&child.retained_agents).reset(child.binding_epoch.load(Ordering::SeqCst));
            if session != session_path {
                follow::note_copy(&child, session_path, &session);
            }
            gate.end_retarget(lease.token);
            retired
        };
        follow::announce_rekey(&self.tx, &child, &old_path, &session, retired_source);
        metrics::inc("child_retarget");
        info!("retargeted idle child ({old_path}) -> {session}");
        Ok(Some(Ready {
            child: Arc::clone(&child),
            session,
        }))
    }

    /// omp's `/fork` on a session this daemon's child writes: RPC `fork` with
    /// no `entryId` copies the WHOLE session (artifacts included) into a new
    /// file and the child carries on there, exactly as the TUI's
    /// `handleForkCommand`. The child is then re-keyed to the copy, so a later
    /// request for the source boots or retargets a writer for the untouched
    /// original instead of landing in the fork. Exclusive from admission
    /// through the re-key: calls cannot reach the writer under its old key
    /// once its file changes. An unknown binding is quarantined.
    ///
    /// Returns the new session file, or None when omp cancelled the fork.
    pub async fn fork_session(&self, session_path: &str) -> Result<Option<String>, String> {
        self.fork_session_with_mode(session_path, ForkMode::Idle, |_| std::future::ready(Ok(())))
            .await
    }

    /// Stop a live turn before following omp's fork. This never opens a new
    /// writer and uses the same exclusive binding for the abort and the fork.
    /// Persist any withdrawn queue on the source before the writer moves.
    pub async fn stop_and_fork_session<F, R>(
        &self,
        session_path: &str,
        retain_queue: F,
    ) -> Result<Option<String>, String>
    where
        F: FnOnce(Value) -> R,
        R: Future<Output = Result<(), String>>,
    {
        self.fork_session_with_mode(session_path, ForkMode::Stop, retain_queue)
            .await
    }

    async fn fork_session_with_mode<F, R>(
        &self,
        session_path: &str,
        mode: ForkMode,
        retain_queue: F,
    ) -> Result<Option<String>, String>
    where
        F: FnOnce(Value) -> R,
        R: Future<Output = Result<(), String>>,
    {
        let child = self
            .child(session_path)
            .ok_or_else(|| "agent process not running".to_string())?;
        let (epoch, lease, stop_turn) = {
            let map = lock_poisoned(&self.children);
            let mut gate = lock_poisoned(&child.gate);
            if !map
                .get(session_path)
                .is_some_and(|current| Arc::ptr_eq(current, &child))
                || lock_poisoned(&child.session).as_str() != session_path
            {
                return Err("agent process session binding changed".to_string());
            }
            let idle = retarget_ready(&child, &gate);
            if !idle {
                // Do not turn "Stop and fork" into permission to interrupt an
                // unrelated side operation or bypass an uncertain pipe write.
                let running = child.streaming.load(Ordering::SeqCst)
                    || child.compacting.load(Ordering::SeqCst)
                    || lock_poisoned(&child.active_prompt).outstanding(now_ms());
                // A normal prompt leaves a maintenance reservation until a
                // native state sample clears it. Stop itself joins that
                // unwind, so only outstanding pipe work fences admission.
                if mode == ForkMode::Idle
                    || !child.alive.load(Ordering::SeqCst)
                    || !gate.ordinary_ready()
                    || !gate.pending.is_empty()
                    || gate.raw_writes != 0
                    || !running
                    // A dialog may need an ordinary UI reply to unwind. Do
                    // not lock its replies out while waiting for abort.
                    || !lock_poisoned(&child.pending_ui).is_empty()
                    || !lock_poisoned(&child.extension_replies).is_empty()
                {
                    return Err("Wait for the current work to finish before forking.".to_string());
                }
            }
            let token = gate.token()?;
            gate.phase = ChildPhase::Retargeting(token);
            child.busy_may_have_changed();
            let lease = RetargetLease {
                child: Arc::clone(&child),
                token,
                doing: Lost::Fork,
            };
            (child.binding_epoch.load(Ordering::SeqCst), lease, !idle)
        };
        if stop_turn {
            // The native reply waits for the agent loop and its unwind. A
            // plain abort can immediately run queued steering, so withdraw
            // input as Stop does and keep it with the original conversation.
            let stopped = Self::rpc_with_id(
                &child,
                &self.next_rpc_id(),
                "abort_and_restore_queue",
                Value::Null,
                ABORT_TIMEOUT,
                RpcAccess::Retarget(lease.token),
            )
            .await;
            let retained = match stopped {
                Ok(queue) => retain_queue(queue).await,
                Err(error) => Err(error),
            };
            if let Err(error) = retained {
                // No operation that can move the binding was submitted.
                lock_poisoned(&child.gate).end_retarget(lease.token);
                child.gate_changed();
                return Err(error);
            }
        }
        let forked = Self::rpc_with_id(
            &child,
            &self.next_rpc_id(),
            "fork",
            json!({}),
            SWITCH_SESSION_TIMEOUT,
            RpcAccess::Retarget(lease.token),
        )
        .await;
        // Whatever the answer said, the file the child writes now decides the
        // key. A timed-out fork refuses this read, and the settler asks once
        // omp is past it.
        let current = Self::rpc_with_id(
            &child,
            &self.next_rpc_id(),
            "get_state",
            Value::Null,
            GET_STATE_TIMEOUT,
            RpcAccess::Retarget(lease.token),
        )
        .await
        .ok()
        .and_then(|state| Some(follow::canonical(state.get("sessionFile")?.as_str()?)));
        let stayed = current.as_deref() == Some(session_path);
        let new_path = match forked {
            Err(e) => {
                if stayed {
                    lock_poisoned(&child.gate).end_retarget(lease.token);
                    child.gate_changed();
                }
                return Err(e);
            }
            Ok(data) if data.get("cancelled").and_then(Value::as_bool) == Some(true) => {
                if stayed {
                    lock_poisoned(&child.gate).end_retarget(lease.token);
                    child.gate_changed();
                    return Ok(None);
                }
                return Err("fork was cancelled but the session file changed".to_string());
            }
            Ok(_) => match current {
                Some(path) if !stayed && !path.is_empty() => path,
                _ => return Err("fork: the agent did not report the new session".to_string()),
            },
        };
        let retired_source = {
            let mut map = lock_poisoned(&self.children);
            let mut gate = lock_poisoned(&child.gate);
            if !child.alive.load(Ordering::SeqCst)
                || gate.phase != ChildPhase::Retargeting(lease.token)
                || child.binding_epoch.load(Ordering::SeqCst) != epoch
                || !map
                    .get(session_path)
                    .is_some_and(|current| Arc::ptr_eq(current, &child))
                || map
                    .get(&new_path)
                    .is_some_and(|current| !Arc::ptr_eq(current, &child))
                || lock_poisoned(&child.session).as_str() != session_path
            {
                return Err("agent process changed during the fork".to_string());
            }
            let retired = follow::rekey_locked(&self.tx, &mut map, &mut gate, &child, &new_path);
            lock_poisoned(&child.retained_agents).reset(child.binding_epoch.load(Ordering::SeqCst));
            gate.end_retarget(lease.token);
            retired
        };
        follow::announce_rekey(&self.tx, &child, session_path, &new_path, retired_source);
        metrics::inc("child_fork");
        info!("forked child session {session_path} -> {new_path}");
        Ok(Some(new_path))
    }
}
