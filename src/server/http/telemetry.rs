//! `/api/telemetry`: the recording's switch, the rows a phone uploads, and the
//! middleware that records every API request. The recorder is `crate::telemetry`.

use super::*;
use crate::telemetry;
use axum::extract::{Extension, MatchedPath, State};

/// A phone uploads every few seconds while someone uses it, so a batch is small.
/// The cap covers one that waited out a dead link.
pub(super) const MAX_BATCH_BODY: usize = 1024 * 1024;
const MAX_ROWS: usize = 5_000;
const MAX_ROW_BYTES: usize = 6 * 1024;
/// Bytes a phone lacks are only a fault once the file has been still this long:
/// until then the live frames that carry them may be on their way.
const SETTLED: Duration = Duration::from_secs(10);

/// Names the operation behind a route that serves many (`/api/rpc`).
#[derive(Clone)]
pub(super) struct Operation(pub String);

/// The refusal an `ok: false` body carries, whatever the status.
#[derive(Clone)]
pub(super) struct Refused(pub String);

pub(super) async fn get_telemetry() -> Response {
    let status = off_runtime(telemetry::status).await.unwrap_or_default();
    ok(json!({ "ok": true, "telemetry": status }))
}

pub(super) async fn set_telemetry(body: Option<Json<Value>>) -> Response {
    let Some(enabled) = body_value(body).get("enabled").and_then(Value::as_bool) else {
        return err_status(StatusCode::BAD_REQUEST, "enabled must be true or false");
    };
    match off_runtime(move || telemetry::set_enabled(enabled)).await {
        Some(Ok(())) => get_telemetry().await,
        Some(Err(error)) => err_status(StatusCode::INTERNAL_SERVER_ERROR, &error),
        None => err_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "could not save the choice",
        ),
    }
}

pub(super) async fn delete_telemetry() -> Response {
    match off_runtime(telemetry::delete_all).await {
        Some(Ok(())) => get_telemetry().await,
        Some(Err(error)) => err_status(StatusCode::INTERNAL_SERVER_ERROR, &error),
        None => err_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "could not delete the recording",
        ),
    }
}

/// Where the phone's copy of the open chat ends, as it stood when it uploaded.
#[derive(Deserialize)]
struct Position {
    session: String,
    end: u64,
}

#[derive(Deserialize)]
pub(super) struct Batch {
    /// One launch of the app.
    run: String,
    /// The phone's clock when it sent this. Phone and computer clocks differ by
    /// seconds, and the two halves of a problem have to line up.
    now: u64,
    position: Option<Position>,
    rows: Vec<Value>,
}

/// Rows from a phone. Answers whether recording is still on, so a phone that
/// was away when someone turned it off stops at its next upload.
pub(super) async fn upload_telemetry(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    Json(batch): Json<Batch>,
) -> Response {
    if !telemetry::on() {
        return ok(json!({ "ok": true, "enabled": false }));
    }
    let device = context.device_id().unwrap_or("owner").to_string();
    let received = telemetry::now_ms();
    let saved = off_runtime(move || {
        let skew = received as i64 - batch.now as i64;
        let mut refused = batch.rows.len().saturating_sub(MAX_ROWS);
        for row in batch.rows.into_iter().take(MAX_ROWS) {
            if !store_row(row, &batch.run, &device, skew) {
                refused += 1;
            }
        }
        telemetry::record(
            "upload",
            || json!({ "dev": device, "run": batch.run, "skewMs": skew, "refused": refused }),
        );
        if let Some(position) = batch.position {
            check_position(&state.cfg, &batch.run, &device, &position);
        }
    })
    .await;
    match saved {
        Some(()) => ok(json!({ "ok": true, "enabled": true })),
        None => err_status(StatusCode::INTERNAL_SERVER_ERROR, "rows were not saved"),
    }
}

fn store_row(row: Value, run: &str, device: &str, skew: i64) -> bool {
    let Value::Object(mut row) = row else {
        return false;
    };
    let (Some(at), Some(Value::String(kind))) =
        (row.get("t").and_then(Value::as_u64), row.remove("k"))
    else {
        return false;
    };
    row.remove("t");
    row.insert("run".into(), telemetry::short(run).into());
    row.insert("dev".into(), device.into());
    let row = Value::Object(row);
    if kind.is_empty() || kind.len() > 40 || row.to_string().len() > MAX_ROW_BYTES {
        return false;
    }
    telemetry::push_row(at.saturating_add_signed(skew), "phone", &kind, row);
    true
}

/// Record a phone that shows less of a chat than its file holds.
///
/// WHY on the daemon: the phone cannot know what it is missing. That is how a
/// chat sat at an old message looking finished until something new was written
/// on the computer, with neither side seeing anything wrong (2026-12-22).
fn check_position(cfg: &Config, run: &str, device: &str, position: &Position) {
    let Some(path) = resolve_session_path(cfg, &position.session) else {
        return;
    };
    let Ok(meta) = std::fs::metadata(&path) else {
        return;
    };
    let still = meta
        .modified()
        .ok()
        .and_then(|at| at.elapsed().ok())
        .unwrap_or_default();
    if meta.len() <= position.end || still < SETTLED {
        return;
    }
    let missed = jsonl::read_forward(&path, position.end, 200);
    // Entries nobody reads (usage records, settings) are not a gap.
    let messages = missed
        .entries
        .iter()
        .filter(|entry| entry.get("type").and_then(Value::as_str) == Some("message"))
        .count();
    if messages == 0 {
        return;
    }
    telemetry::record("bug.behind", || {
        json!({
            "chat": telemetry::chat_id(&position.session),
            "run": run,
            "dev": device,
            "held": position.end,
            "size": meta.len(),
            "messages": messages,
            "stillMs": still.as_millis() as u64,
        })
    });
}

/// Records every API request: which route, how long, and how it ended.
pub(super) async fn observe_request(
    matched: Option<MatchedPath>,
    request: axum::extract::Request,
    next: middleware::Next,
) -> Response {
    if !telemetry::on() {
        return next.run(request).await;
    }
    let route = matched.map_or_else(String::new, |path| path.as_str().to_string());
    if route.ends_with("/telemetry") || route.ends_with("/telemetry/rows") {
        return next.run(request).await;
    }
    let method = request.method().clone();
    let chat = request
        .uri()
        .query()
        .and_then(|query| {
            query
                .split('&')
                .find_map(|pair| pair.strip_prefix("session="))
        })
        .map(|session| telemetry::chat_id(&session.replace("%2F", "/")).to_string());
    let id = request
        .headers()
        .get("x-pulse-request")
        .and_then(|value| value.to_str().ok())
        .map(|value| telemetry::short(value).to_string());
    let started = Instant::now();
    let response = next.run(request).await;
    telemetry::record("http", || {
        json!({
            "route": route,
            "method": method.as_str(),
            "status": response.status().as_u16(),
            "ms": started.elapsed().as_millis() as u64,
            "chat": chat,
            "req": id,
            "op": response.extensions().get::<Operation>().map(|op| op.0.as_str()),
            "refused": response.extensions().get::<Refused>().map(|why| telemetry::short(&telemetry::without_folders(&why.0)).to_string()),
        })
    });
    response
}

const SAMPLE_EVERY: Duration = Duration::from_secs(60);

/// Once a minute while recording: the daemon's counters since it started, its
/// memory, its omp processes and its phones. Slow leaks and storms show here
/// and in no single request.
pub fn spawn_telemetry_sampler(state: Arc<AppState>) {
    crate::task::spawn(async move {
        let mut tick = tokio::time::interval(SAMPLE_EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            if !telemetry::on() {
                continue;
            }
            let state = Arc::clone(&state);
            // `stats` reads /proc once per omp process.
            let _ = crate::task::spawn_blocking(move || {
                let own = i32::try_from(std::process::id())
                    .ok()
                    .and_then(crate::omp::child::mem_mb);
                telemetry::record("sample", || {
                    json!({
                        "rssMb": own.map(|(rss, _)| rss),
                        "swapMb": own.map(|(_, swap)| swap),
                        "counters": crate::metrics::snapshot()["counters"],
                        "children": state.children.stats(),
                        "phones": state.hub.stats(),
                    })
                });
            })
            .await;
        }
    });
}
