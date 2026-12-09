//! Model-provider management for paired devices: list providers and sign in
//! through `omp login`.
//!
//! `omp login <id>` is interactive: it prints an authorization URL (or a device
//! code) and may then wait for a pasted code or API key. The phone drives it by
//! polling the transcript and forwarding lines. Every route here is Admin-only
//! (`auth::required_role`): the channel carries pasted API keys, and signing in
//! changes which account the computer's omp uses.
//!
//! The transcript and the input lines can hold authorization URLs and API keys,
//! so neither is ever logged.

use super::*;
use crate::omp::admin::{
    self,
    cache::{self, CachedPayload, ResourceKind},
    kill_tree, omp_command,
};
use axum::{extract::Query, http::Uri};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Response,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    path::Path as FsPath,
    process::Stdio,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Child,
    sync::{mpsc, oneshot},
};

/// A sign-in nobody finishes must not keep a process (and its local callback
/// port) alive for ever.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const SHORT_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
/// Login transcripts are a few lines; the cap only bounds a runaway process.
const MAX_OUTPUT_BYTES: usize = 64 * 1024;
/// A pasted redirect URL is the longest legitimate line.
const MAX_INPUT_BYTES: usize = 16 * 1024;
/// How long output may keep trickling in from a killed process's orphans.
const DRAIN_GRACE: Duration = Duration::from_secs(2);
const ANTIGRAVITY_PROVIDER: &str = "google-antigravity";
const UNPAUSED_PROVIDERS_SETTING: &str = "auth.unpausedProviders";

struct Login {
    generation: u64,
    provider: String,
    /// Raw bytes, tail-capped; ANSI is stripped when the state is read.
    output: Vec<u8>,
    exit: Option<i32>,
    input: Option<mpsc::UnboundedSender<String>>,
    /// INVARIANT: dropping a `Login` stops its process (the supervisor treats a
    /// closed sender like a sent one), so replacing or clearing the slot is
    /// always a cancel.
    cancel: Option<oneshot::Sender<()>>,
}

/// One sign-in at a time, machine-wide: omp's credential store is per user.
static LOGIN: Mutex<Option<Login>> = Mutex::new(None);
static GENERATION: AtomicU64 = AtomicU64::new(1);

fn login_slot() -> MutexGuard<'static, Option<Login>> {
    LOGIN
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Provider ids come from omp's own list. Anything else would reach the
/// command line, so a leading `-` (a flag) or a shell/cmd metacharacter on
/// Windows' `omp.cmd` is refused outright.
fn valid_provider(id: &str) -> bool {
    id.len() <= 64
        && id.starts_with(|c: char| c.is_ascii_alphanumeric())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Remove ANSI escape sequences: CSI (`ESC [ … final`), OSC (`ESC ] … BEL|ST`)
/// and two-character escapes.
fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c != '\x1b' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('[') => {
                for n in chars.by_ref() {
                    if ('@'..='~').contains(&n) {
                        break;
                    }
                }
            }
            Some(']') => {
                while let Some(n) = chars.next() {
                    if n == '\x07' {
                        break;
                    }
                    if n == '\x1b' {
                        // String terminator `ESC \`.
                        chars.next();
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// Append `chunk`, keeping only the newest `MAX_OUTPUT_BYTES`. The cut never
/// leaves a half UTF-8 character at the front.
fn append_capped(output: &mut Vec<u8>, chunk: &[u8]) {
    output.extend_from_slice(chunk);
    if output.len() > MAX_OUTPUT_BYTES {
        output.drain(..output.len() - MAX_OUTPUT_BYTES);
        let skip = output.iter().take_while(|b| **b & 0xC0 == 0x80).count();
        output.drain(..skip);
    }
}

fn clean_output(raw: &[u8]) -> String {
    strip_ansi(&String::from_utf8_lossy(raw))
}

/// `omp auth-broker list` prints `  <id> <label…>` per provider under a header
/// line; ids that are not valid provider ids (wrapped hints, notes) are dropped.
fn parse_provider_list(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter(|line| line.starts_with("  "))
        .filter_map(|line| {
            let line = line.trim();
            let (id, label) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
            valid_provider(id).then(|| {
                let label = label.trim();
                let label = if label.is_empty() { id } else { label };
                (id.to_owned(), label.to_owned())
            })
        })
        .collect()
}

/// omp omits a paused provider from auth-broker list. The setting probe
/// distinguishes this from a runtime predating the pause; an explicit opt-in
/// is not a pause even if login is unavailable for some other reason.
async fn antigravity_paused(bin: &FsPath) -> bool {
    let mut cmd = omp_command(bin);
    cmd.args(["config", "get", UNPAUSED_PROVIDERS_SETTING, "--json"])
        .stdin(Stdio::null());
    matches!(
        tokio::time::timeout(SHORT_COMMAND_TIMEOUT, cmd.output()).await,
        Ok(Ok(output)) if output.status.success() && setting_pauses_antigravity(&output.stdout)
    )
}

fn setting_pauses_antigravity(output: &[u8]) -> bool {
    let Ok(setting) = serde_json::from_slice::<Value>(output) else {
        return false;
    };
    setting.get("key").and_then(Value::as_str) == Some(UNPAUSED_PROVIDERS_SETTING)
        && setting
            .get("value")
            .and_then(Value::as_array)
            .is_some_and(|opted_in| {
                !opted_in
                    .iter()
                    .any(|id| id.as_str() == Some(ANTIGRAVITY_PROVIDER))
            })
}

async fn pump(generation: u64, mut reader: impl AsyncRead + Unpin) {
    let mut buffer = [0u8; 4096];
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => return,
            Ok(read) => match login_slot().as_mut() {
                Some(login) if login.generation == generation => {
                    append_capped(&mut login.output, &buffer[..read]);
                }
                _ => return,
            },
        }
    }
}

struct SuperviseArgs {
    generation: u64,
    child: Child,
    stdin: tokio::process::ChildStdin,
    input: mpsc::UnboundedReceiver<String>,
    cancel: oneshot::Receiver<()>,
    outputs: [tokio::task::JoinHandle<()>; 2],
    timeout: Duration,
    on_exit: Option<Arc<AppState>>,
}

/// Owns the process until it ends, is cancelled, or times out, and records the
/// exit code (`-1` when killed or signalled) in the slot.
async fn supervise(args: SuperviseArgs) {
    let SuperviseArgs {
        generation,
        mut child,
        mut stdin,
        mut input,
        mut cancel,
        outputs,
        timeout,
        on_exit,
    } = args;
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    let mut timed_out = false;
    let exit = loop {
        tokio::select! {
            status = child.wait() => break status.ok().and_then(|s| s.code()).unwrap_or(-1),
            Some(line) = input.recv() => {
                // A process that already closed stdin is about to exit; its
                // status arrives through the branch above.
                let _ = stdin.write_all(line.as_bytes()).await;
                let _ = stdin.flush().await;
            }
            _ = &mut cancel => {
                kill_tree(&mut child);
                let _ = child.wait().await;
                break -1;
            }
            _ = &mut deadline => {
                timed_out = true;
                kill_tree(&mut child);
                let _ = child.wait().await;
                break -1;
            }
        }
    };
    drop(stdin);
    for output in outputs {
        // An orphan holding the pipe open must not keep the state "running".
        let abort = output.abort_handle();
        if tokio::time::timeout(DRAIN_GRACE, output).await.is_err() {
            abort.abort();
        }
    }
    let mut slot = login_slot();
    if let Some(login) = slot.as_mut().filter(|l| l.generation == generation) {
        if timed_out {
            append_capped(&mut login.output, b"\nSign-in timed out.\n");
        }
        login.exit = Some(exit);
        login.input = None;
        login.cancel = None;
        tracing::info!(provider = %login.provider, exit, "provider sign-in finished");
    }
    drop(slot);
    if let Some(state) = on_exit {
        cache::invalidate(ResourceKind::Providers);
        state.children.invalidate_models();
        bootstrap::broadcast_invalidate(
            &state.hub,
            &[
                ResourceKind::Providers.ws_scope(),
                ResourceKind::Models.ws_scope(),
            ],
        );
    }
}

/// Start `<bin> login <provider>`, replacing any sign-in already running.
#[cfg_attr(not(test), allow(dead_code))]
fn start_login(bin: &FsPath, provider: &str, timeout: Duration) -> Result<(), String> {
    start_login_inner(bin, provider, timeout, None)
}

fn start_login_inner(
    bin: &FsPath,
    provider: &str,
    timeout: Duration,
    on_exit: Option<Arc<AppState>>,
) -> Result<(), String> {
    let mut cmd = omp_command(bin);
    cmd.args(["login", provider])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut slot = login_slot();
    // Stop the old process before the new one starts: both would listen on the
    // provider's local callback port.
    *slot = None;
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("omp could not be started: {error}"))?;
    let (Some(stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        kill_tree(&mut child);
        return Err("omp could not be started: no pipes".to_owned());
    };
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
    let (input_tx, input_rx) = mpsc::unbounded_channel();
    let (cancel_tx, cancel_rx) = oneshot::channel();
    *slot = Some(Login {
        generation,
        provider: provider.to_owned(),
        output: Vec::new(),
        exit: None,
        input: Some(input_tx),
        cancel: Some(cancel_tx),
    });
    // omp prints prompts and the URL on either stream.
    let outputs = [
        tokio::spawn(pump(generation, stdout)),
        tokio::spawn(pump(generation, stderr)),
    ];
    tokio::spawn(supervise(SuperviseArgs {
        generation,
        child,
        stdin,
        input: input_rx,
        cancel: cancel_rx,
        outputs,
        timeout,
        on_exit,
    }));
    Ok(())
}

/// Same shape as the Android bridge's `loginState()`, plus the provider id so a
/// reloaded page can say which sign-in it found.
fn state_json(slot: &Option<Login>) -> Value {
    match slot {
        Some(login) => json!({
            "ok": true,
            "provider": login.provider,
            "running": login.exit.is_none(),
            "exitCode": login.exit,
            "output": clean_output(&login.output),
        }),
        None => json!({ "ok": true, "running": false, "exitCode": null, "output": "" }),
    }
}

async fn load_providers_cached(state: &AppState) -> admin::Result<CachedPayload> {
    cache::get_or_load(
        &state.cfg.state_dir,
        ResourceKind::Providers,
        &state.cfg.omp_bin,
        &state.cfg.home,
        None,
        || async {
            let mut cmd = omp_command(&state.cfg.omp_bin);
            cmd.args(["auth-broker", "list"])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let output = match tokio::time::timeout(SHORT_COMMAND_TIMEOUT, cmd.output()).await {
                Ok(Ok(output)) => output,
                Ok(Err(error)) => {
                    return Err(admin::AdminError::invalid(format!(
                        "omp could not be started: {error}"
                    )));
                }
                Err(_) => {
                    return Err(admin::AdminError::invalid(format!(
                        "omp did not answer within {} s.",
                        SHORT_COMMAND_TIMEOUT.as_secs()
                    )));
                }
            };
            let stdout = clean_output(&output.stdout);
            let listed = parse_provider_list(&stdout);
            if listed.is_empty() {
                let mut tail = format!("{stdout}{}", clean_output(&output.stderr));
                tail = tail.trim().to_owned();
                if let Some((cut, _)) = tail.char_indices().rev().nth(599) {
                    tail = format!("…{}", &tail[cut..]);
                }
                let code = output.status.code().unwrap_or(-1);
                return Err(admin::AdminError::invalid(if tail.is_empty() {
                    format!("omp exited with code {code}.")
                } else {
                    format!("omp exited with code {code}: {tail}")
                }));
            }
            let cfg = state.cfg.clone();
            let signed_in = tokio::task::spawn_blocking(move || {
                crate::sessions::model_usage::signed_in_providers(
                    &cfg.sessions_root,
                    cfg.paths.omp_sessions_root.as_deref().ok(),
                )
            });
            let paused = output.status.success()
                && !listed.iter().any(|(id, _)| id == ANTIGRAVITY_PROVIDER)
                && antigravity_paused(&state.cfg.omp_bin).await;
            let signed_in = signed_in.await.unwrap_or_default();
            let mut providers: Vec<Value> = listed
                .into_iter()
                .map(|(id, label)| {
                    let signed = signed_in.contains(&id);
                    json!({ "id": id, "label": label, "signedIn": signed })
                })
                .collect();
            if paused {
                providers.push(json!({
                    "id": ANTIGRAVITY_PROVIDER, "label": "Google Antigravity",
                    "signedIn": false, "paused": true
                }));
            }
            cache::encode_json(
                &json!({ "ok": true, "providers": providers }),
                "auth-broker list",
            )
        },
    )
    .await
}

/// Warm the provider list cache in the background; returns the ETag of a newly
/// loaded payload (bootstrap.rs, `announce_if_changed`).
pub(super) async fn warm_providers(state: &AppState) -> Option<Arc<str>> {
    if cache::peek(
        &state.cfg.state_dir,
        ResourceKind::Providers,
        &state.cfg.omp_bin,
        &state.cfg.home,
        None,
    )
    .is_some()
    {
        return None;
    }
    load_providers_cached(state)
        .await
        .ok()
        .map(|payload| payload.etag)
}

pub(super) async fn providers_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    match load_providers_cached(&state).await {
        Ok(payload) => bootstrap::cached_json_response(&headers, payload),
        Err(error) => err(&error.message),
    }
}

pub(super) async fn login_start(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let provider = body.get("provider").and_then(Value::as_str).unwrap_or("");
    if !valid_provider(provider) {
        return err_status(StatusCode::BAD_REQUEST, "invalid provider");
    }
    if let Err(message) = start_login_inner(
        &state.cfg.omp_bin,
        provider,
        LOGIN_TIMEOUT,
        Some(Arc::clone(&state)),
    ) {
        return err(&message);
    }
    ok(state_json(&login_slot()))
}

pub(super) async fn login_state() -> Response {
    ok(state_json(&login_slot()))
}

#[derive(Deserialize)]
struct AuthorizationRequest {
    redirect_uri: String,
    state: String,
}

#[derive(Deserialize)]
struct AuthorizationResponse {
    state: String,
    code: Option<String>,
    error: Option<String>,
}

fn loopback_port(uri: &Uri) -> Option<u16> {
    let authority = uri.authority()?;
    let port = authority.port_u16()?;
    (uri.scheme_str() == Some("http")
        && matches!(authority.host(), "localhost" | "127.0.0.1" | "[::1]")
        && !authority.as_str().contains('@')
        && port >= 1024)
        .then_some(port)
}

/// Limit forwarding to the redirect and state from this specific omp login.
/// A submitted URL alone is not authority to send a request to another port.
fn callback_target(output: &str, callback: &Uri, port: u16) -> Option<String> {
    let Query(response) = Query::<AuthorizationResponse>::try_from_uri(callback).ok()?;
    let has_code = response
        .code
        .as_ref()
        .is_some_and(|value| !value.is_empty());
    let has_error = response
        .error
        .as_ref()
        .is_some_and(|value| !value.is_empty());
    if response.state.is_empty() || has_code == has_error {
        return None;
    }
    let Query(request) = output.lines().find_map(|line| {
        let url: Uri = line.trim().parse().ok()?;
        (url.scheme_str() == Some("https"))
            .then(|| Query::<AuthorizationRequest>::try_from_uri(&url).ok())
            .flatten()
    })?;
    let expected: Uri = request.redirect_uri.parse().ok()?;
    if response.state != request.state
        || callback.authority() != expected.authority()
        || loopback_port(&expected) != Some(port)
        || callback.path() != expected.path()
        || expected.query().is_some()
    {
        return None;
    }
    let host = if callback.host() == Some("[::1]") {
        "[::1]"
    } else {
        "127.0.0.1"
    };
    Some(format!(
        "http://{host}:{port}{}",
        callback.path_and_query()?
    ))
}

async fn relay_callback(callback: &Uri, port: u16) -> Response {
    let target = login_slot()
        .as_ref()
        .filter(|login| login.exit.is_none())
        .and_then(|login| callback_target(&clean_output(&login.output), callback, port));
    let Some(target) = target else {
        return err_status(
            StatusCode::BAD_REQUEST,
            "This redirect does not match a running sign-in. Start a new sign-in and try again.",
        );
    };
    let delivered = tokio::task::spawn_blocking(move || {
        let config = ureq::Agent::config_builder()
            .proxy(None)
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(4)))
            .build();
        ureq::Agent::new_with_config(config)
            .get(target)
            .call()
            .is_ok_and(|response| response.status().is_success())
    })
    .await
    .unwrap_or(false);
    if delivered {
        ok(json!({ "ok": true }))
    } else {
        err_status(
            StatusCode::BAD_GATEWAY,
            "omp did not accept the browser callback. Start a new sign-in and try again.",
        )
    }
}

pub(super) async fn login_input(body: Option<Json<Value>>) -> Response {
    let body = body_value(body);
    let text = body
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if text.is_empty() {
        return err_status(StatusCode::BAD_REQUEST, "nothing to send");
    }
    if text.len() > MAX_INPUT_BYTES {
        return err_status(StatusCode::BAD_REQUEST, "input is too long");
    }
    // Loopback logins in omp don't read stdin. Deliver the redirect to the
    // actual callback listener; device codes, API keys and non-loopback
    // providers continue to use the CLI prompt.
    if let Ok(callback) = text.parse::<Uri>()
        && let Some(port) = loopback_port(&callback)
    {
        return relay_callback(&callback, port).await;
    }
    let sent = login_slot()
        .as_ref()
        .and_then(|login| login.input.as_ref())
        .is_some_and(|input| input.send(format!("{text}\n")).is_ok());
    if sent {
        ok(json!({ "ok": true }))
    } else {
        err("No sign-in is running.")
    }
}

pub(super) async fn login_cancel() -> Response {
    // Dropping the login stops its process (see `Login::cancel`).
    *login_slot() = None;
    ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_csi_osc_and_short_escapes() {
        assert_eq!(strip_ansi("\x1b[1;32mOpen\x1b[0m this"), "Open this");
        assert_eq!(
            strip_ansi("a\x1b]8;;https://x\x07link\x1b]8;;\x1b\\b"),
            "alinkb"
        );
        assert_eq!(strip_ansi("x\x1b7y\x1b[2K\r\n"), "xy\r\n");
        // A sequence cut off at the end of the buffer is dropped, not echoed.
        assert_eq!(strip_ansi("done\x1b[3"), "done");
        assert_eq!(strip_ansi("ünïcode ✓"), "ünïcode ✓");
    }

    #[test]
    fn output_keeps_the_newest_bytes_on_a_character_boundary() {
        let mut out = Vec::new();
        append_capped(&mut out, b"old");
        assert_eq!(out, b"old");
        let chunk = vec![b'a'; MAX_OUTPUT_BYTES];
        append_capped(&mut out, &chunk);
        assert_eq!(out.len(), MAX_OUTPUT_BYTES);
        assert!(out.iter().all(|b| *b == b'a'));
        // Cutting inside a 3-byte character drops its remaining bytes.
        let mut out = "✓".repeat(MAX_OUTPUT_BYTES / 3 + 1).into_bytes();
        append_capped(&mut out, b"");
        assert!(out.len() <= MAX_OUTPUT_BYTES);
        assert!(std::str::from_utf8(&out).is_ok());
    }

    #[test]
    fn parses_the_auth_broker_list() {
        let text = "\nAvailable providers:\n\n  openai-codex         ChatGPT Plus/Pro (Codex Subscription)\n  openrouter           OpenRouter\n  bare\n    --bad hint line\n  -x flag\nnot indented\n";
        assert_eq!(
            parse_provider_list(text),
            [
                (
                    "openai-codex".into(),
                    "ChatGPT Plus/Pro (Codex Subscription)".into()
                ),
                ("openrouter".into(), "OpenRouter".into()),
                ("bare".into(), "bare".into()),
            ]
        );
        assert!(parse_provider_list("error: nope\n").is_empty());
    }

    #[test]
    fn only_a_runtime_with_the_pause_setting_can_report_antigravity_paused() {
        assert!(setting_pauses_antigravity(
            br#"{"key":"auth.unpausedProviders","value":[],"type":"array"}"#
        ));
        assert!(!setting_pauses_antigravity(
            br#"{"key":"auth.unpausedProviders","value":["google-antigravity"],"type":"array"}"#
        ));
        assert!(!setting_pauses_antigravity(
            br#"{"key":"other","value":[],"type":"array"}"#
        ));
        assert!(!setting_pauses_antigravity(
            b"Unknown setting: auth.unpausedProviders"
        ));
    }

    #[test]
    fn provider_ids_cannot_reach_the_command_line_as_flags() {
        assert!(valid_provider("github-copilot"));
        assert!(valid_provider("openai-codex-device"));
        assert!(!valid_provider(""));
        assert!(!valid_provider("-x"));
        assert!(!valid_provider("a b"));
        assert!(!valid_provider("a&b"));
        assert!(!valid_provider(&"a".repeat(65)));
    }

    #[test]
    fn idle_state_reports_not_running() {
        let state = state_json(&None);
        assert_eq!(state["running"], false);
        assert_eq!(state["exitCode"], Value::Null);
        assert_eq!(state["output"], "");
    }

    #[test]
    fn relays_only_the_running_oauth_attempt_and_its_exact_loopback_target() {
        let output = "Open this URL in your browser:\nhttps://example.test/auth?redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&state=active-state\n";
        let validate = |url: &str| {
            let callback: Uri = url.parse().unwrap();
            callback_target(output, &callback, loopback_port(&callback)?)
        };
        let callback =
            "http://localhost:54545/callback?code=example%23active-state&state=active-state";
        assert_eq!(
            validate(callback).as_deref(),
            Some("http://127.0.0.1:54545/callback?code=example%23active-state&state=active-state")
        );
        assert!(
            validate("http://localhost:54545/callback?error=access_denied&state=active-state")
                .is_some()
        );
        for invalid in [
            "http://localhost:54545/callback?code=example&state=old-state",
            "http://localhost:54545/callback?code=example&state=active-state&state=old-state",
            "http://localhost:54545/callback?state=active-state",
            "http://localhost:54545/callback?code=example&error=access_denied&state=active-state",
            "http://localhost:54546/callback?code=example&state=active-state",
            "http://localhost:54545/launch?code=example&state=active-state",
            "http://example.test:54545/callback?code=example&state=active-state",
        ] {
            assert!(validate(invalid).is_none());
        }
    }

    /// The one test that touches the process-wide slot: input, success, cancel
    /// and timeout run in sequence so they cannot race each other.
    #[cfg(unix)]
    #[tokio::test]
    async fn login_lifecycle_over_a_fake_omp() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("omp-pulse-login-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // Write to a sibling temp file, close it, then rename: another test
        // forking while the write descriptor is open inherits that fd and
        // makes execve fail with ETXTBSY (os error 26).
        let tmp = dir.join("fake-omp.tmp");
        let bin = dir.join("fake-omp");
        let script = "#!/bin/sh\nprintf '\\033[1mOpen this URL:\\033[0m\\nhttps://example.test/auth\\n'\nif [ \"$2\" = hang ]; then sleep 30; fi\nIFS= read -r line\necho \"got:$line\" >&2\n[ \"$line\" = good ]\n";
        std::fs::write(&tmp, script).unwrap();
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::rename(&tmp, &bin).unwrap();

        async fn finished() -> Value {
            for _ in 0..200 {
                let state = state_json(&login_slot());
                if state["running"] == false {
                    return state;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            panic!("login never finished");
        }
        async fn output_contains(needle: &str) {
            for _ in 0..200 {
                if state_json(&login_slot())["output"]
                    .as_str()
                    .unwrap()
                    .contains(needle)
                {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            panic!("never saw {needle}");
        }

        // Success: URL shown (ANSI stripped), a pasted line reaches stdin.
        start_login(&bin, "fake", LOGIN_TIMEOUT).unwrap();
        output_contains("https://example.test/auth").await;
        let running = state_json(&login_slot());
        assert_eq!(running["running"], true);
        assert!(!running["output"].as_str().unwrap().contains('\x1b'));
        login_slot()
            .as_ref()
            .unwrap()
            .input
            .as_ref()
            .unwrap()
            .send("good\n".into())
            .unwrap();
        let done = finished().await;
        assert_eq!(done["exitCode"], 0);
        assert!(done["output"].as_str().unwrap().contains("got:good"));

        // A browser redirect reaches the listener rather than the child's
        // readline prompt, including when the complete URL was pasted.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        start_login(&bin, "hang", LOGIN_TIMEOUT).unwrap();
        output_contains("https://example.test/auth").await;
        append_capped(
            &mut login_slot().as_mut().unwrap().output,
            format!("https://example.test/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A{port}%2Fcallback&state=active\n")
                .as_bytes(),
        );
        let callback = |state| {
            Some(Json(json!({
                "text": format!("http://localhost:{port}/callback?code=browser-code&state={state}")
            })))
        };
        assert_eq!(
            login_input(callback("old")).await.status(),
            StatusCode::BAD_REQUEST
        );
        let browser = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            use tokio::io::AsyncBufReadExt;
            let mut stream = tokio::io::BufReader::new(stream);
            let mut request = String::new();
            stream.read_line(&mut request).await.unwrap();
            assert_eq!(
                request,
                "GET /callback?code=browser-code&state=active HTTP/1.1\r\n"
            );
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
        });
        assert_eq!(
            login_input(callback("active")).await.status(),
            StatusCode::OK
        );
        browser.await.unwrap();
        *login_slot() = None;

        // Failure: a nonzero exit is reported, not hidden.
        start_login(&bin, "fake", LOGIN_TIMEOUT).unwrap();
        login_slot()
            .as_ref()
            .unwrap()
            .input
            .as_ref()
            .unwrap()
            .send("bad\n".into())
            .unwrap();
        assert_eq!(finished().await["exitCode"], 1);

        // Cancel kills the process and clears the state.
        start_login(&bin, "hang", LOGIN_TIMEOUT).unwrap();
        output_contains("https://example.test/auth").await;
        *login_slot() = None;
        assert_eq!(state_json(&login_slot())["running"], false);

        // Timeout kills it and says so.
        start_login(&bin, "hang", Duration::from_millis(300)).unwrap();
        let timed_out = finished().await;
        assert_eq!(timed_out["exitCode"], -1);
        assert!(timed_out["output"].as_str().unwrap().contains("timed out"));

        *login_slot() = None;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
