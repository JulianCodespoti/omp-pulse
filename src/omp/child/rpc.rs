//! Sending RPC requests to a child: request ids, framing, timeouts, and waiting
//! for the correlated response.

use super::*;

use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::sync::{OwnedMutexGuard, oneshot};

/// A prompt can be retried safely only when we know it was never dispatched.
#[derive(Debug)]
pub enum DispatchError {
    Unsent(String),
    Rejected(String),
    Unconfirmed(String),
}

impl DispatchError {
    pub fn reason(self) -> String {
        match self {
            Self::Unsent(s) | Self::Rejected(s) | Self::Unconfirmed(s) => s,
        }
    }
}

// Admission, binding and serialisation failures precede the pipe write.
impl From<String> for DispatchError {
    fn from(reason: String) -> Self {
        Self::Unsent(reason)
    }
}

/// How a frame failed to reach omp.
enum WriteFailure {
    /// Not one byte left before the deadline.
    NothingSent,
    /// omp has the beginning. The rest follows whenever it reads on.
    Unfinished,
    Broken(std::io::Error),
}

impl WriteFailure {
    fn into_io(self) -> std::io::Error {
        match self {
            Self::NothingSent | Self::Unfinished => std::io::ErrorKind::TimedOut.into(),
            Self::Broken(error) => error,
        }
    }
}

/// Write one frame, holding the child's input until all of it is in the pipe.
///
/// WHY the rest is finished in the background: the next frame must never land
/// inside this one. Stopping the child instead kept the frames apart, but cut
/// whatever turn it was running when a large image met a busy omp.
async fn write_frame(
    mut stdin: OwnedMutexGuard<ChildStdin>,
    frame: Vec<u8>,
    deadline: tokio::time::Instant,
) -> Result<(), WriteFailure> {
    async fn write_from(
        stdin: &mut ChildStdin,
        frame: &[u8],
        written: &mut usize,
    ) -> std::io::Result<()> {
        while *written < frame.len() {
            let n = stdin.write(&frame[*written..]).await?;
            if n == 0 {
                return Err(std::io::ErrorKind::WriteZero.into());
            }
            *written += n;
        }
        Ok(())
    }
    let mut written = 0;
    let write = write_from(&mut stdin, &frame, &mut written);
    match tokio::time::timeout_at(deadline, write).await {
        Ok(result) => result.map_err(WriteFailure::Broken),
        Err(_) if written == 0 => Err(WriteFailure::NothingSent),
        Err(_) => {
            // Ends with the process at the latest: its exit breaks the pipe.
            tokio::spawn(async move { write_from(&mut stdin, &frame, &mut written).await });
            Err(WriteFailure::Unfinished)
        }
    }
}

pub(super) async fn write_ui_line(child: &Child, line: String) -> std::io::Result<()> {
    let deadline = tokio::time::Instant::now() + RPC_TIMEOUT;
    let stdin = tokio::time::timeout_at(deadline, Arc::clone(&child.stdin).lock_owned())
        .await
        .map_err(|_| std::io::ErrorKind::TimedOut)?;
    if lock_poisoned(&child.gate).phase == ChildPhase::Terminating {
        return Err(std::io::ErrorKind::BrokenPipe.into());
    }
    write_frame(stdin, line.into_bytes(), deadline)
        .await
        .map_err(WriteFailure::into_io)
}

// The child can close stdin before its stderr reason reaches the monitor.
// Bound the wait in case a descendant still holds a copy of its pipes.
const BOOT_STDERR_DRAIN: Duration = Duration::from_secs(1);

/// Preserve failed-prompt correlation, with failure ownership decided by the
/// private access mode. A rejected duplicate never owns this reservation.
fn record_rpc_failure(child: &Child, id: &str, token: u64, boot: bool) {
    let mut gate = lock_poisoned(&child.gate);
    if gate.pending.get(id).is_some_and(|rpc| rpc.token == token) {
        gate.fail_rpc(id, token, boot);
        if let Some(command_id) = id.strip_prefix("pulse-prompt:") {
            lock_poisoned(&child.active_prompt).clear_if(command_id);
        }
    }
    child.gate_changed();
}

/// Keep dispatch and response correlation authoritative over command parameters.
fn rpc_frame(id: &str, command: &str, params: Value) -> Value {
    let mut frame = match params {
        Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    // INVARIANT: params cannot replace the command selected by routing or the
    // id reserved in the child gate, including caller-chosen bash/prompt IDs.
    frame.insert("id".to_string(), Value::String(id.to_string()));
    frame.insert("type".to_string(), Value::String(command.to_string()));
    // omp's streaming flag may advance before our agent_start arrives. An
    // idle omp ignores this; every prompt must include it before that race.
    // A mode the caller chose (`PromptDelivery::child_rpc`: steer is the
    // phone's mid-turn default) wins; forcing followUp turned Steer into Queue.
    if command == "prompt" {
        frame
            .entry("streamingBehavior".to_string())
            .or_insert_with(|| json!("followUp"));
    }
    Value::Object(frame)
}

/// How long a routed `/api/rpc` command may take before the daemon stops
/// waiting. Most are settings writes; `compact` answers only when the
/// summarization turn is done.
pub(super) fn rpc_timeout(command: &str) -> Duration {
    match command {
        "compact" => COMPACT_TIMEOUT,
        _ => RPC_TIMEOUT,
    }
}

fn rpc_timer(command: &str, id: &str) -> &'static str {
    match command {
        "get_state" => "child_state_ms",
        "prompt" | "abort_and_prompt" if id.starts_with("pulse-prompt:") => "child_prompt_ack_ms",
        "prompt" | "abort_and_prompt" => "child_control_ack_ms",
        "predict_word" => "child_predict_ms",
        "get_available_models" | "get_available_commands" => "child_catalogue_ms",
        "switch_session" => "child_switch_ms",
        _ => "child_rpc_ms",
    }
}

impl ChildManager {
    pub(super) fn next_rpc_id(&self) -> String {
        format!("r{}", self.next_id.fetch_add(1, Ordering::SeqCst))
    }

    /// Only never-registered boot or ephemeral work uses this unbound path.
    pub(super) async fn rpc_on(
        &self,
        child: &Arc<Child>,
        command: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        Self::rpc_with_id(
            child,
            &self.next_rpc_id(),
            command,
            params,
            timeout,
            RpcAccess::Boot,
        )
        .await
    }

    pub(super) async fn rpc_on_bound(
        &self,
        child: &Arc<Child>,
        session_path: &str,
        command: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let access = RpcAccess::Bound(session_path, child.binding_epoch.load(Ordering::SeqCst));
        Self::rpc_with_id(child, &self.next_rpc_id(), command, params, timeout, access).await
    }

    pub(super) async fn rpc_with_id(
        child: &Arc<Child>,
        id: &str,
        command: &str,
        params: Value,
        timeout: Duration,
        access: RpcAccess<'_>,
    ) -> Result<Value, String> {
        Self::dispatch_rpc(child, id, command, params, timeout, access)
            .await
            .map_err(DispatchError::reason)
    }

    pub(super) async fn dispatch_rpc(
        child: &Arc<Child>,
        id: &str,
        command: &str,
        params: Value,
        timeout: Duration,
        access: RpcAccess<'_>,
    ) -> Result<Value, DispatchError> {
        let started = tokio::time::Instant::now();
        let frame = rpc_frame(id, command, params);
        // Large image payloads must not block stream updates under the gate.
        let mut line =
            serde_json::to_vec(&frame).map_err(|e| format!("serialize rpc frame: {e}"))?;
        line.push(b'\n');
        drop(frame);
        // Admission and the binding check happen *after* waiting for stdin.
        // An expired queue wait has sent no bytes and owns no pending slot.
        let deadline = started + timeout.min(RPC_TIMEOUT);
        if let RpcAccess::Bound(session, _) = access {
            settle::ready(child, session, deadline).await;
        }
        let stdin = tokio::time::timeout_at(deadline, Arc::clone(&child.stdin).lock_owned())
            .await
            .map_err(|_| {
                DispatchError::Unsent("Timed out waiting for the agent input pipe".into())
            })?;
        if tokio::time::Instant::now() >= deadline {
            return Err(DispatchError::Unsent(
                "Agent input deadline elapsed before dispatch".into(),
            ));
        }
        let (tx, rx) = oneshot::channel();
        let token = {
            let mut gate = lock_poisoned(&child.gate);
            if !child.alive.load(Ordering::SeqCst) {
                return Err(DispatchError::Unsent(
                    child
                        .boot_failure
                        .get()
                        .cloned()
                        .unwrap_or_else(|| "agent process not running".to_string()),
                ));
            }
            if let RpcAccess::Bound(path, epoch)
            | RpcAccess::Stop(path, epoch)
            | RpcAccess::Ask(path, epoch) = access
                && (child.binding_epoch.load(Ordering::SeqCst) != epoch
                    || lock_poisoned(&child.session).as_str() != path)
            {
                return Err(DispatchError::Unsent(
                    "agent process session binding changed".to_string(),
                ));
            }
            // A desktop that has just linked retires this child a moment later,
            // and the turn a write starts would be cut with it.
            if let RpcAccess::Bound(path, _) = access
                && gate::writes(command)
            {
                spawn::refuse_linked(path)?;
            }
            let prompt_id = (command == "prompt")
                .then(|| id.strip_prefix("pulse-prompt:"))
                .flatten();
            let token = gate.admit_rpc(
                id,
                command,
                child.binding_epoch.load(Ordering::SeqCst),
                tx,
                access,
            )?;
            if let Some(command_id) = prompt_id
                && !child.streaming.load(Ordering::SeqCst)
            {
                lock_poisoned(&child.active_prompt).reserve(command_id, now_ms());
            }
            touch_locked(child);
            child.busy_may_have_changed();
            token
        };
        let call = AdmittedRpc {
            child: Arc::clone(child),
            id: id.to_owned(),
            command: command.to_owned(),
            token,
            boot: matches!(access, RpcAccess::Boot),
            started,
            timeout,
        };
        // WHY a task: omp works on an admitted call whether or not anyone still
        // waits. A phone that locks its screen drops its request, and that used
        // to abandon the call and shut the gate on every send after it.
        tokio::spawn(call.finish(stdin, line, deadline, rx))
            .await
            .unwrap_or_else(|_| {
                Err(DispatchError::Unconfirmed(
                    "rpc channel closed (agent process terminated)".to_string(),
                ))
            })
    }
}

/// A call the gate admitted. It lasts until omp answers, its own deadline, or
/// the end of the child, which drops the sender of `rx`.
struct AdmittedRpc {
    child: Arc<Child>,
    id: String,
    command: String,
    token: u64,
    boot: bool,
    started: tokio::time::Instant,
    timeout: Duration,
}

impl AdmittedRpc {
    async fn finish(
        self,
        stdin: OwnedMutexGuard<ChildStdin>,
        line: Vec<u8>,
        deadline: tokio::time::Instant,
        rx: oneshot::Receiver<Result<Value, DispatchError>>,
    ) -> Result<Value, DispatchError> {
        let Self {
            child,
            id,
            command,
            token,
            boot,
            started,
            timeout,
        } = self;
        if let Err(failure) = write_frame(stdin, line, deadline).await {
            // Leave the waiter registered until the monitor has drained stderr
            // and rejected it. An early EPIPE otherwise hides the boot error.
            if boot {
                if let Ok(Ok(Err(reason))) = tokio::time::timeout(BOOT_STDERR_DRAIN, rx).await {
                    return Err(reason);
                }
                if let Some(reason) = child.boot_failure.get() {
                    return Err(DispatchError::Unsent(reason.clone()));
                }
            }
            record_rpc_failure(&child, &id, token, boot);
            return Err(match failure {
                WriteFailure::NothingSent => {
                    DispatchError::Unsent("The agent is not reading its input".to_string())
                }
                failure => {
                    DispatchError::Unconfirmed(format!("stdin write failed: {}", failure.into_io()))
                }
            });
        }
        touch(&child);
        let response = tokio::time::timeout(timeout.saturating_sub(started.elapsed()), rx).await;
        metrics::observe_ms(
            rpc_timer(&command, &id),
            started.elapsed().as_millis() as u64,
        );
        match response {
            Ok(Ok(v)) => v,
            Ok(Err(_)) => Err(DispatchError::Unconfirmed(
                "rpc channel closed (agent process terminated)".to_string(),
            )),
            Err(_) => {
                metrics::inc("child_rpc_timeout");
                record_rpc_failure(&child, &id, token, boot);
                Err(DispatchError::Unconfirmed(format!(
                    "rpc {command} timed out after {}ms",
                    timeout.as_millis()
                )))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn pipe_wait_is_unsent_but_missing_ack_is_unconfirmed() {
        let child = super::super::tests::stand_in_child();
        let call = || {
            ChildManager::dispatch_rpc(
                &child,
                "pulse-prompt:deadline",
                "prompt",
                Value::Null,
                Duration::from_secs(2),
                RpcAccess::Bound("/synthetic/turn.jsonl", 1),
            )
        };
        let blocked = child.stdin.lock().await;
        assert!(matches!(call().await, Err(DispatchError::Unsent(_))));
        assert!(lock_poisoned(&child.gate).pending.is_empty());
        drop(blocked);
        assert!(matches!(call().await, Err(DispatchError::Unconfirmed(_))));
    }

    #[tokio::test]
    async fn raw_switch_is_refused_before_open_for_every_destination_shape() {
        let manager = super::super::tests::fixture_manager();
        for params in [
            Value::Null,
            json!({}),
            json!({"sessionPath": null}),
            json!({"sessionPath": ""}),
            json!({"sessionPath": "/outside/session.jsonl"}),
            json!({"sessionPath": manager.config.sessions_root.join("missing.jsonl")}),
        ] {
            assert_eq!(
                manager
                    .rpc(
                        &Chat::row("/synthetic/source.jsonl"),
                        "switch_session",
                        params
                    )
                    .await
                    .unwrap_err(),
                "command not allowed"
            );
            assert_eq!(manager.live_count(), 0);
            assert_eq!(manager.occupied.load(Ordering::SeqCst), 0);
            assert!(lock_poisoned(&manager.opening).is_empty());
            assert_eq!(manager.next_id.load(Ordering::SeqCst), 0);
        }
    }

    #[test]
    fn only_bound_user_prompts_count_as_prompt_acks() {
        assert_eq!(
            rpc_timer("prompt", "pulse-prompt:42"),
            "child_prompt_ack_ms"
        );
        assert_eq!(
            rpc_timer("abort_and_prompt", "pulse-prompt:43"),
            "child_prompt_ack_ms"
        );
        assert_eq!(
            rpc_timer("prompt", "pulse-command:42"),
            "child_control_ack_ms"
        );
        assert_eq!(rpc_timer("prompt", "extension:42"), "child_control_ack_ms");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn warm_dispatch_does_not_send_a_preflight_state_rpc() {
        let manager = super::super::tests::fixture_manager();
        let child = super::super::tests::stand_in_child();
        let path = lock_poisoned(&child.session).clone();
        lock_poisoned(&manager.children).insert(path.clone(), child.clone());
        let chat = Chat::row(&path);
        let send = manager.prompt(&chat, "warm", "hello", &[], PromptDelivery::Steer, |_| {
            std::future::ready(Ok(()))
        });
        tokio::pin!(send);
        assert!(futures_util::poll!(&mut send).is_pending());
        let mut gate = lock_poisoned(&child.gate);
        assert_eq!(gate.pending.len(), 1);
        let request = gate
            .complete_rpc("pulse-prompt:warm")
            .expect("no get_state before prompt");
        assert_eq!(request.command, "prompt");
        request.tx.send(Ok(Value::Null)).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn raw_switch_cannot_steal_another_child_or_change_source_binding() {
        let manager = super::super::tests::fixture_manager();
        let source = super::super::tests::stand_in_child();
        let target = super::super::tests::stand_in_child();
        let source_path = lock_poisoned(&source.session).clone();
        let target_path = "/synthetic/other.jsonl";
        *lock_poisoned(&target.session) = target_path.to_string();
        {
            let mut map = lock_poisoned(&manager.children);
            map.insert(source_path.clone(), Arc::clone(&source));
            map.insert(target_path.to_string(), Arc::clone(&target));
        }
        assert_eq!(
            manager
                .rpc(
                    &Chat::row(&source_path),
                    "switch_session",
                    json!({"sessionPath": target_path})
                )
                .await
                .unwrap_err(),
            "command not allowed"
        );
        // Exercise the lower-level dispatch gate too: routing cannot bypass
        // the restriction with a previously acquired source child.
        assert_eq!(
            manager
                .rpc_on_bound(
                    &source,
                    &source_path,
                    "switch_session",
                    json!({"sessionPath": target_path}),
                    Duration::from_secs(5),
                )
                .await
                .unwrap_err(),
            "command not allowed"
        );
        assert!(Arc::ptr_eq(&manager.child(&source_path).unwrap(), &source));
        assert!(Arc::ptr_eq(&manager.child(target_path).unwrap(), &target));
        assert_eq!(*lock_poisoned(&source.session), source_path);
        assert_eq!(lock_poisoned(&target.session).as_str(), target_path);
        assert_eq!(source.binding_epoch.load(Ordering::SeqCst), 1);
        assert_eq!(target.binding_epoch.load(Ordering::SeqCst), 1);
        assert!(lock_poisoned(&source.gate).quiescent());
        assert!(lock_poisoned(&target.gate).quiescent());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_cancels_interactive_tree_input_while_control_prompt_is_still_pending() {
        let manager = super::super::tests::fixture_manager();
        let child = super::super::tests::stand_in_child();
        let session = lock_poisoned(&child.session).clone();
        lock_poisoned(&manager.children).insert(session.clone(), Arc::clone(&child));
        let (control_tx, _control_rx) = oneshot::channel();
        lock_poisoned(&child.gate)
            .admit_rpc(
                "tree-control",
                "prompt",
                1,
                control_tx,
                RpcAccess::Bound(&session, 1),
            )
            .unwrap();
        lock_poisoned(&child.pending_ui).insert(
            "historical-question".into(),
            PendingDialog::open(
                &json!({"type":"extension_ui_request", "id":"historical-question", "method":"ask"}),
                now_ms(),
            )
            .unwrap(),
        );
        let mut events = manager.tx.subscribe();
        let chat = Chat::row(&session);
        let stopping = manager.abort(&chat, false);
        tokio::pin!(stopping);
        let event = tokio::select! {
            event = events.recv() => event.unwrap(),
            result = &mut stopping => panic!("Stop finished before dispatch: {result:?}"),
        };
        match event {
            ChildEvent::Event { event, .. } => {
                assert_eq!(event["type"], "extension_ui_response_ack");
                assert_eq!(event["id"], "historical-question");
                assert_eq!(event["phase"], "handoff");
            }
            other => panic!("expected cancellation handoff: {other:?}"),
        }
        // Stop is admitted immediately, but only native settlement closes the
        // question: a successful pipe write is not proof that it was cancelled.
        assert!(lock_poisoned(&child.pending_ui).contains_key("historical-question"));
        let pending_abort = {
            let mut gate = lock_poisoned(&child.gate);
            assert!(gate.pending.contains_key("tree-control"));
            let id = gate
                .pending
                .iter()
                .find(|(_, rpc)| rpc.command == "abort")
                .map(|(id, _)| id.clone())
                .expect("Stop must be admitted during the dialog");
            gate.complete_rpc(&id).unwrap()
        };
        pending_abort.tx.send(Ok(json!({}))).unwrap();
        assert_eq!(stopping.await.unwrap(), Some(json!({})));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stopped_tree_prompt_cancelled_before_handler_returns_without_waiting_for_a_dialog() {
        let manager = super::super::tests::fixture_manager();
        let child = super::super::tests::stand_in_child();
        child.extension_ready.store(true, Ordering::SeqCst);
        let session = lock_poisoned(&child.session).clone();
        let control = manager.extension_call(
            &child,
            &session,
            "pulse-goto",
            json!({"entryId":"historical-answer","summarize":true}),
            TREE_MOVE_TIMEOUT,
        );
        tokio::pin!(control);
        tokio::select! {
            biased;
            result = &mut control => panic!("control completed before a native response: {result:?}"),
            _ = tokio::task::yield_now() => {},
        }
        lock_poisoned(&child.tree_cancel).stop_requested = true;
        let rpc = {
            let mut gate = lock_poisoned(&child.gate);
            let id = gate.pending.keys().next().unwrap().clone();
            gate.complete_rpc(&id).unwrap()
        };
        // This is OMP's actual cancelled-before-admission response: no data,
        // unlike a completed extension handler's {agentInvoked:false}.
        rpc.tx.send(Ok(Value::Null)).unwrap();
        assert_eq!(control.await.unwrap(), json!({"cancelled":true}));
        assert!(lock_poisoned(&child.extension_replies).is_empty());
    }

    #[test]
    fn prompt_frame_defaults_to_follow_up_but_keeps_the_callers_mode() {
        // A prompt with no mode still carries one before stream observation;
        // a caller's steer (the phone's default mid-turn) must survive.
        assert_eq!(
            rpc_frame("p1", "prompt", Value::Null)["streamingBehavior"],
            "followUp"
        );
        assert_eq!(
            rpc_frame("p2", "prompt", json!({"streamingBehavior": "steer"}))["streamingBehavior"],
            "steer"
        );
        assert!(
            rpc_frame("r1", "get_state", Value::Null)
                .get("streamingBehavior")
                .is_none()
        );
    }

    #[test]
    fn rpc_frame_preserves_get_messages_command_and_correlation() {
        let frame = rpc_frame(
            "r42",
            "get_messages",
            json!({"type": "switch_session", "id": "other-request", "sessionPath": "/fixture/session.jsonl"}),
        );
        // Round-trip the same frame that rpc_with_id serializes to stdin.
        let wire: Value = serde_json::from_str(&serde_json::to_string(&frame).unwrap()).unwrap();
        assert_eq!(
            wire,
            json!({
                "type": "get_messages", "id": "r42", "sessionPath": "/fixture/session.jsonl"
            })
        );
    }

    #[test]
    fn rpc_frame_reserves_envelope_fields_for_every_parameter_value_type() {
        for reserved in [
            Value::Null,
            json!(false),
            json!(7),
            json!([]),
            json!({}),
            json!("override"),
        ] {
            let frame = rpc_frame(
                "bash-42",
                "bash",
                json!({"id": reserved, "type": reserved, "command": "echo fixture"}),
            );
            assert_eq!(frame["id"], "bash-42");
            assert_eq!(frame["type"], "bash");
            assert_eq!(frame["command"], "echo fixture");
        }
    }

    #[test]
    fn rpc_frame_preserves_all_ordinary_and_nested_parameters() {
        let params = json!({
            "unknownFutureField": {"id": "nested-id", "type": "nested-type"},
            "command": "ordinary-command-param", "message": "hello", "enabled": false,
            "limit": 0, "nullable": null, "images": [{"type": "image", "data": "fixture"}]
        });
        let mut expected = params.clone();
        expected["id"] = json!("r7");
        expected["type"] = json!("prompt");
        expected["streamingBehavior"] = json!("followUp");
        assert_eq!(rpc_frame("r7", "prompt", params), expected);
    }

    #[test]
    fn rpc_frame_ignores_non_object_parameters_as_before() {
        for params in [
            Value::Null,
            json!(false),
            json!(7),
            json!([]),
            json!("text"),
            json!({}),
        ] {
            assert_eq!(
                rpc_frame("r8", "get_state", params),
                json!({"id": "r8", "type": "get_state"})
            );
        }
    }

    #[test]
    fn compact_waits_for_the_summarization_turn_other_rpcs_do_not() {
        assert_eq!(rpc_timeout("compact"), Duration::from_secs(300));
        assert_eq!(rpc_timeout("compact"), COMPACT_TIMEOUT);
        for command in ["get_state", "set_model", "set_session_name", "abort_bash"] {
            assert_eq!(rpc_timeout(command), RPC_TIMEOUT, "{command}");
        }
    }
}
