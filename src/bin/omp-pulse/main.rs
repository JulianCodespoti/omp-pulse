//! Daemon wiring for omp-pulse: CLI dispatch, module construction, the single
//! event serializer (router task), supervision, serving, and graceful shutdown.
//!
//! Event flow: modules publish `ChildEvent`/`WatchEvent` on broadcast
//! channels; exactly ONE router task consumes both, serializes each event to
//! a frame string once, and fans it out via the [`WsHub`] — O(1) per client.

#[cfg(test)]
mod alert_tests;
mod director;
mod native_publish;
mod plugin;
mod setup;

use std::collections::{HashMap, HashSet};
use std::io::{IsTerminal, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use clap::Parser;
use futures_util::FutureExt as _;
use tokio::sync::broadcast;
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;

use omp_pulse::authority::command_ledger::GoingOn;
use omp_pulse::authority::interrupted::{self, Cause, Lost};
use omp_pulse::authority::session_state::{SessionState, SourceIdentity, SourceKind, Turn};
use omp_pulse::cli::{self, Cli, Command, ServeArgs, ServiceCommand};
use omp_pulse::omp::child::ChildManager;
use omp_pulse::paths::{self, RuntimeInfo};
use omp_pulse::server::assets;
use omp_pulse::server::delta::DeltaEncoder;
use omp_pulse::server::device_auth::DeviceRegistry;
use omp_pulse::server::http::AppState;
use omp_pulse::server::push::{self, Push, Run};
use omp_pulse::server::ws::{Collapse, FrameText, WsHub};
use omp_pulse::service;
use omp_pulse::sessions::watcher::Watcher;
#[cfg(unix)]
use omp_pulse::swap;
use omp_pulse::tailscale;
use omp_pulse::types::{ChildEvent, CliOverrides, Config, SharedConfig, WatchEvent};

fn init_tracing() {
    use tracing_subscriber::Layer as _;
    use tracing_subscriber::layer::SubscriberExt as _;
    use tracing_subscriber::util::SubscriberInitExt as _;
    let journal = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::fmt::layer()
                // The service's log is a file or the journal, where colour
                // codes are noise around every word.
                .with_ansi(std::io::stdout().is_terminal())
                .with_filter(journal),
        )
        .with(omp_pulse::telemetry::log_layer())
        .init();
}

/// Runtime workers: `OMP_PULSE_WORKER_THREADS`, else at most 2. The default
/// runtime starts one worker per visible core, but the daemon serves one or two
/// phones and runs listing scans and serialization on the blocking pool; extra
/// workers only add idle park/unpark churn, and on the phone every futex and
/// epoll call is also trapped by proot.
fn worker_threads() -> usize {
    worker_threads_from(
        std::env::var("OMP_PULSE_WORKER_THREADS").ok().as_deref(),
        std::thread::available_parallelism().map_or(1, |n| n.get()),
    )
}

fn worker_threads_from(env: Option<&str>, cores: usize) -> usize {
    env.and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|n| *n > 0)
        .unwrap_or_else(|| cores.clamp(1, 2))
}

fn main() {
    // Before anything else: see there.
    #[cfg(unix)]
    let baggage = swap::receive();
    #[cfg(not(windows))]
    let cli = Cli::try_parse().unwrap_or_else(|error| {
        // A build that no longer has a flag the service passes.
        #[cfg(unix)]
        swap::go_back(&error.to_string());
        error.exit()
    });
    #[cfg(windows)]
    let cli = Cli::parse_from(omp_pulse::service::supervisor::arguments(
        std::env::args_os(),
    ));
    let without_runtime = match &cli.command {
        #[cfg(unix)]
        Some(Command::CanTakeOver) => Some(Config::from_env().and_then(|_| swap::can_take_over())),
        Some(Command::NativePublish) => Some(native_publish::run().map_err(str::to_owned)),
        Some(Command::Service(cli::ServiceArgs {
            command: ServiceCommand::Run(args),
        })) => Some(setup::run_in_background(args)),
        _ => None,
    };
    if let Some(result) = without_runtime {
        if let Err(error) = result {
            eprintln!("omp-pulse error: {error}");
            std::process::exit(1);
        }
        return;
    }
    #[cfg(windows)]
    service::supervisor::keep_output();
    // `serve` starts a daemon with the state its caller chose. Every other
    // command is about the Pulse this user already has.
    if !matches!(cli.command, None | Some(Command::Serve(_)))
        && let Some(dir) =
            service::state_dir_in_use(service::registered().unwrap_or_default().as_ref())
    {
        // SAFETY: this is the only thread until the runtime below is built.
        unsafe { std::env::set_var("OMP_PULSE_STATE_DIR", dir) };
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(worker_threads())
        .enable_all()
        .build()
        .expect("build the tokio runtime");
    runtime.block_on(run(
        cli,
        #[cfg(unix)]
        baggage,
    ));
    // Dropping it waits for whatever still blocks a thread. That is up to 20
    // seconds for a push service that does not answer, and for good when the
    // computer's display hangs: the daemon had stopped, and was not gone.
    runtime.shutdown_timeout(STOP_TIMEOUT);
}

/// Longest that a daemon which has stopped waits for its last writes.
const STOP_TIMEOUT: Duration = Duration::from_secs(2);

async fn run(cli: Cli, #[cfg(unix)] baggage: Option<swap::Baggage>) {
    let result = match cli.command.unwrap_or(Command::Serve(ServeArgs::default())) {
        #[cfg(unix)]
        Command::Serve(args) => cmd_serve(args, baggage).await,
        #[cfg(not(unix))]
        Command::Serve(args) => cmd_serve(args).await,
        Command::Setup(args) => setup::setup(args),
        Command::DesktopControl(args) => cmd_desktop_control(args),
        Command::Plugin(args) => plugin::run(args),
        Command::Pair(args) => setup::pair(args),
        Command::Director(args) => director::run(args),
        Command::Doctor => cmd_doctor().await,
        Command::MigrateOwnerToken => cmd_migrate_owner_token(),
        #[cfg(unix)]
        Command::CanTakeOver => unreachable!("can-take-over is dispatched before runtime startup"),
        Command::NativePublish => {
            unreachable!("native-publish is dispatched before runtime startup")
        }
        Command::Asr(args) => match Config::from_env() {
            Err(e) => Err(format!("config error: {e}")),
            Ok(c) => {
                let cfg = Arc::new(c);
                match args.command {
                    omp_pulse::cli::AsrCommand::Install { multilingual } => {
                        omp_pulse::server::asr::install(&cfg, multilingual)
                    }
                    omp_pulse::cli::AsrCommand::Status => {
                        println!("{}", omp_pulse::server::asr::status_line(&cfg));
                        Ok(())
                    }
                }
            }
        },
        Command::Service(args) => setup::service(args),
        Command::PushTest(args) => cmd_push_test(args).await,
        Command::Version => cmd_version().await,
    };
    if let Err(e) = result {
        #[cfg(unix)]
        swap::go_back(&e);
        eprintln!("omp-pulse error: {e}");
        std::process::exit(1);
    }
}

async fn cmd_doctor() -> Result<(), String> {
    // Doctor manages its own reporting (a failed CHECK is a report line, not
    // an Err); exit codes follow the uniform dispatch above.
    omp_pulse::doctor::run().await
}

/// Send one real notification per subscribed device.
///
/// This exercises the whole push chain - VAPID signing, RFC 8291 encryption and
/// the POST to the provider - against the user's actual endpoint, which is the
/// only way to know notifications work. Nothing else in the product can tell you
/// whether a phone will buzz.
async fn cmd_push_test(args: cli::PushTestArgs) -> Result<(), String> {
    init_tracing();
    let cfg: SharedConfig = Arc::new(Config::from_layers(&CliOverrides::default())?);
    let devices = Arc::new(DeviceRegistry::open(&cfg.state_dir)?);
    let push = Push::load_cli(Arc::clone(&cfg), devices)?;
    let sessions = match args.session {
        Some(s) => vec![s],
        None => push.subscribed_sessions(),
    };
    if sessions.is_empty() {
        println!(
            "No devices are subscribed yet. Open the app on your phone, allow \
             notifications, then run this again."
        );
        return Ok(());
    }
    let mut devices = 0usize;
    for session in &sessions {
        let n = push.device_count(session);
        devices += n;
        let name = std::path::Path::new(session)
            .file_name()
            .map(|f| f.to_string_lossy().into_owned())
            .unwrap_or_else(|| session.clone());
        println!("sending to {n} device(s) subscribed to {name}");
        push.notify(
            session,
            "omp-pulse test",
            "Notifications are working.",
            "test",
        )
        .await;
    }
    println!(
        "\nSent {devices} notification(s). If nothing arrives, check that the app is \
         installed to your home screen and that notifications are allowed for it."
    );
    Ok(())
}

async fn cmd_version() -> Result<(), String> {
    let paths = paths::Paths::resolve()?;
    println!("omp-pulse {}", env!("CARGO_PKG_VERSION"));
    println!("build:       {}", assets::DAEMON_ID);
    println!(
        "web client:  {}",
        assets::client_for(&paths.state_dir).unwrap_or_else(|| "(none)".to_owned())
    );
    println!("config file: {}", paths.config_file.display());
    println!("state dir:   {}", paths.state_dir.display());
    println!("sessions:    {}", paths.sessions_root.display());
    match paths::find_omp_binary() {
        Some(bin) => {
            println!("omp binary:  {}", bin.display());
            match omp_version(&bin).await {
                Some(v) => println!("omp version: {v}"),
                None => println!("omp version: (unavailable)"),
            }
        }
        None => println!("omp binary:  (not found; install omp or set OMP_BIN)"),
    }
    Ok(())
}

/// First line of `omp --version`, best-effort (a slow or missing binary must
/// not fail the version command).
async fn omp_version(bin: &Path) -> Option<String> {
    let output = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::process::Command::new(bin).arg("--version").output(),
    )
    .await
    .ok()?
    .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

/// The raw auth token for pairing: env override first, then the state-dir
/// token file (which the legacy migration populates from `~/.omp`).
fn current_token(cfg: &Config) -> Option<String> {
    std::env::var("OMP_PULSE_TOKEN")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::env::var("OMP_REMOTE_TOKEN")
                .ok()
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            std::fs::read_to_string(&cfg.paths.token_file)
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
}

/// Persist a desktop-only owner credential with owner-only permissions on unix.
/// A temp file and rename keep a failed rotation from leaving a truncated
/// credential.
fn write_token_file(path: &Path, token: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("token path has no parent: {}", path.display()))?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    let tmp = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&tmp)
        .map_err(|e| format!("cannot create {}: {e}", tmp.display()))?;
    file.write_all(token.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|e| format!("cannot persist {}: {e}", tmp.display()))?;
    drop(file);
    std::fs::rename(&tmp, path).map_err(|e| format!("cannot commit {}: {e}", path.display()))?;
    #[cfg(unix)]
    std::fs::File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|e| format!("cannot sync {}: {e}", parent.display()))?;
    Ok(())
}

fn cmd_desktop_control(args: cli::DesktopControlArgs) -> Result<(), String> {
    match args.command {
        cli::DesktopControlCommand::Install => {
            let cfg = Config::from_env()?;
            let path = omp_pulse::omp::desktop::install_extension(&cfg)?;
            println!(
                "installed omp desktop-control extension at {}",
                path.display()
            );
            println!(
                "restart omp (or reload its extensions) before using desktop model/reasoning controls"
            );
            Ok(())
        }
    }
}

/// Explicitly rotate the desktop owner credential. This is intentionally a
/// separate command rather than an implicit setup side effect: operators can
/// stop the daemon, rotate, restart, and then issue fresh enrollment codes.
fn cmd_migrate_owner_token() -> Result<(), String> {
    init_tracing();
    let cfg = Config::from_layers(&CliOverrides::default())?;
    if paths::read_runtime(&cfg.paths).is_some() {
        return Err(
            "refusing to rotate the owner credential while omp-pulse is running; \
             stop the daemon/service first"
                .to_string(),
        );
    }
    if std::env::var("OMP_PULSE_TOKEN")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .is_some()
        || std::env::var("OMP_REMOTE_TOKEN")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .is_some()
    {
        return Err(
            "refusing to rotate while OMP_PULSE_TOKEN or OMP_REMOTE_TOKEN is set; \
             unset the override so the persisted owner credential is authoritative"
                .to_string(),
        );
    }
    let old = std::fs::read_to_string(&cfg.paths.token_file)
        .map_err(|e| format!("cannot read existing owner credential: {e}"))?;
    if old.trim().is_empty() {
        return Err("existing owner credential is empty; run `omp-pulse setup` first".to_string());
    }
    let replacement = cli::generate_token();
    write_token_file(&cfg.paths.token_file, &replacement)?;
    println!(
        "Desktop owner credential rotated. Start the daemon, then run \
         `omp-pulse pair` to issue a fresh administrator enrollment code."
    );
    Ok(())
}

async fn cmd_serve(
    args: ServeArgs,
    #[cfg(unix)] mut baggage: Option<swap::Baggage>,
) -> Result<(), String> {
    init_tracing();
    #[cfg(unix)]
    swap::watch_over_arrival();
    std::panic::set_hook(Box::new(|info| {
        eprintln!("panic: {info}");
        #[cfg(unix)]
        swap::go_back("it panicked");
        omp_pulse::telemetry::record(
            "panic",
            || serde_json::json!({ "at": info.location().map(ToString::to_string) }),
        );
    }));

    let overrides = args.overrides();
    let cfg: SharedConfig = match Config::from_layers(&overrides) {
        Ok(cfg) => Arc::new(cfg),
        Err(e) => return Err(format!("config error: {e}")),
    };
    #[cfg(unix)]
    let (mut listener, agents) = match &mut baggage {
        Some(baggage) => (
            tokio::net::TcpListener::from_std(baggage.listener()?)
                .map_err(|e| format!("the port that was handed over does not work: {e}"))?,
            baggage.agents.sessions(),
        ),
        None => (claim(&cfg).await?, HashSet::new()),
    };
    #[cfg(not(unix))]
    let (listener, agents) = (claim(&cfg).await?, HashSet::new());
    let addr = listener
        .local_addr()
        .map_err(|e| format!("local_addr: {e}"))?;
    // Publish where we actually are, so `omp-pulse doctor` and `omp-pulse pair`
    // work for a daemon started by a service unit with flags they cannot see.
    // Again whenever another web client is published, which changes `build`.
    let publish_runtime = {
        let cfg = Arc::clone(&cfg);
        move || {
            paths::write_runtime(
                &cfg.paths,
                &RuntimeInfo {
                    bind: addr.ip().to_string(),
                    port: addr.port(),
                    pid: std::process::id(),
                    version: env!("CARGO_PKG_VERSION").to_string(),
                    build: assets::client_id().to_string(),
                    daemon_id: assets::DAEMON_ID.to_string(),
                },
            );
        }
    };
    assets::start(
        &cfg.state_dir,
        cfg.public_dir.clone(),
        publish_runtime.clone(),
    )?;
    publish_runtime();
    omp_pulse::telemetry::init(&cfg.state_dir);
    // An installed pulse-plugin skill describes the manifest this daemon
    // validates, so an upgrade refreshes it; one never installed stays absent.
    // Test daemons (e2e/with-test-daemon.sh, the bench) keep the developer's
    // real HOME and set OMP_PULSE_SKIP_SKILL_REFRESH: without it every run from
    // a branch rewrote the developer's installed skill with that branch's copy.
    let skip_skill_refresh =
        std::env::var_os("OMP_PULSE_SKIP_SKILL_REFRESH").is_some_and(|value| !value.is_empty());
    if !skip_skill_refresh {
        let home = cfg.home.clone();
        omp_pulse::task::spawn_blocking(move || {
            match paths::omp_agent_dir(&home)
                .and_then(|agent_dir| omp_pulse::plugins::skill::refresh_if_installed(&agent_dir))
            {
                Ok(Some(done)) if done.changed => info!(
                    path = %done.skill_dir.display(),
                    "refreshed the pulse-plugin omp skill"
                ),
                Ok(_) => {}
                Err(e) => warn!(error = %e, "pulse-plugin omp skill not refreshed"),
            }
        });
    }
    // A desktop omp keeps whatever extension it loaded, so refreshing the file
    // here is what lets the next omp start pick up this build's desktop link.
    match omp_pulse::omp::desktop::refresh_extension(&cfg) {
        Ok(Some(path)) => info!(
            path = %path.display(),
            "refreshed the omp desktop-control extension; omp loads it when it next starts"
        ),
        Ok(None) => {}
        Err(e) => warn!(error = %e, "could not refresh the omp desktop-control extension"),
    }

    let hub = WsHub::new(cfg.clone());
    // Sessions list live push: index owns the broadcast (it knows when the
    // etag actually churned), so give it the hub here.
    omp_pulse::sessions::index::set_sessions_hub(Arc::clone(&hub));
    let delta = DeltaEncoder::new();
    let children = ChildManager::new(cfg.clone());
    // A conversation open on some phone keeps its child warm; one nobody has
    // open is reaped after `child_unwatched_secs` (child.rs reap_and_recycle).
    // Only VISIBLE pages count: the web app keeps its `/ws` open while
    // backgrounded, so counting every socket let a pocketed phone pin a
    // ~380 MB child for the full 15 min idle TTL. The agent_end buzz never
    // reads this; the watcher's tail gate below reads visibility too, through
    // `has_audience`.
    children.set_viewers({
        let hub = Arc::clone(&hub);
        Arc::new(move |session: &str| hub.visible_count(session) > 0)
            as omp_pulse::sessions::watcher::Audience
    });
    // No receiver is kept here: tokio's broadcast frees a slot's value only once
    // every receiver has read it, so an idle receiver held for the daemon's
    // lifetime pinned the last 1024 tailed batches (entries and whole partial
    // lines) in memory forever. The router subscribes when it starts.
    let watch_tx = broadcast::channel::<WatchEvent>(1024).0;
    // The watcher only pays for a tail somebody can actually receive and see:
    // at least one attached client must be VISIBLE and have queue headroom.
    // No clients, or every client stalled with a full queue, means reading and
    // parsing the tail produces frames nothing can accept — measured at
    // +320 MiB of RSS for a 150 MiB append. Stalled clients already hold a
    // resync order and refetch over HTTP, so nothing is lost by not tailing on
    // their behalf. Hidden clients (locked phone, backgrounded app: the web
    // app keeps its socket open there) count for nothing either: counting them
    // kept the tail and its 250 ms stat loop running in a pocket, so the phone
    // never slept. A hidden client is brought what was skipped when it reports
    // visible (`tail_skipped`/`set_visible`). Turn-end
    // notifications do not depend on this: they come from the child and desktop
    // link event stream in the router, never from tailing.
    let audience = {
        let hub = Arc::clone(&hub);
        std::sync::Arc::new(move |session: &str| hub.has_audience(session))
            as omp_pulse::sessions::watcher::Audience
    };
    let watcher = Watcher::new(cfg.clone(), watch_tx.clone(), audience);
    watcher.on_tail_skipped({
        let hub = Arc::clone(&hub);
        Arc::new(move |session: &str, from: u64| hub.tail_skipped(session, from))
    });
    // With no audience the watcher's tick parks; the hub restarts it on every
    // event that can create one. Weak: the watcher's audience already holds
    // the hub, and both live as long as the daemon.
    hub.set_audience_wake({
        let watcher = Arc::downgrade(&watcher);
        Box::new(move || {
            if let Some(watcher) = watcher.upgrade() {
                watcher.audience_changed();
            }
        })
    });
    watcher.start();
    // Open one live device registry for both HTTP authentication and Web Push
    // delivery checks; no delivery path reads a separate file snapshot.
    let devices = Arc::new(
        DeviceRegistry::open(&cfg.state_dir)
            .map_err(|e| format!("device registry startup failed: {e}"))?,
    );
    // Push needs the VAPID keys to sign anything; without them the feature is
    // dead, so treat a load failure as fatal with a clear message.
    let push = match Push::load(cfg.clone(), Arc::clone(&devices), push::idle_time) {
        Ok(push) => push,
        Err(e) => {
            error!(error = %e, "push init failed; aborting startup");
            return Err(e);
        }
    };

    #[cfg(unix)]
    if let Some(baggage) = &mut baggage {
        push.resume(baggage.alerts.take());
    }
    // Before the router starts, so that none it has yet to hear of can be taken
    // for an old one.
    push.take_over();

    // Dictation. Construction never fails and never loads a model: the sidecar
    // starts on the first recording and the reaper gives its ~1 GiB back when
    // dictation goes quiet.
    let asr = omp_pulse::server::asr::Asr::new(cfg.clone(), Some(Arc::clone(&children)));
    asr.start_reaper();
    #[cfg(unix)]
    let going_on = GoingOn {
        agents: agents.clone(),
        held: baggage
            .as_ref()
            .map_or_else(HashSet::new, |baggage| baggage.held_commands()),
    };
    #[cfg(not(unix))]
    let going_on = GoingOn::default();
    // Security and command persistence are startup-critical. Corrupt or
    // unwritable state must stop the daemon rather than silently dropping
    // receipts or device revocations.
    let commands = Arc::new(
        omp_pulse::authority::command_ledger::CommandLedger::open_after(&cfg.state_dir, &going_on)
            .map_err(|e| format!("command ledger startup failed: {e}"))?,
    );
    // Uncertain sends whose prompt is in the transcript were delivered: settle
    // them (startup catches restarts; a minute tick while any receipt is
    // uncertain, a child that went silent). Parked while nothing is uncertain.
    omp_pulse::task::spawn(omp_pulse::authority::receipt_proof::run(Arc::clone(
        &commands,
    )));
    let session_states =
        Arc::new(omp_pulse::authority::session_state::SessionStateRegistry::default());
    // Turns the previous daemon's children were running when it died: each is
    // shown as interrupted until a new turn starts or the user dismisses it,
    // and announced once. So is background work that died with one that was
    // killed. Before the router starts, so no new turn can race it.
    for (session, lost) in interrupted::init(&cfg.state_dir, &agents) {
        info!(session = %session, ?lost, "cut off by the last shutdown");
        notify_interrupted(&push, &session, Cause::Restart, lost);
    }
    let state = Arc::new(AppState {
        cfg: cfg.clone(),
        children: Arc::clone(&children),
        desktop_handoffs: Default::default(),
        session_states: Arc::clone(&session_states),
        commands: Arc::clone(&commands),
        devices: Arc::clone(&devices),
        hub: Arc::clone(&hub),
        watcher: Arc::clone(&watcher),
        push: Arc::clone(&push),
        asr: Arc::clone(&asr),
        https_origin: Arc::default(),
        preview: omp_pulse::server::preview::Preview::new(cfg.clone(), Arc::clone(&devices)),
        #[cfg(unix)]
        swap: Arc::default(),
        saved_images: omp_pulse::server::saved_images::SavedImages::new(
            &cfg.state_dir,
            cfg.saved_images.clone(),
        ),
        computers: Arc::new(omp_pulse::server::computers::Computers::open(
            &cfg.state_dir,
        )),
    });
    // Detection asks `tailscale serve status --json`, which can take as long as
    // it likes: nobody is served, and an update does not succeed, until the start
    // is over.
    omp_pulse::task::spawn_blocking({
        let (origin, cfg) = (Arc::clone(&state.https_origin), cfg.clone());
        move || {
            if let Some(found) = tailscale::front_door(&cfg.host, cfg.port) {
                let _ = origin.set(found);
            }
        }
    });
    omp_pulse::sessions::index::start_session_discovery(&state);
    let app = omp_pulse::server::http::router(Arc::clone(&state));
    omp_pulse::server::http::spawn_export_sweeper(&cfg.state_dir);
    omp_pulse::server::http::spawn_admin_warmup(Arc::clone(&state));
    omp_pulse::server::http::spawn_telemetry_sampler(Arc::clone(&state));

    omp_pulse::task::spawn(supervise_router(
        // From here on, not from when the task first runs: agents that were
        // handed over are talking already.
        children.subscribe(),
        {
            let children = Arc::clone(&children);
            move || children.subscribe()
        },
        watch_tx,
        Arc::clone(&hub),
        Arc::clone(&delta),
        Arc::clone(&push),
        Arc::clone(&state),
    ));
    // Live activity: what every agent is doing now, pushed to the listing
    // socket and the native notification stream.
    omp_pulse::authority::activity::init(Arc::clone(&hub), Arc::clone(&session_states));
    // Everything the last daemon knew of its chats, before the first of them can
    // say more.
    #[cfg(unix)]
    if let Some(baggage) = &mut baggage {
        let states = serde_json::from_value(baggage.states.take());
        session_states.take(states.unwrap_or_else(|error| {
            warn!(%error, "running turns show from their next step");
            HashMap::new()
        }));
        hub.take_streams(baggage.streams.take(), session_states.daemon_instance_id());
        omp_pulse::authority::activity::take(baggage.activity.take());
        omp_pulse::authority::activity::slept(std::mem::take(&mut baggage.asleep));
        omp_pulse::omp::desktop::handover::take(&state, std::mem::take(&mut baggage.links));
    }
    // Desktop omp processes dial this loopback listener and stream their own
    // agent events over it; routed through the child pipeline above. Without
    // it desktop conversations are still readable from their files.
    if let Err(error) = omp_pulse::omp::desktop::serve(Arc::clone(&state)).await {
        warn!(%error, "desktop link unavailable");
    }
    // Dev servers, shown on the phone from an origin of their own.
    if let Err(error) = state.preview.serve().await {
        warn!(%error, "live previews unavailable");
    }

    // Warm the default listing only once the socket is accepting: see
    // `index::warm_default` for why this must never delay the bind.
    {
        let state = Arc::clone(&state);
        omp_pulse::task::spawn(async move {
            if let Err(error) = omp_pulse::sessions::index::warm_default(&state).await {
                warn!(error = ?error, "default session listing warm failed");
            }
        });
    }
    state.children.set_director_loopback(addr);
    // Everything that can go wrong at a start is behind us, and everything the
    // agents say now is heard.
    #[cfg(unix)]
    if let Some(baggage) = baggage {
        let unfinished = omp_pulse::server::http::Unfinished::listen(&state, baggage.sends);
        swap::arrived();
        omp_pulse::omp::child::reap_strays(&baggage.agents.pids());
        children.take(baggage.agents);
        unfinished.go_on(&state);
        omp_pulse::terminal::handoff::wait_again(&state, baggage.handoffs);
    }
    // After the agents have come along: the run of a job may be one of them.
    omp_pulse::server::http::start_director_jobs(&state);
    // Loopback verdict from the ACTUAL bound address, never the configured
    // string, so the log cannot diverge from what the listener accepted.
    let loopback = addr.ip().is_loopback();
    info!(
        version = env!("CARGO_PKG_VERSION"),
        build = assets::DAEMON_ID,
        web_client = %assets::client_id(),
        bind = %addr,
        loopback_only = loopback,
        state_dir = %cfg.paths.state_dir.display(),
        sessions_root = %cfg.sessions_root.display(),
        omp_bin = %cfg.omp_bin.display(),
        "omp-pulse starting"
    );
    if cfg.sessions_root == cfg.paths.sessions_root
        && let Some(omp_root) = cfg.paths.omp_sessions_other_than(&cfg.sessions_root)
    {
        warn!(
            sessions_root = %cfg.sessions_root.display(),
            omp_sessions_root = %omp_root.display(),
            "keeping the earlier omp-pulse sessions folder so its chats remain available; \
             this daemon does not show sessions from omp's own folder. \
             Set sessions_root in config.toml to follow omp instead."
        );
    }
    if !loopback {
        warn!(
            bind = %addr,
            "binding outside loopback: anyone who can reach this address and knows the \
             pairing token can drive your omp sessions. Point a firewall at the port, or \
             prefer the 127.0.0.1 default (docs/user/networking.md)."
        );
    }
    info!("listening on http://{addr}");

    // Live frames are 100-200 B. With Nagle on, a frame written while the last
    // one is unacknowledged waits for that ACK (up to ~40 ms with delayed ACKs
    // on the phone's side), which shows up as stutter in a streaming reply.
    let nodelay = |tcp: &mut tokio::net::TcpStream| {
        if let Err(e) = tcp.set_nodelay(true) {
            tracing::debug!(error = %e, "could not set TCP_NODELAY on a connection");
        }
    };
    let stop = shutdown_signal().shared();
    #[cfg(unix)]
    loop {
        // Its own handle on the port: serving closes the one it is given, and
        // connections must go on queueing there while the program changes.
        let port = std::os::fd::AsFd::as_fd(&listener)
            .try_clone_to_owned()
            .map_err(|e| format!("cannot keep the port: {e}"))?;
        let ending = Arc::new(tokio::sync::Notify::new());
        let ended = Arc::clone(&ending).notified_owned();
        let accepting = UntilUpdate {
            listener,
            hub: Arc::clone(&hub),
        };
        let serve = axum::serve(
            axum::serve::ListenerExt::tap_io(accepting, nodelay),
            app.clone(),
        )
        .with_graceful_shutdown(ended)
        .into_future();
        tokio::pin!(serve);
        tokio::select! {
            res = &mut serve => {
                if let Err(e) = res {
                    error!(error = %e, "server error");
                }
                break;
            }
            () = stop.clone() => {
                stop_everything(&children, &push, &asr).await;
                break;
            }
            () = state.swap.quiet(&state) => {}
        }
        hub.leave(true);
        // A phone can still be sending the listing read or RPC that crossed
        // our restart notice. Keep its existing HTTP connections until it has
        // answered, then drain requests within the original overall budget.
        let over = async {
            let _ = tokio::time::timeout(FINISH_REQUESTS / 2, hub.deserted()).await;
            ending.notify_waiters();
            tokio::join!(&mut serve, hub.deserted())
        };
        let _ = tokio::time::timeout(FINISH_REQUESTS, over).await;
        asr.shutdown().await;
        let stopping = || stop.clone().now_or_never().is_some();
        let stayed = swap::leave(&state, std::os::fd::AsFd::as_fd(&port), stopping).await;
        // Still here, so go on as before.
        hub.leave(false);
        match stayed {
            swap::Stayed::Busy(reason) => state.swap.ask_again(reason),
            swap::Stayed::Failed(error) => state.swap.failed(error),
        }
        listener = std::net::TcpListener::from(port)
            .try_into()
            .map_err(|e| format!("cannot listen again: {e}"))?;
    }
    #[cfg(not(unix))]
    tokio::select! {
        res = axum::serve(axum::serve::ListenerExt::tap_io(listener, nodelay), app) => {
            if let Err(e) = res {
                error!(error = %e, "server error");
            }
        }
        () = stop => stop_everything(&children, &push, &asr).await,
    }
    omp_pulse::omp::desktop::clear_endpoint(&cfg.state_dir);
    paths::clear_runtime(&cfg.paths);
    info!("omp-pulse stopped");
    omp_pulse::telemetry::flush();
    Ok(())
}

/// Axum can accept another connection even as graceful shutdown starts.
/// Once a phone is told to redial its new socket must queue for the next
/// daemon, never reach this one just as it drops its connections.
#[cfg(unix)]
struct UntilUpdate {
    listener: tokio::net::TcpListener,
    hub: Arc<WsHub>,
}

#[cfg(unix)]
impl axum::serve::Listener for UntilUpdate {
    type Io = tokio::net::TcpStream;
    type Addr = std::net::SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        tokio::select! {
            biased;
            () = self.hub.left() => std::future::pending().await,
            next = axum::serve::Listener::accept(&mut self.listener) => next,
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        self.listener.local_addr()
    }
}

/// How long requests may take to finish once the program is about to change.
#[cfg(unix)]
const FINISH_REQUESTS: Duration = Duration::from_millis(400);

async fn stop_everything(
    children: &ChildManager,
    push: &Arc<Push>,
    asr: &omp_pulse::server::asr::Asr,
) {
    info!("shutdown signal received; killing children");
    // Before the agents go, as it is not the user who ends their turns.
    if let Some(journal) = interrupted::journal() {
        journal.close();
    }
    push.close();
    children.shutdown().await;
    asr.shutdown().await;
    push.closed().await;
}

/// Take the port, and with it the state folder, before anything that another
/// daemon shares is touched.
///
/// WHY FIRST: this used to come last. A second Pulse had by then withdrawn the
/// questions on people's phones, reported running turns as cut off and written
/// its own address into the desktop link's descriptor, and only then found the
/// port taken. The daemon that was running never writes that descriptor again,
/// so terminal chats opened later did not link until it restarted.
async fn claim(cfg: &Config) -> Result<tokio::net::TcpListener, String> {
    // Looked at before the bind, or the answer could be our own listener's.
    // The connection tells a daemon from a leftover file whose process number
    // something else has by now.
    let other = match paths::read_runtime(&cfg.paths) {
        Some(daemon) => {
            let address = cli::local_authority(&daemon.bind, daemon.port);
            let connect = tokio::net::TcpStream::connect(&address);
            let answered = tokio::time::timeout(Duration::from_secs(2), connect).await;
            matches!(answered, Ok(Ok(_))).then_some((daemon.pid, address))
        }
        None => None,
    };
    if let Some((pid, address)) = other {
        // On another port too: both would write the pairings, the push store
        // and the desktop link's address, and `pair` would reach either one.
        return Err(format!(
            "Pulse is already running on {address} (process {pid}), with its state in {}. \
             Nothing was changed.\n\
             To run a second one, give it a folder and a port of its own:\n  \
             omp-pulse serve --state-dir DIR --port PORT",
            cfg.state_dir.display()
        ));
    }
    let bound = tokio::net::TcpListener::bind((cfg.host.as_str(), cfg.port)).await;
    bound.map_err(|e| {
        error!(host = %cfg.host, port = cfg.port, error = %e, "bind failed");
        omp_pulse::setup::probe(&cfg.host, cfg.port)
            .obstacle(&cfg.host, cfg.port, "omp-pulse serve")
            .unwrap_or_else(|| format!("cannot listen on {}:{}: {e}", cfg.host, cfg.port))
    })
}

/// The one notification for a turn that was cut off, or for background work
/// that an agent waited for in vain. It goes out as `agent_end`, the kind the
/// phone already treats as "this turn is over": it clears the live working
/// notification and offers Reply, and the user asked to be notified on turn
/// ends only. Nothing is resent; the chat offers Continue for a turn.
fn notify_interrupted(push: &Arc<Push>, session: &str, cause: Cause, lost: Lost) {
    let push = Arc::clone(push);
    let title = push::session_title(session);
    let body = interrupted::notice(cause, lost);
    let session = session.to_string();
    omp_pulse::task::spawn(async move {
        push.notify(&session, &title, body, push::KIND_AGENT_END)
            .await;
    });
}

/// Tail kept from each text block of a `tool_execution_update`'s partial
/// result. The phone renders only the last 4 KiB of live output; the final
/// result arrives whole with `tool_execution_end` and in the session file.
const TOOL_UPDATE_TAIL_BYTES: usize = 16 * 1024;

/// Most picture data, in bytes of base64, that a live result carries. omp saves
/// the result a moment later with a reference in the picture's place, and the
/// phone fetches it once from there. Two screenshots were 2.9 MB in each of the
/// four events that told of one call, and every one of those was over the byte
/// budget of a phone's queue: an order to fetch the chat again.
const LIVE_PICTURE_BYTES: usize = 256 * 1024;

fn is_picture(block: &serde_json::Value) -> bool {
    block.get("type").and_then(serde_json::Value::as_str) == Some("image")
}

/// Whether these blocks carry more picture data than goes over the live socket.
fn is_too_pictorial(blocks: &[serde_json::Value]) -> bool {
    let data = |block: &serde_json::Value| block.get("data")?.as_str().map(str::len);
    let pictures = blocks.iter().filter(|block| is_picture(block));
    pictures.filter_map(data).sum::<usize>() > LIVE_PICTURE_BYTES
}

/// Whether this field of a result's `details` is not for the phone: it never
/// reads it, or it is pictures too big to go live.
fn stays_home(key: &str, value: &serde_json::Value) -> bool {
    omp_pulse::sessions::jsonl::slim::UNREAD_DETAILS_KEYS.contains(&key)
        || key == "images"
            && value
                .as_array()
                .is_some_and(|images| is_too_pictorial(images))
}

/// Updates carry the tool's ENTIRE accumulated output and arrive at ~20 Hz, so
/// a long bash run re-sent megabytes per second to every phone socket (and
/// rebuilt the frame each time). Keep only the tail the client can show.
///
/// The same goes for what omp keeps for itself in `details`. Its trace grows by
/// 1.1 KB with each command a script runs, so after a thousand of them every
/// update was a megabyte: over a phone's byte budget by itself, and an order to
/// fetch the chat again ten times a second for as long as the script ran.
fn clip_tool_update(event: &mut serde_json::Value) {
    if event.get("type").and_then(|t| t.as_str()) != Some("tool_execution_update") {
        return;
    }
    let Some(partial) = event.get_mut("partialResult") else {
        return;
    };
    if let Some(details) = partial.get_mut("details").and_then(|d| d.as_object_mut()) {
        details.retain(|key, value| !stays_home(key, value));
    }
    let Some(blocks) = partial.get_mut("content").and_then(|c| c.as_array_mut()) else {
        return;
    };
    if is_too_pictorial(blocks) {
        blocks.retain(|block| !is_picture(block));
    }
    for block in blocks {
        let Some(text) = block.get_mut("text") else {
            continue;
        };
        let Some(s) = text.as_str() else { continue };
        if s.len() <= TOOL_UPDATE_TAIL_BYTES {
            continue;
        }
        let mut cut = s.len() - TOOL_UPDATE_TAIL_BYTES;
        while !s.is_char_boundary(cut) {
            cut += 1;
        }
        *text = serde_json::Value::String(s[cut..].to_string());
    }
}

/// Shallow-copy an event sub-object (`message`, `result`, `partialResult`)
/// without ever cloning `providerPayload`, unread `details.*` fields, pictures
/// too big to go live, or high-entropy `thinkingSignature` blobs.
fn clone_without_wire_bloat(
    value: &serde_json::Value,
    drop_provider_payload: bool,
) -> serde_json::Value {
    let Some(obj) = value.as_object() else {
        return value.clone();
    };
    let mut out = serde_json::Map::with_capacity(obj.len());
    for (k, v) in obj {
        if drop_provider_payload && k == "providerPayload" {
            continue;
        }
        if k == "details"
            && let Some(details) = v.as_object()
            && details.iter().any(|(dk, dv)| stays_home(dk, dv))
        {
            let mut slim_details = serde_json::Map::with_capacity(details.len());
            for (dk, dv) in details {
                if !stays_home(dk, dv) {
                    slim_details.insert(dk.clone(), dv.clone());
                }
            }
            for (dk, dv) in omp_pulse::sessions::jsonl::slim::kept_from_trace(details) {
                slim_details.insert(dk.to_string(), dv);
            }
            out.insert(k.clone(), serde_json::Value::Object(slim_details));
            continue;
        }
        if k == "content"
            && let Some(items) = v.as_array()
            && is_too_pictorial(items)
        {
            let rest = items.iter().filter(|item| !is_picture(item));
            out.insert(k.clone(), rest.cloned().collect());
            continue;
        }
        if drop_provider_payload
            && k == "content"
            && let Some(items) = v.as_array()
            && items.iter().any(|item| {
                item.get("type").and_then(serde_json::Value::as_str) == Some("thinking")
                    && item
                        .get("thinkingSignature")
                        .and_then(serde_json::Value::as_str)
                        .is_some_and(|s| s.len() > 1)
            })
        {
            let mut cloned = serde_json::Value::Array(items.clone());
            // Reuse `slim_thinking_signatures` via a temporary single-key wrapper?
            // Even cheaper: trim signatures in place on `cloned` directly.
            if let Some(arr) = cloned.as_array_mut() {
                for block in arr {
                    let Some(bobj) = block.as_object_mut() else {
                        continue;
                    };
                    if bobj.get("type").and_then(serde_json::Value::as_str) != Some("thinking") {
                        continue;
                    }
                    let has_sig = bobj
                        .get("thinkingSignature")
                        .and_then(serde_json::Value::as_str)
                        .is_some_and(|s| !s.is_empty());
                    if !has_sig {
                        continue;
                    }
                    let has_text = bobj
                        .get("thinking")
                        .and_then(serde_json::Value::as_str)
                        .is_some_and(|s| !s.is_empty());
                    if has_text {
                        bobj.remove("thinkingSignature");
                    } else {
                        bobj.insert(
                            "thinkingSignature".to_string(),
                            serde_json::Value::String("1".to_string()),
                        );
                    }
                }
            }
            out.insert(k.clone(), cloned);
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    serde_json::Value::Object(out)
}

/// A lifecycle event as the phone needs it, or `None` for any other event.
///
/// Measured on a four-tool turn (a 600 ms, 40 KB/s link made it visible):
/// `turn_end` was 55 KB, `agent_end` 69 KB and an assistant `message_end`
/// about 10 KB, against ~1 KB of content. The rest is what omp keeps for
/// itself: `providerPayload` (the raw provider request, 13 KB, repeated inside
/// `toolResults` and the message), `toolResults` (the phone reads tool output
/// from `tool_execution_end` and the session file) and `agent_end.messages`
/// (the whole turn again; the desktop bridge already sends it empty). The phone
/// reads `isTerminal`, `bridgeLost` and the message body from these, nothing
/// else. A tool's result adds `details.trace` (omp's own execution trace, about
/// 3 KB per bash call) to `tool_execution_end` and to the toolResult's
/// `message_start` and `message_end` alike: see `sessions::jsonl::slim`. Only
/// the wire copy is trimmed: push text, abort detection and the authority read
/// the event as the child sent it.
///
/// Copies only surviving keys so dropped 50–70 KB subtrees (`messages`,
/// `toolResults`, `providerPayload`, `details.trace`) are never cloned.
fn trim_for_wire(event: &serde_json::Value) -> Option<serde_json::Value> {
    let obj = event.as_object()?;
    let kind = obj.get("type")?.as_str()?;
    if !matches!(
        kind,
        "message_start" | "message_end" | "turn_end" | "agent_end" | "tool_execution_end"
    ) {
        return None;
    }
    let mut out = serde_json::Map::with_capacity(obj.len());
    for (k, v) in obj {
        match (kind, k.as_str()) {
            ("agent_end", "messages") => {
                out.insert(k.clone(), serde_json::Value::Array(Vec::new()));
            }
            ("turn_end", "toolResults") => {}
            (_, "message") => {
                out.insert(k.clone(), clone_without_wire_bloat(v, true));
            }
            (_, "result" | "partialResult") => {
                out.insert(k.clone(), clone_without_wire_bloat(v, false));
            }
            _ => {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    Some(serde_json::Value::Object(out))
}

/// Wire envelope shares the immutable event and authority with the router
/// so streaming tokens never deep-clone the accumulating `event` tree into an
/// intermediate `serde_json::Value`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct EventEnvelope {
    #[serde(rename = "type")]
    kind: &'static str,
    event: Arc<serde_json::Value>,
    session_state: Option<Arc<omp_pulse::authority::session_state::SessionState>>,
    now: Option<serde_json::Value>,
    at: u64,
}

/// Serialize a `ChildEvent` to its WS frame string ONCE and broadcast it.
fn handle_child_event(
    ev: ChildEvent,
    hub: &Arc<WsHub>,
    delta: &DeltaEncoder,
    push: &Arc<Push>,
    state: &Arc<omp_pulse::server::http::AppState>,
) {
    match ev {
        // Nobody watches the run of a job, and what it found is told by the job:
        // the phone must not ring for its end as well, nor show it at work.
        ChildEvent::Event { session, .. }
        | ChildEvent::Exited { session, .. }
        | ChildEvent::Stopped { session, .. }
            if omp_pulse::sessions::jsonl::is_job_run(Path::new(&session)) => {}
        ChildEvent::Event {
            session,
            mut event,
            source,
        } => {
            let Some(source) = source else { return };
            if event.get("type").and_then(serde_json::Value::as_str)
                == Some("session_binding_retired")
            {
                // An idle child moved to another chat (retarget): like a
                // planned stop, this chat is simply no longer held.
                push.owner_gone(&session, &source.identity);
                if state
                    .session_states
                    .release_source(&session, &source.identity)
                {
                    hub.forget_stream(&session);
                    omp_pulse::authority::activity::publish_idle(&session);
                }
                // A turn that moved with it ends in the other chat, never here.
                clear_journal(state, &session);
                omp_pulse::sessions::index::trigger_refresh(state);
                return;
            }
            let roster_changed = omp_pulse::authority::session_state::reported_active_agents(
                source.identity.kind,
                &event,
            )
            .is_some();
            let Some(accepted) = state
                .session_states
                .observe_frame(&session, &source, &event)
            else {
                if roster_changed {
                    // A newer HTTP snapshot can fence this event, but then
                    // the cached listing and open chat still need its count.
                    publish_roster_projection(state, &session);
                }
                // The same goes for the alerts and the turn journal. The page
                // that a phone loaded at that moment shows how the turn stands,
                // and tells nobody: the end of the turn was dropped, its alert
                // with it, and the next daemon called the turn cut off.
                let current = state.session_states.source_snapshot(&session);
                if current.is_some_and(|current| current.identity == source.identity) {
                    push.observe(&session, &source.identity, &event, || {
                        open_questions(state, &session, source.identity.kind)
                    });
                    let stands = state.session_states.current(&session);
                    keep_journal(push, &session, &source.identity, &event, stands.as_ref());
                }
                return;
            };
            omp_pulse::telemetry::omp_event(
                &session,
                match source.identity.kind {
                    omp_pulse::authority::session_state::SourceKind::Desktop => "laptop",
                    omp_pulse::authority::session_state::SourceKind::Child => "pulse",
                },
                hub.client_count(&session),
                &event,
            );
            let lost = event.get("bridgeLost").and_then(serde_json::Value::as_bool) == Some(true);
            if lost {
                if event
                    .get("reconnectGrace")
                    .and_then(serde_json::Value::as_bool)
                    == Some(true)
                {
                    state
                        .session_states
                        .suspend_source(&session, &source.identity);
                } else {
                    state
                        .session_states
                        .retire_source(&session, &source.identity);
                }
                if let Some(fields) = event.as_object_mut() {
                    fields.remove("reconnectGrace");
                }
            }
            if roster_changed && let Some(fields) = event.as_object_mut() {
                fields.remove("activeAgents");
            }
            let authority = if lost {
                hub.forget_stream(&session);
                state.session_states.current(&session)
            } else {
                Some(accepted)
            }
            .map(Arc::new);
            clip_tool_update(&mut event);
            let event = Arc::new(event);
            if let Some(current) = authority.as_ref() {
                hub.observe_stream(&session, current, source.sequence, &event);
            }
            // Skip O(N^2) wire serialization and delta work on the single router
            // task when nobody is attached to this session, and for a reply that
            // grows where nobody looks: the hub would not send it, and a page
            // that is shown again gets the newest state (`Outgoing::Live`).
            // Authority, activity, turn journal, listing refresh and push
            // notifications still run below.
            let kind = event.get("type").and_then(|t| t.as_str());
            omp_pulse::server::http::director_checkpoint(&session, kind);
            let grows = matches!(kind, Some("message_update" | "tool_execution_update"));
            let viewers = if grows {
                hub.visible_count(&session)
            } else {
                hub.client_count(&session)
            };
            if viewers > 0 {
                let wire = trim_for_wire(&event);
                let envelope = EventEnvelope {
                    kind: "event",
                    event: wire.map(Arc::new).unwrap_or_else(|| Arc::clone(&event)),
                    session_state: authority.clone(),
                    now: authority.as_ref().map(|state| state.legacy_now()),
                    at: omp_pulse::authority::activity::now_ms(),
                };
                let mut out = delta.encode_event(
                    hub,
                    &session,
                    |defer| FrameText::json(envelope, defer),
                    &event,
                );
                delta.stamp_delta_authority(&session, &mut out, authority.as_deref());
                hub.broadcast_frame(&session, out);
            } else if matches!(kind, Some("agent_end" | "message_end" | "session_settled")) {
                delta.reset_session(&session);
            }
            omp_pulse::authority::activity::observe(&session, &event);
            push.observe(&session, &source.identity, &event, || {
                open_questions(state, &session, source.identity.kind)
            });
            keep_journal(
                push,
                &session,
                &source.identity,
                &event,
                authority.as_deref(),
            );
            // Neither owner activity nor a roster count change requires new
            // transcript bytes. Also invalidate the HTTP cache with no phone
            // watching, so the next listing has the current count. A message
            // inside the turn only moves the row's preview.
            let kind = event.get("type").and_then(|t| t.as_str()).unwrap_or("");
            if kind == "available_commands_update"
                && source.identity.kind == omp_pulse::authority::session_state::SourceKind::Child
            {
                let children = Arc::clone(&state.children);
                let session = session.clone();
                omp_pulse::task::spawn(async move { children.relearn_commands(&session).await });
            }
            if roster_changed
                || matches!(
                    kind,
                    "agent_start" | "agent_end" | "prompt_result" | "session_settled"
                )
            {
                omp_pulse::sessions::index::trigger_refresh(state);
            } else if matches!(kind, "message_start" | "message_end") {
                omp_pulse::sessions::index::trigger_growth_refresh(state);
            }
        }
        ChildEvent::BashResult {
            session,
            id,
            command,
            result,
            source,
        } => {
            let Some(source) = source else { return };
            if !state.session_states.observe_event(
                &session,
                &source,
                &serde_json::json!({"type":"bash_result"}),
            ) {
                return;
            }
            let frame = Arc::<str>::from(format!(
                r#"{{"type":"bash_result","id":{},"command":{},"result":{}}}"#,
                serde_json::Value::String(id),
                serde_json::Value::String(command),
                result
            ));
            let out = delta.encode_plain(hub, &session, frame, Collapse::None);
            hub.broadcast_frame(&session, out);
        }
        ChildEvent::BashOutput {
            session,
            id,
            text,
            source,
        } => {
            let Some(source) = source else { return };
            if !state.session_states.observe_event(
                &session,
                &source,
                &serde_json::json!({"type":"bash_output"}),
            ) {
                return;
            }
            let frame = Arc::<str>::from(format!(
                r#"{{"type":"bash_output","id":{},"text":{}}}"#,
                serde_json::Value::String(id),
                serde_json::Value::String(text),
            ));
            let out = delta.encode_plain(hub, &session, frame, Collapse::None);
            hub.broadcast_frame(&session, out);
        }
        // Says only where to look, so the sender need not own the original:
        // another omp does.
        ChildEvent::Continued {
            session,
            file,
            writer,
            moved,
        } => {
            omp_pulse::server::http::chat_goes_on(state, &session, &file);
            let message = if moved {
                "This chat moved to another folder."
            } else if writer.is_some() {
                "This chat was open in another omp, so your message continued in a copy."
            } else {
                "This chat went on in a copy that is open on your computer."
            };
            let frame = serde_json::json!({"type": "event", "event": {
                "type": "session_follow",
                "sessionPath": file,
                "reason": "continued",
                "message": message,
            }});
            let out = delta.encode_plain(hub, &session, frame.to_string().into(), Collapse::None);
            hub.broadcast_frame(&session, out);
            omp_pulse::sessions::index::trigger_refresh(state);
        }
        ChildEvent::Exited {
            session,
            message,
            source,
        } => {
            let Some(source) = source else { return };
            let accepted = state.session_states.observe_event(
                &session,
                &source,
                &serde_json::json!({"type":"notice"}),
            );
            // The process is gone whether or not its notice may be shown. A
            // record left "ambiguous" (a desktop omp linked while our child
            // still held the session) refuses every event from both owners,
            // this death notice included, and the dead child then stayed its
            // active source for good: the desktop never got the session back.
            // `retire_source` only touches the record's current source.
            if state
                .session_states
                .retire_source(&session, &source.identity)
            {
                // What it was saying goes with it: a client whose queue
                // overflowed later would be sent it again, as still written.
                hub.forget_stream(&session);
                publish_roster_projection(state, &session);
            }
            push.owner_gone(&session, &source.identity);
            if !accepted {
                clear_journal(state, &session);
                return;
            }
            if !session.is_empty() {
                // A dead turn is over whatever the event stream last said.
                omp_pulse::authority::activity::end(&session);
                // Notify-only-on-agent-end: child_died pushes are disabled per
                // user preference. A turn the death cut off is the exception:
                // it is a turn ending, so it says so once, as one. So is
                // background work that would have woken the agent.
                let now = omp_pulse::authority::activity::now_ms();
                if let Some(lost) =
                    interrupted::journal().and_then(|journal| journal.agent_exited(&session, now))
                {
                    notify_interrupted(push, &session, Cause::Exited, lost);
                    omp_pulse::sessions::index::trigger_refresh(state);
                }
            }
            let frame = Arc::<str>::from(format!(
                r#"{{"type":"error","message":{}}}"#,
                serde_json::Value::String(message)
            ));
            let out = delta.encode_plain(hub, &session, frame, Collapse::None);
            hub.broadcast_frame(&session, out);
        }
        ChildEvent::Stopped {
            session,
            why,
            source,
        } => {
            // A child the daemon stopped on purpose (reap, idle eviction, rss
            // recycle): the session is simply no longer held. No error frame
            // and no "reconnecting": the record goes unowned/idle/connected,
            // and the activity frame carries that state to the session list
            // and to any chat still open on it. One-shot query children have
            // no session and nothing to tell.
            let Some(source) = source else { return };
            if session.is_empty() {
                return;
            }
            push.owner_gone(&session, &source.identity);
            tracing::debug!(%session, %why, "child stopped as planned");
            if state
                .session_states
                .release_source(&session, &source.identity)
            {
                hub.forget_stream(&session);
                omp_pulse::authority::activity::publish_idle(&session);
                omp_pulse::sessions::index::trigger_refresh(state);
            }
            clear_journal(state, &session);
        }
        ChildEvent::Reached(everything) => everything.notify_one(),
    }
}

/// Write down what would be lost if the daemon were killed now, for the next one
/// to find. A turn that the daemon's own child starts is in flight until the
/// authority record (`stands`) goes idle. Background work that an agent waits
/// for is what `push` would tell of, which has heard `event` by now.
fn keep_journal(
    push: &Push,
    session: &str,
    owner: &SourceIdentity,
    event: &serde_json::Value,
    stands: Option<&SessionState>,
) {
    let Some(journal) = interrupted::journal() else {
        return;
    };
    let kind = event.get("type").and_then(serde_json::Value::as_str);
    if kind == Some("agent_start") {
        let now = omp_pulse::authority::activity::now_ms();
        journal.started(session, now, owner.kind == SourceKind::Child);
    } else if stands.is_some_and(|stands| stands.turn == Turn::Idle) {
        journal.settled(session);
    }
    if let Some("agent_start" | "agent_end" | "prompt_result" | "session_settled") = kind {
        journal.waits(session, push.would_miss_work(session));
    }
}

/// An agent has left `session` for good, and nothing of it was cut off. What is
/// written down there now may be about another one that has come since.
fn clear_journal(state: &AppState, session: &str) {
    if state.session_states.source_snapshot(session).is_none()
        && let Some(journal) = interrupted::journal()
    {
        journal.released(session);
    }
}

/// The questions the owner of `session` is asking.
fn open_questions(state: &AppState, session: &str, owner: SourceKind) -> Vec<serde_json::Value> {
    match owner {
        SourceKind::Child => state.children.pending_ui_requests(session),
        SourceKind::Desktop => omp_pulse::omp::desktop::stored_dialogs(session),
    }
}

/// Every chat with an open question, who runs it and what it is asking.
fn chats_asking(state: &AppState) -> Vec<(String, SourceIdentity, Vec<serde_json::Value>)> {
    let mut sessions = state.children.sessions_awaiting_ui();
    sessions.extend(omp_pulse::omp::desktop::sessions_awaiting_dialog());
    sessions
        .into_iter()
        .filter_map(|session| {
            let owner = state.session_states.source_snapshot(&session)?.identity;
            let questions = open_questions(state, &session, owner.kind);
            Some((session, owner, questions))
        })
        .collect()
}

/// How the runs of these chats stand, by the word of whoever runs them.
fn runs_now(state: &AppState, chats: Vec<String>) -> HashMap<String, Run> {
    use omp_pulse::omp::desktop;
    let run = |chat: &str| {
        if state.children.is_streaming(chat) || desktop::is_streaming(chat) {
            Run::On
        } else if state.children.awaits_work(chat) || desktop::awaits_work(chat) {
            Run::Waiting
        } else {
            Run::Over
        }
    };
    chats
        .into_iter()
        .map(|chat| {
            let run = run(&chat);
            (chat, run)
        })
        .collect()
}

fn publish_roster_projection(state: &Arc<AppState>, session: &str) {
    if state.hub.client_count(session) > 0 {
        let frame =
            omp_pulse::authority::activity::sessions_frame(session, &serde_json::Value::Null);
        state.hub.broadcast(session, &frame);
    }
    omp_pulse::sessions::index::trigger_refresh(state);
}

/// Serialize a `WatchEvent` to its WS frame string ONCE and broadcast it.
fn handle_watch_event(
    ev: WatchEvent,
    hub: &Arc<WsHub>,
    delta: &DeltaEncoder,
    state: &Arc<omp_pulse::server::http::AppState>,
) {
    match ev {
        WatchEvent::Entries {
            session,
            entries,
            from,
            to,
        } => {
            // Entries are ALWAYS forwarded. Two narrower rules were tried and
            // both were wrong: suppressing them whenever a child exists, and
            // suppressing them while it streams. Either way the phone lost
            // content that ONLY the file carries — the user's own prompt entry
            // is the clearest case, and the browser suite caught it as a
            // "new content" pill that never appeared. The duplicate cost with
            // the live event stream is ~3.4 KB per turn and the client dedupes
            // by key, which is a fair price for the file remaining authoritative.
            //
            // Memory is bounded elsewhere, and better: the watcher only reads a
            // tail when some visible client still has queue headroom (see the
            // audience policy in `cmd_serve`), and per-client queues are byte-capped.
            omp_pulse::telemetry::record("tail", || {
                serde_json::json!({
                    "chat": omp_pulse::telemetry::chat_id(&session),
                    "from": from,
                    "to": to,
                    "entries": entries.len(),
                    "viewers": hub.client_count(&session),
                })
            });
            let frame = omp_pulse::server::ws::entries_frame(from, to, entries);
            let out = delta.encode_plain(hub, &session, frame, Collapse::None);
            hub.broadcast_frame(&session, out);
            // File grew — the sessions list's snippet/mtime is stale.
            omp_pulse::sessions::index::trigger_growth_refresh(state);
        }
        WatchEvent::Partial {
            session,
            text,
            offset,
        } => {
            let frame = Arc::<str>::from(format!(
                r#"{{"type":"partial","text":{},"offset":{}}}"#,
                serde_json::Value::String(text),
                offset
            ));
            // Each drain re-sends the whole growing line, so a newer partial at
            // the same anchor supersedes a queued one. Uncollapsed, a long
            // streamed line filled a slow client's queue with stale copies of
            // itself and forced a resync (a full history refetch).
            let out = delta.encode_plain(hub, &session, frame, Collapse::Partial(offset));
            hub.broadcast_frame(&session, out);
        }
        WatchEvent::Poll { session } => {
            hub.tail_rewritten(&session);
            let out = delta.encode_plain(
                hub,
                &session,
                Arc::from(r#"{"type":"poll"}"#),
                Collapse::None,
            );
            hub.broadcast_frame(&session, out);
        }
    }
}

/// Time enough for the router to deal with what a lag has left it.
const CATCH_UP: Duration = Duration::from_secs(10);

/// The ONE serializer: consumes child + watcher events, serializes each to a
/// frame string exactly once, and broadcasts it to the session's WS clients.
async fn router_task(
    mut child_rx: broadcast::Receiver<ChildEvent>,
    mut watch_rx: broadcast::Receiver<WatchEvent>,
    hub: Arc<WsHub>,
    delta: Arc<DeltaEncoder>,
    push: Arc<Push>,
    state: Arc<omp_pulse::server::http::AppState>,
) {
    loop {
        tokio::select! {
            ev = child_rx.recv() => match ev {
                Ok(child_event) => handle_child_event(child_event, &hub, &delta, &push, &state),
                Err(broadcast::error::RecvError::Lagged(n)) => {
                    // INVARIANT: Lagged means `n` events are gone forever.
                    // Silently skipping wedges the phone showing a truncated
                    // transcript — exactly what a radio-sleep does. Force a
                    // resync (seq 0) so the client refetches history over HTTP
                    // (paged/compressed) and delta chains reset via seq 0.
                    warn!(lagged = n, "child event channel lagged; forcing resync");
                    omp_pulse::metrics::inc("router_lagged_child");
                    hub.forget_streams();
                    hub.resync_all("lagged");
                    push.events_lost(&chats_asking(&state));
                    // What is left in the channel comes first: it may hold the
                    // end of a turn, and what the agent said in it.
                    let (push, state) = (Arc::clone(&push), Arc::clone(&state));
                    omp_pulse::task::spawn(async move {
                        tokio::time::sleep(CATCH_UP).await;
                        let runs = runs_now(&state, push.open_runs());
                        push.runs_are(&runs);
                        // Or the next daemon would say that work ended with this
                        // one which had long been done.
                        if let Some(journal) = interrupted::journal() {
                            for chat in runs.keys() {
                                journal.waits(chat, push.would_miss_work(chat));
                            }
                        }
                    });
                }
                Err(broadcast::error::RecvError::Closed) => {
                    info!("child event channel closed; router task ending");
                    return;
                }
            },
            ev = watch_rx.recv() => match ev {
                Ok(watch_event) => handle_watch_event(watch_event, &hub, &delta, &state),
                Err(broadcast::error::RecvError::Lagged(n)) => {
                    warn!(lagged = n, "watch event channel lagged; forcing resync");
                    omp_pulse::metrics::inc("router_lagged_watch");
                    hub.resync_all("lagged");
                }
                Err(broadcast::error::RecvError::Closed) => {
                    info!("watch event channel closed; router task ending");
                    return;
                }
            },
        }
    }
}

/// Supervisor: keep the router task alive. If it returns or dies, recreate
/// both receivers (fresh subscription from the same senders) and respawn.
///
/// INVARIANT: `listen` is called for a router that is about to run, never ahead
/// of time. The channel keeps each event until every receiver has read it, and
/// counts them without regard to their size. A receiver that was held ready for
/// the next router kept the last 1024 whole: one agent whose command printed a
/// lot took the daemon from 200 MB to 19 GB in seven minutes.
async fn supervise_router(
    first: broadcast::Receiver<ChildEvent>,
    listen: impl Fn() -> broadcast::Receiver<ChildEvent>,
    watch_tx: broadcast::Sender<WatchEvent>,
    hub: Arc<WsHub>,
    delta: Arc<DeltaEncoder>,
    push: Arc<Push>,
    state: Arc<omp_pulse::server::http::AppState>,
) {
    let mut first = Some(first);
    loop {
        let task = omp_pulse::task::spawn(router_task(
            first.take().unwrap_or_else(&listen),
            watch_tx.subscribe(),
            Arc::clone(&hub),
            Arc::clone(&delta),
            Arc::clone(&push),
            Arc::clone(&state),
        ));
        match task.await {
            Ok(()) => warn!("router task ended unexpectedly; respawning"),
            Err(e) if e.is_panic() => error!(error = %e, "router task panicked; respawning"),
            Err(e) => warn!(error = %e, "router task cancelled; respawning"),
        }
        // Avoid a hot respawn loop if the channel is wedged.
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Resolves on SIGINT or SIGTERM.
async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(e) = tokio::signal::ctrl_c().await {
            warn!(error = %e, "failed to install ctrl_c handler");
        }
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(e) => warn!(error = %e, "failed to install SIGTERM handler"),
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_defaults_to_two_workers_unless_overridden() {
        assert_eq!(worker_threads_from(None, 8), 2);
        assert_eq!(worker_threads_from(None, 1), 1);
        assert_eq!(worker_threads_from(Some("6"), 8), 6);
        assert_eq!(worker_threads_from(Some("0"), 8), 2);
        assert_eq!(worker_threads_from(Some("lots"), 8), 2);
    }

    #[test]
    fn the_phone_gets_lifecycle_events_without_what_omp_keeps_for_itself() {
        use serde_json::json;
        let payload = "x".repeat(4096);
        let message = json!({"role": "assistant", "content": [{"type": "text", "text": "done"}],
            "stopReason": "stop", "usage": {"output": 3}, "providerPayload": payload});

        let end =
            trim_for_wire(&json!({"type": "message_end", "message": message, "commandId": "c1"}))
                .unwrap();
        assert!(end["message"].get("providerPayload").is_none());
        assert_eq!(end["message"]["content"][0]["text"], "done");
        assert_eq!(end["message"]["stopReason"], "stop");
        assert_eq!(end["message"]["usage"]["output"], 3);
        assert_eq!(end["commandId"], "c1");

        let turn = trim_for_wire(&json!({"type": "turn_end", "message": message,
            "toolResults": [{"role": "toolResult", "providerPayload": payload}]}))
        .unwrap();
        assert!(turn.get("toolResults").is_none());
        assert!(turn["message"].get("providerPayload").is_none());
        assert_eq!(turn["message"]["content"][0]["text"], "done");

        let agent = trim_for_wire(&json!({"type": "agent_end", "messages": [message],
            "isTerminal": true, "stopReason": "stop"}))
        .unwrap();
        assert_eq!(agent["messages"], json!([]));
        assert_eq!(agent["isTerminal"], true);
        assert_eq!(agent["stopReason"], "stop");

        // An `agent_end` that never carried messages does not gain a field, and
        // streaming updates are left alone: they are the hot path.
        let bare = trim_for_wire(&json!({"type": "agent_end", "isTerminal": false})).unwrap();
        assert!(bare.get("messages").is_none());
        assert!(trim_for_wire(&json!({"type": "message_update", "message": message})).is_none());
    }

    #[test]
    fn a_tool_result_reaches_the_phone_without_omps_execution_trace() {
        use serde_json::json;
        let trace = json!({"status": 0, "history": [{"kind": "RunStart", "t_ns": 0}]});
        let content = json!([{"type": "text", "text": "7692c3ad  -\n"}]);
        let end = trim_for_wire(&json!({"type": "tool_execution_end", "toolName": "bash",
            "result": {"content": content, "details": {"timeoutSeconds": 300, "trace": trace}}}))
        .unwrap();
        assert!(end["result"]["details"].get("trace").is_none());
        assert_eq!(end["result"]["content"][0]["text"], "7692c3ad  -\n");
        assert_eq!(end["result"]["details"]["timeoutSeconds"], 300);
        assert_eq!(end["result"]["details"]["exitCode"], 0);

        for kind in ["message_start", "message_end"] {
            let result = trim_for_wire(&json!({"type": kind, "message": {"role": "toolResult",
                "content": content, "details": {"trace": trace}}}))
            .unwrap();
            assert!(
                result["message"]["details"].get("trace").is_none(),
                "{kind}"
            );
            assert_eq!(result["message"]["content"][0]["text"], "7692c3ad  -\n");
        }
        // An update sends it again with everything before it, twenty times a
        // second: `clip_tool_update` has taken it out by then.
        let mut update = json!({"type": "tool_execution_update", "partialResult":
            {"content": content, "details": {"timeoutSeconds": 300, "trace": trace}}});
        clip_tool_update(&mut update);
        assert_eq!(
            update["partialResult"],
            json!({"content": content, "details": {"timeoutSeconds": 300}})
        );
        assert!(trim_for_wire(&update).is_none());
    }

    /// The bug: a command that made two screenshots was told of in four events of
    /// 3 MB each, and each of them ordered the phone to fetch the chat again.
    #[test]
    fn big_pictures_are_left_for_the_saved_result() {
        use serde_json::json;
        let text = json!({"type": "text", "text": "two pictures"});
        let picture = |bytes: usize| json!({"type": "image", "data": "A".repeat(bytes)});
        let small = json!([text, picture(1000)]);
        let big = json!([text, picture(200_000), picture(200_000)]);
        let of = |content: &serde_json::Value| json!({"content": content, "details": {"images": content}});
        let live = |content: &serde_json::Value| {
            let mut update = json!({"type": "tool_execution_update", "partialResult": of(content)});
            clip_tool_update(&mut update);
            let end = trim_for_wire(&json!({"type": "tool_execution_end", "result": of(content)}));
            let saved = trim_for_wire(&json!({"type": "message_end", "message": of(content)}));
            [
                update["partialResult"].take(),
                end.unwrap()["result"].take(),
                saved.unwrap()["message"].take(),
            ]
        };
        for result in live(&small) {
            assert_eq!(result, of(&small), "a small one is shown at once");
        }
        for result in live(&big) {
            assert_eq!(result, json!({"content": [text], "details": {}}));
        }
    }
}
