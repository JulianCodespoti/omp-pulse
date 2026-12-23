//! One child whose omp is played by the test: it answers, or does not, what
//! the daemon wrote to the pipe.

use super::*;

pub(in crate::omp::child) const MINUTE: Duration = Duration::from_secs(60);

/// A registered child and its settler. The clock is paused, so a deadline
/// passes as soon as nothing else can happen.
pub(in crate::omp::child) struct Omp {
    pub(in crate::omp::child) manager: Arc<ChildManager>,
    pub(in crate::omp::child) child: Arc<Child>,
    pub(in crate::omp::child) session: String,
}

impl Omp {
    pub(in crate::omp::child) fn new() -> Self {
        Self::on("/synthetic/turn.jsonl")
    }

    pub(in crate::omp::child) fn on(session: &str) -> Self {
        let manager = Arc::new(fixture_manager());
        let child = stand_in_child();
        let session = session.to_string();
        *lock_poisoned(&child.session) = session.clone();
        lock_poisoned(&manager.children).insert(session.clone(), Arc::clone(&child));
        start_settler(&manager, &child);
        Self {
            manager,
            child,
            session,
        }
    }

    /// Answer the next `command` the daemon sends.
    pub(in crate::omp::child) async fn answer(&self, command: &str, reply: Value) {
        let sent = async {
            loop {
                let id = lock_poisoned(&self.child.gate)
                    .pending
                    .iter()
                    .filter(|(_, rpc)| rpc.command == command)
                    .max_by_key(|(_, rpc)| rpc.token)
                    .map(|(id, _)| id.clone());
                match id {
                    Some(id) => break id,
                    None => tokio::time::sleep(Duration::from_millis(10)).await,
                }
            }
        };
        let id = tokio::time::timeout(10 * MINUTE, sent)
            .await
            .unwrap_or_else(|_| panic!("omp was never sent {command}"));
        let mut frame = json!({"type": "response", "id": id, "command": command});
        for (key, value) in reply.as_object().unwrap() {
            frame[key] = value.clone();
        }
        dispatch_value(&self.manager.tx, &self.child, &frame);
    }

    pub(in crate::omp::child) fn event(&self, event: Value) {
        dispatch_value(&self.manager.tx, &self.child, &event);
    }

    /// Where the settler finds the child when it asks. The turn is whatever the
    /// last event said.
    pub(in crate::omp::child) async fn says_it_is_on(&self, file: &str) {
        let streaming = self.child.streaming.load(Ordering::SeqCst);
        let id = crate::sessions::jsonl::session_id(std::path::Path::new(file));
        self.answer(
            "get_state",
            json!({"success": true, "data": {"sessionFile": file, "sessionId": id,
                "isStreaming": streaming}}),
        )
        .await;
    }

    /// Do `work` while omp answers every state read, as one that is well does.
    pub(in crate::omp::child) async fn while_on<T>(
        &self,
        file: &str,
        work: impl Future<Output = T>,
    ) -> T {
        let answers = async {
            loop {
                self.says_it_is_on(file).await;
            }
        };
        tokio::select! {
            done = work => done,
            () = answers => unreachable!(),
        }
    }

    /// Long enough for the settler to have asked and acted.
    pub(in crate::omp::child) async fn settles_on(&self, file: &str) {
        self.while_on(file, tokio::time::sleep(Duration::from_secs(1)))
            .await;
    }

    pub(in crate::omp::child) async fn call(&self, command: &str) -> Result<Value, String> {
        self.manager
            .rpc_on_bound(
                &self.child,
                &self.session,
                command,
                Value::Null,
                Duration::from_secs(30),
            )
            .await
    }

    pub(in crate::omp::child) async fn send(&self, id: &str) -> Result<(), DispatchError> {
        send(&self.manager, &self.session, id).await.map(drop)
    }

    /// A send that omp takes, or the reason it was refused.
    pub(in crate::omp::child) async fn sends(&self, id: &str) -> Result<(), DispatchError> {
        let taken = async {
            self.answer("prompt", json!({"success": true, "data": {}}))
                .await;
            std::future::pending::<()>().await;
        };
        tokio::select! {
            sent = self.send(id) => sent,
            () = taken => unreachable!(),
        }
    }

    pub(in crate::omp::child) fn hosted(&self) -> bool {
        self.manager.has_child(&self.session)
    }
}

fn start_settler(manager: &ChildManager, child: &Arc<Child>) {
    tokio::spawn(settle::settler(
        manager.tx.clone(),
        Arc::clone(&manager.children),
        Arc::clone(child),
    ));
}
