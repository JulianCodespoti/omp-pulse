//! Daemon wiring for omp-pulse: CLI dispatch, module construction, the single
//! event serializer (router task), supervision, serving, and graceful shutdown.
//!
//! Event flow: modules publish `ChildEvent`/`WatchEvent` on broadcast
//! channels; exactly ONE router task consumes both, serializes each event to
//! a frame string once, and fans it out via the [`WsHub`] — O(1) per client.

mod native_publish;
mod plugin;

use std::io::{IsTerminal, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use clap::Parser;
use tokio::sync::broadcast;
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;

use omp_pulse::cli::{self, Cli, Command, ServeArgs, ServiceCommand};
use omp_pulse::omp::child::ChildManager;
use omp_pulse::paths;
use omp_pulse::server::assets;
use omp_pulse::server::delta::DeltaEncoder;
use omp_pulse::server::device_auth::{DeviceRegistry, DeviceRole};
use omp_pulse::server::http::AppState;
use omp_pulse::server::push::{self, Push};
use omp_pulse::server::ws::{Collapse, FrameText, WsHub};
use omp_pulse::service::ServiceState;
use omp_pulse::sessions::watcher::Watcher;
use omp_pulse::setup::{self, Background};
use omp_pulse::tailscale::{self, Https};
use omp_pulse::types::{ChildEvent, CliOverrides, Config, SharedConfig, WatchEvent};

fn init_tracing() {
    use tracing_subscriber::Layer as _;
    use tracing_subscriber::layer::SubscriberExt as _;
    use tracing_subscriber::util::SubscriberInitExt as _;
    let journal = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer().with_filter(journal))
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
    let cli = Cli::parse();
    if matches!(&cli.command, Some(Command::NativePublish)) {
        if let Err(error) = native_publish::run() {
            eprintln!("omp-pulse error: {error}");
            std::process::exit(1);
        }
        return;
    }
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(worker_threads())
        .enable_all()
        .build()
        .expect("build the tokio runtime")
        .block_on(run(cli));
}

async fn run(cli: Cli) {
    let result = match cli.command.unwrap_or(Command::Serve(ServeArgs::default())) {
        Command::Serve(args) => cmd_serve(args).await,
        Command::Setup(args) => cmd_setup(args),
        Command::DesktopControl(args) => cmd_desktop_control(args),
        Command::Plugin(args) => plugin::run(args),
        Command::Pair(args) => cmd_pair(args),
        Command::Doctor => cmd_doctor().await,
        Command::MigrateOwnerToken => cmd_migrate_owner_token(),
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
        Command::Service(service) => cmd_service(service),
        Command::PushTest(args) => cmd_push_test(args).await,
        Command::Version => cmd_version().await,
    };
    if let Err(e) = result {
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
    println!("app build:   {}", assets::build_id());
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

fn request_pairing_code(
    host: &str,
    port: u16,
    owner_token: &str,
    role: DeviceRole,
    name: Option<&str>,
) -> Result<String, String> {
    // The daemon is the registry's sole writer while running. Writing a code
    // from this CLI process would miss its in-memory snapshot and can overwrite
    // device revocations with an older copy of the registry.
    let authority = cli::local_authority(host, port);
    let agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(3)))
        .timeout_global(Some(Duration::from_secs(6)))
        .build()
        .new_agent();
    let mut response = agent
        .post(format!("http://{authority}/api/devices/pairing-codes"))
        .header("Authorization", format!("Bearer {owner_token}"))
        .send_json(serde_json::json!({ "role": role, "name": name }))
        .map_err(|error| {
            format!("cannot issue enrollment code; start the updated daemon first: {error}")
        })?;
    let body: serde_json::Value = response
        .body_mut()
        .read_json()
        .map_err(|error| format!("invalid enrollment response: {error}"))?;
    if body.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        return Err("the daemon did not issue an enrollment code".to_string());
    }
    body.get("code")
        .and_then(serde_json::Value::as_str)
        .filter(|code| !code.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "the daemon returned no enrollment code".to_string())
}

/// Role of the code `setup` prints. The person running setup pairs their own
/// phone, and a `control` default left people unable to add a model provider
/// or remove a lost device (both admin-only) without ever having heard of roles.
const PAIRING_ROLE: DeviceRole = DeviceRole::Admin;

fn cmd_setup(args: cli::SetupArgs) -> Result<(), String> {
    init_tracing();
    let paths = paths::Paths::resolve()?;
    paths.ensure_dirs()?;
    // The bind/port a user passes to `setup` are exactly the ones their phone
    // will use, so they must flow into the config file AND into the enrollment
    // URL printed below.
    let overrides = CliOverrides {
        bind: args.bind.clone(),
        port: args.port,
        ..Default::default()
    };
    let cfg: SharedConfig = Arc::new(Config::from_layers(&overrides)?);

    // The owner credential is retained for desktop administration only. Setup
    // never prints it; it prints a short-lived control enrollment code instead.
    let owner_token = match current_token(&cfg) {
        Some(token) => {
            if !cfg.paths.token_file.exists() {
                write_token_file(&cfg.paths.token_file, &token)?;
            }
            token
        }
        None => {
            let token = cli::generate_token();
            write_token_file(&cfg.paths.token_file, &token)?;
            info!(path = %cfg.paths.token_file.display(), "generated a new desktop owner credential");
            token
        }
    };
    let devices = Arc::new(DeviceRegistry::open(&cfg.state_dir)?);
    let _push = Push::load_cli(Arc::clone(&cfg), Arc::clone(&devices))?;

    // Config file: written once with commented defaults; never clobbers an
    // existing one (re-running setup must be safe).
    if cfg.paths.config_file.exists() {
        info!(
            path = %cfg.paths.config_file.display(),
            "config file exists; leaving it unchanged"
        );
    } else {
        if let Some(parent) = cfg.paths.config_file.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        let content = omp_pulse::types::config_toml_with(args.bind.as_deref(), args.port);
        std::fs::write(&cfg.paths.config_file, content)
            .map_err(|e| format!("cannot write {}: {e}", cfg.paths.config_file.display()))?;
        info!(
            path = %cfg.paths.config_file.display(),
            "wrote config file with commented defaults"
        );
    }

    let extension_path = omp_pulse::omp::desktop::install_extension(&cfg)?;
    info!(
        path = %extension_path.display(),
        "installed omp desktop-control extension"
    );
    // A skill or command of the same name that the user wrote is theirs to keep:
    // the installer refuses it, and setup still completes.
    match paths::omp_agent_dir(&cfg.home)
        .and_then(|agent_dir| omp_pulse::plugins::skill::install(&agent_dir))
    {
        Ok(done) => info!(
            path = %done.skill_dir.display(),
            "installed the pulse-plugin omp skill and /pulse-plugin command"
        ),
        Err(e) => warn!(error = %e, "pulse-plugin omp skill not installed"),
    }

    // A daemon that is already up keeps its address: pairing has to go
    // through it, and moving it would end every turn it hosts.
    let running = paths::read_runtime(&cfg.paths);
    let (host, port) = match &running {
        Some(runtime) => (runtime.bind.clone(), runtime.port),
        None => (cfg.host.clone(), cfg.port),
    };
    let machine = ThisComputer {
        host: &host,
        port,
        owner_token: &owner_token,
    };
    let outcome = setup::finish(
        &machine,
        setup::Choices {
            service: !args.no_service,
            https: !args.no_tailscale,
            yes: args.yes,
        },
    )?;

    match outcome.background {
        Background::AlreadyRunning => {
            println!("Pulse is running.");
            let moved = args.bind.as_ref().is_some_and(|bind| *bind != host)
                || args.port.is_some_and(|wanted| wanted != port);
            if moved {
                println!(
                    "It keeps its address, {}. To move it, run `omp-pulse service uninstall`, \
                     then this command again. That stops any agent it is running.",
                    cli::local_authority(&host, port)
                );
            }
        }
        Background::Started => {
            println!("Pulse is running in the background and starts each time you log in.");
        }
        Background::NotStarted => {
            println!(
                "Pulse isn't running yet. Start it in the background with `omp-pulse service \
                 install`, or in this terminal with `omp-pulse serve`."
            );
        }
        Background::Unsupported => {
            println!(
                "This system has no service manager Pulse can use, so start it yourself with \
                 `omp-pulse serve`."
            );
        }
    }
    println!("If omp is already open in a terminal, reopen it so Pulse can join that chat.\n");

    // The daemon is the registry's only writer while it runs. Before the first
    // start there is none, and the code goes straight into the registry.
    let code = if paths::read_runtime(&cfg.paths).is_some() {
        request_pairing_code(&host, port, &owner_token, PAIRING_ROLE, None)?
    } else {
        devices.issue_pairing_code(PAIRING_ROLE, None)?.code
    };
    cli::print_pairing(&cli::plan_pairing(host, port, outcome.https, &code));
    cli::print_pairing_role(PAIRING_ROLE);
    Ok(())
}

/// The real machine behind [`setup::finish`].
struct ThisComputer<'a> {
    host: &'a str,
    port: u16,
    owner_token: &'a str,
}

/// How long a new service gets to answer: a cold start on a slow disk takes
/// a few seconds, and Task Scheduler takes its time to launch a task.
const SERVICE_START_LIMIT: Duration = Duration::from_secs(20);

impl setup::Machine for ThisComputer<'_> {
    fn can_ask(&self) -> bool {
        std::io::stdin().is_terminal() && std::io::stdout().is_terminal()
    }

    fn ask(&self, question: &str) -> bool {
        print!("{question} [Y/n] ");
        if std::io::stdout().flush().is_err() {
            return false;
        }
        let mut answer = String::new();
        // End of input is not a yes.
        if !std::io::stdin()
            .read_line(&mut answer)
            .is_ok_and(|read| read > 0)
        {
            return false;
        }
        matches!(
            answer.trim().to_ascii_lowercase().as_str(),
            "" | "y" | "yes"
        )
    }

    fn answering(&self) -> bool {
        cli::live_daemon_addr(self.host, self.port, self.owner_token).is_some()
    }

    fn answers_soon(&self) -> bool {
        let deadline = std::time::Instant::now() + SERVICE_START_LIMIT;
        while std::time::Instant::now() < deadline {
            if self.answering() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        false
    }

    fn service_supported(&self) -> bool {
        omp_pulse::service::supported()
    }

    fn install_service(&self) -> Result<(), String> {
        let summary = omp_pulse::service::install(self.host, self.port)?;
        info!("{summary}");
        Ok(())
    }

    fn https(&self) -> Https {
        tailscale::https_state(&tailscale::installed, self.host, self.port)
    }

    fn serve_https(&self) -> Https {
        tailscale::serve(&tailscale::installed, self.host, self.port)
    }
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

fn cmd_pair(args: cli::PairArgs) -> Result<(), String> {
    let cfg = Config::from_layers(&CliOverrides::default())?;
    let owner_token = current_token(&cfg).ok_or_else(|| {
        "no owner credential found: run `omp-pulse setup` first (or set OMP_PULSE_TOKEN)"
            .to_string()
    })?;
    let role = args.role.parse::<DeviceRole>()?;
    // Prefer the RUNNING daemon's address: pairing against the configured
    // default would hand the phone a URL nothing is listening on whenever the
    // daemon was started by a service unit with its own --bind.
    let (host, port) = match paths::read_runtime(&cfg.paths) {
        Some(rt) => (rt.bind, rt.port),
        None => (cfg.host.clone(), cfg.port),
    };
    let pairing_code = request_pairing_code(&host, port, &owner_token, role, args.name.as_deref())?;
    // The owner token stays in authenticated requests to the local daemon;
    // the printed URL carries only the one-use enrollment code.
    let (host, port) = cli::daemon_addr(&host, port, &owner_token);
    let https = tailscale::https_state(&tailscale::installed, &host, port);
    cli::print_pairing(&cli::plan_pairing(host, port, https, &pairing_code));
    cli::print_pairing_role(role);
    Ok(())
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

fn cmd_service(service: cli::ServiceArgs) -> Result<(), String> {
    match service.command {
        ServiceCommand::Install { bind, port } => {
            if !omp_pulse::service::supported() {
                return Err(format!(
                    "background service is not supported on this platform (manager: {})",
                    omp_pulse::service::manager_name()
                ));
            }
            // Defaults come from the resolved daemon config so the unit always
            // matches what `serve` would do.
            let cfg = Config::from_layers(&CliOverrides::default())?;
            let bind = bind.unwrap_or(cfg.host);
            let port = port.unwrap_or(cfg.port);
            println!("{}", omp_pulse::service::install(&bind, port)?);
        }
        ServiceCommand::Uninstall => {
            println!("{}", omp_pulse::service::uninstall()?);
        }
        ServiceCommand::Status => match omp_pulse::service::status()? {
            ServiceState::NotInstalled => {
                println!(
                    "not installed (manager: {})",
                    omp_pulse::service::manager_name()
                );
                println!("install with: omp-pulse service install");
            }
            ServiceState::Installed { running, detail } => {
                println!(
                    "installed (manager: {}): running = {running}; {detail}",
                    omp_pulse::service::manager_name()
                );
            }
        },
    }
    Ok(())
}

async fn cmd_serve(args: ServeArgs) -> Result<(), String> {
    init_tracing();
    std::panic::set_hook(Box::new(|info| {
        eprintln!("panic: {info}");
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
    omp_pulse::telemetry::init(&cfg.state_dir);
    // Developer override: serve the web app from a live directory instead of
    // the embedded copy (http.rs reads through `assets::read`, which consults
    // this), so UI iteration needs no rebuild.
    assets::set_override_dir(cfg.public_dir.clone());
    // An installed pulse-plugin skill describes the manifest this daemon
    // validates, so an upgrade refreshes it; one never installed stays absent.
    // Test daemons (e2e/with-test-daemon.sh, the bench) keep the developer's
    // real HOME and set OMP_PULSE_SKIP_SKILL_REFRESH: without it every run from
    // a branch rewrote the developer's installed skill with that branch's copy.
    let skip_skill_refresh =
        std::env::var_os("OMP_PULSE_SKIP_SKILL_REFRESH").is_some_and(|value| !value.is_empty());
    if !skip_skill_refresh {
        let home = cfg.home.clone();
        tokio::task::spawn_blocking(move || {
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
    // ~380 MB child for the full 15 min idle TTL. Streaming and the agent_end
    // buzz never read this; the watcher's tail gate below reads visibility
    // too, through `has_audience`.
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
    // never slept. A hidden client whose tail is skipped is owed one resync,
    // sent when it reports visible (`tail_skipped`/`set_visible`). Turn-end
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
        Arc::new(move |session: &str| hub.tail_skipped(session))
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
    let push = match Push::load(cfg.clone(), Arc::clone(&devices)) {
        Ok(push) => push,
        Err(e) => {
            error!(error = %e, "push init failed; aborting startup");
            return Err(e);
        }
    };

    // Dictation. Construction never fails and never loads a model: the sidecar
    // starts on the first recording and the reaper gives its ~1 GiB back when
    // dictation goes quiet.
    let asr = omp_pulse::server::asr::Asr::new(cfg.clone(), Some(Arc::clone(&children)));
    asr.start_reaper();
    // Security and command persistence are startup-critical. Corrupt or
    // unwritable state must stop the daemon rather than silently dropping
    // receipts or device revocations.
    let commands = Arc::new(
        omp_pulse::authority::command_ledger::CommandLedger::open(&cfg.state_dir)
            .map_err(|e| format!("command ledger startup failed: {e}"))?,
    );
    // Uncertain sends whose prompt is in the transcript were delivered: settle
    // them (startup catches restarts; a minute tick while any receipt is
    // uncertain, a child that went silent). Parked while nothing is uncertain.
    tokio::spawn(omp_pulse::authority::receipt_proof::run(Arc::clone(
        &commands,
    )));
    let session_states =
        Arc::new(omp_pulse::authority::session_state::SessionStateRegistry::default());
    // Turns the previous daemon's children were running when it died: each is
    // shown as interrupted until a new turn starts or the user dismisses it,
    // and announced once. Before the router starts, so no new turn can race it.
    for session in omp_pulse::authority::interrupted::init(&cfg.state_dir) {
        info!(session = %session, "turn cut off by the last shutdown");
        notify_interrupted(
            &push,
            &session,
            omp_pulse::authority::interrupted::Cause::Restart,
        );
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
        // Resolved here, at startup, because detection shells out to
        // `tailscale serve status --json` and `/api/status` is polled. A daemon
        // that gains a front door later is one restart from advertising it —
        // the same lifetime as the bind address it is published beside.
        https_origin: tailscale::front_door(&cfg.host, cfg.port),
        saved_images: omp_pulse::server::saved_images::SavedImages::new(
            &cfg.state_dir,
            cfg.saved_images.clone(),
        ),
    });
    omp_pulse::sessions::index::start_session_discovery(&state);
    let app = omp_pulse::server::http::router(Arc::clone(&state));
    omp_pulse::server::http::spawn_export_sweeper(&cfg.state_dir);
    omp_pulse::server::http::spawn_admin_warmup(Arc::clone(&state));
    omp_pulse::server::http::spawn_telemetry_sampler(Arc::clone(&state));

    tokio::spawn(supervise_router(
        Arc::clone(&children),
        watch_tx,
        Arc::clone(&hub),
        Arc::clone(&delta),
        Arc::clone(&push),
        Arc::clone(&state),
    ));
    // Live activity: what every agent is doing now, pushed to the listing
    // socket and the native notification stream.
    omp_pulse::authority::activity::init(Arc::clone(&hub), Arc::clone(&session_states));
    // Desktop omp processes dial this loopback listener and stream their own
    // agent events over it; routed through the child pipeline above. Without
    // it desktop conversations are still readable from their files.
    if let Err(error) = omp_pulse::omp::desktop::serve(Arc::clone(&state)).await {
        warn!(%error, "desktop link unavailable");
    }

    // Bind the resolved host. Desktop omp processes dial the separate loopback
    // link listener started above (`desktop::serve`), which always binds
    // 127.0.0.1 regardless of `--bind`.
    let listener = match tokio::net::TcpListener::bind((cfg.host.as_str(), cfg.port)).await {
        Ok(l) => l,
        Err(e) => {
            error!(host = %cfg.host, port = cfg.port, error = %e, "bind failed");
            return Err(format!("bind {}:{} failed: {e}", cfg.host, cfg.port));
        }
    };
    // Warm the default listing only once the socket is accepting: see
    // `index::warm_default` for why this must never delay the bind.
    {
        let state = Arc::clone(&state);
        tokio::spawn(async move {
            if let Err(error) = omp_pulse::sessions::index::warm_default(&state).await {
                warn!(error = ?error, "default session listing warm failed");
            }
        });
    }
    let addr = listener
        .local_addr()
        .map_err(|e| format!("local_addr: {e}"))?;
    state.children.set_director_loopback(addr);
    // Loopback verdict from the ACTUAL bound address, never the configured
    // string, so the log cannot diverge from what the listener accepted.
    let loopback = addr.ip().is_loopback();
    info!(
        version = env!("CARGO_PKG_VERSION"),
        app_build = assets::build_id(),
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
    // Two daemons sharing one state dir is a misconfiguration, not a feature:
    // they would fight over the token file, the push store and the desktop
    // link endpoint, and whichever wrote last would own the descriptor that
    // `doctor` and `pair` trust. Say so plainly rather than letting the symptoms
    // later as "my phone paired with the wrong instance".
    if let Some(other) = paths::read_runtime(&cfg.paths)
        && other.pid != std::process::id()
    {
        warn!(
            other_pid = other.pid,
            other_bind = %format!("{}:{}", other.bind, other.port),
            state_dir = %cfg.paths.state_dir.display(),
            "another omp-pulse is already running against this state directory; \
             they will contend for the token, push store and desktop link endpoint. Use a \
             separate OMP_PULSE_STATE_DIR per instance."
        );
    }
    // Publish where we actually are, so `omp-pulse doctor` and `omp-pulse pair`
    // work for a daemon started by a service unit with flags they cannot see.
    paths::write_runtime(
        &cfg.paths,
        &paths::RuntimeInfo {
            bind: addr.ip().to_string(),
            port: addr.port(),
            pid: std::process::id(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            build: assets::build_id().to_string(),
        },
    );

    // Live frames are 100-200 B. With Nagle on, a frame written while the last
    // one is unacknowledged waits for that ACK (up to ~40 ms with delayed ACKs
    // on the phone's side), which shows up as stutter in a streaming reply.
    let nodelay = |tcp: &mut tokio::net::TcpStream| {
        if let Err(e) = tcp.set_nodelay(true) {
            tracing::debug!(error = %e, "could not set TCP_NODELAY on a connection");
        }
    };
    let serve = axum::serve(axum::serve::ListenerExt::tap_io(listener, nodelay), app);
    tokio::select! {
        res = serve => {
            if let Err(e) = res {
                error!(error = %e, "server error");
            }
        }
        _ = shutdown_signal() => {
            info!("shutdown signal received; killing children");
            children.shutdown().await;
            asr.shutdown().await;
        }
    }
    omp_pulse::omp::desktop::clear_endpoint(&cfg.state_dir);
    paths::clear_runtime(&cfg.paths);
    info!("omp-pulse stopped");
    omp_pulse::telemetry::flush();
    Ok(())
}

/// Best-effort `needs_input` push for a child `extension_ui_request` event:
/// only blocking dialogs (`ui_dialog::BLOCKING_METHODS`, `ask` included)
/// warrant a push; setWidget/notify/setStatus/setTitle/... are
/// fire-and-forget UI pushes, not questions. The body is the question itself
/// (`ui_dialog::question_text`), never the method name: every such request
/// carries `method`, so trying it first made every push read "confirm". The
// The debounce and 120-char cap live in `push::maybe_push_needs_input`.
// The dialog's id travels as the payload's optional `reqId` so a
// notification tap can land on the exact question.
fn maybe_push_needs_input(push: &Arc<Push>, session: &str, event: &serde_json::Value) {
    use omp_pulse::omp::ui_dialog;
    if !ui_dialog::is_blocking(event.get("method").and_then(|m| m.as_str())) {
        return;
    }
    let body = ui_dialog::question_text(event).unwrap_or_else(|| "agent needs your input".into());
    let quick_actions = ui_dialog::quick_actions(event);
    push::maybe_push_needs_input_with_actions(
        push,
        session,
        &body,
        extension_req_id(event),
        quick_actions,
    );
}

/// The one notification for a turn that was cut off. It goes out as
/// `agent_end`, the kind the phone already treats as "this turn is over":
/// it clears the live working notification and offers Reply, and the user
/// asked to be notified on turn ends only. Nothing is resent; the chat offers
/// Continue.
fn notify_interrupted(
    push: &Arc<Push>,
    session: &str,
    cause: omp_pulse::authority::interrupted::Cause,
) {
    let push = Arc::clone(push);
    let title = push::session_title(session);
    // A partial reply the dead turn noted must not become a later turn's body.
    push::take_assistant_text(session);
    let body = omp_pulse::authority::interrupted::notice(cause).to_string();
    let session = session.to_string();
    tokio::spawn(async move {
        push.notify(&session, &title, &body, push::KIND_AGENT_END)
            .await;
    });
}

/// The child's `extension_ui_request` id is a 16-hex-char snowflake STRING on
/// the wire (rpc-types.ts `Snowflake`), but the push contract carries a
/// numeric `reqId` — parse it here so a tap can land on the exact dialog.
/// `None` when the id is not numeric (the payload field is optional).
fn extension_req_id(event: &serde_json::Value) -> Option<u64> {
    let id = event.get("id")?.as_str()?;
    if id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
        u64::from_str_radix(id, 16).ok()
    } else {
        id.parse().ok()
    }
}

/// Tail kept from each text block of a `tool_execution_update`'s partial
/// result. The phone renders only the last 4 KiB of live output; the final
/// result arrives whole with `tool_execution_end` and in the session file.
const TOOL_UPDATE_TAIL_BYTES: usize = 16 * 1024;

/// Updates carry the tool's ENTIRE accumulated output and arrive at ~20 Hz, so
/// a long bash run re-sent megabytes per second to every phone socket (and
/// rebuilt the frame each time). Keep only the tail the client can show.
fn clip_tool_update(event: &mut serde_json::Value) {
    if event.get("type").and_then(|t| t.as_str()) != Some("tool_execution_update") {
        return;
    }
    let Some(blocks) = event
        .pointer_mut("/partialResult/content")
        .and_then(|c| c.as_array_mut())
    else {
        return;
    };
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
/// without ever cloning `providerPayload`, unread `details.*` fields, or
/// high-entropy `thinkingSignature` blobs.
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
            && omp_pulse::sessions::jsonl::slim::UNREAD_DETAILS_KEYS
                .iter()
                .any(|key| details.contains_key(*key))
        {
            let mut slim_details = serde_json::Map::with_capacity(details.len());
            for (dk, dv) in details {
                if !omp_pulse::sessions::jsonl::slim::UNREAD_DETAILS_KEYS.contains(&dk.as_str()) {
                    slim_details.insert(dk.clone(), dv.clone());
                }
            }
            out.insert(k.clone(), serde_json::Value::Object(slim_details));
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
                if state
                    .session_states
                    .release_source(&session, &source.identity)
                {
                    hub.forget_stream(&session);
                    omp_pulse::authority::activity::publish_idle(&session);
                }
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
            // task when nobody is attached to this session; authority, activity,
            // turn journal, listing refresh and push notifications still run below.
            if hub.client_count(&session) > 0 {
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
            } else if matches!(
                event.get("type").and_then(|t| t.as_str()),
                Some("agent_end" | "message_end" | "session_settled")
            ) {
                delta.reset_session(&session);
            }
            omp_pulse::authority::activity::observe(&session, &event);
            // The turn journal follows the authority's turn: a turn the
            // daemon's own child starts is in flight until the record goes
            // idle, so a kill in between leaves it to be found at startup.
            if let Some(journal) = omp_pulse::authority::interrupted::journal() {
                if event.get("type").and_then(serde_json::Value::as_str) == Some("agent_start") {
                    journal.started(
                        &session,
                        omp_pulse::authority::activity::now_ms(),
                        source.identity.kind
                            == omp_pulse::authority::session_state::SourceKind::Child,
                    );
                } else if authority.as_ref().map(|a| a.turn)
                    == Some(omp_pulse::authority::session_state::Turn::Idle)
                {
                    journal.settled(&session);
                }
            }
            // Neither owner activity nor a roster count change requires new
            // transcript bytes. Also invalidate the HTTP cache with no phone
            // watching, so the next listing has the current count.
            if roster_changed
                || event.get("type").and_then(|t| t.as_str()).is_some_and(|t| {
                    matches!(
                        t,
                        "agent_start"
                            | "agent_end"
                            | "message_start"
                            | "message_end"
                            | "prompt_result"
                            | "session_settled"
                    )
                })
            {
                omp_pulse::sessions::index::trigger_refresh(state);
            }
            match event.get("type").and_then(|t| t.as_str()) {
                Some("agent_end") => {
                    let is_terminal = event
                        .get("isTerminal")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true)
                        && event.get("bridgeLost").and_then(serde_json::Value::as_bool)
                            != Some(true);
                    // conversation as done. Intermediate tool-loop iterations
                    // have isTerminal:false — the "numerous requests" case
                    // the user asked not to be notified for.
                    tracing::info!(session=%session, clients=hub.client_count(&session), is_terminal, "agent_end seen");
                    // INVARIANT: a terminal turn always notifies, even while the
                    // app is foregrounded. Previous versions suppressed this
                    // when a client was attached to the session (`has_headroom`,
                    // then `client_count > 0`, then a `watching` flag) — which
                    // made the buzz unreliable exactly when it was wanted: a
                    // quick background after sending raced the flag flip, and
                    // the user asked for "notify whether or not im in the
                    // app". Nothing may be reintroduced here without that
                    // decision changing.
                    if is_terminal {
                        // The turn's dialogs are gone; the next turn's first
                        // question must buzz.
                        push::rearm_needs_input(&session);
                        if push::turn_was_aborted(
                            &session,
                            Some(&source.identity),
                            event.get("commandId").and_then(serde_json::Value::as_str),
                            event.get("stopReason").and_then(serde_json::Value::as_str),
                        ) {
                            push::take_assistant_text(&session);
                        } else if push::take_turn_failed(&session) {
                            // The failed-turn marker was consumed; prompt_failed
                            // owns the buzz.
                        } else {
                            let push = Arc::clone(push);
                            let title = push::session_title(&session);
                            // Say what it actually replied. Falls back only
                            // when the turn produced no readable text at all.
                            let body = push::take_assistant_text(&session)
                                .unwrap_or_else(|| "agent finished".to_string());
                            tokio::spawn(async move {
                                // Skip buzzing the phone for a desktop-owned turn if the user is
                                // actively typing/mousing at the computer right now.
                                if omp_pulse::omp::desktop::live_pid(&session).is_some()
                                    && push::desktop_user_recently_active().await
                                {
                                    return;
                                }
                                push.notify(&session, &title, &body, push::KIND_AGENT_END)
                                    .await;
                            });
                        }
                    }
                }
                Some("agent_start") => {
                    // A new run supersedes any un-consumed failure marker (a
                    // run that died between message_end and agent_end): this
                    // run's completion must buzz normally.
                    push::clear_turn_failed(&session);
                    push::clear_turn_aborted(&session);
                }
                Some("message_end") => {
                    // stopReason "error" is the wire signal for a failed or
                    // refused turn (the PWA renders it as the red stop chip).
                    // Record it as the turn's failure marker; the alert itself
                    // was disabled per user preference, so `prompt_failed`
                    // pushes nothing and only the marker survives, consumed by
                    // the `agent_end` that follows.
                    let message = event.get("message");
                    let stop = message
                        .and_then(|m| m.get("stopReason"))
                        .and_then(|s| s.as_str());
                    let failed = stop == Some("error");
                    if failed {
                        push::note_turn_failed(&session);
                        // Notify-only-on-agent-end: the prompt_failed alert is
                        // disabled per user preference, so a failed turn keeps
                        // only the marker the `agent_end` consumes.
                        push::take_assistant_text(&session);
                    } else if stop == Some("aborted") {
                        push::clear_turn_failed(&session);
                        push::note_turn_aborted(
                            &session,
                            Some(&source.identity),
                            event.get("commandId").and_then(serde_json::Value::as_str),
                        );
                        push::take_assistant_text(&session);
                    } else if stop.is_some() {
                        // An assistant message that ended cleanly (or was
                        // aborted) supersedes a failure marker; a USER
                        // message_end carries no stopReason and must not
                        // disturb the marker of the turn still settling.
                        push::clear_turn_failed(&session);
                        if let Some(text) = message.and_then(push::summarise_assistant) {
                            push::note_assistant_text(&session, text);
                        }
                    }
                }
                Some("extension_ui_request") => {
                    // A cancel resolves a dialog: omp's own (abort, timeout)
                    // or the daemon's when a client answered it.
                    if event.get("method").and_then(serde_json::Value::as_str) == Some("cancel") {
                        push::rearm_needs_input(&session);
                    } else {
                        maybe_push_needs_input(push, &session, &event);
                    }
                }
                _ => {}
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
                publish_roster_projection(state, &session);
            }
            if !accepted {
                return;
            }
            if !session.is_empty() {
                // A dead turn is over whatever the event stream last said.
                omp_pulse::authority::activity::end(&session);
                // Notify-only-on-agent-end: child_died pushes are disabled per
                // user preference. A turn the death cut off is the exception:
                // it is a turn ending, so it says so once, as one.
                if omp_pulse::authority::interrupted::journal().is_some_and(|journal| {
                    journal.agent_exited(&session, omp_pulse::authority::activity::now_ms())
                }) {
                    notify_interrupted(
                        push,
                        &session,
                        omp_pulse::authority::interrupted::Cause::Exited,
                    );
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
            tracing::debug!(%session, %why, "child stopped as planned");
            if state
                .session_states
                .release_source(&session, &source.identity)
            {
                hub.forget_stream(&session);
                omp_pulse::authority::activity::publish_idle(&session);
                omp_pulse::sessions::index::trigger_refresh(state);
            }
        }
    }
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
            // `Value::Array` moves the batch into the frame; `json!(entries)`
            // deep-cloned every entry (tool outputs included) just to print it.
            omp_pulse::telemetry::record("tail", || {
                serde_json::json!({
                    "chat": omp_pulse::telemetry::chat_id(&session),
                    "from": from,
                    "to": to,
                    "entries": entries.len(),
                    "viewers": hub.client_count(&session),
                })
            });
            let frame = Arc::<str>::from(format!(
                r#"{{"type":"entries","from":{from},"to":{to},"entries":{}}}"#,
                serde_json::Value::Array(entries)
            ));
            let out = delta.encode_plain(hub, &session, frame, Collapse::None);
            hub.broadcast_frame(&session, out);
            // File grew — the sessions list's snippet/mtime is stale.
            omp_pulse::sessions::index::trigger_refresh(state);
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
async fn supervise_router(
    children: Arc<ChildManager>,
    watch_tx: broadcast::Sender<WatchEvent>,
    hub: Arc<WsHub>,
    delta: Arc<DeltaEncoder>,
    push: Arc<Push>,
    state: Arc<omp_pulse::server::http::AppState>,
) {
    loop {
        let child_rx = children.subscribe();
        let watch_rx = watch_tx.subscribe();
        let task = tokio::spawn(router_task(
            child_rx,
            watch_rx,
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
        let trace = json!({"history": [{"kind": "RunStart", "t_ns": 0}]});
        let content = json!([{"type": "text", "text": "7692c3ad  -\n"}]);
        let end = trim_for_wire(&json!({"type": "tool_execution_end", "toolName": "bash",
            "result": {"content": content, "details": {"timeoutSeconds": 300, "trace": trace}}}))
        .unwrap();
        assert!(end["result"]["details"].get("trace").is_none());
        assert_eq!(end["result"]["content"][0]["text"], "7692c3ad  -\n");
        assert_eq!(end["result"]["details"]["timeoutSeconds"], 300);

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
        // Progress frames are the hot path and never carried a trace.
        assert!(trim_for_wire(&json!({"type": "tool_execution_update"})).is_none());
    }
}
