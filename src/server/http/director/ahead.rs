//! What Director has to know before it starts or sends anything: whether somebody has
//! that job already, whether there is an agent and the memory for one more, and
//! whether the plan that it would run on is used up. A model that is only told so in
//! its instructions forgets it, so its tools ask here, and it goes on without only
//! when it says so.

use super::{Chat, chats_now, off_runtime, ok};
use crate::omp::admin::{
    Cli,
    usage::{self, Plan},
};
use crate::server::director_brief::Reach;
use crate::server::director_jobs::local;
use crate::server::director_twins::Twins;
use crate::server::http::{AppState, body_value, err_status};
use axum::{Json, extract::State, http::StatusCode, response::Response};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex, PoisonError,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

/// Asking takes omp two seconds of a processor, so what is told may be this old.
const FRESH: Duration = Duration::from_secs(4 * 60);
/// Past this it is not told at all.
const TOLD: Duration = Duration::from_secs(30 * 60);
/// A chat that has rested for so long is not doing the same job.
const RECENT_MS: u64 = 12 * 60 * 60_000;

static KNOWN: Mutex<Option<(Instant, Arc<[Plan]>)>> = Mutex::new(None);
static ASKING: AtomicBool = AtomicBool::new(false);

/// How much of their plans is used, as last asked. Nobody waits for it: it is asked
/// for again in the background, and the note that is written when Director is opened
/// has it asked for before the first question.
pub(super) fn plans(state: &Arc<AppState>) -> Option<Arc<[Plan]>> {
    let known = KNOWN.lock().unwrap_or_else(PoisonError::into_inner).clone();
    let age = known.as_ref().map(|(at, _)| at.elapsed());
    if age.is_none_or(|age| age > FRESH) && !ASKING.swap(true, Ordering::SeqCst) {
        let state = Arc::clone(state);
        crate::task::spawn(async move {
            let read = usage::plans(&Cli::new(&state.cfg.omp_bin), &state.cfg.home).await;
            if let Ok(plans) = read {
                let mut known = KNOWN.lock().unwrap_or_else(PoisonError::into_inner);
                *known = Some((Instant::now(), plans.into()));
            }
            ASKING.store(false, Ordering::SeqCst);
        });
    }
    known
        .filter(|(at, _)| at.elapsed() < TOLD)
        .map(|(_, plans)| plans)
}

fn clock(at: u64) -> String {
    local(at).strftime("%a %-d %b, %H:%M").to_string()
}

pub(super) fn told(plans: Option<&[Plan]>) -> Option<String> {
    usage::told(plans?, clock)
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Wish {
    /// What is to be sent.
    text: String,
    /// The chat that it is for. None: a new one, which needs an agent.
    session_path: Option<String>,
    /// The other computer that it starts on.
    computer: String,
    /// Whose plan it would run on.
    provider: String,
}

/// `POST /api/director/before`: what speaks against it, each as a sentence.
pub(in crate::server::http) async fn before(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let wish: Wish = match serde_json::from_value(body_value(body)) {
        Ok(wish) => wish,
        Err(error) => return err_status(StatusCode::BAD_REQUEST, &error.to_string()),
    };
    match against(&state, wish).await {
        Some(against) => ok(json!({ "ok": true, "against": against })),
        None => err_status(StatusCode::INTERNAL_SERVER_ERROR, "nothing was looked up"),
    }
}

pub(super) async fn clear(state: &Arc<AppState>, session_path: String, text: String) -> bool {
    against(
        state,
        Wish {
            session_path: Some(session_path),
            text,
            ..Default::default()
        },
    )
    .await
    .is_some_and(|reasons| reasons.is_empty())
}

async fn against(state: &Arc<AppState>, wish: Wish) -> Option<Vec<String>> {
    let all = chats_now(state).await?;
    let plans = plans(state);
    let against = off_runtime(move || {
        let moment = all.moment(None);
        let recent =
            |chat: &&Chat| chat.live() || moment.now.saturating_sub(chat.active_at) < RECENT_MS;
        let chats = all.chats.iter().filter(recent);
        let twins = Twins::new(chats, moment.now, &mut |path, read| all.story(path, read));
        let mut against = Vec::new();
        against.extend(twins.of(&wish.text, wish.session_path.as_deref(), &moment));
        if wish.session_path.is_none() {
            let place = moment.place(&wish.computer);
            let room = place.room.as_ref().filter(|_| place.reach == Reach::Now);
            against.extend(room.and_then(|room| {
                Some(format!(
                    "No agent can start on {}: {}.",
                    place.name,
                    room.full()?
                ))
            }));
        }
        let plan = plans.as_deref();
        against.extend(plan.and_then(|plans| usage::nearly_used(plans, &wish.provider, clock)));
        against
    });
    against.await
}
