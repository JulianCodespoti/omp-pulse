use std::cell::{Cell, RefCell};

use clap::Parser as _;

use super::super::Reply;
use super::super::tests::vars;
use super::*;
use crate::cli::{Cli, Command, ServeArgs, ServiceArgs, ServiceCommand};
use crate::paths::testenv::scratch;

const USER: &str = "S-1-5-21-1-2-3-1001";

fn definition() -> Definition {
    Definition {
        serve: ServeArgs {
            bind: Some("127.0.0.1".into()),
            port: Some(7682),
            state_dir: Some(r"C:\Users\Jü 日本 & B\100%\omp-pulse\".into()),
            ..Default::default()
        },
        carried: vars(&[("OMP_PROFILE", ""), ("PI_CONFIG_DIR", "my work")]),
        by_hand: Vec::new(),
    }
}

/// A Task Scheduler that keeps the XML it is given.
struct Fake {
    scratch: PathBuf,
    task: RefCell<Option<String>>,
    running: Cell<bool>,
    refuses: Cell<bool>,
    calls: RefCell<Vec<String>>,
}

impl Fake {
    fn new(name: &str) -> Self {
        Self {
            scratch: scratch(name),
            task: RefCell::default(),
            running: Cell::new(false),
            refuses: Cell::new(false),
            calls: RefCell::default(),
        }
    }

    fn with<T>(&self, act: impl FnOnce(&TaskScheduler) -> T) -> T {
        let run = |command: &str, args: &[&str]| {
            assert_eq!((command, args[1], args[2]), ("schtasks", "/TN", TASK));
            let mut reply = Reply {
                ok: self.task.borrow().is_some(),
                ..Default::default()
            };
            match args {
                ["/Query", .., "/XML"] => {
                    // The real one prints in the console's code page and puts
                    // `?` for a letter that it doesn't have.
                    let printed = |c: char| if c.is_ascii() { c } else { '?' };
                    let task = self.task.borrow();
                    reply.stdout = task
                        .iter()
                        .flat_map(|xml| xml.chars())
                        .map(printed)
                        .collect();
                }
                ["/Query", ..] => {
                    let result = if self.running.get() { "267009" } else { "0" };
                    reply.stdout = format!("Letztes Ergebnis:  {result}\n");
                }
                [change, ..] => {
                    self.calls.borrow_mut().push(change.to_string());
                    if self.refuses.get() {
                        reply.ok = false;
                        reply.stderr = "ERROR: Access is denied.".into();
                        return Ok(reply);
                    }
                    match *change {
                        "/Create" => {
                            let bytes = std::fs::read(args[4]).unwrap();
                            let units: Vec<u16> = bytes
                                .chunks(2)
                                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                                .collect();
                            let text = String::from_utf16(&units).unwrap();
                            let text = text.strip_prefix('\u{feff}').expect("a byte order mark");
                            *self.task.borrow_mut() = Some(text.to_string());
                            reply.ok = true;
                        }
                        "/Run" => self.running.set(true),
                        "/End" => self.running.set(false),
                        "/Delete" => *self.task.borrow_mut() = None,
                        other => panic!("unexpected {other}"),
                    }
                }
                [] => unreachable!(),
            }
            Ok(reply)
        };
        act(&TaskScheduler {
            run: &run,
            user: Some(USER.into()),
            scratch: self.scratch.clone(),
        })
    }

    fn install(&self) -> Result<Installed, String> {
        self.with(|manager| {
            let current = manager.registered().unwrap();
            manager.install(
                Path::new(r"C:\Pulse\omp-pulse.exe"),
                &definition(),
                current.as_ref(),
            )
        })
    }
}

/// `/SC ONLOGON` names no user, and Windows lets only administrators register
/// such a trigger: setup never finished in an ordinary terminal.
#[test]
fn the_task_belongs_to_one_user_and_runs_until_they_sign_out() {
    let fake = Fake::new("task-xml");
    assert!(fake.install().unwrap().started);
    assert_eq!(*fake.calls.borrow(), ["/Create", "/Run"]);
    let xml = fake.task.borrow().clone().unwrap();
    let element = |name: &str| {
        let (_, rest) = xml.split_once(&format!("<{name}>")).expect(name);
        let (value, _) = rest.split_once(&format!("</{name}>")).expect(name);
        value.to_string()
    };
    for owner in ["LogonTrigger", "Principals"] {
        assert!(
            element(owner).contains(&format!("<UserId>{USER}</UserId>")),
            "{owner}"
        );
    }
    assert_eq!(element("RunLevel"), "LeastPrivilege");
    // The defaults: not on battery, and never longer than three days.
    assert_eq!(element("DisallowStartIfOnBatteries"), "false");
    assert_eq!(element("StopIfGoingOnBatteries"), "false");
    assert_eq!(element("ExecutionTimeLimit"), "PT0S");
    assert!(element("RestartOnFailure").contains("<Interval>PT1M</Interval>"));
    let left: Vec<_> = std::fs::read_dir(&fake.scratch).unwrap().collect();
    assert!(left.is_empty(), "{left:?}");
}

#[test]
fn a_task_is_read_back_as_it_was_written() {
    let fake = Fake::new("task-read");
    let registered = || fake.with(|manager| manager.registered()).unwrap();
    assert_eq!(registered(), None);
    fake.install().unwrap();
    let service = registered().unwrap();
    assert!(service.running);
    assert_eq!(service.definition, definition());
    assert_eq!(Some(service.state_dir), definition().serve.state_dir);

    // The program that the task starts reads the same.
    let xml = fake.task.borrow().clone().unwrap();
    let (_, rest) = xml.split_once("<Arguments>").unwrap();
    let (line, _) = rest.split_once("</Arguments>").unwrap();
    let words = split_arguments(&xml_unescape(line)).into_iter();
    let cli = Cli::parse_from(supervisor::arguments(
        std::iter::once("omp-pulse".into()).chain(words.map(OsString::from)),
    ));
    let Some(Command::Service(ServiceArgs {
        command: ServiceCommand::Run(args),
    })) = cli.command
    else {
        panic!("{line}");
    };
    assert_eq!(args.serve, definition().serve);
    assert_eq!(args.env, ["OMP_PROFILE=", "PI_CONFIG_DIR=my work"]);

    // The task that versions up to 0.4.1 registered.
    *fake.task.borrow_mut() = Some(
        "<Exec><Command>\"C:\\Pulse\\omp-pulse.exe\"</Command>\n\
         <Arguments>serve --bind 192.168.1.5 --port 9000</Arguments></Exec>"
            .into(),
    );
    let old = registered().unwrap().definition.serve;
    assert_eq!(
        (old.bind.as_deref(), old.port),
        (Some("192.168.1.5"), Some(9000))
    );
}

#[test]
fn a_running_task_is_updated_and_not_restarted() {
    let fake = Fake::new("task-running");
    fake.install().unwrap();
    fake.calls.borrow_mut().clear();
    assert!(!fake.install().unwrap().started);
    assert_eq!(*fake.calls.borrow(), ["/Create"]);
    fake.with(|manager| manager.restart()).unwrap();
    assert_eq!(*fake.calls.borrow(), ["/Create", "/End", "/Run"]);
}

/// Deleting the task left Pulse running, and with it the port taken.
#[test]
fn removing_the_task_ends_pulse_first() {
    let fake = Fake::new("task-remove");
    fake.install().unwrap();
    fake.calls.borrow_mut().clear();
    fake.with(|manager| manager.uninstall()).unwrap();
    assert_eq!(*fake.calls.borrow(), ["/End", "/Delete"]);
    // Nothing is left to remove, and that is fine.
    fake.with(|manager| manager.uninstall()).unwrap();
    assert_eq!(*fake.calls.borrow(), ["/End", "/Delete"]);
}

#[test]
fn a_refusal_says_how_to_remove_an_administrators_task() {
    let fake = Fake::new("task-refused");
    fake.refuses.set(true);
    let error = fake.install().unwrap_err();
    assert!(error.contains("Access is denied"));
    assert!(error.contains("schtasks /Delete /TN OmpPulse /F"));
}

#[test]
fn arguments_survive_the_way_windows_splits_a_command_line() {
    let words = [
        r"C:\plain\path",
        r"C:\with space\",
        r#"say "hi""#,
        r#"C:\ends in slashes\\"quoted"#,
        "",
        "a=b c",
    ];
    let line = words.map(quote_argument).join(" ");
    assert!(line.contains(r#""C:\with space\\""#), "{line}");
    assert_eq!(split_arguments(&line), words);
}
