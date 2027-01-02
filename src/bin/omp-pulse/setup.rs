//! `omp-pulse setup`, `pair` and `service`: the commands that get Pulse
//! running on this computer and a phone connected to it. What they decide is
//! in the library (`setup`, `service`, `tailscale`); this asks, does it and
//! says what happened.

use std::io::{IsTerminal, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tracing::{info, warn};

use omp_pulse::cli::{self, ServiceCommand};
use omp_pulse::paths::{self, RuntimeInfo};
use omp_pulse::server::device_auth::{DeviceRegistry, DeviceRole};
use omp_pulse::server::preview;
use omp_pulse::server::push::Push;
use omp_pulse::service::{self, Definition, Installed, Registered};
use omp_pulse::setup::{self, Background, Port};
use omp_pulse::tailscale::{self, Https};
use omp_pulse::types::{self, CliOverrides, Config, SharedConfig};

use super::{current_token, init_tracing, write_token_file};

/// Role of the code `setup` prints. The person running setup pairs their own
/// phone, and a `control` default left people unable to add a model provider
/// or remove a lost device (both admin-only) without ever having heard of roles.
const PAIRING_ROLE: DeviceRole = DeviceRole::Admin;

/// How long a new service gets to answer: a cold start on a slow disk takes
/// a few seconds, and Task Scheduler takes its time to launch a task.
const SERVICE_START_LIMIT: Duration = Duration::from_secs(20);

pub fn setup(args: cli::SetupArgs) -> Result<(), String> {
    init_tracing();
    // The bind/port a user passes to `setup` are exactly the ones their phone
    // will use, so they must flow into the config file AND into the enrollment
    // URL printed below.
    let overrides = CliOverrides {
        bind: args.bind.clone(),
        port: args.port,
        ..Default::default()
    };
    let cfg: SharedConfig = Arc::new(Config::from_layers(&overrides)?);
    let service = service::registered();
    if let Some(service) = registered(&service)
        && !args.no_service
    {
        service::keeps_its_state(service, &cfg.state_dir)?;
    }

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

    record_address(&cfg.paths.config_file, args.bind.as_deref(), args.port)?;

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

    let machine = ThisComputer {
        cfg: &cfg,
        planned: service::address(
            (args.bind.clone(), args.port),
            registered(&service),
            (cfg.host.clone(), cfg.port),
        ),
        service,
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
    let (host, port) = machine.listens_on();
    print_background(
        outcome.background,
        &args,
        &host,
        port,
        machine.runs_as_user_service(),
    );
    println!("If omp is already open in a terminal, reopen it so Pulse can join that chat.\n");

    // The daemon is the registry's only writer while it runs. Before the first
    // start there is none, and the code goes straight into the registry.
    let code = match machine.daemon() {
        Some(daemon) => request_pairing_code(&daemon, &owner_token, PAIRING_ROLE, None)?,
        None => devices.issue_pairing_code(PAIRING_ROLE, None)?.code,
    };
    print_pairing(host, port, outcome.https, &code, PAIRING_ROLE);
    Ok(())
}

/// Write the config file, or record a new address in the one that is there.
fn record_address(file: &Path, bind: Option<&str>, port: Option<u16>) -> Result<(), String> {
    let existing = match std::fs::read_to_string(file) {
        Ok(text) => Some(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("cannot read {}: {e}", file.display())),
    };
    let text = existing.as_deref().unwrap_or(types::default_config_toml());
    let text = types::with_address(text, bind, port).map_err(|e| {
        format!(
            "cannot record the address in {}: {e}. Set `host` and `port` there yourself, then run \
             this again.",
            file.display()
        )
    })?;
    if existing.as_ref() == Some(&text) {
        return Ok(());
    }
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    std::fs::write(file, text).map_err(|e| format!("cannot write {}: {e}", file.display()))?;
    info!(path = %file.display(), "wrote the config file");
    Ok(())
}

fn print_background(
    background: Background,
    args: &cli::SetupArgs,
    host: &str,
    port: u16,
    as_user_service: bool,
) {
    let asked: String = [
        args.bind.as_ref().map(|bind| format!(" --bind {bind}")),
        args.port.map(|port| format!(" --port {port}")),
    ]
    .into_iter()
    .flatten()
    .collect();
    match background {
        Background::AlreadyRunning | Background::Started if as_user_service => {
            print_runs_in_background();
        }
        Background::AlreadyRunning | Background::Started => println!("Pulse is running."),
        Background::Foreground => println!(
            "Pulse is running, but not as a background service: it ends with the terminal or \
             program that started it. To have it start by itself, stop it there and run \
             `omp-pulse setup` again."
        ),
        Background::NotStarted => println!(
            "Pulse isn't running yet. Start it in the background with `omp-pulse service \
             install{asked}`, or in this terminal with `omp-pulse serve`."
        ),
        Background::Unsupported => println!(
            "This system has no service manager Pulse can use, so start it yourself with \
             `omp-pulse serve`."
        ),
    }
    // A daemon that was already up keeps its address: moving it would end every
    // turn it hosts, so that is for the user to decide.
    let moved = args.bind.as_ref().is_some_and(|bind| *bind != host)
        || args.port.is_some_and(|wanted| wanted != port);
    if moved && as_user_service {
        println!(
            "It keeps its address, {}. To move it, run these when no agent is working:\n  \
             omp-pulse service install{asked}\n  omp-pulse service restart",
            cli::authority(host, port)
        );
    } else if moved {
        println!(
            "It keeps its address, {}, until it is started again.",
            cli::authority(host, port)
        );
    }
}

fn print_runs_in_background() {
    println!("Pulse is running in the background and starts each time you log in.");
    if service::stops_at_logout() {
        println!(
            "It stops when you log out of this computer, an ssh session included. To keep it \
             running, run:\n  loginctl enable-linger"
        );
    }
}

fn print_pairing(host: String, port: u16, https: Https, code: &str, role: DeviceRole) {
    let lan = cli::lan_host(&host);
    cli::print_pairing(&cli::plan_pairing(host, port, https, lan, code));
    cli::print_pairing_role(role);
}

/// The real machine behind [`setup::finish`].
struct ThisComputer<'a> {
    cfg: &'a Config,
    /// Where a new daemon will listen.
    planned: (String, u16),
    /// The service as it was when setup began, or why the manager didn't say.
    service: Result<Option<Registered>, String>,
    owner_token: &'a str,
}

fn registered(service: &Result<Option<Registered>, String>) -> Option<&Registered> {
    service.as_ref().ok()?.as_ref()
}

impl ThisComputer<'_> {
    /// This user's daemon, while it runs.
    fn daemon(&self) -> Option<RuntimeInfo> {
        paths::read_runtime(&self.cfg.paths)
    }

    /// Pairing goes through the daemon that runs, at the address it has.
    fn listens_on(&self) -> (String, u16) {
        self.daemon()
            .map_or_else(|| self.planned.clone(), |daemon| (daemon.bind, daemon.port))
    }

    fn runs_as_user_service(&self) -> bool {
        service::registered()
            .unwrap_or_default()
            .is_some_and(|service| service.running)
    }
}

/// Wait for a daemon that was just started. It publishes its address once it
/// has the port. Trying the port from here could take it at that very moment.
fn comes_up(cfg: &Config, ready: impl Fn(&RuntimeInfo) -> bool) -> bool {
    let deadline = Instant::now() + SERVICE_START_LIMIT;
    while Instant::now() < deadline {
        if paths::read_runtime(&cfg.paths).is_some_and(|daemon| ready(&daemon)) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    false
}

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

    fn address(&self) -> (String, u16) {
        self.listens_on()
    }

    fn port(&self) -> Port {
        match self.daemon() {
            Some(daemon) if cli::daemon_status(&daemon, self.owner_token).is_some() => Port::Pulse,
            Some(daemon) => Port::Silent { pid: daemon.pid },
            None => setup::probe(&self.planned.0, self.planned.1),
        }
    }

    fn answers_soon(&self) -> bool {
        comes_up(self.cfg, |daemon| {
            cli::daemon_status(daemon, self.owner_token).is_some()
        })
    }

    fn service_supported(&self) -> bool {
        service::supported()
    }

    fn service_running(&self) -> bool {
        match &self.service {
            Ok(Some(service)) if service.running => true,
            // It can't be asked, so nothing is known against it.
            Err(_) => true,
            _ => service::runs_system_wide(),
        }
    }

    fn install_service(&self) -> Result<(), String> {
        let (host, port) = &self.planned;
        install_service(self.cfg, (host, *port), registered(&self.service)).map(drop)
    }

    fn log(&self) -> String {
        service::log_place(&self.cfg.paths.log_dir)
    }

    fn https(&self) -> Https {
        let (host, port) = self.listens_on();
        tailscale::https_state(&tailscale::installed, &host, port)
    }

    fn serve_https(&self) -> Https {
        let (host, port) = self.listens_on();
        tailscale::serve(&tailscale::installed, &host, port)
    }
}

/// Register the service at this address with what this terminal knows, and say
/// which of its variables were not taken.
fn install_service(
    cfg: &Config,
    address: (&str, u16),
    current: Option<&Registered>,
) -> Result<Installed, String> {
    let config_dir = cfg.paths.config_file.parent().unwrap_or(&cfg.home);
    let (definition, notes) = Definition::plan(
        current,
        address,
        &cfg.state_dir,
        config_dir,
        paths::omp_environment(&cfg.home),
    );
    let installed = service::install(&definition, current)?;
    for note in notes {
        println!("{note}");
    }
    Ok(installed)
}

fn request_pairing_code(
    daemon: &RuntimeInfo,
    owner_token: &str,
    role: DeviceRole,
    name: Option<&str>,
) -> Result<String, String> {
    // The daemon is the registry's sole writer while running. Writing a code
    // from this CLI process would miss its in-memory snapshot and can overwrite
    // device revocations with an older copy of the registry.
    let authority = cli::local_authority(&daemon.bind, daemon.port);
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

pub fn pair(args: cli::PairArgs) -> Result<(), String> {
    let cfg = Config::from_layers(&CliOverrides::default())?;
    let owner_token = current_token(&cfg).ok_or_else(|| {
        "no owner credential found: run `omp-pulse setup` first (or set OMP_PULSE_TOKEN)"
            .to_string()
    })?;
    let role = args.role.parse::<DeviceRole>()?;
    // The RUNNING daemon's address, never the configured one: the daemon can
    // have been started with its own --bind, and the owner credential must not
    // go to whatever else listens there.
    let daemon = paths::read_runtime(&cfg.paths).ok_or(
        "Pulse isn't running, so there is nothing to pair with. Start it with `omp-pulse setup`, \
         or in another terminal with `omp-pulse serve`.",
    )?;
    let code = request_pairing_code(&daemon, &owner_token, role, args.name.as_deref())?;
    // The owner token stays in authenticated requests to the local daemon;
    // the printed URL carries only the one-use enrollment code.
    let https = tailscale::https_state(&tailscale::installed, &daemon.bind, daemon.port);
    print_pairing(daemon.bind, daemon.port, https, &code, role);
    Ok(())
}

pub fn service(args: cli::ServiceArgs) -> Result<(), String> {
    let cfg = Config::from_layers(&CliOverrides::default())?;
    let current = service::registered()?;
    let daemon = paths::read_runtime(&cfg.paths);
    let configured = (cfg.host.clone(), cfg.port);
    match args.command {
        ServiceCommand::Install { bind, port } => {
            service_install(&cfg, (bind, port), current.as_ref(), daemon.as_ref())
        }
        ServiceCommand::Restart { force } => {
            let current = current
                .ok_or("The background service isn't installed. `omp-pulse setup` installs it.")?;
            if !force && let Some(daemon) = &daemon {
                let token = current_token(&cfg).unwrap_or_default();
                if let Err(busy) = nothing_is_running(cli::daemon_status(daemon, &token).as_ref()) {
                    return change_under_way(daemon, &token, busy);
                }
            }
            let (host, port) = service::address((None, None), Some(&current), configured);
            // Ending a daemon for one that can't start would help nobody.
            let held = daemon.map_or(port, |daemon| daemon.port);
            can_listen(&host, port, current.running.then_some(held))?;
            service::restart()?;
            is_listening(&cfg)?;
            println!(
                "Pulse is running again, on {}.",
                cli::authority(&host, port)
            );
            Ok(())
        }
        ServiceCommand::Uninstall => {
            service::uninstall()?;
            println!(
                "Pulse no longer runs in the background or starts when you log in. Your pairings \
                 and settings are still in {}.",
                cfg.state_dir.display()
            );
            let Some(current) = current else {
                return Ok(());
            };
            let (host, port) = match daemon {
                Some(daemon) => (daemon.bind, daemon.port),
                None => service::address((None, None), Some(&current), configured),
            };
            // Live previews may have got an address of their own.
            let previews = preview::last_port(&cfg.state_dir);
            for port in [Some(port), previews].into_iter().flatten() {
                if let Some(origin) = tailscale::front_door(&host, port) {
                    println!(
                        "{origin} still leads to port {port} on this computer, whatever listens \
                         there next. To take it down, run:\n  {}",
                        tailscale::take_down(&origin)
                    );
                }
            }
            Ok(())
        }
        ServiceCommand::Status => {
            let manager = service::manager_name();
            match current {
                None => println!(
                    "not installed (manager: {manager})\ninstall with: omp-pulse service install"
                ),
                Some(service) => println!(
                    "installed (manager: {manager}): running = {}; {}",
                    service.running, service.detail
                ),
            }
            Ok(())
        }
        ServiceCommand::Run(args) => run_in_background(&args),
    }
}

fn service_install(
    cfg: &Config,
    asked: (Option<String>, Option<u16>),
    current: Option<&Registered>,
    daemon: Option<&RuntimeInfo>,
) -> Result<(), String> {
    let running = current.is_some_and(|service| service.running);
    if let Some(service) = current {
        service::keeps_its_state(service, &cfg.state_dir)?;
    }
    if let Some(daemon) = daemon
        && !running
    {
        return Err(format!(
            "Pulse is already running (process {}), but this service didn't start it. Stop it \
             where it was started, then run this again.",
            daemon.pid
        ));
    }
    let configured = (cfg.host.clone(), cfg.port);
    let otherwise = daemon.map_or(configured, |daemon| (daemon.bind.clone(), daemon.port));
    let has = current.and_then(|service| service.definition.serve.port);
    let held = daemon.map(|daemon| daemon.port).or(has).filter(|_| running);
    let (host, port) = service::address(asked, current, otherwise);
    can_listen(&host, port, held)?;
    let installed = install_service(cfg, (&host, port), current)?;
    if installed.started {
        is_listening(cfg)?;
        print_runs_in_background();
    } else {
        println!(
            "The background service is updated. Pulse goes on as it was until you run:\n  \
             omp-pulse service restart"
        );
    }
    println!(
        "\n  Address: {}\n  State:   {}\n  Service: {}\n  Log:     {}",
        cli::authority(&host, port),
        cfg.state_dir.display(),
        installed.place,
        service::log_place(&cfg.paths.log_dir)
    );
    Ok(())
}

/// Refuse an address the daemon could not use. `held` is the port that the
/// running daemon has, which it gives back when it restarts.
fn can_listen(host: &str, port: u16, held: Option<u16>) -> Result<(), String> {
    // Port 0 is any free one: that leaves only the host to be wrong.
    let tried = if held == Some(port) { 0 } else { port };
    setup::probe(host, tried)
        .obstacle(host, port, "omp-pulse service install")
        .map_or(Ok(()), Err)
}

fn is_listening(cfg: &Config) -> Result<(), String> {
    if comes_up(cfg, |_| true) {
        return Ok(());
    }
    Err(format!(
        "The background service was started, but Pulse isn't listening. Its log says why:\n  {}",
        service::log_place(&cfg.paths.log_dir)
    ))
}

/// Agents are at work, so only the program changes. `busy` is why not to restart.
#[cfg(unix)]
fn change_under_way(daemon: &RuntimeInfo, token: &str, busy: String) -> Result<(), String> {
    let when = match cli::change_in_place(daemon, token) {
        Ok(cli::Change::Done) => "Pulse now runs the installed version".to_string(),
        Ok(cli::Change::Soon(reason)) => {
            format!("Pulse changes to the installed version as soon as this is over: {reason}")
        }
        Ok(cli::Change::Unable) => return Err(busy),
        Err(why) => return Err(format!("Pulse goes on as it was: {why}")),
    };
    println!(
        "{when}. The agents go on working. A change to the service's settings applies at a \
         restart while none of them is."
    );
    Ok(())
}

/// A program cannot be replaced under its agents here.
#[cfg(not(unix))]
fn change_under_way(_: &RuntimeInfo, _: &str, busy: String) -> Result<(), String> {
    Err(busy)
}

/// Whether a restart would end anything, from the daemon's own status.
fn nothing_is_running(status: Option<&serde_json::Value>) -> Result<(), String> {
    let busy = status.and_then(|status| Some(status.get("busyChildren")?.as_array()?.len()));
    let why = match busy {
        Some(0) => return Ok(()),
        Some(1) => "An agent is working in one chat, and a restart would end its turn.".to_string(),
        Some(chats) => {
            format!("Agents are working in {chats} chats, and a restart would end their turns.")
        }
        None => "Pulse didn't say whether an agent is working.".to_string(),
    };
    Err(format!(
        "{why} Nothing was changed.\nTo restart anyway, add --force."
    ))
}

#[cfg(windows)]
pub fn run_in_background(args: &cli::BackgroundArgs) -> Result<(), String> {
    let paths = paths::Paths::resolve_in(args.serve.state_dir.as_deref())?;
    service::supervisor::run(args, &paths.log_dir)
}

#[cfg(not(windows))]
pub fn run_in_background(_: &cli::BackgroundArgs) -> Result<(), String> {
    Err("only the Windows logon task uses this; run `omp-pulse serve` here".to_string())
}

#[cfg(test)]
mod tests {
    use super::nothing_is_running;
    use serde_json::json;

    #[test]
    fn a_restart_waits_for_turns_and_for_a_clear_answer() {
        let restart = |status| nothing_is_running(Some(&status));
        assert!(restart(json!({"busyChildren": []})).is_ok());
        assert!(restart(json!({"busyChildren": ["/s/a.jsonl"]})).is_err());
        assert!(restart(json!({"ok": true})).is_err());
        assert!(nothing_is_running(None).is_err());
    }
}
