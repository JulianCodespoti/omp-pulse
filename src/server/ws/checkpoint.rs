//! Bounded, owner-fenced snapshots at the instant a chat socket subscribes.

use crate::authority::session_state::{Connection, SessionState, Turn};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};
use std::sync::Arc;

// One complete, already-received update, never a token log. In particular an
// unwatched child must not serialise or clone its growing answer every token.
const MAX_ACTIVE: usize = 16;
const MAX_BYTES: usize = 512 * 1024;
const MAX_CALLS: usize = 8;
const MAX_PROGRESS_BYTES: usize = 32 * 1024;

#[derive(Default)]
pub(super) struct Checkpoints(VecDeque<(String, Snapshot)>);

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct Snapshot {
    event: Option<Arc<Value>>,
    tools: VecDeque<Arc<Value>>,
    daemon: String,
    binding: u64,
    turn_start: Option<u64>,
    sequence: u64,
}

fn turn_start(state: &SessionState) -> Option<u64> {
    state.activity.as_ref()?.get("turnStartedAt")?.as_u64()
}

impl Snapshot {
    /// The file read may outlive a binding, a disconnect, or the entire turn.
    pub(crate) fn wire(&self, state: &SessionState, lean: bool) -> Option<Value> {
        if state.turn != Turn::Running
            || state.connection != Connection::Connected
            || self.daemon != state.daemon_instance_id
            || self.binding != state.binding_epoch
            || self.turn_start != turn_start(state)
        {
            return None;
        }
        Some(self.replay(lean))
    }

    /// The cut as a client is sent it. Only while it is the newest there is, or after `wire`'s checks.
    pub(super) fn replay(&self, lean: bool) -> Value {
        // Sanitise once on attach, outside the hub lock. Keep the original
        // block indexes: a text delta following a thought addresses its part.
        let mut tools: Vec<_> = self
            .tools
            .iter()
            .filter(|event| !lean || event["type"] == "tool_execution_start")
            .map(|event| event.as_ref().clone())
            .collect();
        for event in &mut tools {
            crate::sessions::jsonl::slim::slim_event(event);
        }
        let mut live = json!({
            "sequence": self.sequence,
            "daemonInstanceId": self.daemon,
            "bindingEpoch": self.binding,
            "message": self.event.as_ref().and_then(|event|event.get("message")),
        });
        live["tools"] = Value::Array(tools);
        crate::sessions::jsonl::slim::slim_event(&mut live);
        if let Some(message) = live["message"].as_object_mut() {
            message.remove("providerPayload");
            if lean && let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) {
                for part in parts {
                    if part["type"] == "thinking" {
                        part["thinking"] = json!("");
                    }
                }
            }
        }
        live
    }

    // Keep the last clipped progress, never an execution log. The saved call
    // owns its arguments; sending raw results here would duplicate history.
    fn tool(&mut self, event: &Arc<Value>) {
        let Some(id) = event
            .get("toolCallId")
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
        else {
            return;
        };
        self.tools
            .retain(|other| other.get("toolCallId").and_then(Value::as_str) != Some(id));
        let mut budget = MAX_PROGRESS_BYTES;
        if event["type"] == "tool_execution_end" || charge(event, &mut budget).is_none() {
            return;
        }
        if self.tools.len() == MAX_CALLS {
            self.tools.pop_front();
        }
        self.tools.push_back(Arc::clone(event));
    }
}

// Charge the entire retained allocation including the event's second copy
// of partial. String lengths are O(1); no walk over the bytes of the prose.
fn charge(value: &Value, left: &mut usize) -> Option<()> {
    *left = left.checked_sub(64)?;
    match value {
        Value::String(s) => *left = left.checked_sub(s.capacity())?,
        Value::Object(map) => {
            for (name, v) in map {
                *left = left.checked_sub(64 + name.capacity())?;
                charge(v, left)?;
            }
        }
        Value::Array(items) => {
            for v in items {
                charge(v, left)?;
            }
        }
        _ => {}
    }
    Some(())
}

impl Checkpoints {
    /// Of the sessions whose agents live on under the next daemon.
    pub(super) fn carry(&self, sessions: &HashSet<String>) -> Vec<(String, Snapshot)> {
        let live = self.0.iter();
        live.filter(|(session, _)| sessions.contains(session))
            .cloned()
            .collect()
    }

    pub(super) fn take(&mut self, carried: Vec<(String, Snapshot)>, daemon: &str) {
        for (session, mut cut) in carried {
            cut.daemon = daemon.to_owned();
            self.0.push_back((session, cut));
        }
    }

    pub(super) fn get(&self, session: &str) -> Option<Snapshot> {
        self.0
            .iter()
            .find(|(path, _)| path == session)
            .map(|(_, v)| v.clone())
    }
    pub(super) fn clear(&mut self, session: &str) {
        self.0.retain(|(path, _)| path != session);
    }
    pub(super) fn record(
        &mut self,
        session: &str,
        state: &SessionState,
        sequence: u64,
        event: &Arc<Value>,
    ) {
        let kind = event.get("type").and_then(Value::as_str);
        if state.turn != Turn::Running
            || state.connection != Connection::Connected
            || matches!(
                kind,
                Some("agent_start" | "agent_end" | "session_settled" | "session_binding_retired")
            )
        {
            self.clear(session);
            return;
        }
        let tool = matches!(
            kind,
            Some("tool_execution_start" | "tool_execution_update" | "tool_execution_end")
        );
        let message = matches!(
            kind,
            Some("message_start" | "message_update" | "message_end")
        ) && event.pointer("/message/role").and_then(Value::as_str)
            == Some("assistant");
        if !tool && !message {
            return;
        }
        let mut cut = self
            .0
            .iter()
            .position(|(path, _)| path == session)
            .and_then(|idx| self.0.remove(idx))
            .map(|(_, cut)| cut)
            .filter(|cut| {
                cut.daemon == state.daemon_instance_id
                    && cut.binding == state.binding_epoch
                    && cut.turn_start == turn_start(state)
            })
            .unwrap_or_else(|| Snapshot {
                daemon: state.daemon_instance_id.clone(),
                binding: state.binding_epoch,
                turn_start: turn_start(state),
                sequence,
                event: None,
                tools: VecDeque::new(),
            });
        cut.sequence = sequence;
        if tool {
            cut.tool(event);
        } else {
            // Empty desktop phase marks aren't messages. Oversized updates
            // retire the old base, never silently truncate it into a new one.
            let mut budget = MAX_BYTES;
            let retain = kind != Some("message_end")
                && event.pointer("/message/content").is_some_and(|v| {
                    v.as_array().is_some_and(|p| !p.is_empty())
                        || v.as_str().is_some_and(|s| !s.is_empty())
                })
                && charge(event, &mut budget).is_some();
            cut.event = retain.then(|| Arc::clone(event));
        }
        if cut.event.is_none() && cut.tools.is_empty() {
            return;
        }
        if self.0.len() == MAX_ACTIVE {
            self.0.pop_front();
        }
        self.0.push_back((session.into(), cut));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authority::session_state::{Capabilities, Confidence, Owner};
    use serde_json::json;

    fn running() -> SessionState {
        SessionState {
            daemon_instance_id: "d".into(),
            revision: 4,
            owner: Owner {
                kind: "child".into(),
                pid: Some(10),
                process_start: Some(5),
            },
            binding_epoch: 7,
            turn: Turn::Running,
            confidence: Confidence::Confirmed,
            connection: Connection::Connected,
            observed_at: 11,
            activity: Some(json!({"turnStartedAt":10})),
            pending_input: None,
            pending_approval: None,
            background_work: false,
            active_agents: 0,
            capabilities: Capabilities::default(),
        }
    }

    fn update(text: &str) -> Arc<Value> {
        Arc::new(
            json!({"type":"message_update","message":{"role":"assistant","content":[{"type":"text","text":text}]}}),
        )
    }

    #[test]
    fn data_saver_omits_progress_and_reasoning_without_mutating_other_cuts() {
        let state = running();
        let mut store = Checkpoints::default();
        let update = Arc::new(
            json!({"type":"message_update","message":{"role":"assistant","providerPayload":[42],"content":[
                {"type":"thinking","thinking":"thinking","thinkingSignature":"signature"},{"type":"text","text":"answer"}
            ]}}),
        );
        store.record("s", &state, 1, &update);
        store.record("s",&state,2,&Arc::new(json!({"type":"tool_execution_update","toolCallId":"call","partialResult":{"content":[]}})));
        let snapshot = store.get("s").unwrap();
        let lean = snapshot.wire(&state, true).unwrap();
        assert!(lean["tools"].as_array().unwrap().is_empty());
        assert_eq!(lean["message"]["content"][0]["thinking"], "");
        assert_eq!(lean["message"]["content"][1]["text"], "answer");
        let full = snapshot.wire(&state, false).unwrap();
        assert_eq!(full["message"]["content"][0]["thinking"], "thinking");
        assert!(full["message"].get("providerPayload").is_none());
        assert!(
            full["message"]["content"][0]
                .get("thinkingSignature")
                .is_none()
        );
    }

    #[test]
    fn in_flight_calls_keep_one_latest_progress_and_finish_independently() {
        let state = running();
        let mut store = Checkpoints::default();
        let progress = |id: &str, text: &str| {
            Arc::new(
                json!({"type":"tool_execution_update","toolCallId":id,"toolName":"read","partialResult":{"content":[{"type":"text","text":text}]}}),
            )
        };
        store.record("s", &state, 1, &progress("a", "part"));
        store.record("s", &state, 2, &progress("a", "complete"));
        store.record("s", &state, 3, &progress("b", "parallel"));
        let cut = store.get("s").unwrap().wire(&state, false).unwrap();
        assert_eq!(cut["tools"].as_array().unwrap().len(), 2);
        assert_eq!(
            cut["tools"][0]["partialResult"]["content"][0]["text"],
            "complete"
        );
        for id in ["a", "b"] {
            store.record(
                "s",
                &state,
                4,
                &Arc::new(json!({"type":"tool_execution_end","toolCallId":id})),
            );
            assert_eq!(store.get("s").is_some(), id == "a");
        }
    }

    #[test]
    fn cut_is_immutable_and_fenced_by_turn_and_owner() {
        let a = running();
        let mut store = Checkpoints::default();
        store.record("s", &a, 2, &update("one"));
        let cut = store.get("s").unwrap();
        store.record("s", &a, 3, &update("two"));
        assert_eq!(
            cut.wire(&a, false).unwrap()["message"]["content"][0]["text"],
            "one"
        );
        assert_eq!(
            store.get("s").unwrap().wire(&a, false).unwrap()["sequence"],
            3
        );
        assert!(store.get("other").is_none());
        for changed in [
            SessionState {
                binding_epoch: 8,
                ..a.clone()
            },
            SessionState {
                turn: Turn::Idle,
                ..a.clone()
            },
            SessionState {
                daemon_instance_id: "new".into(),
                ..a.clone()
            },
            SessionState {
                connection: Connection::Reconnecting,
                ..a.clone()
            },
            SessionState {
                activity: Some(json!({"turnStartedAt":12})),
                ..a.clone()
            },
        ] {
            assert!(cut.wire(&changed, false).is_none());
        }
    }

    #[test]
    fn terminal_cuts_and_oversize_revisions_remove_the_old_snapshot() {
        let a = running();
        let mut store = Checkpoints::default();
        for name in [
            "message_end",
            "agent_start",
            "agent_end",
            "session_settled",
            "session_binding_retired",
        ] {
            store.record("s", &a, 2, &update("one"));
            store.record(
                "s",
                &a,
                3,
                &Arc::new(json!({"type":name,"message":{"role":"assistant"}})),
            );
            assert!(store.get("s").is_none());
        }
        for i in 0..=MAX_ACTIVE {
            store.record(&i.to_string(), &a, 1, &update("one"));
        }
        assert!(store.get("0").is_none());
        assert!(store.get("1").is_some());
        store.record("1", &a, 2, &update(&"x".repeat(MAX_BYTES)));
        assert!(store.get("1").is_none());
    }
}
