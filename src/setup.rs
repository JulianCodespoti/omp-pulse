//! The part of `omp-pulse setup` that reaches outside Pulse's own files:
//! start the background service and create the HTTPS address, so one command
//! ends at a QR code a phone can use.
//!
//! Setup used to stop after writing its config and leave `service install`,
//! `tailscale serve` and `pair` to be typed one by one. Each could fail
//! without the next one noticing, and the QR code printed first pointed at a
//! daemon that was not running yet.
//!
//! The steps are decided here from what the machine reports, so a second run
//! does only what is still missing. The machine is a trait so every case can
//! be tested without a service manager or a tailnet.

use std::io::{Error, ErrorKind};
use std::net::{TcpListener, TcpStream, ToSocketAddrs as _};
use std::time::Duration;

use crate::cli::{authority, local_authority};
use crate::tailscale::Https;

/// What the user allowed on the command line.
#[derive(Debug, Clone, Copy)]
pub struct Choices {
    pub service: bool,
    pub https: bool,
    /// Go ahead without asking.
    pub yes: bool,
}

/// Who has the address that Pulse is meant to use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Port {
    Free,
    /// This user's own daemon, which accepts this user's credential.
    Pulse,
    /// This user's own daemon, but it gave no usable answer.
    Silent {
        pid: u32,
    },
    /// Another program. `spare` is a free port near it.
    Taken {
        spare: Option<u16>,
    },
    /// Nobody can listen there, for this reason.
    Unusable(String),
}

impl Port {
    /// Why Pulse can't have this address, or `None` when it can. `retry` is
    /// the command to run again with another one.
    pub fn obstacle(&self, host: &str, port: u16, retry: &str) -> Option<String> {
        let address = authority(host, port);
        Some(match self {
            Self::Free | Self::Pulse => return None,
            Self::Silent { pid } => format!(
                "Pulse is running on {address} (process {pid}), but it didn't answer or didn't \
                 accept this computer's credential.\n\
                 If it has only just started, run this again in a moment. If it was started with \
                 a token of its own, set OMP_PULSE_TOKEN to the same one here."
            ),
            Self::Taken { spare } => {
                let other = spare.map_or("PORT".to_string(), |spare| spare.to_string());
                format!(
                    "Port {port} is already used by another program on this computer, so Pulse \
                     can't use it. Nothing was started.\n\
                     To give Pulse another port, run:\n  {retry} --port {other}"
                )
            }
            Self::Unusable(why) => format!(
                "Pulse can't listen on {address}: {why}\n\
                 To give it another address or port, run:\n  {retry} --bind ADDRESS --port PORT"
            ),
        })
    }
}

/// Try an address the way the daemon will.
pub fn probe(host: &str, port: u16) -> Port {
    let attempt = |port: u16| -> Result<(), Error> {
        TcpListener::bind((host, port))?;
        // On macOS and Windows that works beside a program which listens on
        // every address, and it gets the connections while Pulse is away.
        let answered = local_authority(host, port)
            .to_socket_addrs()?
            .any(|address| {
                TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_ok()
            });
        if answered {
            return Err(ErrorKind::AddrInUse.into());
        }
        Ok(())
    };
    match attempt(port) {
        Ok(()) => Port::Free,
        Err(e) if e.kind() == ErrorKind::AddrInUse => Port::Taken {
            spare: (1..=50)
                .filter_map(|step| port.checked_add(step))
                .find(|port| attempt(*port).is_ok()),
        },
        Err(e) => Port::Unusable(e.to_string()),
    }
}

/// The computer being set up.
pub trait Machine {
    /// Someone is at the terminal to answer a question.
    fn can_ask(&self) -> bool;
    fn ask(&self, question: &str) -> bool;
    /// The host and port Pulse is meant to use, or has.
    fn address(&self) -> (String, u16);
    fn port(&self) -> Port;
    /// Wait for a new service to say [`Port::Pulse`].
    fn answers_soon(&self) -> bool;
    fn service_supported(&self) -> bool;
    /// The daemon that is running is the background service's.
    fn service_running(&self) -> bool;
    fn install_service(&self) -> Result<(), String>;
    /// Where the service's log is.
    fn log(&self) -> String;
    fn https(&self) -> Https;
    fn serve_https(&self) -> Https;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Background {
    AlreadyRunning,
    /// Running, but only as long as the terminal or program that started it.
    Foreground,
    Started,
    /// Declined, skipped, or nobody was there to ask.
    NotStarted,
    /// This system has no service manager Pulse can use.
    Unsupported,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Outcome {
    pub background: Background,
    pub https: Https,
}

/// Do what is still missing, asking once.
pub fn finish(machine: &dyn Machine, choices: Choices) -> Result<Outcome, String> {
    let port = machine.port();
    let (host, number) = machine.address();
    // INVARIANT: this comes before every step. With another program on the
    // port, the service failed and restarted for ever, and the HTTPS address
    // gave that program to the whole Tailscale network.
    if let Some(obstacle) = port.obstacle(&host, number, "omp-pulse setup") {
        return Err(obstacle);
    }
    let mut outcome = Outcome {
        background: match (port, machine.service_supported()) {
            (Port::Pulse, true) if !machine.service_running() => Background::Foreground,
            (Port::Pulse, _) => Background::AlreadyRunning,
            (_, true) => Background::NotStarted,
            (_, false) => Background::Unsupported,
        },
        https: machine.https(),
    };
    let start = choices.service && outcome.background == Background::NotStarted;
    let serve = choices.https && outcome.https == Https::Available;
    if !start && !serve {
        return Ok(outcome);
    }
    if !choices.yes && !(machine.can_ask() && machine.ask(&question(start, serve))) {
        return Ok(outcome);
    }
    if start {
        machine.install_service()?;
        if !machine.answers_soon() {
            return Err(format!(
                "Pulse was added as a background service, but it isn't answering.\n\
                 Its log says why:\n  {}\n\
                 `omp-pulse doctor` checks the whole setup. Then run `omp-pulse setup` again.",
                machine.log()
            ));
        }
        outcome.background = Background::Started;
    }
    if serve {
        outcome.https = machine.serve_https();
    }
    Ok(outcome)
}

fn question(start: bool, serve: bool) -> String {
    let mut text = String::from("Setup will now:\n");
    if start {
        text.push_str("  - start Pulse in the background, now and each time you log in\n");
    }
    if serve {
        text.push_str(
            "  - give Pulse a private HTTPS address that only devices on your Tailscale network can open\n",
        );
    }
    text.push_str("Go ahead?");
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    const ORIGIN: &str = "https://desk.tail1.ts.net/";

    struct Fake {
        terminal: bool,
        answer: bool,
        port: RefCell<Port>,
        service_works: bool,
        by_service: Cell<bool>,
        supported: bool,
        https: RefCell<Https>,
        did: RefCell<Vec<&'static str>>,
        asked: RefCell<Vec<String>>,
    }

    impl Fake {
        fn fresh() -> Self {
            Self {
                terminal: true,
                answer: true,
                port: RefCell::new(Port::Free),
                service_works: true,
                by_service: Cell::new(false),
                supported: true,
                https: RefCell::new(Https::Available),
                did: RefCell::default(),
                asked: RefCell::default(),
            }
        }

        fn run(&self, choices: Choices) -> Result<Outcome, String> {
            finish(self, choices)
        }
    }

    impl Machine for Fake {
        fn can_ask(&self) -> bool {
            self.terminal
        }
        fn ask(&self, question: &str) -> bool {
            self.asked.borrow_mut().push(question.to_string());
            self.answer
        }
        fn address(&self) -> (String, u16) {
            ("127.0.0.1".into(), 7681)
        }
        fn port(&self) -> Port {
            self.port.borrow().clone()
        }
        fn answers_soon(&self) -> bool {
            self.port() == Port::Pulse
        }
        fn service_supported(&self) -> bool {
            self.supported
        }
        fn service_running(&self) -> bool {
            self.by_service.get()
        }
        fn install_service(&self) -> Result<(), String> {
            self.did.borrow_mut().push("service");
            if self.service_works {
                self.by_service.set(true);
                *self.port.borrow_mut() = Port::Pulse;
            }
            Ok(())
        }
        fn log(&self) -> String {
            "/logs/service.log".into()
        }
        fn https(&self) -> Https {
            self.https.borrow().clone()
        }
        fn serve_https(&self) -> Https {
            self.did.borrow_mut().push("serve");
            *self.https.borrow_mut() = Https::Ready(ORIGIN.into());
            self.https()
        }
    }

    const ALL: Choices = Choices {
        service: true,
        https: true,
        yes: false,
    };

    #[test]
    fn a_first_run_asks_once_then_does_both_and_a_second_run_does_nothing() {
        let fake = Fake::fresh();
        let done = fake.run(ALL).unwrap();
        assert_eq!(
            done,
            Outcome {
                background: Background::Started,
                https: Https::Ready(ORIGIN.into())
            }
        );
        assert_eq!(*fake.did.borrow(), ["service", "serve"]);
        assert_eq!(fake.asked.borrow().len(), 1);

        let again = fake.run(ALL).unwrap();
        assert_eq!(again.background, Background::AlreadyRunning);
        assert_eq!(again.https.origin(), Some(ORIGIN));
        assert_eq!(
            *fake.did.borrow(),
            ["service", "serve"],
            "nothing is repeated"
        );
        assert_eq!(fake.asked.borrow().len(), 1, "nothing is asked again");
    }

    #[test]
    fn declining_or_having_no_terminal_changes_nothing() {
        for (terminal, questions) in [(true, 1), (false, 0)] {
            let fake = Fake {
                terminal,
                answer: false,
                ..Fake::fresh()
            };
            let left = fake.run(ALL).unwrap();
            assert_eq!(
                left,
                Outcome {
                    background: Background::NotStarted,
                    https: Https::Available
                }
            );
            assert!(fake.did.borrow().is_empty());
            assert_eq!(fake.asked.borrow().len(), questions);
        }
    }

    #[test]
    fn yes_needs_no_terminal_and_the_skips_are_obeyed() {
        for (service, https, expected) in [
            (true, true, vec!["service", "serve"]),
            (false, true, vec!["serve"]),
            (true, false, vec!["service"]),
            (false, false, vec![]),
        ] {
            let fake = Fake {
                terminal: false,
                ..Fake::fresh()
            };
            fake.run(Choices {
                service,
                https,
                yes: true,
            })
            .unwrap();
            assert_eq!(*fake.did.borrow(), expected);
            assert!(fake.asked.borrow().is_empty());
        }
    }

    #[test]
    fn the_question_names_only_what_will_change() {
        let fake = Fake {
            https: RefCell::new(Https::SignedOut),
            ..Fake::fresh()
        };
        let done = fake.run(ALL).unwrap();
        assert_eq!(
            done.https,
            Https::SignedOut,
            "an obstacle is reported, not worked around"
        );
        assert_eq!(*fake.did.borrow(), ["service"]);
        assert!(!fake.asked.borrow()[0].contains("HTTPS"));
    }

    #[test]
    fn an_address_that_serves_something_else_is_never_replaced() {
        let taken = Https::Taken {
            origin: ORIGIN.into(),
            target: "http://127.0.0.1:3000".into(),
            spare_port: 8443,
        };
        let fake = Fake {
            https: RefCell::new(taken.clone()),
            ..Fake::fresh()
        };
        let done = fake.run(Choices { yes: true, ..ALL }).unwrap();
        assert_eq!(done.https, taken);
        assert_eq!(*fake.did.borrow(), ["service"]);
    }

    /// The other program was published to the whole tailnet, and the service
    /// failed and restarted for ever beside it.
    #[test]
    fn nothing_is_started_or_published_while_another_program_has_the_port() {
        for (supported, service) in [(true, true), (true, false), (false, true)] {
            for port in [
                Port::Taken { spare: Some(7682) },
                Port::Silent { pid: 42 },
                Port::Unusable("no such address".into()),
            ] {
                let fake = Fake {
                    port: RefCell::new(port),
                    supported,
                    ..Fake::fresh()
                };
                let choices = Choices {
                    service,
                    https: true,
                    yes: true,
                };
                assert!(fake.run(choices).is_err());
                assert!(fake.did.borrow().is_empty());
            }
        }
        let error = Port::Taken { spare: Some(7682) }
            .obstacle("127.0.0.1", 7681, "omp-pulse setup")
            .unwrap();
        assert!(error.contains("Port 7681 is already used by another program"));
        assert!(error.contains("omp-pulse setup --port 7682"));
    }

    #[test]
    fn a_port_is_tried_the_way_the_daemon_would_use_it() {
        let other = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = other.local_addr().unwrap().port();
        for host in ["127.0.0.1", "0.0.0.0"] {
            let found = probe(host, port);
            assert!(
                matches!(found, Port::Taken { spare } if spare != Some(port)),
                "{host}: {found:?}"
            );
        }
        // What the config names after this computer moved to another network.
        assert!(matches!(probe("192.0.2.1", 0), Port::Unusable(_)));
    }

    /// "Pulse is running" was all setup said about an open `omp-pulse serve`,
    /// which ends with its terminal.
    #[test]
    fn a_daemon_in_a_terminal_is_told_apart_from_the_service() {
        let open = |supported| {
            let fake = Fake {
                port: RefCell::new(Port::Pulse),
                supported,
                ..Fake::fresh()
            };
            let done = fake.run(Choices { yes: true, ..ALL }).unwrap();
            assert_eq!(*fake.did.borrow(), ["serve"], "a second daemon is no help");
            done.background
        };
        assert_eq!(open(true), Background::Foreground);
        // In a container or on a phone, nothing else could run it.
        assert_eq!(open(false), Background::AlreadyRunning);
    }

    #[test]
    fn a_service_that_does_not_answer_stops_setup_before_the_address() {
        let fake = Fake {
            service_works: false,
            ..Fake::fresh()
        };
        let error = fake.run(ALL).unwrap_err();
        assert!(error.contains("isn't answering"));
        assert!(error.contains("/logs/service.log"));
        assert_eq!(*fake.did.borrow(), ["service"]);
    }

    #[test]
    fn a_system_without_a_service_manager_still_gets_its_address() {
        let fake = Fake {
            supported: false,
            ..Fake::fresh()
        };
        let done = fake.run(ALL).unwrap();
        assert_eq!(done.background, Background::Unsupported);
        assert_eq!(*fake.did.borrow(), ["serve"]);
    }
}
