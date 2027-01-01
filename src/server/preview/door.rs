//! Finds the address on which a phone reaches the preview listener, given the
//! one on which it reached Pulse.
//!
//! The two must differ, or a previewed page could read what Pulse keeps in the
//! browser. A browser tells origins apart by scheme, host and port. So a phone
//! that came straight to this computer goes to the same host and the listener's
//! own port, and one that came through Tailscale's HTTPS address gets a second
//! one beside it. Behind any other proxy only its operator can make a second
//! address, and says so with `preview_origin`.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::{
    cli::is_loopback,
    server::http::host_name,
    tailscale::{self, Https},
    types::Config,
};

/// How long Tailscale's answer is used before it is checked again. Asking costs
/// a process, so an address that worked is used at once and checked behind.
const CHECK_AFTER: Duration = Duration::from_secs(60);

/// The HTTPS address that was made or found, for the Pulse address it is beside.
#[derive(Default)]
pub struct Door(Mutex<Option<Found>>);

#[derive(Clone)]
struct Found {
    app: String,
    origin: String,
    at: Instant,
}

/// Why there is no second address, and what would make one.
#[derive(Debug, PartialEq, Eq)]
pub struct Obstacle {
    pub code: &'static str,
    pub error: String,
    /// What to run on the computer, if that settles it.
    pub command: Option<String>,
}

impl Obstacle {
    fn new(code: &'static str, error: impl Into<String>) -> Self {
        Self {
            code,
            error: error.into(),
            command: None,
        }
    }

    pub fn not_running(port: u16) -> Self {
        Self::new(
            "not_running",
            format!("Nothing answers on port {port} of your computer."),
        )
    }

    pub fn not_listening() -> Self {
        Self::new(
            "not_listening",
            "Live previews could not start on your computer. Its log says why.",
        )
    }

    pub fn to_json(&self) -> Value {
        json!({ "ok": false, "code": self.code, "error": self.error, "command": self.command })
    }
}

/// What is known without asking anybody.
enum Way {
    /// This origin.
    Straight(String),
    /// Through Tailscale, if the phone did come through it.
    Tailscale,
    Blocked(Obstacle),
}

/// `app` is Pulse's origin as the phone's browser sees it.
fn way(cfg: &Config, port: u16, app: &str) -> Way {
    if let Some(origin) = &cfg.previews.origin {
        return Way::Straight(origin.clone());
    }
    let Some((scheme, authority)) = app.split_once("://") else {
        return Way::Blocked(no_address());
    };
    if scheme == "https" {
        return Way::Tailscale;
    }
    let host = host_name(authority);
    // A daemon that only listens on loopback was reached through something that
    // passes one port on, and it is not this one.
    if is_loopback(&cfg.host) && !is_loopback(host) {
        return Way::Blocked(no_address());
    }
    Way::Straight(format!("http://{host}:{port}"))
}

fn no_address() -> Obstacle {
    Obstacle::new(
        "no_second_address",
        "Live previews need a second address for this computer, so that a page cannot read what Pulse keeps in your browser. Give your proxy one that leads to Pulse's preview port, and set preview_origin to it.",
    )
}

impl Door {
    /// The preview's origin for a phone that has Pulse open on `app`. Asks
    /// Tailscale for an address if there is none yet: a person wants one now.
    /// One that is known is used as it is, and [`Self::expect`] keeps it true.
    pub async fn open(&self, cfg: &Config, port: u16, app: &str) -> Result<String, Obstacle> {
        match way(cfg, port, app) {
            Way::Straight(origin) => Ok(origin),
            Way::Blocked(obstacle) => Err(obstacle),
            Way::Tailscale => match self.known(app) {
                Some(known) => Ok(known.origin),
                None => self.ask(cfg, port, app, true).await,
            },
        }
    }

    /// Look for the address ahead of time, and make none. A dev server is there,
    /// so somebody may be about to open it.
    pub async fn expect(&self, cfg: &Config, port: u16, app: &str) {
        let known = self
            .known(app)
            .is_some_and(|f| f.at.elapsed() < CHECK_AFTER);
        if !known && matches!(way(cfg, port, app), Way::Tailscale) {
            let _ = self.ask(cfg, port, app, false).await;
        }
    }

    fn known(&self, app: &str) -> Option<Found> {
        let found = self.0.lock().unwrap_or_else(|p| p.into_inner());
        found.clone().filter(|found| found.app == app)
    }

    async fn ask(
        &self,
        cfg: &Config,
        port: u16,
        app: &str,
        make: bool,
    ) -> Result<String, Obstacle> {
        let (host, own, page) = (cfg.host.clone(), cfg.port, app.to_owned());
        let asked = crate::task::spawn_blocking(move || {
            beside(&tailscale::installed, &host, own, port, &page, make)
        });
        let answer = asked
            .await
            .unwrap_or_else(|_| Err(Obstacle::new("tailscale", "Tailscale could not be asked.")));
        let mut found = self.0.lock().unwrap_or_else(|p| p.into_inner());
        *found = answer.as_ref().ok().map(|origin| Found {
            app: app.to_owned(),
            origin: origin.clone(),
            at: Instant::now(),
        });
        answer
    }
}

/// The address beside Pulse's own one at Tailscale, `own` being Pulse's port and
/// `port` the preview's.
fn beside(
    run: tailscale::Run,
    host: &str,
    own: u16,
    port: u16,
    app: &str,
    make: bool,
) -> Result<String, Obstacle> {
    // Another proxy's address: what Tailscale serves would not be reached from there.
    let ours = tailscale::https_state(run, host, own);
    let same = |origin: &str| {
        host_name(origin.trim_start_matches("https://").trim_end_matches('/'))
            == host_name(app.trim_start_matches("https://"))
    };
    if !ours.origin().is_some_and(same) {
        return Err(no_address());
    }
    let state = if make {
        tailscale::serve_beside(run, host, port)
    } else {
        tailscale::https_state(run, host, port)
    };
    match state {
        Https::Ready(origin) => Ok(origin.trim_end_matches('/').to_owned()),
        Https::NeedsOperator => Err(Obstacle {
            command: Some("sudo tailscale set --operator=$USER".into()),
            ..Obstacle::new(
                "needs_operator",
                "Tailscale only lets an administrator give previews an address. Run this once on your computer, then open the preview again.",
            )
        }),
        Https::NeedsApproval(url) => Err(Obstacle::new(
            "needs_approval",
            format!(
                "Tailscale needs you to allow this first. Open {url}, then open the preview again."
            ),
        )),
        Https::Failed(reason) => Err(Obstacle::new(
            "tailscale",
            format!("Tailscale couldn't give previews an address: {reason}"),
        )),
        _ => Err(Obstacle::new(
            "tailscale",
            "Previews have no address at Tailscale yet.",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tailscale::Reply;
    use std::cell::RefCell;

    fn config(host: &str, origin: Option<&str>) -> Config {
        let mut cfg = crate::server::ws::tests::test_config();
        cfg.host = host.into();
        cfg.previews.origin = origin.map(str::to_owned);
        cfg
    }

    fn straight(host: &str, app: &str) -> Option<String> {
        match way(&config(host, None), 7683, app) {
            Way::Straight(origin) => Some(origin),
            _ => None,
        }
    }

    #[test]
    fn a_phone_that_came_straight_here_goes_to_the_same_host() {
        let on_lan = straight("0.0.0.0", "http://192.168.1.5:7682");
        assert_eq!(on_lan.as_deref(), Some("http://192.168.1.5:7683"));
        let here = straight("127.0.0.1", "http://localhost:7682");
        assert_eq!(here.as_deref(), Some("http://localhost:7683"));
        let six = straight("::1", "http://[::1]:7682");
        assert_eq!(six.as_deref(), Some("http://[::1]:7683"));
        // Something in between passes on one port of a loopback daemon.
        assert_eq!(straight("127.0.0.1", "http://desk.lan:8080"), None);
        assert_eq!(straight("127.0.0.1", "https://desk.ts.net"), None);
        let named = config("127.0.0.1", Some("https://previews.example.com"));
        assert!(matches!(way(&named, 7683, "https://pulse.example.com"),
            Way::Straight(origin) if origin == "https://previews.example.com"));
    }

    /// A Tailscale that serves `desk.ts.net` as `served` says, and adds to it.
    fn tailscale(served: Value) -> impl Fn(&[&str]) -> Option<Reply> {
        let served = RefCell::new(served);
        move |args| {
            let says = |value: &Value| {
                Some(Reply {
                    ok: true,
                    stdout: value.to_string(),
                    text: value.to_string(),
                })
            };
            match args {
                ["status", "--json"] => says(&json!({
                    "BackendState": "Running", "CertDomains": ["desk.ts.net"]
                })),
                ["serve", "status", "--json"] => says(&served.borrow()),
                ["serve", "--bg", https, "--set-path", "/", target] => {
                    let port = https.strip_prefix("--https=").unwrap();
                    served.borrow_mut()["Web"][format!("desk.ts.net:{port}")] =
                        json!({ "Handlers": { "/": { "Proxy": target } } });
                    says(&json!({}))
                }
                _ => panic!("unexpected: tailscale {args:?}"),
            }
        }
    }

    fn served(roots: &[(&str, u16)]) -> Value {
        let web: serde_json::Map<_, _> = roots
            .iter()
            .map(|(at, port)| {
                let target = format!("http://127.0.0.1:{port}");
                (
                    (*at).to_owned(),
                    json!({ "Handlers": { "/": { "Proxy": target } } }),
                )
            })
            .collect();
        json!({ "Web": web })
    }

    const APP: &str = "https://desk.ts.net";

    #[test]
    fn previews_get_an_address_beside_pulses_and_keep_it() {
        // 8443 is taken by something else of the user's, which stays as it is.
        let run = tailscale(served(&[
            ("desk.ts.net:443", 7682),
            ("desk.ts.net:8443", 8787),
        ]));
        let looked = beside(&run, "127.0.0.1", 7682, 7683, APP, false);
        assert!(looked.is_err(), "looking makes none");
        let made = beside(&run, "127.0.0.1", 7682, 7683, APP, true).unwrap();
        assert!(
            made.starts_with("https://desk.ts.net:") && !made.ends_with(":8443"),
            "{made}"
        );
        for make in [false, true] {
            let again = beside(&run, "127.0.0.1", 7682, 7683, APP, make);
            assert_eq!(again.as_deref(), Ok(made.as_str()));
        }
    }

    #[test]
    fn another_proxys_address_is_left_to_its_operator() {
        let run = tailscale(served(&[("desk.ts.net:443", 7682)]));
        let elsewhere = beside(
            &run,
            "127.0.0.1",
            7682,
            7683,
            "https://pulse.example.com",
            true,
        );
        assert_eq!(elsewhere.unwrap_err().code, "no_second_address");
        let unserved = tailscale(served(&[("desk.ts.net:443", 9000)]));
        let not_ours = beside(&unserved, "127.0.0.1", 7682, 7683, APP, true);
        assert_eq!(not_ours.unwrap_err().code, "no_second_address");
    }
}
