//! Voice calls. omp runs the call and the phone carries its audio over WebRTC,
//! so neither notices when the other is gone: omp's own idle stop does not
//! cover a caller-owned peer. The daemon therefore holds the line. It hangs up
//! when the phone stops renewing, or when nobody talks and omp is not working.

use super::*;

/// The phone renews every 10 s, so one lost request never ends a call.
const LEASE_MS: u64 = 45_000;
/// Calls are billed by the minute: a forgotten one ends itself.
const IDLE_MS: u64 = 3 * 60_000;
const TICK: Duration = Duration::from_secs(5);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(40);
const STOP_TIMEOUT: Duration = Duration::from_secs(10);
/// Hang-ups omp leaves unconfirmed before the daemon stops that omp process:
/// the call may still be running, and nobody is on it.
const MAX_STOPS: u32 = 12;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
enum CallEnd {
    /// Someone hung up, or omp ended it without an error.
    Ended,
    /// The phone stopped renewing.
    Lost,
    Idle,
    /// Another device, or the same one after a reload, started a new call.
    Replaced,
    Failed(String),
}

impl CallEnd {
    fn reason(&self) -> &'static str {
        match self {
            Self::Ended => "ended",
            Self::Lost => "lost",
            Self::Idle => "idle",
            Self::Replaced => "replaced",
            Self::Failed(_) => "failed",
        }
    }
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Call {
    id: String,
    phase: String,
    renewed_at: u64,
    /// Last speech or change of phase.
    used_at: u64,
    /// Set once a hang-up is on its way. The call holds the line until omp
    /// confirms, because omp refuses a new call while the old one closes.
    closing: Option<CallEnd>,
}

/// A child's one voice line: the current call and how the previous one ended.
#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub(super) struct CallLine {
    active: Option<Call>,
    ended: Option<(String, CallEnd)>,
}

impl CallLine {
    pub(super) fn busy(&self) -> bool {
        self.active.is_some()
    }

    fn reserve(&mut self, id: &str, now: u64) -> bool {
        if self.active.is_some() {
            return false;
        }
        self.active = Some(Call {
            id: id.to_owned(),
            phase: "connecting".to_owned(),
            renewed_at: now,
            used_at: now,
            closing: None,
        });
        true
    }

    fn holds(&self, id: &str) -> bool {
        self.active.as_ref().is_some_and(|call| call.id == id)
    }

    /// It holds this call, or held it last.
    fn knows(&self, id: &str) -> bool {
        self.holds(id) || self.ended.as_ref().is_some_and(|(ended, _)| ended == id)
    }

    fn close(&mut self, id: &str, end: CallEnd) {
        if let Some(call) = self.active.as_mut().filter(|call| call.id == id) {
            call.closing.get_or_insert(end);
        }
    }

    /// The first reason wins: a hang-up is not a failure because omp then
    /// reported the closed connection.
    fn finish(&mut self, end: CallEnd) {
        if let Some(call) = self.active.take() {
            self.ended = Some((call.id, call.closing.unwrap_or(end)));
        }
    }

    /// Apply one omp frame, in wire order.
    pub(super) fn observe(&mut self, kind: &str, frame: &Value, now: u64) {
        match kind {
            "live_phase" => {
                if let Some(call) = self.active.as_mut()
                    && let Some(phase) = frame.get("phase").and_then(Value::as_str)
                    && call.phase != phase
                {
                    call.phase = phase.to_owned();
                    call.used_at = now;
                }
            }
            "live_transcript" => {
                if let Some(call) = self.active.as_mut() {
                    call.used_at = now;
                }
            }
            "live_end" => self.finish(match frame.get("error").and_then(Value::as_str) {
                Some(error) => CallEnd::Failed(error.to_owned()),
                None => CallEnd::Ended,
            }),
            _ => {}
        }
    }

    /// Why this call should end now, if it should. `working` keeps it open.
    fn due(&mut self, now: u64, working: bool) -> Option<CallEnd> {
        let call = self.active.as_mut()?;
        if working {
            call.used_at = now;
        }
        if let Some(end) = &call.closing {
            return Some(end.clone());
        }
        if now.saturating_sub(call.renewed_at) > LEASE_MS {
            return Some(CallEnd::Lost);
        }
        (now.saturating_sub(call.used_at) > IDLE_MS).then_some(CallEnd::Idle)
    }

    fn renew(&mut self, id: &str, now: u64) -> Value {
        if let Some(call) = self
            .active
            .as_mut()
            .filter(|call| call.id == id && call.closing.is_none())
        {
            call.renewed_at = now;
            return json!({ "active": true, "phase": call.phase });
        }
        let end = match (&self.active, &self.ended) {
            (Some(call), _) if call.id == id => call.closing.clone(),
            (_, Some((ended, end))) if ended == id => Some(end.clone()),
            (Some(_), _) => Some(CallEnd::Replaced),
            _ => None,
        }
        .unwrap_or(CallEnd::Lost);
        let mut status = json!({ "active": false, "reason": end.reason() });
        if let CallEnd::Failed(error) = end {
            status["error"] = json!(error);
        }
        status
    }
}

/// omp at work: a turn that is not itself waiting for an answer, or a job.
fn working(child: &Child, now: u64) -> bool {
    child.streaming.load(Ordering::SeqCst) && lock_poisoned(&child.pending_ui).is_empty()
        || background_pending(child.background_since.load(Ordering::SeqCst), now)
}

/// Hang up and wait for omp to release the line. False when omp did not
/// answer. omp reports `live_end` before it answers, so that frame can never
/// end the next call; and it releases the line even when closing failed, so a
/// rejection is an answer too.
async fn hang_up(child: &Arc<Child>, id: &str, end: CallEnd) -> bool {
    {
        let mut line = lock_poisoned(&child.call);
        if !line.holds(id) {
            return true;
        }
        line.close(id, end.clone());
    }
    // A stop goes past an unanswered command, and that one may be this call's
    // own connect. An omp that changed chats meanwhile is asked again.
    let session = lock_poisoned(&child.session).clone();
    let epoch = child.binding_epoch.load(Ordering::SeqCst);
    let stopped = ChildManager::dispatch_rpc(
        child,
        &format!("pulse-call:{id}:{}", now_ms()),
        "live_stop",
        json!({}),
        STOP_TIMEOUT,
        RpcAccess::Stop(&session, epoch),
    )
    .await;
    if !matches!(stopped, Ok(_) | Err(DispatchError::Rejected(_)))
        && child.alive.load(Ordering::SeqCst)
    {
        return false;
    }
    {
        let mut line = lock_poisoned(&child.call);
        if line.holds(id) {
            line.finish(end);
        }
    }
    child.busy_may_have_changed();
    true
}

/// End an omp that will not end its call.
fn stop_process(child: &Child) {
    let mut gate = lock_poisoned(&child.gate);
    if matches!(gate.phase, ChildPhase::Terminating | ChildPhase::Finished) {
        return;
    }
    gate.phase = ChildPhase::Terminating;
    let _ = term_proc(child);
    child.gate_changed();
}

/// Watches one call until it is over.
async fn hold_line(child: Arc<Child>, id: String) {
    let mut stops = 0;
    loop {
        tokio::time::sleep(TICK).await;
        if !child.alive.load(Ordering::SeqCst) {
            return;
        }
        let now = now_ms();
        let work = working(&child, now);
        let end = {
            let mut line = lock_poisoned(&child.call);
            if !line.holds(&id) {
                return;
            }
            line.due(now, work)
        };
        let Some(end) = end else { continue };
        info!(reason = end.reason(), "ending a voice call");
        if hang_up(&child, &id, end).await {
            return;
        }
        stops += 1;
        if stops >= MAX_STOPS {
            warn!("omp did not end a voice call; stopping its process");
            stop_process(&child);
            return;
        }
    }
}

/// Go on watching the call of an agent that was handed over.
#[cfg(unix)]
pub(super) fn resume(child: &Arc<Child>) {
    let line = lock_poisoned(&child.call);
    if let Some(call) = &line.active {
        tokio::spawn(hold_line(Arc::clone(child), call.id.clone()));
    }
}

impl ChildManager {
    /// Connect the phone's WebRTC offer to a call in this chat. A call
    /// already running there ends first: the newest device has the line.
    pub async fn start_call(&self, chat: &Chat, offer: &str) -> Result<Value, String> {
        let follow::Ready { child, session } = self.ensure_child(chat).await?;
        let previous = lock_poisoned(&child.call)
            .active
            .as_ref()
            .map(|call| call.id.clone());
        if let Some(previous) = previous
            && !hang_up(&child, &previous, CallEnd::Replaced).await
        {
            return Err("The previous call has not ended yet. Try again in a moment.".to_string());
        }
        // Unique across daemon restarts too, so a phone never renews another call.
        let id = format!("{:x}-{}", now_ms(), self.next_rpc_id());
        {
            // Under the gate, so an idle child picked for another chat at this
            // moment is not also given a call.
            let gate = lock_poisoned(&child.gate);
            if !gate.ordinary_ready() {
                return Err("The agent is not ready for a call. Try again in a moment.".to_string());
            }
            if !lock_poisoned(&child.call).reserve(&id, now_ms()) {
                return Err("Another call is starting in this chat.".to_string());
            }
        }
        child.busy_may_have_changed();
        tokio::spawn(hold_line(Arc::clone(&child), id.clone()));
        let connected = self
            .rpc_on_bound(
                &child,
                &session,
                "live_connect",
                json!({ "sdpOffer": offer }),
                CONNECT_TIMEOUT,
            )
            .await;
        let answer = connected.and_then(|data| {
            data.get("sdpAnswer")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| "omp did not answer the call.".to_string())
        });
        match answer {
            Ok(answer) => {
                // The lease starts now: connecting can take most of one.
                lock_poisoned(&child.call).renew(&id, now_ms());
                metrics::inc("voice_call_started");
                Ok(json!({ "callId": id, "sdpAnswer": answer }))
            }
            Err(error) => {
                // A timed-out connect may still complete inside omp.
                hang_up(&child, &id, CallEnd::Failed(error.clone())).await;
                Err(error)
            }
        }
    }

    /// The child with this call. Looked up by the call, because omp can carry
    /// the chat on in another file while people talk, and the phone then still
    /// renews under the old one: its call was hung up as lost.
    fn on_call(&self, session: &str, id: &str) -> Option<Arc<Child>> {
        // Its own statement: the lock must be free again before `child` takes it.
        let holder = lock_poisoned(&self.children)
            .values()
            .find(|c| c.alive.load(Ordering::SeqCst) && lock_poisoned(&c.call).knows(id))
            .map(Arc::clone);
        holder.or_else(|| self.child(session))
    }

    /// Keep a call alive and read its state. Never starts a child.
    pub fn renew_call(&self, session: &str, id: &str) -> Value {
        match self.on_call(session, id) {
            Some(child) => lock_poisoned(&child.call).renew(id, now_ms()),
            None => json!({ "active": false, "reason": "lost" }),
        }
    }

    pub async fn end_call(&self, session: &str, id: &str) {
        if let Some(child) = self.on_call(session, id) {
            // An unconfirmed hang-up stays marked, and `hold_line` repeats it.
            hang_up(&child, id, CallEnd::Ended).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(now: u64) -> CallLine {
        let mut line = CallLine::default();
        assert!(line.reserve("a", now));
        line
    }

    #[test]
    fn a_call_ends_when_the_phone_stops_renewing() {
        let mut line = line(0);
        assert_eq!(line.due(LEASE_MS, false), None);
        assert_eq!(line.due(LEASE_MS + 1, true), Some(CallEnd::Lost));
        assert_eq!(line.renew("a", LEASE_MS)["active"], true);
        assert_eq!(line.due(LEASE_MS + 1, false), None);
    }

    #[test]
    fn three_quiet_minutes_end_a_call_but_speech_and_work_do_not() {
        let mut line = line(0);
        let speech = json!({"role": "user", "turn": 1, "text": "Hello", "final": false});
        let mut now = 0;
        let mut pass = |line: &mut CallLine, ms, working| {
            now += ms;
            line.renew("a", now);
            line.due(now, working)
        };
        assert_eq!(pass(&mut line, IDLE_MS, false), None);
        line.observe("live_transcript", &speech, IDLE_MS);
        assert_eq!(pass(&mut line, IDLE_MS, false), None);
        assert_eq!(pass(&mut line, 10 * IDLE_MS, true), None);
        assert_eq!(pass(&mut line, IDLE_MS, false), None);
        assert_eq!(pass(&mut line, 1, false), Some(CallEnd::Idle));
    }

    #[test]
    fn a_hang_up_holds_the_line_until_omp_confirms_and_keeps_its_reason() {
        let mut line = line(0);
        line.close("a", CallEnd::Idle);
        assert!(line.busy());
        assert!(!line.reserve("b", 1), "omp refuses a call while one closes");
        assert_eq!(line.renew("a", 1)["reason"], "idle");
        line.observe("live_end", &json!({"error": "socket closed"}), 2);
        assert!(!line.busy());
        assert_eq!(
            line.renew("a", 3),
            json!({"active": false, "reason": "idle"})
        );
    }

    #[test]
    fn each_phone_learns_how_its_own_call_ended() {
        let mut first = line(0);
        first.observe("live_end", &json!({"error": "no credit"}), 1);
        assert_eq!(
            first.renew("a", 2),
            json!({"active": false, "reason": "failed", "error": "no credit"})
        );
        assert!(first.reserve("b", 3));
        assert_eq!(first.renew("b", 4)["active"], true);
        first.close("b", CallEnd::Replaced);
        first.finish(CallEnd::Ended);
        assert!(first.reserve("c", 5));
        assert_eq!(first.renew("b", 6)["reason"], "replaced");
        assert_eq!(first.renew("c", 6)["active"], true);
    }

    /// A phone that vanished while connecting leaves `live_connect` unanswered,
    /// and an unanswered command holds back every ordinary one.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_hang_up_gets_past_an_unanswered_connect() {
        let child = super::super::tests::stand_in_child();
        assert!(lock_poisoned(&child.call).reserve("a", 1));
        let session = lock_poisoned(&child.session).clone();
        let connect = ChildManager::dispatch_rpc(
            &child,
            "connect",
            "live_connect",
            json!({}),
            Duration::from_millis(50),
            RpcAccess::Bound(&session, 1),
        );
        assert!(matches!(connect.await, Err(DispatchError::Unconfirmed(_))));
        assert!(!lock_poisoned(&child.gate).ordinary_ready());
        let stop = hang_up(&child, "a", CallEnd::Lost);
        tokio::pin!(stop);
        assert!(futures_util::poll!(&mut stop).is_pending());
        let answer = {
            let mut gate = lock_poisoned(&child.gate);
            let id = gate
                .pending
                .iter()
                .find(|(_, rpc)| rpc.command == "live_stop")
                .map(|(id, _)| id.clone())
                .expect("the hang-up was sent");
            gate.complete_rpc(&id).unwrap()
        };
        answer.tx.send(Ok(Value::Null)).unwrap();
        assert!(stop.await);
        assert_eq!(lock_poisoned(&child.call).renew("a", 2)["reason"], "lost");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_call_goes_on_when_omp_carries_the_chat_on_in_another_file() {
        let manager = super::super::tests::fixture_manager();
        let child = super::super::tests::stand_in_child();
        assert!(lock_poisoned(&child.call).reserve("a", now_ms()));
        lock_poisoned(&manager.children).insert("/copy.jsonl".to_string(), child);
        assert_eq!(manager.renew_call("/original.jsonl", "a")["active"], true);
        assert_eq!(manager.renew_call("/original.jsonl", "b")["reason"], "lost");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_quiet_call_holds_off_reaping_and_a_restart() {
        let manager = super::super::tests::fixture_manager();
        let child = super::super::tests::stand_in_child();
        lock_poisoned(&manager.children).insert("/a.jsonl".to_string(), Arc::clone(&child));
        assert!(!child_busy(&child, 1) && manager.cut_off_by_restart().is_empty());
        assert!(lock_poisoned(&child.call).reserve("a", 1));
        assert!(child_busy(&child, 1));
        assert_eq!(manager.cut_off_by_restart(), ["/a.jsonl"]);
        lock_poisoned(&child.call).observe("live_end", &json!({}), 2);
        assert!(!child_busy(&child, 1) && manager.cut_off_by_restart().is_empty());
    }
}
