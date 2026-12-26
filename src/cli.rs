//! Command-line interface. Clap derive definitions plus the small pure
//! helpers (pairing URL, QR rendering, loopback check, token generation) and
//! the pairing planner that decides which URL to print (HTTPS front door vs
//! direct link). The subcommand BODIES live in the binary (`src/bin/omp-pulse/main.rs`).

use std::path::PathBuf;
use std::time::Duration;

use clap::{Args, Parser, Subcommand};
use qrcode::QrCode;
use qrcode::render::unicode;

use crate::paths::RuntimeInfo;
use crate::server::device_auth::DeviceRole;
use crate::tailscale::Https;
use crate::types::CliOverrides;

/// Drive your Oh My Pi coding sessions from your phone.
#[derive(Parser, Debug)]
#[command(
    name = "omp-pulse",
    version,
    about = "Drive your Oh My Pi coding sessions from your phone",
    long_about = "Drive your Oh My Pi coding sessions from your phone: a single-binary \
                  daemon plus an installable PWA. It watches omp's session files, spawns \
                  omp RPC children and serves the PWA, so a phone can browse sessions, \
                  send prompts and watch agents work.\n\
                  \n\
                  The safe default binds to 127.0.0.1 only, so nothing is exposed. To pair \
                  a phone, run `omp-pulse setup`: it starts Pulse in the background, gives it \
                  a private HTTPS address through Tailscale and prints a QR code."
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Option<Command>,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// Run the daemon and serve the PWA (the default when no command is given)
    Serve(ServeArgs),
    /// First-run setup: generate keys, write the config file, and print a
    /// short-lived one-use enrollment QR code (never the owner token)
    Setup(SetupArgs),
    /// Install the omp extension used for real desktop model and reasoning controls
    DesktopControl(DesktopControlArgs),
    /// Manage plugins: folders with a manifest and a script that add views to the app
    Plugin(PluginArgs),
    /// Issue and print a short-lived one-use enrollment QR code
    Pair(PairArgs),
    /// Show which computers' chats Director looks after, add one or remove one
    Director(DirectorArgs),
    /// Run the self-test chain and report problems
    Doctor,
    /// Install, remove or check the background service
    Service(ServiceArgs),
    /// Send a test notification to every device that has subscribed
    PushTest(PushTestArgs),
    /// Print version, paths and the detected omp binary
    Version,
    /// Install or check the local speech-to-text model used by the dictation button
    Asr(AsrArgs),
    /// Rotate the desktop-only owner credential after stopping the daemon.
    #[command(name = "migrate-owner-token")]
    MigrateOwnerToken,
    /// (internal) Whether this build could go on with the agents of the running
    /// daemon, which are described on stdin
    #[cfg(unix)]
    #[command(hide = true)]
    CanTakeOver,
    /// (internal) Atomically publish staged conversation files without replacement
    #[command(hide = true)]
    NativePublish,
}

#[derive(Debug, clap::Args)]
pub struct PairArgs {
    /// Credential role for the new device: admin (default: can do everything),
    /// control (can't add model providers or manage devices), or read (can only watch).
    #[arg(long, default_value = "admin", value_name = "ROLE")]
    pub role: String,
    /// Optional human-readable device name.
    #[arg(long, value_name = "NAME")]
    pub name: Option<String>,
}

#[derive(Debug, clap::Args)]
pub struct DirectorArgs {
    #[command(subcommand)]
    pub command: Option<DirectorCommand>,
}

#[derive(Debug, Subcommand)]
pub enum DirectorCommand {
    /// Have this computer's Director look after the chats of another one too.
    /// `omp-pulse pair --role control` there prints the link
    Add {
        /// The pairing link of the other computer
        link: String,
    },
    /// Let go of a computer, which has its own Director again
    Remove {
        /// The computer, as the list names it
        computer: String,
    },
}

#[derive(Debug, Default, clap::Args)]
pub struct PushTestArgs {
    /// Only notify devices subscribed to this session file
    #[arg(long, value_name = "PATH")]
    pub session: Option<String>,
}

#[derive(Debug, Default, clap::Args)]
pub struct SetupArgs {
    /// Bind address to record in the config file; default 127.0.0.1 (loopback
    /// only). Set your LAN or Tailscale address here if a phone must reach it.
    #[arg(long, value_name = "HOST")]
    pub bind: Option<String>,
    /// Port to record in the config file (default 7681)
    #[arg(long, value_name = "PORT")]
    pub port: Option<u16>,
    /// Start the background service and create the HTTPS address without asking
    #[arg(long, short)]
    pub yes: bool,
    /// Leave the background service alone
    #[arg(long)]
    pub no_service: bool,
    /// Leave Tailscale alone
    #[arg(long)]
    pub no_tailscale: bool,
}

#[derive(Debug, clap::Args)]
pub struct DesktopControlArgs {
    #[command(subcommand)]
    pub command: DesktopControlCommand,
}

#[derive(Debug, Subcommand)]
pub enum DesktopControlCommand {
    /// Install or refresh the managed desktop-control extension
    Install,
}

#[derive(Debug, clap::Args)]
pub struct PluginArgs {
    #[command(subcommand)]
    pub command: PluginCommand,
}

#[derive(Debug, Subcommand)]
pub enum PluginCommand {
    /// Print the folder plugins are read from
    Dir,
    /// List installed plugins with their version and status
    List {
        /// Print the plugins as a JSON array
        #[arg(long)]
        json: bool,
    },
    /// Validate a plugin folder without installing it
    Check {
        /// The plugin folder (holds pulse-plugin.toml)
        dir: PathBuf,
    },
    /// Install a plugin folder by linking to it (it stays off until enabled)
    Link {
        /// The plugin folder (holds pulse-plugin.toml)
        dir: PathBuf,
    },
    /// Remove the link to a linked plugin
    Unlink {
        /// The plugin id
        id: String,
    },
    /// Print what a plugin may do, ask, then switch it on
    Enable {
        /// The plugin id
        id: String,
        /// Switch it on without asking (scripts; read the printed review first).
        /// Without a terminal to ask in, enabling needs this.
        #[arg(long)]
        yes: bool,
    },
    /// Switch a plugin off
    Disable {
        /// The plugin id
        id: String,
    },
    /// Show a plugin's options, or set some with KEY=VALUE pairs (true/false for switches)
    Options {
        /// The plugin id
        id: String,
        /// Option values to set, as KEY=VALUE; none lists the current values
        pairs: Vec<String>,
    },
    /// Install or refresh the pulse-plugin omp skill and /pulse-plugin command,
    /// which teach an agent to write a plugin
    Skill,
}

#[derive(Args, Debug, Clone, Default, PartialEq, Eq)]
pub struct ServeArgs {
    /// Bind address; default 127.0.0.1 (loopback only, nothing exposed).
    /// Set this to your machine's LAN or Tailscale IP to reach the PWA from
    /// a phone, and read docs/user/networking.md before exposing the daemon.
    #[arg(long, value_name = "HOST")]
    pub bind: Option<String>,
    /// Port to listen on (default 7681)
    #[arg(long)]
    pub port: Option<u16>,
    /// Auth token, overriding the token file (for scripts and tests)
    #[arg(long, value_name = "TOKEN")]
    pub token: Option<String>,
    /// Serve the web app from this directory instead of the embedded copy
    #[arg(long, value_name = "DIR")]
    pub public_dir: Option<PathBuf>,
    /// Path to the omp executable
    #[arg(long, value_name = "BIN")]
    pub omp_bin: Option<PathBuf>,
    /// Config file to read (default <config_dir>/omp-pulse/config.toml)
    #[arg(long, value_name = "FILE")]
    pub config: Option<PathBuf>,
    /// Folder for Pulse's own state: pairings, keys and logs
    #[arg(long, value_name = "DIR")]
    pub state_dir: Option<PathBuf>,
}

impl ServeArgs {
    /// Convert to the layered-resolution overrides consumed by
    /// [`Config::from_layers`].
    pub fn overrides(&self) -> CliOverrides {
        CliOverrides {
            bind: self.bind.clone(),
            port: self.port,
            token: self.token.clone(),
            public_dir: self.public_dir.clone(),
            omp_bin: self.omp_bin.clone(),
            config: self.config.clone(),
            state_dir: self.state_dir.clone(),
        }
    }

    /// The same flags as a command line for a service manager to start.
    pub fn argv(&self) -> Vec<String> {
        let path = |path: &Option<PathBuf>| {
            path.as_ref()
                .map(|path| path.to_string_lossy().into_owned())
        };
        let flags = [
            ("--bind", self.bind.clone()),
            ("--port", self.port.map(|port| port.to_string())),
            ("--token", self.token.clone()),
            ("--public-dir", path(&self.public_dir)),
            ("--omp-bin", path(&self.omp_bin)),
            ("--config", path(&self.config)),
            ("--state-dir", path(&self.state_dir)),
        ];
        let mut argv = vec!["serve".to_string()];
        for (flag, value) in flags {
            if let Some(value) = value {
                argv.extend([flag.to_string(), value]);
            }
        }
        argv
    }
}

#[derive(Args, Debug)]
pub struct ServiceArgs {
    #[command(subcommand)]
    pub command: ServiceCommand,
}

#[derive(Args, Debug)]
pub struct AsrArgs {
    #[command(subcommand)]
    pub command: AsrCommand,
}

#[derive(Subcommand, Debug)]
pub enum AsrCommand {
    /// Download the model and build the sidecar environment (about 650 MB)
    Install {
        /// Install the 25-language model instead of the English-only one. English
        /// only is the default because it is more accurate on English and cannot
        /// mis-detect the language of a three-second clip.
        #[arg(long)]
        multilingual: bool,
    },
    /// Report whether dictation is ready, and why not if it is not
    Status,
}

#[derive(Subcommand, Debug)]
pub enum ServiceCommand {
    /// Install or update the background service (systemd user unit, launchd or Task Scheduler)
    Install {
        /// Bind address for the service (default: the one it has, else the config's)
        #[arg(long, value_name = "HOST")]
        bind: Option<String>,
        /// Port for the service (default: the one it has, else the config's)
        #[arg(long)]
        port: Option<u16>,
    },
    /// Restart the background service so that changes apply; agents that are working go on
    Restart {
        /// Stop and start it even if that ends running turns
        #[arg(long)]
        force: bool,
    },
    /// Remove the background service
    Uninstall,
    /// Show whether the service is installed and running
    Status,
    /// (internal) What the Windows logon task starts: the daemon without a window
    #[command(hide = true)]
    Run(BackgroundArgs),
}

#[derive(Args, Debug)]
pub struct BackgroundArgs {
    #[command(flatten)]
    pub serve: ServeArgs,
    /// Variable to set for the daemon; a scheduled task has no place for them
    #[arg(long, value_name = "NAME=VALUE")]
    pub env: Vec<String>,
}

/// The pairing deep link opens the web app and carries a short-lived enrollment
/// code. The owner token is deliberately never embedded in a phone URL.
pub fn pairing_url(base: &str, code: &str) -> String {
    let base = base.trim_end_matches('/');
    let app = if base.ends_with("/app") {
        base.to_string()
    } else {
        format!("{base}/app")
    };
    format!("{app}/#pair={code}")
}

/// Render `data` as a scannable terminal QR code (UTF-8 half-block glyphs,
/// one module per character cell, with the quiet zone included).
pub fn render_qr(data: &str) -> Result<String, String> {
    let code = QrCode::new(data).map_err(|e| format!("cannot encode QR code: {e}"))?;
    Ok(code.render::<unicode::Dense1x2>().quiet_zone(true).build())
}

/// True when the bind host is loopback-only, i.e. reachable from this
/// machine but nowhere else.
pub fn is_loopback(host: &str) -> bool {
    matches!(
        host,
        "127.0.0.1" | "localhost" | "::1" | "[::1]" | "0:0:0:0:0:0:0:1"
    )
}

/// True when the bind host is every address of this machine and names none.
pub fn is_wildcard(host: &str) -> bool {
    matches!(host, "0.0.0.0" | "::" | "[::]")
}

/// Everything `pair` and `setup` need to print: the link and where it works.
pub struct Pairing {
    /// The link to open: the HTTPS address when one serves this daemon,
    /// otherwise a direct `http://host:port` link.
    pub url: String,
    /// The daemon's actual bind host and port.
    pub host: String,
    pub port: u16,
    pub https: Https,
    /// Where a phone reaches the daemon without the HTTPS address, if it can.
    pub phone_host: Option<String>,
}

/// Choose the link for `code`. `lan` is this computer's own address on its
/// network ([`lan_host`]). The URL never carries the owner token.
pub fn plan_pairing(
    host: String,
    port: u16,
    https: Https,
    lan: Option<String>,
    code: &str,
) -> Pairing {
    let phone_host = if is_loopback(&host) {
        None
    } else if is_wildcard(&host) {
        lan
    } else {
        Some(host.clone())
    };
    let url = match (https.origin(), &phone_host) {
        (Some(origin), _) => pairing_url(origin, code),
        (None, Some(host)) => pairing_url(&format!("http://{}", authority(host, port)), code),
        (None, None) => pairing_url(&format!("http://{}", local_authority(&host, port)), code),
    };
    Pairing {
        url,
        host,
        port,
        https,
        phone_host,
    }
}

/// This computer's address on its network, for a daemon that listens on every
/// address. The QR code for a `0.0.0.0` bind used to say `http://0.0.0.0`,
/// which no phone can open.
pub fn lan_host(host: &str) -> Option<String> {
    // Connecting a UDP socket sends nothing. It only picks the route, and with
    // it the address this computer has there. Documentation addresses are never
    // local, so the route is the one other devices see.
    let on_route = |any: &str, elsewhere: &str| {
        let socket = std::net::UdpSocket::bind(any).ok()?;
        socket.connect(elsewhere).ok()?;
        let address = socket.local_addr().ok()?.ip();
        (!address.is_loopback() && !address.is_unspecified()).then(|| address.to_string())
    };
    let ipv4 = || on_route("0.0.0.0:0", "192.0.2.1:9");
    match host {
        "0.0.0.0" => ipv4(),
        // `::` also takes IPv4 connections, except on Windows.
        "::" | "[::]" => (!cfg!(windows))
            .then(ipv4)
            .flatten()
            .or_else(|| on_route("[::]:0", "[2001:db8::1]:9")),
        _ => None,
    }
}

/// Say which role a pairing code grants, so nobody learns about roles only
/// after they cannot add a model provider or remove a lost device.
pub fn print_pairing_role(role: DeviceRole) {
    println!(
        "\nThis code pairs {} device: {}",
        role.article_name(),
        role.summary()
    );
    if role.is_admin() {
        println!(
            "For a device that should have less, run `omp-pulse pair --role control` or `--role read`."
        );
    }
}

/// Print the pairing block. The link carries only a short-lived, single-use
/// code; the desktop owner token is never printed.
pub fn print_pairing(plan: &Pairing) {
    println!("{}", pairing_text(plan));
}

/// A phone cannot open a loopback address, and a QR code for one looked like
/// setup had worked until someone scanned it. So the code is drawn only when
/// a phone can use it; otherwise the text says what is missing.
fn pairing_text(plan: &Pairing) -> String {
    let next = plan.https.next_step(&plan.host, plan.port);
    let expiry =
        "The code works once and expires in five minutes. `omp-pulse pair` prints a new one.";
    let Some(next) = next else {
        return format!(
            "Scan this with your phone's camera, or in the Android app with Connect a computer:\n\n{}\n\n{}",
            qr_and_link(&plan.url),
            expiry
        );
    };
    let others = concat!(
        "Other ways to connect: ",
        env!("CARGO_PKG_HOMEPAGE"),
        "docs/networking.html"
    );
    let Some(phone_host) = &plan.phone_host else {
        let why = if is_loopback(&plan.host) {
            ""
        } else {
            " It isn't connected to a network."
        };
        return format!(
            "Your phone can't reach this computer yet.{why}\n{next}\n{others}\n\n\
             To open Pulse in a browser on this computer:\n  {}\n{expiry}",
            plan.url
        );
    };
    format!(
        "Scan this with your phone's camera while it can reach {phone_host}:\n\n{}\n\n{expiry}\n\n\
         This address isn't HTTPS, so notifications, offline use and dictation won't work on the \
         phone, and any device that can reach port {} can try to connect.\n{next}\n{others}",
        qr_and_link(&plan.url),
        plan.port,
    )
}

fn qr_and_link(url: &str) -> String {
    match render_qr(url) {
        Ok(qr) => format!("{qr}\n\n{url}"),
        // Longer than a QR code holds: the link alone still works.
        Err(_) => url.to_string(),
    }
}

/// `host:port`, with an IPv6 address bracketed.
pub fn authority(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// `host:port` to reach a daemon on this computer: a bind to every interface
/// is not an address a client can connect to on every platform.
pub fn local_authority(host: &str, port: u16) -> String {
    match host {
        "0.0.0.0" | "localhost" => authority("127.0.0.1", port),
        "::" | "[::]" => authority("::1", port),
        other => authority(other, port),
    }
}

/// What the running daemon says about itself in `/api/status`, or `None` when
/// it doesn't answer or doesn't accept this credential.
///
/// It takes the daemon's own descriptor and not an address: the owner
/// credential goes only where this user's state folder says a daemon of theirs
/// is alive. Asking whatever listened on the planned port gave a permanent
/// admin credential to another user of the computer who got there first.
pub fn daemon_status(daemon: &RuntimeInfo, owner_token: &str) -> Option<serde_json::Value> {
    // Bounded like the push client so a dead address cannot pin `pair`
    // forever; the daemon answers in milliseconds when it is up.
    let response = agent(Duration::from_secs(6))
        .get(url(daemon, "/api/status"))
        .header("Authorization", format!("Bearer {owner_token}"))
        .call()
        .ok()?;
    response.into_body().read_json().ok()
}

/// Ask the running daemon for something as its owner.
///
/// # Errors
///
/// Why it did not do it, as it says itself.
pub fn ask_daemon(
    daemon: &RuntimeInfo,
    owner_token: &str,
    method: &str,
    path: &str,
    body: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let agent = agent(Duration::from_secs(60));
    let request = ureq::http::Request::builder()
        .method(method)
        .uri(url(daemon, path))
        .header("authorization", format!("Bearer {owner_token}"))
        .header("content-type", "application/json")
        .body(body.to_string())
        .map_err(|error| error.to_string())?;
    let request = agent
        .configure_request(request)
        .allow_non_standard_methods(true)
        .build();
    let response = agent
        .run(request)
        .map_err(|error| format!("Pulse didn't answer: {error}"))?;
    let status = response.status();
    let answer: serde_json::Value = response.into_body().read_json().unwrap_or_default();
    if status.is_success() && answer["ok"] == true {
        return Ok(answer);
    }
    let error = answer["error"].as_str().map(str::to_owned);
    Err(error
        .unwrap_or_else(|| format!("Pulse answered {status}. It may be older than this command.")))
}

fn agent(limit: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(3)))
        .timeout_global(Some(limit))
        .http_status_as_error(false)
        .build()
        .new_agent()
}

fn url(daemon: &RuntimeInfo, path: &str) -> String {
    format!(
        "http://{}{path}",
        local_authority(&daemon.bind, daemon.port)
    )
}

/// What became of [`change_in_place`].
#[cfg(unix)]
pub enum Change {
    Done,
    /// The daemon changes once this is over. It can be the very command that asks.
    Soon(String),
    /// This daemon is from before it could.
    Unable,
}

/// Have a running daemon change to the build that is installed where it was
/// started from, with every agent left running (src/swap.rs).
///
/// # Errors
///
/// Why the old build goes on.
#[cfg(unix)]
pub fn change_in_place(daemon: &RuntimeInfo, owner_token: &str) -> Result<Change, String> {
    // Asking takes as long as the new build takes to start.
    let agent = agent(Duration::from_secs(20));
    let url = url(daemon, "/api/swap");
    let bearer = format!("Bearer {owner_token}");
    let ask = || -> Option<serde_json::Value> {
        let response = agent.get(&url).header("Authorization", &bearer).call();
        let answer: serde_json::Value = response.ok()?.into_body().read_json().ok()?;
        answer.get("daemonInstanceId").is_some().then_some(answer)
    };
    let Some(before) = ask() else {
        return Ok(Change::Unable);
    };
    let response = agent
        .post(&url)
        .header("Authorization", &bearer)
        .send_empty()
        .map_err(|e| format!("Pulse didn't answer: {e}"))?;
    let accepted = response.status().is_success();
    let answer: serde_json::Value = response.into_body().read_json().unwrap_or_default();
    if !accepted {
        return Err(answer["error"].as_str().unwrap_or("Pulse refused").into());
    }
    let asked_at = std::time::Instant::now();
    let mut pause = Duration::ZERO;
    for asked in 0.. {
        pause = pause_before(asked, pause);
        std::thread::sleep(pause);
        if asked_at.elapsed() > Duration::from_secs(60) {
            break;
        }
        let Some(now) = ask() else { continue };
        if let Some(error) = now["swap"]["error"].as_str() {
            return Err(error.into());
        }
        if now["daemonInstanceId"] != before["daemonInstanceId"] {
            return Ok(Change::Done);
        }
        if let Some(reason) = now["swap"]["for"].as_str()
            && asked_at.elapsed() > Duration::from_secs(5)
        {
            return Ok(Change::Soon(reason.into()));
        }
    }
    Err("Pulse did not come back.".into())
}

/// How long to wait before asking the daemon again: a change takes a few tenths
/// of a second, and one that takes longer is not done sooner for being asked
/// about ten times a second. `scripts/deploy/pulse-target.sh` does the same.
#[cfg(unix)]
fn pause_before(asked: u32, last: Duration) -> Duration {
    match asked {
        0..10 => Duration::from_millis(100),
        _ => (last * 3 / 2).min(Duration::from_secs(5)),
    }
}

/// Split a `"host:port"` string, tolerating a bracketed IPv6 host. `None` when
/// the port is absent or not numeric.
pub(crate) fn parse_host_port(s: &str) -> Option<(String, u16)> {
    if let Some(rest) = s.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        let port = after.strip_prefix(':')?.parse().ok()?;
        Some((host.to_string(), port))
    } else {
        let (host, port) = s.rsplit_once(':')?;
        Some((host.to_string(), port.parse().ok()?))
    }
}

/// A fresh owner credential: 64 hex characters (32 random bytes). It is stored
/// for desktop administration and is never embedded in a phone pairing URL.
pub fn generate_token() -> String {
    use rand::{RngExt, rng};
    // rand 0.10: `random()` on the Rng trait.
    let bytes: [u8; 32] = rng().random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The recording calls forty of the same request in a minute a fault, and
    /// a change that is waited for once made six hundred.
    #[test]
    #[cfg(unix)]
    fn a_change_is_asked_about_quickly_but_not_often() {
        let (mut at, mut pause) = (Duration::ZERO, Duration::ZERO);
        let mut asked = Vec::new();
        for n in 0..100 {
            pause = pause_before(n, pause);
            at += pause;
            asked.push(at);
        }
        assert_eq!(asked[9], Duration::from_secs(1));
        for first in &asked {
            let minute = *first..*first + Duration::from_secs(60);
            assert!(asked.iter().filter(|at| minute.contains(at)).count() <= 30);
        }
    }

    #[test]
    fn pairing_url_uses_app_pair_fragment_without_owner_token() {
        assert_eq!(
            pairing_url("http://10.0.0.5:7681", "abc"),
            "http://10.0.0.5:7681/app/#pair=abc"
        );
        // A trailing slash on the base must not double up.
        assert_eq!(
            pairing_url("http://10.0.0.5:7681/", "abc"),
            "http://10.0.0.5:7681/app/#pair=abc"
        );
        // Callers that already resolved the app path also remain stable.
        assert_eq!(
            pairing_url("https://phone.example/app/", "abc"),
            "https://phone.example/app/#pair=abc"
        );
    }
    #[test]
    fn qr_renders_scannable_utf8_blocks() {
        let qr = render_qr("http://10.0.0.5:7681/app/#pair=deadbeef").unwrap();
        assert!(qr.contains('█'), "QR must use half-block glyphs");
        assert!(qr.lines().count() > 10);
    }

    #[test]
    fn loopback_detection() {
        assert!(is_loopback("127.0.0.1"));
        assert!(is_loopback("localhost"));
        assert!(is_loopback("::1"));
        assert!(!is_loopback("0.0.0.0"));
        assert!(!is_loopback("100.64.0.1"));
    }

    #[test]
    fn pairing_url_works_for_an_https_front_door() {
        assert_eq!(
            pairing_url("https://desktop.tail1234ab.ts.net/", "tok"),
            "https://desktop.tail1234ab.ts.net/app/#pair=tok"
        );
    }

    #[test]
    fn parse_host_port_handles_ipv4_and_bracketed_ipv6() {
        assert_eq!(
            parse_host_port("100.64.100.16:7682"),
            Some(("100.64.100.16".to_string(), 7682))
        );
        assert_eq!(
            parse_host_port("[::1]:7682"),
            Some(("::1".to_string(), 7682))
        );
        assert_eq!(parse_host_port("127.0.0.1"), None);
        assert_eq!(parse_host_port("host:notaport"), None);
    }

    fn plan(host: &str, https: Https) -> Pairing {
        plan_pairing(host.to_string(), 7681, https, None, "abc")
    }

    #[test]
    fn the_qr_code_carries_the_address_that_was_served() {
        let door = "https://desk.tail1.ts.net:8443/";
        let pairing = plan("127.0.0.1", Https::Ready(door.into()));
        assert_eq!(pairing.url, format!("{door}app/#pair=abc"));
        let text = pairing_text(&pairing);
        assert!(text.contains(&render_qr(&pairing.url).unwrap()));
        assert!(text.contains(&pairing.url));
    }

    #[test]
    fn no_qr_code_is_drawn_for_an_address_the_phone_cannot_open() {
        for https in [
            Https::NotInstalled,
            Https::SignedOut,
            Https::Off,
            Https::Available,
        ] {
            let step = https.next_step("127.0.0.1", 7681).unwrap();
            let text = pairing_text(&plan("127.0.0.1", https));
            assert!(!text.contains('\u{2588}'));
            assert!(text.contains(&step), "{text}");
            assert!(text.contains("http://127.0.0.1:7681/app/#pair=abc"));
        }
    }

    #[test]
    fn a_home_network_address_gets_a_qr_code_and_the_honest_limit() {
        let text = pairing_text(&plan("192.168.1.5", Https::NotInstalled));
        assert!(text.contains(&render_qr("http://192.168.1.5:7681/app/#pair=abc").unwrap()));
        assert!(text.contains("notifications"));
    }

    /// `0.0.0.0` is not an address a phone can open, and a code was drawn for it.
    #[test]
    fn a_bind_to_every_address_offers_one_a_phone_can_open_or_no_code() {
        let text = |lan: Option<&str>| {
            let lan = lan.map(str::to_owned);
            pairing_text(&plan_pairing(
                "0.0.0.0".into(),
                7681,
                Https::NotInstalled,
                lan,
                "abc",
            ))
        };
        assert!(
            text(Some("192.168.1.5"))
                .contains(&render_qr("http://192.168.1.5:7681/app/#pair=abc").unwrap())
        );
        let offline = text(None);
        assert!(!offline.contains('\u{2588}'));
        assert!(offline.contains("http://127.0.0.1:7681/app/#pair=abc"));
    }

    #[test]
    fn a_wildcard_bind_is_reached_over_loopback_and_ipv6_is_bracketed() {
        assert_eq!(local_authority("0.0.0.0", 1), "127.0.0.1:1");
        assert_eq!(local_authority("::", 1), "[::1]:1");
        assert_eq!(local_authority("fd7a::1", 1), "[fd7a::1]:1");
        assert_eq!(local_authority("100.64.0.1", 1), "100.64.0.1:1");
    }

    #[test]
    fn generated_token_is_64_hex_chars() {
        let t = generate_token();
        assert_eq!(t.len(), 64);
        assert!(t.chars().all(|c| c.is_ascii_hexdigit()));
    }
}
