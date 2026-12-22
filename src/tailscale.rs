//! Tailscale's HTTPS front door: find the one that serves this daemon, say
//! what stands in the way when there is none, and create it on request.
//!
//! A phone needs HTTPS for notifications, offline support and the microphone.
//! `tailscale serve` gives the daemon a private HTTPS address, but it can be
//! missing for several unrelated reasons, each with its own remedy. Printing
//! the same `tailscale serve` command for all of them sent people whose
//! Tailscale was signed out to a command that could not work.

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::Value;

/// `tailscale serve` waits, without a limit of its own, for someone to approve
/// HTTPS in the admin console. Setup must come back and say so instead.
const COMMAND_LIMIT: Duration = Duration::from_secs(20);

/// The ports offered when another service already holds the default one.
const SPARE_HTTPS_PORTS: [u16; 3] = [8443, 9443, 10443];

/// What one `tailscale` invocation said.
#[derive(Debug, Clone, Default)]
pub struct Reply {
    pub ok: bool,
    pub stdout: String,
    /// Both streams: Tailscale explains refusals on either.
    pub text: String,
}

/// Runs `tailscale` with these arguments; `None` when it is not installed.
pub type Run<'a> = &'a dyn Fn(&[&str]) -> Option<Reply>;

/// Where this computer stands with a private HTTPS address for the daemon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Https {
    /// This origin already reaches the daemon.
    Ready(String),
    /// Nothing is in the way: `tailscale serve` can be run.
    Available,
    NotInstalled,
    SignedOut,
    /// The tailnet has HTTPS certificates turned off.
    Off,
    /// The default HTTPS address already serves something else.
    Taken {
        origin: String,
        target: String,
        spare_port: u16,
    },
    /// Only an administrator may change what this computer serves.
    NeedsOperator,
    /// Tailscale wants the change approved on this page first.
    NeedsApproval(String),
    Failed(String),
}

impl Https {
    pub fn origin(&self) -> Option<&str> {
        match self {
            Self::Ready(origin) => Some(origin),
            _ => None,
        }
    }

    /// The one thing to do next, or `None` when the address works.
    pub fn next_step(&self, host: &str, port: u16) -> Option<String> {
        let again = "then run `omp-pulse setup` again";
        let target = serve_target(host, port);
        Some(match self {
            Self::Ready(_) => return None,
            Self::Available => format!(
                "To give Pulse a private HTTPS address, run:\n  tailscale serve --bg --set-path / {target}"
            ),
            Self::NotInstalled => format!(
                "Install Tailscale on this computer and on your phone (https://tailscale.com/download), sign in on both, {again}."
            ),
            Self::SignedOut => format!(
                "Tailscale is installed but not connected. Run `tailscale up`, sign in, {again}."
            ),
            Self::Off => format!(
                "HTTPS is turned off for your Tailscale network. Turn on HTTPS Certificates at https://login.tailscale.com/admin/dns, {again}."
            ),
            Self::Taken {
                origin,
                target: other,
                spare_port,
            } => format!(
                "{origin} already serves {other}, so Pulse left it alone. To give Pulse its own address beside it, run:\n  tailscale serve --bg --https={spare_port} {target}\n{again}."
            ),
            Self::NeedsOperator => format!(
                "Tailscale only lets an administrator change what this computer serves. Run this once:\n  sudo tailscale set --operator=$USER\n{again}."
            ),
            Self::NeedsApproval(url) => {
                format!("Tailscale needs you to allow this first. Open {url}, {again}.")
            }
            Self::Failed(reason) => {
                format!("Tailscale couldn't set up the address: {reason}\nFix that, {again}.")
            }
        })
    }
}

/// The HTTPS origin a phone should use, if a front door proxies this daemon.
/// Costs a process start (about 50 ms), so callers on a hot path (the status
/// endpoint) MUST cache the result.
pub fn front_door(host: &str, port: u16) -> Option<String> {
    let reply = installed(&["serve", "status", "--json"])?;
    front_door_from_status(&parse(&reply)?, host, port)
}

/// Work out where this computer stands, changing nothing.
pub fn https_state(run: Run, host: &str, port: u16) -> Https {
    let Some(status) = run(&["status", "--json"]) else {
        return Https::NotInstalled;
    };
    // A signed-out client still prints JSON, and some versions exit non-zero
    // while doing so, so the body decides and not the exit code.
    let Some(status) = parse(&status) else {
        return Https::Failed(reason(&status.text));
    };
    if status["BackendState"] != "Running" {
        return Https::SignedOut;
    }
    let serving = run(&["serve", "status", "--json"])
        .and_then(|reply| parse(&reply))
        .unwrap_or(Value::Null);
    if let Some(origin) = front_door_from_status(&serving, host, port) {
        return Https::Ready(origin);
    }
    let Some(domain) = status["CertDomains"]
        .as_array()
        .and_then(|d| d.first()?.as_str())
    else {
        return Https::Off;
    };
    let roots = served_roots(&serving);
    let holder = roots.iter().find(|root| root.port == 443);
    match holder {
        Some(root) => Https::Taken {
            origin: origin_of(domain, 443),
            target: root.target.to_string(),
            spare_port: SPARE_HTTPS_PORTS
                .into_iter()
                .find(|port| roots.iter().all(|root| root.port != *port))
                .unwrap_or(SPARE_HTTPS_PORTS[0]),
        },
        None => Https::Available,
    }
}

/// Create the front door. Call only when [`https_state`] said
/// [`Https::Available`]: `serve` replaces whatever held the address.
pub fn serve(run: Run, host: &str, port: u16) -> Https {
    let target = serve_target(host, port);
    let Some(reply) = run(&["serve", "--bg", "--set-path", "/", &target]) else {
        return Https::NotInstalled;
    };
    // The table is the proof, whatever the command printed.
    let state = https_state(run, host, port);
    if state != Https::Available {
        return state;
    }
    if let Some(url) = reply
        .text
        .split_whitespace()
        .find(|word| word.starts_with("https://login.tailscale.com/"))
    {
        return Https::NeedsApproval(url.to_string());
    }
    if reply.text.contains("denied") {
        return Https::NeedsOperator;
    }
    Https::Failed(reason(&reply.text))
}

/// Run the installed `tailscale`, bounded by [`COMMAND_LIMIT`].
pub fn installed(args: &[&str]) -> Option<Reply> {
    run_bounded(Command::new(binary()?).args(args), COMMAND_LIMIT)
}

fn run_bounded(command: &mut Command, limit: Duration) -> Option<Reply> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    let stdout = collect(child.stdout.take()?);
    let stderr = collect(child.stderr.take()?);
    let deadline = Instant::now() + limit;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let grace = Duration::from_secs(1);
    let stdout = stdout.recv_timeout(grace).unwrap_or_default();
    let stderr = stderr.recv_timeout(grace).unwrap_or_default();
    Some(Reply {
        ok: status.is_some_and(|status| status.success()),
        text: format!("{stdout}\n{stderr}"),
        stdout,
    })
}

/// Drain a pipe on its own thread, so a full one cannot block the child.
fn collect(mut pipe: impl Read + Send + 'static) -> mpsc::Receiver<String> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = pipe.read_to_end(&mut bytes);
        let _ = tx.send(String::from_utf8_lossy(&bytes).into_owned());
    });
    rx
}

fn parse(reply: &Reply) -> Option<Value> {
    serde_json::from_str(&reply.stdout).ok()
}

/// The first line that says something, for a sentence.
fn reason(text: &str) -> String {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("it gave no reason")
        .to_string()
}

/// Locate the `tailscale` CLI.
///
/// WHY NOT JUST PATH: a systemd/launchd service inherits a minimal PATH
/// (`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`), while the
/// binary is frequently a per-user install — measured on this machine at
/// `~/.local/bin/tailscale`, which the service could not see. The result was a
/// daemon that silently reported no HTTPS front door while `pair`, run from an
/// interactive shell, found one: the same class of bug as resolving `omp` from a
/// shell PATH that the service did not share.
fn binary() -> Option<std::path::PathBuf> {
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            candidates.push(dir.join("tailscale"));
            // WHY: the Windows installer ships `tailscale.exe`, and a candidate
            // without the extension is never a file there — `is_file` rejected
            // it, so a Windows daemon with a working `tailscale serve` front
            // door reported none and printed a loopback-only pairing link.
            #[cfg(windows)]
            candidates.push(dir.join("tailscale.exe"));
        }
    }
    if let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) {
        candidates.push(home.join(".local/bin/tailscale"));
        candidates.push(home.join("bin/tailscale"));
    }
    // The Windows installer's fixed location, which a logon task's PATH (and
    // %LOCALAPPDATA%-only installs) may not include. Same class of bug as the
    // minimal service PATH above.
    #[cfg(windows)]
    if let Some(program_files) = std::env::var_os("ProgramFiles") {
        candidates.push(
            std::path::Path::new(&program_files)
                .join("Tailscale")
                .join("tailscale.exe"),
        );
    }
    candidates.push(std::path::PathBuf::from("/usr/bin/tailscale"));
    candidates.push(std::path::PathBuf::from("/usr/local/bin/tailscale"));
    // macOS App Store build ships the CLI inside the bundle.
    candidates.push(std::path::PathBuf::from(
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    ));
    candidates.into_iter().find(|p| p.is_file())
}

/// Something `tailscale serve` publishes at the root of an HTTPS port.
struct ServedRoot<'a> {
    dns_name: &'a str,
    port: u16,
    /// The proxy target, or how else the root is served.
    target: &'a str,
}

/// Every root handler in a `tailscale serve status --json` table. Modern
/// releases publish it flat under `Web`; older ones nested it under
/// `ServeConfig.Web`. Accept both so a stale tailscale still yields a link.
fn served_roots(status: &Value) -> Vec<ServedRoot<'_>> {
    let web = status
        .get("Web")
        .or_else(|| status.get("ServeConfig")?.get("Web"))
        .and_then(Value::as_object);
    let mut roots: Vec<_> = web
        .into_iter()
        .flatten()
        .filter_map(|(key, entry)| {
            // The app lives at the root: a handler mounted below it (or a
            // static path) is some other service.
            let handler = entry.get("Handlers")?.get("/")?;
            let (dns_name, port) = match key.rsplit_once(':') {
                Some((name, port)) => (name, port.parse().ok()?),
                None => (key.as_str(), 443),
            };
            let target = handler
                .get("Proxy")
                .and_then(Value::as_str)
                .unwrap_or("something else");
            Some(ServedRoot {
                dns_name,
                port,
                target,
            })
        })
        .collect();
    // The plain address first: it is the one people recognise.
    roots.sort_by_key(|root| (root.port != 443, root.port));
    roots
}

/// The public origin whose root proxies to this daemon's `host:port`. Accepts
/// a loopback target as well as the bind address itself: serve proxies to a
/// local address, so the daemon's own tailnet IP rarely appears in the table.
///
/// The port is part of the origin. Dropping it turned a daemon served on
/// `:8443` into a pairing link for whatever held `:443`.
fn front_door_from_status(status: &Value, host: &str, port: u16) -> Option<String> {
    served_roots(status).into_iter().find_map(|root| {
        let (target_host, target_port) = proxy_target(root.target)?;
        let ours = target_port == port
            && (target_host == host || target_host == "127.0.0.1" || target_host == "localhost");
        ours.then(|| origin_of(root.dns_name, root.port))
    })
}

fn origin_of(dns_name: &str, port: u16) -> String {
    if port == 443 {
        format!("https://{dns_name}/")
    } else {
        format!("https://{dns_name}:{port}/")
    }
}

/// Where serve should send requests: the address the daemon listens on, which
/// for a loopback or every-interface bind is loopback.
fn serve_target(host: &str, port: u16) -> String {
    format!("http://{}", crate::cli::local_authority(host, port))
}

/// The `host:port` a `tailscale serve` proxy target URL points at.
fn proxy_target(url: &str) -> Option<(String, u16)> {
    let rest = url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("https://"))?;
    crate::cli::parse_host_port(rest.split(['/', '?']).next()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    const HOST: &str = "127.0.0.1";
    const PORT: u16 = 7681;

    fn says(value: Value) -> Reply {
        Reply {
            ok: true,
            stdout: value.to_string(),
            text: value.to_string(),
        }
    }

    fn connected() -> Value {
        json!({"BackendState": "Running", "CertDomains": ["desk.tail1.ts.net"]})
    }

    fn table(entries: &[(&str, &str)]) -> Value {
        let web: serde_json::Map<_, _> = entries
            .iter()
            .map(|(key, target)| {
                (
                    key.to_string(),
                    json!({"Handlers": {"/": {"Proxy": target}}}),
                )
            })
            .collect();
        json!({ "Web": web })
    }

    /// A `tailscale` whose serve table changes only if `serve` succeeds.
    fn state(status: Value, serving: Value) -> Https {
        https_state(
            &|args| {
                Some(says(if args[0] == "status" {
                    status.clone()
                } else {
                    serving.clone()
                }))
            },
            HOST,
            PORT,
        )
    }

    #[test]
    fn each_obstacle_is_named_with_its_own_remedy() {
        assert_eq!(https_state(&|_| None, HOST, PORT), Https::NotInstalled);
        for backend in ["NeedsLogin", "Stopped", "NoState"] {
            assert_eq!(
                state(json!({"BackendState": backend}), Value::Null),
                Https::SignedOut
            );
        }
        for domains in [Value::Null, json!([])] {
            let off = json!({"BackendState": "Running", "CertDomains": domains});
            assert_eq!(state(off, Value::Null), Https::Off);
        }
        assert_eq!(state(connected(), json!({})), Https::Available);

        let steps: Vec<_> = [
            Https::NotInstalled,
            Https::SignedOut,
            Https::Off,
            Https::Available,
        ]
        .iter()
        .map(|https| https.next_step(HOST, PORT).unwrap())
        .collect();
        assert!(steps[0].contains("tailscale.com/download"));
        assert!(steps[1].contains("tailscale up"));
        assert!(steps[2].contains("login.tailscale.com/admin/dns"));
        assert!(steps[3].contains("tailscale serve --bg --set-path / http://127.0.0.1:7681"));
    }

    #[test]
    fn someone_elses_address_is_reported_with_a_free_port_beside_it() {
        let serving = table(&[
            ("desk.tail1.ts.net:443", "http://127.0.0.1:3000"),
            ("desk.tail1.ts.net:8443", "http://127.0.0.1:8787"),
        ]);
        let taken = state(connected(), serving);
        assert_eq!(
            taken,
            Https::Taken {
                origin: "https://desk.tail1.ts.net/".into(),
                target: "http://127.0.0.1:3000".into(),
                spare_port: 9443,
            }
        );
        let step = taken.next_step(HOST, PORT).unwrap();
        assert!(step.contains("tailscale serve --bg --https=9443 http://127.0.0.1:7681"));
    }

    #[test]
    fn serving_is_proven_by_the_table_and_refusals_are_explained() {
        let attempt = |reply: &str, works: bool| {
            let served = RefCell::new(false);
            serve(
                &|args| {
                    Some(match args {
                        ["status", ..] => says(connected()),
                        ["serve", "status", ..] if *served.borrow() => {
                            says(table(&[("desk.tail1.ts.net:443", "http://127.0.0.1:7681")]))
                        }
                        ["serve", "status", ..] => says(json!({})),
                        _ => {
                            assert_eq!(args.last(), Some(&"http://127.0.0.1:7681"));
                            *served.borrow_mut() = works;
                            Reply {
                                ok: works,
                                stdout: String::new(),
                                text: reply.into(),
                            }
                        }
                    })
                },
                HOST,
                PORT,
            )
        };
        assert_eq!(
            attempt("", true),
            Https::Ready("https://desk.tail1.ts.net/".into())
        );
        assert_eq!(
            attempt(
                "sending serve config: Access denied: serve config denied",
                false
            ),
            Https::NeedsOperator
        );
        assert_eq!(
            attempt(
                "Serve is not enabled on your tailnet.\nTo enable, visit:\n\n   https://login.tailscale.com/f/serve?node=n1\n",
                false
            ),
            Https::NeedsApproval("https://login.tailscale.com/f/serve?node=n1".into())
        );
        // A command that claims success but changed nothing did not succeed.
        assert_eq!(attempt("\nboom\n", false), Https::Failed("boom".into()));
    }

    #[test]
    fn the_origin_keeps_a_port_other_than_443() {
        let serving = table(&[
            ("desk.tail1.ts.net:443", "http://127.0.0.1:3000"),
            ("desk.tail1.ts.net:8443", "http://localhost:7681"),
        ]);
        assert_eq!(
            front_door_from_status(&serving, HOST, PORT).as_deref(),
            Some("https://desk.tail1.ts.net:8443/")
        );
    }

    #[test]
    fn the_plain_address_wins_when_both_reach_the_daemon() {
        let serving = table(&[
            ("desk.tail1.ts.net:10443", "http://127.0.0.1:7681"),
            ("desk.tail1.ts.net:443", "http://127.0.0.1:7681"),
        ]);
        assert_eq!(
            front_door_from_status(&serving, HOST, PORT).as_deref(),
            Some("https://desk.tail1.ts.net/")
        );
    }

    #[test]
    fn a_tailnet_bind_is_matched_by_loopback_or_its_own_address_in_either_shape() {
        let bind = "100.64.100.16";
        for target in [
            "http://127.0.0.1:7682",
            "http://localhost:7682",
            "http://100.64.100.16:7682",
        ] {
            let flat = table(&[("desk.tail1.ts.net:443", target)]);
            let nested = json!({ "ServeConfig": flat.clone() });
            for status in [flat, nested] {
                assert_eq!(
                    front_door_from_status(&status, bind, 7682).as_deref(),
                    Some("https://desk.tail1.ts.net/"),
                    "{target}"
                );
            }
        }
    }

    #[test]
    fn other_services_and_malformed_tables_are_not_a_front_door() {
        for status in [
            table(&[("other.example.com:443", "http://127.0.0.1:9999")]),
            table(&[("other.example.com:443", "http://127.0.0.1:notaport")]),
            table(&[("other.example.com:443", "not a url")]),
            // Right daemon, wrong place: the app is served from the root.
            json!({"Web": {"other.example.com:443": {"Handlers": {"/pulse": {"Proxy": "http://127.0.0.1:7681"}}}}}),
            json!(null),
            json!({}),
            json!({"Web": 42}),
            json!({"Web": {"x:443": 7}}),
        ] {
            assert_eq!(
                front_door_from_status(&status, HOST, PORT),
                None,
                "{status}"
            );
        }
    }

    // Unix only: the stand-in for a waiting `tailscale` is a shell script.
    #[cfg(unix)]
    #[test]
    fn a_command_that_waits_for_approval_is_ended_and_its_words_kept() {
        let started = Instant::now();
        let reply = run_bounded(
            Command::new("sh").args([
                "-c",
                "echo visit https://login.tailscale.com/f/x; exec sleep 30",
            ]),
            Duration::from_millis(300),
        )
        .unwrap();
        assert!(!reply.ok);
        assert!(reply.text.contains("https://login.tailscale.com/f/x"));
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
