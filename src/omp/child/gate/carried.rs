//! What a child's gate tells the next daemon (src/swap.rs), and when it can.

use super::*;

/// A [`ChildGate`] on its way to the next daemon. Calls that somebody still
/// waits for do not travel: the handover waits for those.
#[derive(Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(in crate::omp::child) struct CarriedGate {
    in_run: bool,
    next_token: u64,
    stream_generation: u64,
    maintenance_pending: bool,
    maintenance_generation: u64,
    unanswered: Vec<CarriedRpc>,
    held: HashMap<String, Option<String>>,
    unknown_write: Option<u64>,
    lost_binding: Option<LostBinding>,
    asked_to_write: bool,
    asked: u64,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CarriedRpc {
    id: String,
    token: u64,
    command: String,
    binding_epoch: u64,
    stream_generation: u64,
    maintenance_generation: u64,
    maintenance_after_commands: bool,
    call: Call,
}

impl ChildGate {
    pub(in crate::omp::child) fn carry(&self) -> CarriedGate {
        CarriedGate {
            in_run: self.in_run,
            next_token: self.next_token,
            stream_generation: self.stream_generation,
            maintenance_pending: self.maintenance_pending,
            maintenance_generation: self.maintenance_generation,
            held: self.held.clone(),
            unanswered: self
                .pending
                .iter()
                .filter(|(_, rpc)| rpc.overdue())
                .map(|(id, rpc)| CarriedRpc {
                    id: id.clone(),
                    token: rpc.token,
                    command: rpc.command.clone(),
                    binding_epoch: rpc.binding_epoch,
                    stream_generation: rpc.stream_generation,
                    maintenance_generation: rpc.maintenance_generation,
                    maintenance_after_commands: rpc.maintenance_after_commands,
                    call: rpc.call,
                })
                .collect(),
            unknown_write: self.unknown_write,
            lost_binding: self.lost_binding.as_ref().map(|lost| LostBinding {
                since: lost.since,
                by: lost.by.clone(),
            }),
            asked_to_write: self.asked_to_write,
            asked: self.asked,
        }
    }

    pub(in crate::omp::child) fn from_carried(gate: CarriedGate) -> Self {
        let pending = gate.unanswered.into_iter().map(|rpc| {
            let pending = PendingRpc {
                token: rpc.token,
                command: rpc.command,
                binding_epoch: rpc.binding_epoch,
                stream_generation: rpc.stream_generation,
                maintenance_generation: rpc.maintenance_generation,
                maintenance_after_commands: rpc.maintenance_after_commands,
                call: rpc.call,
                queued: Vec::new(),
                // Its caller had given up on it already.
                tx: oneshot::channel().0,
            };
            (rpc.id, pending)
        });
        Self {
            phase: ChildPhase::Active,
            in_run: gate.in_run,
            next_token: gate.next_token,
            stream_generation: gate.stream_generation,
            maintenance_pending: gate.maintenance_pending,
            maintenance_generation: gate.maintenance_generation,
            maintenance_probe_running: false,
            pending: pending.collect(),
            held: gate.held,
            raw_writes: 0,
            unknown_write: gate.unknown_write,
            lost_binding: gate.lost_binding,
            asked_to_write: gate.asked_to_write,
            asked: gate.asked,
            intended_exit: None,
        }
    }

    /// Something is being sent, or somebody waits for an answer.
    pub(in crate::omp::child) fn half_sent(&self) -> bool {
        self.raw_writes != 0 || self.waiting_for().is_some()
    }

    pub(in crate::omp::child) fn in_transit(&self) -> bool {
        self.phase != ChildPhase::Active || self.half_sent()
    }

    pub(in crate::omp::child) fn waiting_for(&self) -> Option<&str> {
        self.pending
            .values()
            .find(|rpc| !rpc.overdue())
            .map(|rpc| rpc.command.as_str())
    }
}
