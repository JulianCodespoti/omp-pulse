//! Per-child admission state: the prompt lifecycle, the phase gate that
//! linearises RPCs against retirement, and the RAII leases and waiters around it.

use super::*;

use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::oneshot;

#[cfg(unix)]
mod carried;
#[cfg(unix)]
pub(super) use carried::CarriedGate;

/// How long an accepted prompt with no `agent_start` yet keeps the child
/// busy. omp acknowledges a prompt at admission, BEFORE its usage preflight,
/// pending-message flush and pre-prompt compaction (18.8.6
/// `#promptWithMessage` calls `onPromptAdmitted` first), so a pre-start window
/// of seconds to minutes is normal. The bound only frees a child whose
/// reservation leaked (overlapping prompts that all failed stay `Ambiguous`
/// until the next turn ends).
pub(super) const PROMPT_RESERVATION_MAX_MS: u64 = 15 * 60 * 1000;

/// `since` is the unix ms of the latest reservation.
#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub(super) enum PromptLifecycle {
    #[default]
    Idle,
    Claimed {
        id: String,
        since: u64,
    },
    Ambiguous {
        since: u64,
    },
}

impl PromptLifecycle {
    pub(super) fn reserve(&mut self, command_id: &str, now: u64) {
        *self = match self {
            Self::Idle => Self::Claimed {
                id: command_id.to_owned(),
                since: now,
            },
            Self::Claimed { .. } | Self::Ambiguous { .. } => Self::Ambiguous { since: now },
        };
    }

    pub(super) fn command_id(&self) -> Option<&str> {
        match self {
            Self::Claimed { id, .. } => Some(id),
            Self::Idle | Self::Ambiguous { .. } => None,
        }
    }

    /// An accepted prompt has not finished, so its turn may not have started
    /// yet: the window between omp's `response` and `agent_start`.
    pub(super) fn outstanding(&self, now: u64) -> bool {
        match self {
            Self::Idle => false,
            Self::Claimed { since, .. } | Self::Ambiguous { since } => {
                now.saturating_sub(*since) < PROMPT_RESERVATION_MAX_MS
            }
        }
    }

    pub(super) fn clear_if(&mut self, command_id: &str) {
        if self.command_id() == Some(command_id) {
            *self = Self::Idle;
        }
    }

    pub(super) fn finish(&mut self) -> Option<String> {
        match std::mem::take(self) {
            Self::Claimed { id, .. } => Some(id),
            Self::Idle | Self::Ambiguous { .. } => None,
        }
    }
}

// One mutex linearizes observed work with the synchronous retirement request.
// The pending map owns registered work: giving up on a call marks it, and only
// omp's answer, or proof that omp is past it, erases it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum ChildPhase {
    #[default]
    Active,
    Retargeting(u64),
    Switching(u64),
    PlanTransition(u64),
    /// Between two daemons (handover.rs): nothing is sent, and nobody listens.
    #[cfg_attr(not(unix), expect(dead_code))]
    HandingOver,
    Terminating,
    Finished,
}

/// What a call can still do to the session after its caller gave up on it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Effect {
    Nothing,
    Writes,
    /// Leaves the child on another session file when it lands.
    Moves,
}

/// Unknown commands count as writes: calling one harmless claims that a send
/// may overtake its missing answer.
fn effect(command: &str) -> Effect {
    match command {
        "switch_session" | "fork" | "new_session" => Effect::Moves,
        // A stop ends a turn or a voice call. omp runs it before whatever is
        // sent after it.
        "abort" | "abort_and_restore_queue" | "abort_bash" | "live_stop" => Effect::Nothing,
        read if read.starts_with("get_") => Effect::Nothing,
        _ => Effect::Writes,
    }
}

pub(super) fn writes(command: &str) -> bool {
    effect(command) != Effect::Nothing
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
enum Call {
    Waiting,
    /// Its deadline passed. Only omp knows whether it still lands, so the
    /// settler (settle.rs) asks.
    Abandoned,
    /// omp could not be asked because it was working. The call no longer holds
    /// up sends, but it is still unanswered.
    Waived,
}

pub(super) struct PendingRpc {
    pub(super) token: u64,
    pub(super) command: String,
    pub(super) binding_epoch: u64,
    pub(super) stream_generation: u64,
    pub(super) maintenance_generation: u64,
    pub(super) maintenance_after_commands: bool,
    call: Call,
    // Up to two additions: two already means ambiguous.
    queued: Vec<String>,
    pub(super) tx: oneshot::Sender<Result<Value, DispatchError>>,
}

impl PendingRpc {
    /// Its caller has gone, so this answer tells the gate something new.
    pub(super) fn overdue(&self) -> bool {
        self.call != Call::Waiting
    }
}

/// A call that moves the child to another file has no known outcome, or omp
/// named a file this child is not registered for.
#[derive(serde::Serialize, serde::Deserialize)]
struct LostBinding {
    since: u64,
    by: Lost,
}

/// How the file a child is on came into question. Of two reasons at once the
/// earlier one here says more about where the child is.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Serialize, serde::Deserialize)]
pub(super) enum Lost {
    /// By a fork nobody heard the end of. The file it makes names its source in
    /// `parentSession`, as a copy by an older omp does, so without this the
    /// fork passed for the chat itself and got its next message.
    Fork,
    /// By a switch to this file. The child may be on it, so no other process
    /// of ours may open it yet.
    Switch(String),
    /// omp said that it could not keep writing the file.
    Copied,
    Unexplained,
}

/// What the file omp is on has to do with the one its child is registered for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kin {
    /// It is that file, in another folder.
    Moved,
    /// Its header says that it goes on with it (`continuationOf`).
    Continues,
    /// Its header names it as the source (`parentSession`): a fork, or a copy
    /// by an omp older than 18.13.2.
    Names,
    Unrelated,
}

/// Where omp says the child is, when asked after an unanswered call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Whereabouts {
    /// On the file it is registered for.
    Bound,
    /// On one it cannot be registered for: another agent or a desktop has it.
    Elsewhere,
    /// No answer by the deadline.
    Silent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Verdict {
    Settled,
    /// Something is running that must not be cut. Ask again.
    AskAgain,
    /// The gate is closed for good: stop the process.
    Retire,
}

#[derive(Default)]
pub(super) struct ChildGate {
    pub(super) phase: ChildPhase,
    /// A run has begun and has not yielded yet.
    pub(super) in_run: bool,
    next_token: u64,
    pub(super) stream_generation: u64,
    /// A command acknowledgement is not completion of native maintenance.
    pub(super) maintenance_pending: bool,
    pub(super) maintenance_generation: u64,
    pub(super) maintenance_probe_running: bool,
    pub(super) pending: HashMap<String, PendingRpc>,
    /// Owner item id to the send that put it there, only while still held.
    /// Keep unclaimed ids too: a promotion is not a new send.
    pub(super) held: HashMap<String, Option<String>>,
    pub(super) raw_writes: usize,
    /// The token count when a dialog answer failed on its way into the pipe.
    unknown_write: Option<u64>,
    lost_binding: Option<LostBinding>,
    /// Someone's call that writes went to the file this child is on now. The
    /// daemon's own extension calls do not count.
    pub(super) asked_to_write: bool,
    /// Token of the settler's latest state read.
    asked: u64,
    /// Latched before a submitted stop so monitor EOF preserves its meaning.
    pub(super) intended_exit: Option<Exit>,
}

impl ChildGate {
    pub(super) fn ordinary_ready(&self) -> bool {
        self.phase == ChildPhase::Active && !self.fenced()
    }

    /// A new call could collide with one whose outcome is unknown. A read
    /// cannot collide, so an unanswered one never fences.
    fn fenced(&self) -> bool {
        self.lost_binding.is_some()
            || self.unknown_write.is_some()
            || self
                .pending
                .values()
                .any(|rpc| rpc.call == Call::Abandoned && writes(&rpc.command))
    }

    /// Only omp can say how something ended, and nobody has asked it yet.
    pub(super) fn in_doubt(&self) -> bool {
        self.lost_binding.is_some()
            || self.unknown_write.is_some()
            || self.pending.values().any(|rpc| rpc.call == Call::Abandoned)
    }

    /// [`Self::in_doubt`], or a call that was waived without an answer: the
    /// settler keeps asking about those, or the child would count as busy and
    /// hold its slot for good.
    pub(super) fn unanswered(&self) -> bool {
        self.in_doubt() || self.pending.values().any(|rpc| rpc.call == Call::Waived)
    }

    pub(super) fn binding_known(&self) -> bool {
        self.lost_binding.is_none()
    }

    /// Whether this child may have landed on `session` without being
    /// registered for it.
    pub(super) fn may_be_on(&self, session: &str) -> bool {
        self.lost_binding
            .as_ref()
            .is_some_and(|lost| matches!(&lost.by, Lost::Switch(file) if file == session))
    }

    /// The file a lost switch was for, taken as the child leaves.
    pub(super) fn take_lost_target(&mut self) -> Option<String> {
        match self.lost_binding.take()?.by {
            Lost::Switch(file) => Some(file),
            _ => None,
        }
    }

    /// Whether the conversation itself is in the file omp is on now, so that
    /// everyone goes along. Otherwise the child has only left it.
    pub(super) fn conversation_went(&self, kin: Kin) -> bool {
        match kin {
            Kin::Moved | Kin::Continues => true,
            Kin::Names => self.said_it_copied(),
            Kin::Unrelated => false,
        }
    }

    pub(super) fn said_it_copied(&self) -> bool {
        matches!(&self.lost_binding, Some(lost) if lost.by == Lost::Copied)
    }

    /// A write that omp may still be carrying out within its deadline.
    pub(super) fn call_running(&self) -> bool {
        self.raw_writes != 0
            || self
                .pending
                .values()
                .any(|rpc| rpc.call == Call::Waiting && writes(&rpc.command))
    }

    pub(super) fn quiescent(&self) -> bool {
        self.ordinary_ready()
            && self.pending.is_empty()
            && self.raw_writes == 0
            && !self.maintenance_pending
    }

    pub(super) fn token(&mut self) -> Result<u64, String> {
        self.next_token = self
            .next_token
            .checked_add(1)
            .ok_or_else(|| "child operation token exhausted".to_string())?;
        Ok(self.next_token)
    }

    /// INVARIANT: the caller holds the child's stdin, so tokens are handed out
    /// in the order the frames reach omp. [`Self::judge`] relies on it.
    pub(super) fn admit_rpc(
        &mut self,
        id: &str,
        command: &str,
        binding_epoch: u64,
        tx: oneshot::Sender<Result<Value, DispatchError>>,
        access: RpcAccess<'_>,
    ) -> Result<u64, String> {
        // A bound request cannot change the file behind its registry key.
        // Switching is internal to boot or an exclusive retarget lease,
        // which also owns destination admission and the eventual rekey.
        if command == "switch_session"
            && !matches!(access, RpcAccess::Boot | RpcAccess::Retarget(_))
        {
            return Err("command not allowed".to_string());
        }
        if self.pending.contains_key(id) {
            return Err("duplicate in-flight rpc id".to_string());
        }
        let allowed = match access {
            RpcAccess::Boot | RpcAccess::Bound(..) => self.ordinary_ready(),
            RpcAccess::Retarget(token) => {
                self.phase == ChildPhase::Retargeting(token) && !self.fenced()
            }
            RpcAccess::Stop(..) => !matches!(
                self.phase,
                ChildPhase::HandingOver | ChildPhase::Terminating | ChildPhase::Finished
            ),
            RpcAccess::Ask(..) => self.phase == ChildPhase::Active && command == "get_state",
        };
        if !allowed {
            return Err(UNAVAILABLE.to_string());
        }
        let direct_switch =
            command == "switch_session" && !matches!(access, RpcAccess::Retarget(_));
        if direct_switch && (!self.pending.is_empty() || self.raw_writes != 0) {
            return Err("agent process has in-flight work".to_string());
        }
        let token = self.token()?;
        if tracks_maintenance(id, command) {
            self.maintenance_pending = true;
            self.maintenance_generation = self.maintenance_generation.wrapping_add(1);
        }
        if direct_switch {
            self.phase = ChildPhase::Switching(token);
        }
        if matches!(access, RpcAccess::Ask(..)) {
            self.asked = token;
        }
        if matches!(access, RpcAccess::Bound(..))
            && writes(command)
            && !id.starts_with(extension::RPC_ID_PREFIX)
        {
            self.asked_to_write = true;
        }
        let maintenance_after_commands =
            command == "get_state" && !self.maintenance_commands_pending();
        self.pending.insert(
            id.to_string(),
            PendingRpc {
                token,
                command: command.to_string(),
                binding_epoch,
                stream_generation: self.stream_generation,
                maintenance_generation: self.maintenance_generation,
                maintenance_after_commands,
                call: Call::Waiting,
                queued: Vec::new(),
                tx,
            },
        );
        Ok(token)
    }

    /// The child has no keyboard. PROMPT_ORDER serialises its phone prompts
    /// through admission, and omp publishes the new held object before the
    /// admitting response. Don't guess from the words, or from a removal:
    /// a delivery and an explicit withdrawal both empty the queue.
    pub(super) fn see_queue(&mut self, snapshot: &serde_json::Map<String, Value>, epoch: u64) {
        let mut prompts = self.pending.iter_mut().filter(|(id, rpc)| {
            id.starts_with("pulse-prompt:") && rpc.command == "prompt" && rpc.binding_epoch == epoch
        });
        let mut prompt = prompts.next().filter(|_| prompts.next().is_none());
        let mut previous = std::mem::take(&mut self.held);
        for id in ["steeringIds", "followUpIds"]
            .into_iter()
            .filter_map(|key| snapshot.get(key)?.as_array())
            .flatten()
            .filter_map(Value::as_str)
            .filter(|id| !id.is_empty() && !id.starts_with("taken-"))
        {
            let held = previous.remove(id);
            if held.is_none()
                && let Some((_, rpc)) = &mut prompt
                && rpc.queued.len() < 2
            {
                rpc.queued.push(id.to_owned());
            }
            self.held.insert(id.to_owned(), held.flatten());
        }
    }

    pub(super) fn confirm_queued(&mut self, id: &str, epoch: u64) {
        if let Some(command) = id.strip_prefix("pulse-prompt:")
            && let Some(rpc) = self.pending.get(id)
            && rpc.binding_epoch == epoch
            && !rpc.overdue()
            && let [item] = rpc.queued.as_slice()
            && let Some(held) = self.held.get_mut(item)
        {
            *held = Some(command.to_owned());
        }
    }

    pub(super) fn complete_rpc(&mut self, id: &str) -> Option<PendingRpc> {
        let rpc = self.pending.remove(id)?;
        if self.phase == ChildPhase::Switching(rpc.token) {
            self.phase = ChildPhase::Active;
        }
        Some(rpc)
    }

    /// A state read admitted before another command or maintenance event
    /// cannot settle that newer work. A positive sample invalidates older
    /// concurrent false samples just like the streaming snapshot fence.
    /// `after_commands` is captured at admission, not response time: a state
    /// read that overtook the command cannot later settle it after its ack.
    pub(super) fn accept_maintenance_snapshot(
        &mut self,
        generation: u64,
        compacting: bool,
        after_commands: bool,
    ) -> bool {
        if generation != self.maintenance_generation || !after_commands {
            return false;
        }
        if compacting {
            self.maintenance_generation = self.maintenance_generation.wrapping_add(1);
        }
        self.maintenance_pending = self.maintenance_commands_pending();
        true
    }

    pub(super) fn maintenance_commands_pending(&self) -> bool {
        self.pending
            .iter()
            .any(|(id, rpc)| tracks_maintenance(id, &rpc.command))
    }

    pub(super) fn accept_stream_snapshot(&mut self, generation: u64, streaming: bool) -> bool {
        if generation != self.stream_generation {
            return false;
        }
        if streaming {
            // A positive snapshot is observed work too. Older concurrent
            // false snapshots must not erase it; a new query can still refresh.
            self.stream_generation = self.stream_generation.wrapping_add(1);
        }
        true
    }

    pub(super) fn fail_rpc(&mut self, id: &str, token: u64, boot: bool) {
        // A response may already have removed this record and freed its id.
        // Never abandon the call that reused it.
        let Some(rpc) = self.pending.get_mut(id).filter(|rpc| rpc.token == token) else {
            return;
        };
        if boot {
            // Preserve unregistered boot's non-fatal timeout/write cleanup.
            // Registered ownership is stronger; this private access is never
            // used by a request routed to a registered session.
            self.complete_rpc(id);
            return;
        }
        rpc.call = Call::Abandoned;
        if effect(&rpc.command) == Effect::Moves {
            let by = match rpc.command.as_str() {
                "fork" => Lost::Fork,
                _ => Lost::Unexplained,
            };
            self.lose_binding(by);
        }
    }

    /// Nothing may be sent under this child's registry key until omp has said
    /// which file the child is on.
    pub(super) fn lose_binding(&mut self, by: Lost) {
        let by = match self.lost_binding.take() {
            Some(known) => known.by.min(by),
            None => by,
        };
        self.lost_binding = Some(LostBinding {
            since: self.next_token,
            by,
        });
    }

    /// The exclusive move is over and the child's file is known.
    pub(super) fn end_retarget(&mut self, token: u64) {
        if self.phase == ChildPhase::Retargeting(token) {
            self.phase = ChildPhase::Active;
        }
    }

    /// The exclusive move ended without anyone learning where it left the
    /// child.
    pub(super) fn lose_retarget(&mut self, token: u64, by: Lost) {
        if self.phase == ChildPhase::Retargeting(token) {
            self.lose_binding(by);
            self.phase = ChildPhase::Active;
        }
    }

    /// The extension closed the gate to create an approved plan's session and
    /// never said how that ended, which used to lock the chat for good.
    pub(super) fn expire_plan_transition(&mut self, token: u64) {
        if self.phase == ChildPhase::PlanTransition(token) {
            self.lose_binding(Lost::Unexplained);
            self.phase = ChildPhase::Active;
        }
    }

    /// Decide what to do about a child in doubt, from its answer to the
    /// settler's latest state read ([`RpcAccess::Ask`]).
    ///
    /// WHY one read is proof: omp runs the calls it reads one at a time, in
    /// order, and answers each before the next (its RPC input dispatcher,
    /// checked in 18.10.4 to 19.8.9). So a read sent after an unanswered
    /// switch is answered after the switch has ended, and the file it names is
    /// where the child stays.
    ///
    /// Prompts and shell commands it only starts in that order. One of them,
    /// `/move`, still changes the file after such a read. That is the same
    /// chat in a new place, so nothing sent meanwhile goes astray, and the read
    /// that follows every command finds it.
    ///
    /// `working` is a turn or other work that stopping the child would cut.
    pub(super) fn judge(&mut self, omp: Whereabouts, working: bool) -> Verdict {
        let asked = self.asked;
        match omp {
            Whereabouts::Bound => {
                self.pending
                    .retain(|_, rpc| rpc.call == Call::Waiting || rpc.token > asked);
                self.unknown_write.take_if(|since| *since < asked);
                self.lost_binding.take_if(|lost| lost.since < asked);
                return if self.unanswered() {
                    Verdict::AskAgain
                } else {
                    Verdict::Settled
                };
            }
            Whereabouts::Elsewhere if working => self.lose_binding(Lost::Unexplained),
            // The file was never in question. omp takes calls in order, so a
            // send now waits behind the unanswered one inside omp and cannot
            // overtake it; holding it back here would only refuse it.
            Whereabouts::Silent if working && self.binding_known() => {
                self.unknown_write = None;
                for rpc in self.pending.values_mut() {
                    if rpc.call == Call::Abandoned {
                        rpc.call = Call::Waived;
                    }
                }
            }
            Whereabouts::Silent if working => {}
            Whereabouts::Elsewhere | Whereabouts::Silent => {
                self.phase = ChildPhase::Terminating;
                self.intended_exit = Some(Exit::Planned);
                return Verdict::Retire;
            }
        }
        Verdict::AskAgain
    }

    /// Prompts omp may still start although nobody waits for their answer.
    pub(super) fn unanswered_prompts(&self) -> impl Iterator<Item = &str> {
        self.pending
            .iter()
            .filter(|(_, rpc)| rpc.call != Call::Waiting)
            .filter_map(|(id, _)| id.strip_prefix("pulse-prompt:"))
    }
}

pub(super) const UNAVAILABLE: &str =
    "agent process unavailable: it has not answered an earlier request yet";

pub(super) const COMMAND_ID_PREFIX: &str = "pulse-command:";

/// Internal request lanes, not slash-command content. These may acknowledge
/// before native maintenance finishes; extension controls have their own
/// completion guard and are deliberately not included.
fn tracks_maintenance(id: &str, command: &str) -> bool {
    matches!(command, "prompt" | "abort_and_prompt")
        && (id.starts_with(COMMAND_ID_PREFIX) || id.starts_with("pulse-prompt:"))
}

#[derive(Clone, Copy)]
pub(super) enum RpcAccess<'a> {
    /// Before registration only.
    Boot,
    Bound(&'a str, u64),
    Retarget(u64),
    /// Ends a turn or a voice call. Admitted whatever else is unanswered, including an earlier
    /// Stop: refusing it left the person watching a turn they could not end.
    Stop(&'a str, u64),
    /// The settler's own state read, the only other call allowed past a fence.
    Ask(&'a str, u64),
}

/// Owns one `extension_replies` slot for the lifetime of its request, so a
/// timed-out or cancelled caller never leaves a waiter that keeps the child
/// busy forever.
pub(super) struct ExtensionReplyGuard {
    pub(super) child: Arc<Child>,
    pub(super) req_id: String,
}

impl Drop for ExtensionReplyGuard {
    fn drop(&mut self) {
        lock_poisoned(&self.child.extension_replies).remove(&self.req_id);
        self.child.busy_may_have_changed();
    }
}

/// An extension reply is `{ok:true, ...data}` or `{ok:false, error}`; the
/// error is already a sentence for the phone.
pub(super) fn extension_reply_result(mut reply: Value) -> Result<Value, String> {
    if reply.get("ok").and_then(Value::as_bool) == Some(true) {
        if let Some(object) = reply.as_object_mut() {
            object.remove("ok");
        }
        return Ok(reply);
    }
    Err(reply
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("The agent couldn't do that.")
        .to_string())
}

pub(super) struct RetargetLease {
    pub(super) child: Arc<Child>,
    pub(super) token: u64,
    pub(super) doing: Lost,
}

impl Drop for RetargetLease {
    fn drop(&mut self) {
        // Cancellation cannot establish which session the remote now owns.
        // A move that ended properly left this phase already.
        lock_poisoned(&self.child.gate).lose_retarget(self.token, self.doing.clone());
        self.child.gate_changed();
    }
}

pub(super) struct RawWriteLease {
    pub(super) child: Arc<Child>,
    pub(super) complete: bool,
}

impl RawWriteLease {
    pub(super) fn complete(&mut self) {
        let mut gate = lock_poisoned(&self.child.gate);
        gate.raw_writes -= 1;
        self.complete = true;
        self.child.busy_may_have_changed();
    }
}

impl Drop for RawWriteLease {
    fn drop(&mut self) {
        if !self.complete {
            let mut gate = lock_poisoned(&self.child.gate);
            gate.raw_writes -= 1;
            gate.unknown_write = Some(gate.next_token);
            self.child.gate_changed();
        }
    }
}

#[cfg(test)]
mod properties;

#[cfg(test)]
mod tests {
    use super::*;

    fn gate_admit(gate: &mut ChildGate, id: &str, command: &str) -> u64 {
        let (tx, _rx) = oneshot::channel();
        gate.admit_rpc(id, command, 1, tx, RpcAccess::Bound("/fixture", 1))
            .expect("admit fixture RPC")
    }

    #[test]
    fn maintenance_cannot_settle_from_a_state_read_admitted_before_command_ack() {
        let mut gate = ChildGate::default();
        gate_admit(&mut gate, "pulse-command:c1", "prompt");
        assert!(gate.maintenance_pending);
        assert!(!gate.quiescent());
        gate_admit(&mut gate, "early", "get_state");
        let early = gate.complete_rpc("early").unwrap();
        gate.complete_rpc("pulse-command:c1").unwrap();
        assert!(!early.maintenance_after_commands);
        assert!(!gate.accept_maintenance_snapshot(
            early.maintenance_generation,
            false,
            early.maintenance_after_commands,
        ));
        assert!(gate.maintenance_pending);

        gate_admit(&mut gate, "fresh", "get_state");
        let fresh = gate.complete_rpc("fresh").unwrap();
        assert!(gate.accept_maintenance_snapshot(
            fresh.maintenance_generation,
            false,
            fresh.maintenance_after_commands,
        ));
        assert!(gate.quiescent());
    }

    #[test]
    fn newer_command_and_positive_maintenance_samples_fence_older_idle_samples() {
        let mut gate = ChildGate::default();
        gate_admit(&mut gate, "old", "get_state");
        let old = gate.complete_rpc("old").unwrap();
        gate_admit(&mut gate, "pulse-prompt:c1", "prompt");
        gate.complete_rpc("pulse-prompt:c1").unwrap();
        assert!(!gate.accept_maintenance_snapshot(
            old.maintenance_generation,
            false,
            old.maintenance_after_commands,
        ));
        assert!(gate.maintenance_pending);

        gate_admit(&mut gate, "positive", "get_state");
        gate_admit(&mut gate, "concurrent", "get_state");
        let positive = gate.complete_rpc("positive").unwrap();
        let concurrent = gate.complete_rpc("concurrent").unwrap();
        assert!(gate.accept_maintenance_snapshot(
            positive.maintenance_generation,
            true,
            positive.maintenance_after_commands,
        ));
        assert!(!gate.accept_maintenance_snapshot(
            concurrent.maintenance_generation,
            false,
            concurrent.maintenance_after_commands,
        ));
        gate_admit(&mut gate, "latest", "get_state");
        let latest = gate.complete_rpc("latest").unwrap();
        assert!(gate.accept_maintenance_snapshot(
            latest.maintenance_generation,
            false,
            latest.maintenance_after_commands,
        ));
    }

    #[test]
    fn an_unanswered_read_lets_sends_through_and_a_write_does_not() {
        for (command, fences) in [
            ("get_state", false),
            ("get_messages", false),
            ("get_available_commands", false),
            ("get_available_models", false),
            ("abort", false),
            ("set_model", true),
            ("prompt", true),
            ("a_command_omp_adds_next_year", true),
        ] {
            let mut gate = ChildGate::default();
            let token = gate_admit(&mut gate, "lost", command);
            gate.fail_rpc("lost", token, false);
            assert!(gate.in_doubt(), "{command}: omp has to be asked either way");
            let (tx, _rx) = oneshot::channel();
            let send = gate.admit_rpc("send", "prompt", 1, tx, RpcAccess::Bound("/fixture", 1));
            assert_eq!(send.is_err(), fences, "{command}");
            if let Err(error) = send {
                // The sender holds a message for a full pool. This is not one.
                assert!(agents_busy_message(&error).is_none());
            }
        }
    }

    #[test]
    fn gate_boot_timeout_is_forgotten_and_a_registered_one_is_not() {
        for boot in [true, false] {
            let mut gate = ChildGate::default();
            let (tx, _rx) = oneshot::channel();
            let token = gate
                .admit_rpc(
                    "subscribe",
                    "set_subagent_subscription",
                    1,
                    tx,
                    RpcAccess::Boot,
                )
                .unwrap();
            gate.fail_rpc("subscribe", token, boot);
            assert_eq!(gate.pending.is_empty(), boot);
            assert_eq!(gate.ordinary_ready(), boot);
        }
    }

    #[test]
    fn gate_timeout_retains_exact_rpc_until_late_response() {
        let mut gate = ChildGate::default();
        let token = gate_admit(&mut gate, "slow", "bash");
        gate.fail_rpc("slow", token, false);
        assert!(!gate.ordinary_ready());
        assert!(!gate.quiescent());
        assert!(gate.complete_rpc("unrelated").is_none());
        assert_eq!(gate.pending.len(), 1);
        assert_eq!(gate.complete_rpc("slow").expect("late reply").token, token);
        assert!(gate.complete_rpc("slow").is_none());
        assert!(gate.ordinary_ready());
        assert!(gate.quiescent());
    }

    #[test]
    fn gate_every_unanswered_write_must_drain_before_reopening() {
        let mut gate = ChildGate::default();
        let first = gate_admit(&mut gate, "first", "set_model");
        let second = gate_admit(&mut gate, "second", "bash");
        gate_admit(&mut gate, "healthy", "get_messages");
        gate.fail_rpc("first", first, false);
        gate.fail_rpc("second", second, false);
        gate.complete_rpc("second");
        assert!(!gate.ordinary_ready());
        gate.complete_rpc("first");
        assert!(gate.ordinary_ready());
        assert!(!gate.quiescent()); // healthy RPC still owns the child
        gate.complete_rpc("healthy");
        assert!(gate.quiescent());
    }

    #[test]
    fn gate_duplicate_live_id_preserves_original_sender() {
        let mut gate = ChildGate::default();
        let (tx, mut rx) = oneshot::channel();
        let original = gate
            .admit_rpc("same", "bash", 1, tx, RpcAccess::Boot)
            .unwrap();
        let (replacement, _replacement_rx) = oneshot::channel();
        assert!(
            gate.admit_rpc("same", "bash", 1, replacement, RpcAccess::Boot)
                .is_err()
        );
        let rpc = gate.complete_rpc("same").expect("original record");
        assert_eq!(rpc.token, original);
        rpc.tx.send(Ok(json!({"original": true}))).unwrap();
        assert_eq!(rx.try_recv().unwrap().unwrap(), json!({"original": true}));
    }

    #[test]
    fn gate_an_old_call_cannot_abandon_the_one_that_reused_its_id() {
        let mut gate = ChildGate::default();
        let first = gate_admit(&mut gate, "same", "set_model");
        gate.complete_rpc("same");
        let replacement = gate_admit(&mut gate, "same", "set_model");
        gate.fail_rpc("same", first, false);
        assert!(gate.ordinary_ready());
        assert_eq!(gate.pending["same"].token, replacement);
        gate.fail_rpc("same", replacement, false);
        assert!(!gate.ordinary_ready());
    }

    #[test]
    fn gate_boot_switch_is_exclusive_until_its_response() {
        let mut gate = ChildGate::default();
        let (tx, _rx) = oneshot::channel();
        let token = gate
            .admit_rpc("switch", "switch_session", 1, tx, RpcAccess::Boot)
            .unwrap();
        assert_eq!(gate.phase, ChildPhase::Switching(token));
        let (tx, _rx) = oneshot::channel();
        assert!(
            gate.admit_rpc("other", "bash", 1, tx, RpcAccess::Boot)
                .is_err()
        );
        assert!(!gate.quiescent());
        gate.complete_rpc("switch");
        assert!(gate.quiescent());
        gate_admit(&mut gate, "read", "get_state");
        let (tx, _rx) = oneshot::channel();
        assert!(
            gate.admit_rpc("switch-again", "switch_session", 1, tx, RpcAccess::Boot)
                .is_err()
        );
    }

    #[test]
    fn gate_raw_switch_cannot_bypass_managed_retargeting() {
        for access in [
            RpcAccess::Bound("/fixture", 1),
            RpcAccess::Stop("/fixture", 1),
            RpcAccess::Ask("/fixture", 1),
        ] {
            let mut gate = ChildGate::default();
            let (tx, rx) = oneshot::channel();
            assert_eq!(
                gate.admit_rpc("switch", "switch_session", 1, tx, access)
                    .unwrap_err(),
                "command not allowed"
            );
            assert!(
                rx.blocking_recv().is_err(),
                "no response owner was admitted"
            );
            assert!(gate.pending.is_empty());
            assert!(gate.quiescent());
            // Rejection must not quarantine the existing session writer.
            gate_admit(&mut gate, "state", "get_state");
        }
    }

    #[test]
    fn gate_retarget_capability_outlives_switch_and_refresh_responses() {
        let mut gate = ChildGate::default();
        let owner = gate.token().unwrap();
        gate.phase = ChildPhase::Retargeting(owner);
        for access in [RpcAccess::Boot, RpcAccess::Retarget(owner + 1)] {
            let (tx, _rx) = oneshot::channel();
            assert!(gate.admit_rpc("other", "get_state", 1, tx, access).is_err());
        }
        for (id, command) in [("switch", "switch_session"), ("refresh", "get_state")] {
            let (tx, _rx) = oneshot::channel();
            gate.admit_rpc(id, command, 1, tx, RpcAccess::Retarget(owner))
                .unwrap();
            gate.complete_rpc(id);
            assert_eq!(gate.phase, ChildPhase::Retargeting(owner));
            assert!(!gate.ordinary_ready());
        }
        gate.end_retarget(owner);
        assert!(gate.quiescent());
    }

    #[test]
    fn gate_raw_write_and_binding_uncertainty_survive_unrelated_reply() {
        let mut gate = ChildGate::default();
        gate_admit(&mut gate, "read", "get_state");
        gate.unknown_write = Some(gate.next_token);
        let owner = gate.token().unwrap();
        gate.phase = ChildPhase::Retargeting(owner);
        gate.lose_retarget(owner, Lost::Fork);
        gate.complete_rpc("read");
        assert!(gate.pending.is_empty());
        assert!(gate.unknown_write.is_some());
        assert!(!gate.binding_known());
        assert!(!gate.ordinary_ready());
        assert!(!gate.quiescent());
    }

    #[test]
    fn gate_abandoned_fork_leaves_the_binding_unknown() {
        // A fork that lands after the daemon stopped waiting moves the child
        // to the copy under the source's key; nothing may be routed to it.
        let mut gate = ChildGate::default();
        let owner = gate.token().unwrap();
        gate.phase = ChildPhase::Retargeting(owner);
        let (tx, _rx) = oneshot::channel();
        let token = gate
            .admit_rpc("fork", "fork", 1, tx, RpcAccess::Retarget(owner))
            .unwrap();
        gate.fail_rpc("fork", token, false);
        assert!(!gate.binding_known());
        gate.end_retarget(owner);
        assert!(!gate.ordinary_ready());

        // An abandoned settings write says nothing about the binding.
        let mut gate = ChildGate::default();
        let token = gate_admit(&mut gate, "rename", "set_session_name");
        gate.fail_rpc("rename", token, false);
        assert!(gate.binding_known());
    }

    #[test]
    fn gate_an_older_state_read_cannot_clear_a_newer_doubt() {
        let mut gate = ChildGate::default();
        let rename = gate_admit(&mut gate, "rename", "set_session_name");
        gate.fail_rpc("rename", rename, false);
        let (tx, _rx) = oneshot::channel();
        gate.admit_rpc("ask", "get_state", 1, tx, RpcAccess::Ask("/fixture", 1))
            .unwrap();
        // A dialog answer fails on the pipe while omp composes its reply.
        gate.unknown_write = Some(gate.next_token);
        gate.complete_rpc("ask");
        assert_eq!(gate.judge(Whereabouts::Bound, false), Verdict::AskAgain);
        assert!(!gate.pending.contains_key("rename"));
        assert!(!gate.ordinary_ready());
        let (tx, _rx) = oneshot::channel();
        gate.admit_rpc("again", "get_state", 1, tx, RpcAccess::Ask("/fixture", 1))
            .unwrap();
        gate.complete_rpc("again");
        assert_eq!(gate.judge(Whereabouts::Bound, false), Verdict::Settled);
        assert!(gate.quiescent());
    }

    #[test]
    fn gate_positive_state_snapshot_fences_concurrent_false_snapshot() {
        let mut gate = ChildGate::default();
        let concurrent_generation = gate.stream_generation;
        assert!(gate.accept_stream_snapshot(concurrent_generation, true));
        assert!(!gate.accept_stream_snapshot(concurrent_generation, false));
        // A fresh query remains able to observe a now-idle child.
        assert!(gate.accept_stream_snapshot(gate.stream_generation, false));
    }

    #[test]
    fn gate_state_request_remembers_its_admission_generation() {
        let mut gate = ChildGate {
            stream_generation: 8,
            ..ChildGate::default()
        };
        gate_admit(&mut gate, "state", "get_state");
        gate.stream_generation += 1; // an observed lifecycle event
        assert_eq!(gate.pending["state"].stream_generation, 8);
        assert_ne!(
            gate.pending["state"].stream_generation,
            gate.stream_generation
        );
    }

    #[test]
    fn only_one_new_held_item_at_admission_identifies_a_queued_prompt() {
        let mut gate = ChildGate::default();
        let queue = |held: &[&str], steering: &[&str]| {
            serde_json::json!({"followUpIds": held, "steeringIds": steering})
                .as_object()
                .unwrap()
                .clone()
        };
        gate.see_queue(&queue(&["one"], &[]), 1);
        gate_admit(&mut gate, "pulse-prompt:mine", "prompt");
        gate.see_queue(&queue(&["one", "two"], &["taken-0-first"]), 1);
        assert!(gate.held["two"].is_none());
        gate.confirm_queued("pulse-prompt:mine", 1);
        gate.complete_rpc("pulse-prompt:mine").unwrap();
        #[cfg(unix)] // Only Unix moves a live agent to the new daemon.
        let mut gate = ChildGate::from_carried(gate.carry());
        gate_admit(&mut gate, "pulse-prompt:other", "prompt");
        gate.see_queue(&queue(&["one"], &["two"]), 1);
        gate.confirm_queued("pulse-prompt:other", 1);
        gate.complete_rpc("pulse-prompt:other").unwrap();
        assert_eq!(gate.held["two"].as_deref(), Some("mine"));
        assert!(gate.held["one"].is_none());
        gate_admit(&mut gate, "pulse-prompt:unclear", "prompt");
        gate.see_queue(&queue(&["three"], &[]), 1);
        gate.see_queue(&queue(&["three", "four"], &[]), 1);
        gate.confirm_queued("pulse-prompt:unclear", 1);
        assert_eq!(gate.held.len(), 2);
        assert!(gate.held.values().all(Option::is_none));
    }

    #[test]
    fn overlapping_prompts_cannot_claim_each_others_turn() {
        let mut lifecycle = PromptLifecycle::default();
        lifecycle.reserve("first", 1);
        assert_eq!(lifecycle.command_id(), Some("first"));
        lifecycle.reserve("second", 1);
        lifecycle.reserve("third", 1);
        assert_eq!(lifecycle.command_id(), None);
        lifecycle.clear_if("first");
        assert_eq!(lifecycle.finish(), None);
        lifecycle.reserve("next-turn", 1);
        assert_eq!(lifecycle.finish().as_deref(), Some("next-turn"));
        assert_eq!(lifecycle.command_id(), None);
    }

    #[test]
    fn extension_reply_result_unwraps_data_or_the_phone_sentence() {
        assert_eq!(
            extension_reply_result(json!({"ok": true, "enabled": false})),
            Ok(json!({"enabled": false}))
        );
        assert_eq!(
            extension_reply_result(json!({"ok": false, "error": "Stop the agent first."})),
            Err("Stop the agent first.".to_string())
        );
        assert_eq!(
            extension_reply_result(json!({"enabled": true})),
            Err("The agent couldn't do that.".to_string())
        );
    }
}
