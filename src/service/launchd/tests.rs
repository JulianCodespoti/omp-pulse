use std::cell::{Cell, RefCell};

use super::super::Reply;
use super::super::tests::vars;
use super::*;
use crate::cli::ServeArgs;
use crate::paths::testenv::scratch;

fn definition() -> Definition {
    Definition {
        serve: ServeArgs {
            bind: Some("127.0.0.1".into()),
            port: Some(7682),
            state_dir: Some("/Users/x/Library/Application Support/omp-pulse".into()),
            ..Default::default()
        },
        carried: vars(&[("XDG_STATE_HOME", "/Users/a&b/state")]),
        by_hand: vars(&[("RUST_LOG", "debug")]),
    }
}

#[test]
fn the_agent_starts_the_daemon_with_its_flags_variables_and_logs() {
    let text = plist_text(
        Path::new("/Applications/Omp Pulse/omp-pulse"),
        &definition(),
    );
    let strings = |words: &[&str]| -> String {
        words
            .iter()
            .map(|word| format!("    <string>{word}</string>\n"))
            .collect()
    };
    assert!(text.contains("<key>Label</key>\n  <string>sh.omp.pulse</string>"));
    assert!(text.contains(&strings(&[
        "/Applications/Omp Pulse/omp-pulse",
        "serve",
        "--bind",
        "127.0.0.1",
        "--port",
        "7682",
        "--state-dir",
        "/Users/x/Library/Application Support/omp-pulse",
    ])));
    assert!(text.contains("<key>RUST_LOG</key>\n    <string>debug</string>"));
    assert!(text.contains("<key>XDG_STATE_HOME</key>\n    <string>/Users/a&amp;b/state</string>"));
    assert_eq!(taken_names(&text), ["XDG_STATE_HOME"]);
    assert!(text.contains("<key>RunAtLoad</key>\n  <true/>"));
    assert!(text.contains("<key>KeepAlive</key>\n  <true/>"));
    for log in ["launchd.stdout.log", "launchd.stderr.log"] {
        assert!(text.contains(&format!(
            "<string>/Users/x/Library/Application Support/omp-pulse/logs/{log}</string>"
        )));
    }
}

/// A launchd with this user's domain, or without it when nobody is logged in
/// at the screen.
struct Fake {
    home: PathBuf,
    domain: bool,
    /// The agent's state while it is loaded.
    state: Cell<Option<&'static str>>,
    calls: RefCell<Vec<String>>,
}

impl Fake {
    fn new(name: &str, state: Option<&'static str>) -> Self {
        Self {
            home: scratch(name),
            domain: true,
            state: Cell::new(state),
            calls: RefCell::default(),
        }
    }

    fn with<T>(&self, act: impl FnOnce(&Launchd) -> T) -> T {
        let run = |command: &str, args: &[&str]| {
            assert_eq!(command, "launchctl");
            let mut reply = Reply {
                ok: true,
                ..Default::default()
            };
            if args[0] == "print" {
                reply.ok = self.state.get().is_some();
                reply.stdout = format!(
                    "gui/501/sh.omp.pulse = {{\n\tactive count = 1\n\tstate = {}\n}}\n",
                    self.state.get().unwrap_or_default()
                );
                return Ok(reply);
            }
            self.calls.borrow_mut().push(args[0].to_string());
            match args[0] {
                "bootout" => self.state.set(None),
                "bootstrap" if !self.domain => {
                    reply.ok = false;
                    reply.stderr =
                        "Bootstrap failed: 125: Domain does not support specified action".into();
                }
                "bootstrap" => {
                    assert_eq!(self.state.get(), None, "launchd refuses a loaded agent");
                    self.state.set(Some("running"));
                }
                _ => {}
            }
            Ok(reply)
        };
        act(&Launchd {
            run: &run,
            home: self.home.clone(),
            uid: 501,
        })
    }

    fn install(&self) -> Result<Installed, String> {
        self.with(|manager| manager.install(Path::new("/omp-pulse"), &definition(), None))
    }
}

/// `bootstrap` fails for a loaded agent, and the `load -w` that followed
/// always claimed success: the new definition never took effect.
#[test]
fn a_running_agent_keeps_running_and_a_failing_one_is_loaded_again() {
    let running = Fake::new("launchd-running", Some("running"));
    assert!(!running.install().unwrap().started);
    assert!(running.calls.borrow().is_empty());
    assert!(running.with(|manager| manager.plist().is_file()));

    let failing = Fake::new("launchd-failing", Some("spawn scheduled"));
    assert!(failing.install().unwrap().started);
    assert_eq!(*failing.calls.borrow(), ["bootout", "enable", "bootstrap"]);

    let absent = Fake::new("launchd-absent", None);
    assert!(absent.install().unwrap().started);
    assert_eq!(*absent.calls.borrow(), ["enable", "bootstrap"]);
}

/// Over ssh to a Mac that nobody is logged in to, setup waited twenty seconds
/// and said that Pulse wasn't answering.
#[test]
fn a_mac_without_a_login_at_its_screen_is_named_as_the_reason() {
    let fake = Fake {
        domain: false,
        ..Fake::new("launchd-ssh", None)
    };
    let error = fake.install().unwrap_err();
    assert!(error.contains("logged in at this Mac's own screen"));
    assert!(error.contains("omp-pulse serve"));
}

#[test]
fn a_restart_loads_the_agent_again_so_that_changes_apply() {
    let fake = Fake::new("launchd-restart", Some("running"));
    fake.with(|manager| manager.restart()).unwrap();
    assert_eq!(*fake.calls.borrow(), ["bootout", "enable", "bootstrap"]);
}

#[test]
fn an_agent_is_read_back_with_what_was_added_by_hand() {
    let fake = Fake::new("launchd-read", Some("running"));
    fake.install().unwrap();
    let converted = serde_json::json!({
        "ProgramArguments": ["/omp-pulse", "serve", "--port", "7682", "--state-dir", "/state"],
        "EnvironmentVariables": {"RUST_LOG": "debug", "XDG_STATE_HOME": "/Users/a&b/state"},
    });
    let run = |command: &str, args: &[&str]| {
        let stdout = if command == "plutil" {
            converted.to_string()
        } else {
            assert_eq!(args[0], "print");
            "state = running\n".into()
        };
        Ok(Reply {
            ok: true,
            stdout,
            ..Default::default()
        })
    };
    let manager = Launchd {
        run: &run,
        home: fake.home.clone(),
        uid: 501,
    };
    let service = manager.registered().unwrap().unwrap();
    assert!(service.running);
    assert_eq!(service.state_dir, Path::new("/state"));
    assert_eq!(service.definition.serve.port, Some(7682));
    assert_eq!(service.definition.by_hand, definition().by_hand);
    assert_eq!(service.definition.carried, definition().carried);
}
