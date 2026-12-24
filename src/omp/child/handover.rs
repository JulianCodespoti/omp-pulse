//! Handing running agents to the program that replaces this one, and taking
//! them from the program before it (src/swap.rs).
//!
//! An agent is a process with three pipes. Those outlive the program that made
//! them, so all that has to be passed on is what the daemon knows about each
//! agent. omp cannot be asked for that again: it says once that a turn started,
//! or that it has a question.
//!
//! INVARIANT: no byte of an agent's output is lost or read twice, and nothing
//! half-written is left on its input. So agents are handed over between two
//! calls, never within one, and what was read of an unfinished line goes along.

use super::monitor::Output;
use super::process::{Inherited, Process};
use super::*;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd, RawFd};
use tracing::error;

/// What the next daemon has to know to go on with these agents. Every update
/// crosses versions: a field is only ever added, and has a default.
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Agents {
    agents: Vec<Agent>,
    /// Chats without a file yet, with their folder.
    fresh: Vec<(String, String)>,
    /// A late answer to a call of this daemon must not pass for one to a call of
    /// the next, nor its agents for one another's.
    next_id: u64,
    next_source_id: u64,
    /// Its Director has this in its environment.
    director_token: String,
    copies: Vec<String>,
    answers: crate::omp::ui_dialog::Answers,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Agent {
    pid: i32,
    process_start: u64,
    session: String,
    cwd: String,
    source_id: u64,
    binding_epoch: u64,
    source_sequence: u64,
    gate: gate::CarriedGate,
    /// `None` in a rehearsal ([`ChildManager::rehearse`]).
    pipes: Option<Pipes>,
    #[serde(default)]
    known: Known,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Pipes {
    stdin: RawFd,
    stdout: RawFd,
    stderr: RawFd,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Known {
    heard: monitor::Heard,
    came_from: Vec<String>,
    changed_folder: bool,
    model_inputs: Option<u64>,
    helper: String,
    streaming: bool,
    compacting: bool,
    background_since: u64,
    btw_since: u64,
    loop_since: u64,
    loop_held_since: u64,
    call: call::CallLine,
    prompt: PromptLifecycle,
    last_active: u64,
    spawned_at: u64,
    last_viewed: u64,
    session_name: String,
    model: String,
    configured_thinking: Option<String>,
    model_fallback: Option<Value>,
    subagents: agents::RetainedAgents,
    message_count: u64,
    context_percent: Option<u32>,
    dialogs: HashMap<String, PendingDialog>,
    dialog_scope: Option<String>,
    ask_call: Option<String>,
    tree_cancel: TreeCancellation,
    feedback: crate::omp::ui_feedback::Feedback,
    extension_ready: bool,
}

/// Agents nobody listens to at the moment, and what is known about them.
pub struct HandedOver {
    pub agents: Agents,
    /// Their output, for the next daemon or for [`ChildManager::keep`].
    quiet: Vec<(Arc<Child>, Output)>,
}

impl Agents {
    /// The open files that belong to them.
    pub fn files(&self) -> impl Iterator<Item = RawFd> {
        self.agents
            .iter()
            .filter_map(|agent| agent.pipes)
            .flat_map(|pipes| [pipes.stdin, pipes.stdout, pipes.stderr])
    }

    pub fn sessions(&self) -> HashSet<String> {
        self.agents
            .iter()
            .map(|agent| agent.session.clone())
            .collect()
    }

    pub fn pids(&self) -> HashSet<i32> {
        self.agents.iter().map(|agent| agent.pid).collect()
    }
}

/// Under the child's gate, so all of it is of one moment.
fn pack(child: &Child, gate: &ChildGate) -> Agent {
    let load = |clock: &AtomicU64| clock.load(Ordering::SeqCst);
    Agent {
        pid: child.pid,
        process_start: child.process_start,
        session: lock_poisoned(&child.session).clone(),
        cwd: child.cwd.clone(),
        source_id: child.source_id,
        binding_epoch: load(&child.binding_epoch),
        source_sequence: load(&child.source_sequence),
        gate: gate.carry(),
        pipes: None,
        known: Known {
            heard: monitor::Heard::default(),
            came_from: lock_poisoned(&child.came_from).clone(),
            changed_folder: child.changed_folder.load(Ordering::SeqCst),
            model_inputs: child.model_inputs_at_spawn,
            helper: child.helper.clone(),
            streaming: child.streaming.load(Ordering::SeqCst),
            compacting: child.compacting.load(Ordering::SeqCst),
            background_since: load(&child.background_since),
            btw_since: load(&child.btw_since),
            loop_since: load(&child.loop_since),
            loop_held_since: load(&child.loop_held_since),
            call: lock_poisoned(&child.call).clone(),
            prompt: lock_poisoned(&child.active_prompt).clone(),
            last_active: load(&child.last_active),
            spawned_at: load(&child.spawned_at),
            last_viewed: load(&child.last_viewed),
            session_name: lock_poisoned(&child.session_name).clone(),
            model: lock_poisoned(&child.model).clone(),
            configured_thinking: lock_poisoned(&child.configured_thinking).clone(),
            model_fallback: lock_poisoned(&child.model_fallback).clone(),
            subagents: lock_poisoned(&child.retained_agents).clone(),
            message_count: *lock_poisoned(&child.message_count),
            context_percent: *lock_poisoned(&child.context_percent),
            dialogs: lock_poisoned(&child.pending_ui).clone(),
            dialog_scope: lock_poisoned(&child.dialog_scope).clone(),
            ask_call: lock_poisoned(&child.ask_call).clone(),
            tree_cancel: lock_poisoned(&child.tree_cancel).clone(),
            feedback: lock_poisoned(&child.feedback).clone(),
            extension_ready: child.extension_ready.load(Ordering::SeqCst),
        },
    }
}

/// Whether a call to `child` is on its way there or back. This, unlike its
/// turn, is over in a moment.
fn in_transit(child: &Child, gate: &ChildGate) -> bool {
    gate.in_transit()
        // Somebody gave up on a message that omp is still taking in: a large
        // photo, for an omp that does not read just now.
        || child.stdin.try_lock().is_err()
        || child.unrouted_work.load(Ordering::SeqCst)
        || !lock_poisoned(&child.extension_replies).is_empty()
        || !lock_poisoned(&child.chunks).is_empty()
}

impl ChildManager {
    /// What has to finish before the agents can be handed over: a call, an agent
    /// that starts, or one that stops. `None` when they can go right now.
    pub fn in_transit(&self) -> Option<String> {
        // The next daemon starts one when it is asked to.
        self.drop_spare();
        let children = lock_poisoned(&self.children);
        for (session, child) in children.iter() {
            let gate = lock_poisoned(&child.gate);
            if in_transit(child, &gate) {
                return Some(match gate.waiting_for() {
                    Some(command) => format!("{command} in {session}"),
                    None => format!("the agent of {session}"),
                });
            }
        }
        // One that is starting, or was told to stop, has no route.
        let others = self.occupied.load(Ordering::SeqCst) != children.len();
        others.then(|| "an agent that is starting or stopping".to_string())
    }

    /// Everything but the pipes, to see whether another build understands it.
    pub fn rehearse(&self) -> Agents {
        let children = lock_poisoned(&self.children);
        let agents = children
            .values()
            .map(|child| pack(child, &lock_poisoned(&child.gate)))
            .collect();
        self.agents(agents)
    }

    fn agents(&self, agents: Vec<Agent>) -> Agents {
        Agents {
            agents,
            fresh: self.fresh_names(),
            next_id: self.next_id.load(Ordering::SeqCst),
            next_source_id: self.next_source_id.load(Ordering::SeqCst),
            director_token: lock_poisoned(&self.director_token).clone(),
            copies: follow::copies(),
            answers: crate::omp::ui_dialog::answers(),
        }
    }

    /// Stop listening to every agent and say what is known about it. They work
    /// on; what they say meanwhile waits in their pipes.
    ///
    /// # Errors
    ///
    /// What is still in transit. Nothing has changed then.
    pub async fn hand_over(&self) -> Result<HandedOver, String> {
        let going: Vec<Arc<Child>> = {
            let _admission = lock_poisoned(&self.admission);
            let children = lock_poisoned(&self.children);
            if self.occupied.load(Ordering::SeqCst) != children.len() {
                return Err("an agent is starting or stopping".to_string());
            }
            let mut held = Vec::with_capacity(children.len());
            for (session, child) in children.iter() {
                let mut gate = lock_poisoned(&child.gate);
                if in_transit(child, &gate) {
                    drop(gate);
                    release(&held);
                    return Err(format!("the agent of {session}"));
                }
                gate.phase = ChildPhase::HandingOver;
                held.push(Arc::clone(child));
            }
            // No slot is free until this is over, so nothing starts.
            self.handing_over.store(true, Ordering::SeqCst);
            held
        };
        let mut handed = HandedOver {
            agents: Agents::default(),
            quiet: Vec::with_capacity(going.len()),
        };
        for child in &going {
            // `None`: it exited just now, which its monitor deals with.
            if let Some(output) = monitor::fall_silent(child).await {
                handed.quiet.push((Arc::clone(child), output));
            }
        }
        let mut agents = Vec::with_capacity(handed.quiet.len());
        for (child, output) in &handed.quiet {
            // INVARIANT: never waited for here. Nobody listens to the agents now,
            // and one that nobody listens to may never read what is written to it.
            let stdin = child.stdin.try_lock().map(|stdin| stdin.as_raw_fd());
            let gate = lock_poisoned(&child.gate);
            // Its plan extension closed the gate in the meantime, or it was cut
            // off within a long message.
            let ready =
                gate.phase == ChildPhase::HandingOver && !in_transit_while_held(child, &gate);
            let (Ok(stdin), true) = (stdin, ready) else {
                drop(gate);
                let session = lock_poisoned(&child.session).clone();
                self.keep(handed);
                return Err(format!("the agent of {session}"));
            };
            let (stdout, stderr) = output.files();
            let mut agent = pack(child, &gate);
            agent.pipes = Some(Pipes {
                stdin,
                stdout,
                stderr,
            });
            agent.known.heard = output.heard();
            agents.push(agent);
        }
        handed.agents = self.agents(agents);
        Ok(handed)
    }

    /// The agents stay after all: listen to them again.
    pub fn keep(&self, handed: HandedOver) {
        self.handing_over.store(false, Ordering::SeqCst);
        for (child, output) in handed.quiet {
            release(std::slice::from_ref(&child));
            self.listen(child, output);
        }
    }

    /// Go on with the agents of the daemon before this one. The router must be
    /// listening: they have been talking all the while.
    pub fn take(&self, from: Agents) {
        self.next_id.fetch_max(from.next_id, Ordering::SeqCst);
        self.next_source_id
            .fetch_max(from.next_source_id, Ordering::SeqCst);
        self.take_fresh(from.fresh);
        if !from.director_token.is_empty() {
            *lock_poisoned(&self.director_token) = from.director_token;
        }
        follow::note_copies(from.copies);
        crate::omp::ui_dialog::take_answers(from.answers);
        for agent in from.agents {
            let (pid, session) = (agent.pid, agent.session.clone());
            match self.adopt(agent) {
                Ok(()) => info!(pid, session, "went on with a running agent"),
                Err(error) => {
                    error!(pid, session, %error, "could not go on with a running agent");
                    // Two writers of one chat would destroy it.
                    // SAFETY: kill(2) takes plain integers and touches no memory.
                    unsafe { libc::kill(-pid, libc::SIGTERM) };
                }
            }
        }
        self.child_added.notify_one();
    }

    fn adopt(&self, agent: Agent) -> std::io::Result<()> {
        let Agent {
            pid,
            process_start,
            session,
            cwd,
            source_id,
            binding_epoch,
            source_sequence,
            gate,
            pipes,
            known,
        } = agent;
        let Some(pipes) = pipes else {
            return Err(std::io::Error::other("it came without its pipes"));
        };
        // SAFETY: the daemon before this one left these open for us and is gone,
        // so nothing else in this process owns them.
        let [stdin, stdout, stderr] = [pipes.stdin, pipes.stdout, pipes.stderr]
            .map(|file| unsafe { OwnedFd::from_raw_fd(file) });
        let stdin = ChildStdin::from_std(stdin.into())?;
        let output = Output::resume(stdout, stderr, known.heard)?;

        self.occupied.fetch_add(1, Ordering::SeqCst);
        let charge = ephemeral::Reservation::new(Arc::clone(&self.occupied)).retain();
        let physical = self
            .physical
            .insert(Process::Inherited(Inherited::new(pid)), charge);
        let child = Arc::new(Child {
            session: Mutex::new(session.clone()),
            came_from: Mutex::new(known.came_from),
            pid,
            source_id,
            binding_epoch: AtomicU64::new(binding_epoch),
            source_sequence: AtomicU64::new(source_sequence),
            process_start,
            cwd,
            changed_folder: AtomicBool::new(known.changed_folder),
            model_inputs_at_spawn: known.model_inputs,
            helper: known.helper,
            proc: Mutex::new(None),
            physical: Some(physical),
            stdin: Arc::new(AsyncMutex::new(stdin)),
            alive: AtomicBool::new(true),
            unrouted_work: AtomicBool::new(false),
            tells_queue: AtomicBool::new(false),
            streaming: AtomicBool::new(known.streaming),
            compacting: AtomicBool::new(known.compacting),
            background_since: AtomicU64::new(known.background_since),
            btw_since: AtomicU64::new(known.btw_since),
            loop_since: AtomicU64::new(known.loop_since),
            loop_held_since: AtomicU64::new(known.loop_held_since),
            call: Mutex::new(known.call),
            active_prompt: Mutex::new(known.prompt),
            last_active: AtomicU64::new(known.last_active),
            spawned_at: AtomicU64::new(known.spawned_at),
            last_viewed: AtomicU64::new(known.last_viewed),
            session_name: Mutex::new(known.session_name),
            model: Mutex::new(known.model),
            configured_thinking: Mutex::new(known.configured_thinking),
            model_fallback: Mutex::new(known.model_fallback),
            retained_agents: Mutex::new(known.subagents),
            message_count: Mutex::new(known.message_count),
            context_percent: Mutex::new(known.context_percent),
            gate: Mutex::new(ChildGate::from_carried(gate)),
            pending_ui: Mutex::new(known.dialogs),
            boot_failure: OnceLock::new(),
            dialog_scope: Mutex::new(known.dialog_scope),
            ask_call: Mutex::new(known.ask_call),
            tree_cancel: Mutex::new(known.tree_cancel),
            feedback: Mutex::new(known.feedback),
            extension_replies: Mutex::new(HashMap::new()),
            extension_ready: AtomicBool::new(known.extension_ready),
            chunks: Mutex::new(HashMap::new()),
            silence: Mutex::new(None),
            hush: Notify::new(),
            busy_wake: Arc::clone(&self.busy_wake),
            doubt: Notify::new(),
            settled: Notify::new(),
        });
        lock_poisoned(&self.work_children).push(Arc::downgrade(&child));
        lock_poisoned(&self.children).insert(session, Arc::clone(&child));
        call::resume(&child);
        busy::start_maintenance_probe(&child, &mut lock_poisoned(&child.gate));
        child.gate_changed();
        tokio::spawn(settle::settler(
            self.tx.clone(),
            Arc::clone(&self.children),
            Arc::clone(&child),
        ));
        self.listen(child, output);
        Ok(())
    }
}

/// What an agent can still have begun by itself after its gate was closed.
fn in_transit_while_held(child: &Child, gate: &ChildGate) -> bool {
    gate.half_sent() || !lock_poisoned(&child.chunks).is_empty()
}

fn release(held: &[Arc<Child>]) {
    for child in held {
        let mut gate = lock_poisoned(&child.gate);
        if gate.phase == ChildPhase::HandingOver {
            gate.phase = ChildPhase::Active;
            // One that looked in the meantime has ended.
            busy::start_maintenance_probe(child, &mut gate);
        }
        // Whoever came meanwhile is waiting for this.
        child.gate_changed();
    }
}

/// Reap the processes this one has besides `known`: what a request of the last
/// daemon had started and nobody waits for now.
#[cfg(target_os = "linux")]
pub fn reap_strays(known: &HashSet<i32>) {
    let own = std::process::id();
    let Ok(children) = std::fs::read_to_string(format!("/proc/{own}/task/{own}/children")) else {
        return;
    };
    let children = children
        .split_whitespace()
        .filter_map(|pid| pid.parse::<i32>().ok());
    for pid in children.filter(|pid| !known.contains(pid)) {
        tokio::spawn(process::exit_of(pid));
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
pub fn reap_strays(_known: &HashSet<i32>) {}

#[cfg(test)]
mod tests;
