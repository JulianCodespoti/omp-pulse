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

use crate::tailscale::Https;

/// What the user allowed on the command line.
#[derive(Debug, Clone, Copy)]
pub struct Choices {
    pub service: bool,
    pub https: bool,
    /// Go ahead without asking.
    pub yes: bool,
}

/// The computer being set up.
pub trait Machine {
    /// Someone is at the terminal to answer a question.
    fn can_ask(&self) -> bool;
    fn ask(&self, question: &str) -> bool;
    /// A daemon answers at the planned address AND accepts this user's
    /// credential. Another program on the port, or a daemon started with
    /// different settings, does not count: its pairing codes would not work.
    fn answering(&self) -> bool;
    /// Like [`Self::answering`], allowing a new service time to start.
    fn answers_soon(&self) -> bool;
    fn service_supported(&self) -> bool;
    fn install_service(&self) -> Result<(), String>;
    fn https(&self) -> Https;
    fn serve_https(&self) -> Https;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Background {
    AlreadyRunning,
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
    let mut outcome = Outcome {
        background: if machine.answering() {
            Background::AlreadyRunning
        } else if machine.service_supported() {
            Background::NotStarted
        } else {
            Background::Unsupported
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
            return Err(
                "Pulse was added as a background service, but it isn't answering.\n\
                 Run `omp-pulse serve` to see the error here, or `omp-pulse doctor` to check \
                 the whole setup. Then run `omp-pulse setup` again."
                    .to_string(),
            );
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
        running: Cell<bool>,
        service_works: bool,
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
                running: Cell::new(false),
                service_works: true,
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
        fn answering(&self) -> bool {
            self.running.get()
        }
        fn answers_soon(&self) -> bool {
            self.running.get()
        }
        fn service_supported(&self) -> bool {
            self.supported
        }
        fn install_service(&self) -> Result<(), String> {
            self.did.borrow_mut().push("service");
            self.running.set(self.service_works);
            Ok(())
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

    #[test]
    fn a_service_that_does_not_answer_stops_setup_before_the_address() {
        let fake = Fake {
            service_works: false,
            ..Fake::fresh()
        };
        let error = fake.run(ALL).unwrap_err();
        assert!(error.contains("isn't answering"));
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
