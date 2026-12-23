use std::cell::RefCell;

use super::super::tests::vars;
use super::super::{Reply, serve_args};
use super::*;
use crate::cli::ServeArgs;
use crate::paths::testenv::scratch;

/// The unit that versions up to 0.4.1 wrote.
const OLD_UNIT: &str = "\
[Unit]
Description=omp-pulse daemon (drive desktop omp sessions from your phone)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=\"/opt/omp-pulse\" serve --bind 192.168.1.5 --port 9000
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
";

fn definition(serve: ServeArgs) -> Definition {
    Definition {
        serve,
        ..Default::default()
    }
}

fn at(bind: &str, port: u16, state_dir: &str) -> ServeArgs {
    ServeArgs {
        bind: Some(bind.into()),
        port: Some(port),
        state_dir: Some(state_dir.into()),
        ..Default::default()
    }
}

/// A user manager with one unit, which reads units from `dir` only.
struct Fake {
    dir: PathBuf,
    active: bool,
    environment: String,
    daemon: Option<(String, Vec<(String, String)>)>,
    calls: RefCell<Vec<String>>,
}

impl Fake {
    fn new(dir: PathBuf) -> Self {
        std::fs::create_dir_all(&dir).unwrap();
        Self {
            dir,
            active: false,
            environment: String::new(),
            daemon: None,
            calls: RefCell::default(),
        }
    }

    fn unit(&self) -> PathBuf {
        self.dir.join(UNIT)
    }

    fn with<T>(&self, act: impl FnOnce(&Systemd) -> T) -> T {
        let run = |command: &str, args: &[&str]| {
            assert_eq!((command, args[0]), ("systemctl", "--user"));
            let loaded = self.unit().is_file();
            let stdout = match args[1..] {
                ["show", UNIT, ..] => format!(
                    "LoadState={}\nActiveState={}\nUnitFileState=enabled\nMainPID={}\n\
                     FragmentPath={}\nDropInPaths=\nEnvironment={}\n",
                    if loaded { "loaded" } else { "not-found" },
                    if self.active { "active" } else { "inactive" },
                    if self.active { 42 } else { 0 },
                    self.unit().display(),
                    self.environment,
                ),
                ["show", ..] => format!(
                    "UnitPath=/run/user/1/systemd/transient {} /etc/systemd/user\n",
                    self.dir.display()
                ),
                ["show-environment"] => "XDG_STATE_HOME=$'/of the/manager'\nHOME=/h\n".into(),
                _ => {
                    self.calls.borrow_mut().push(args[1..].join(" "));
                    String::new()
                }
            };
            Ok(Reply {
                ok: true,
                stdout,
                ..Default::default()
            })
        };
        let process = |pid| {
            assert_eq!(pid, 42);
            let (command, env) = self.daemon.clone()?;
            Some(Process {
                argv: words(&command),
                env,
            })
        };
        act(&Systemd {
            run: &run,
            process: &process,
            home: "/nowhere".into(),
        })
    }
}

#[test]
fn a_unit_starts_the_daemon_and_survives_every_character() {
    let serve = at("127.0.0.1", 7682, "/home/a b/100%/$HOME/say \"hi\"\\");
    let mut planned = definition(serve.clone());
    planned.carried = vars(&[("XDG_DATA_HOME", "/home/a b/100%"), ("OMP_PROFILE", "")]);
    let text = unit_text(Path::new("/opt/50% off/omp-pulse"), &planned, None);
    // systemd reads `%o` in a path as a specifier it doesn't know, and refuses
    // the whole unit.
    assert!(text.contains("\nExecStart=\"/opt/50%% off/omp-pulse\" serve --bind 127.0.0.1 "));
    assert!(text.contains("\nEnvironment=\"XDG_DATA_HOME=/home/a b/100%%\"\n"));
    assert!(text.contains("\nEnvironment=\"OMP_PROFILE=\"\n"));
    assert!(text.contains("\nRestart=on-failure\nRestartSec=2\n"));
    assert!(text.contains("\nWantedBy=default.target\n"));
    assert_eq!(serve_args(&exec_start(&text)), serve);
    assert_eq!(taken_names(&text), ["XDG_DATA_HOME", "OMP_PROFILE"]);
}

/// The configuration page tells people to add `Environment=` lines, and a
/// reinstall wrote the unit without them.
#[test]
fn an_update_changes_only_its_own_lines() {
    let edited = OLD_UNIT.replace(
        "Type=simple\n",
        "Type=simple\n# mine\nEnvironment=OMP_PULSE_WORKER_THREADS=4 A=b\nNice=5\n",
    );
    let mut first = definition(at("127.0.0.1", 7681, "/state"));
    first.carried = vars(&[("OMP_PROFILE", "one"), ("XDG_DATA_HOME", "/data")]);
    let installed = unit_text(Path::new("/new/omp-pulse"), &first, Some(&edited));
    assert_eq!(
        installed,
        edited.replace(
            "ExecStart=\"/opt/omp-pulse\" serve --bind 192.168.1.5 --port 9000\n",
            "# Taken from the terminal by omp-pulse: OMP_PROFILE XDG_DATA_HOME\n\
             Environment=\"OMP_PROFILE=one\"\n\
             Environment=\"XDG_DATA_HOME=/data\"\n\
             ExecStart=\"/new/omp-pulse\" serve --bind 127.0.0.1 --port 7681 --state-dir /state\n",
        )
    );
    let mut second = first.clone();
    second.carried = vars(&[("OMP_PROFILE", "two"), ("XDG_DATA_HOME", "/data")]);
    assert_eq!(
        unit_text(Path::new("/new/omp-pulse"), &second, Some(&installed)),
        installed.replace("OMP_PROFILE=one", "OMP_PROFILE=two")
    );
}

/// An active unit was "installed" with `enable --now`, which does nothing to
/// it, and reported as done. A restart would have ended every running turn.
#[test]
fn a_running_service_is_updated_and_not_restarted() {
    let tmp = scratch("systemd-install");
    let mut fake = Fake::new(tmp.join("systemd/user"));
    std::fs::write(fake.unit(), OLD_UNIT).unwrap();
    let planned = definition(at("127.0.0.1", 7681, "/state"));
    let install = |fake: &Fake| {
        fake.calls.borrow_mut().clear();
        fake.with(|manager| {
            let current = manager.registered().unwrap();
            manager.install(Path::new("/new/omp-pulse"), &planned, current.as_ref())
        })
        .unwrap()
    };

    fake.active = true;
    assert!(!install(&fake).started);
    assert_eq!(
        *fake.calls.borrow(),
        ["daemon-reload", &format!("enable {UNIT}")]
    );
    assert!(
        std::fs::read_to_string(fake.unit())
            .unwrap()
            .contains("/new/omp-pulse")
    );

    fake.active = false;
    assert!(install(&fake).started);
    assert_eq!(
        *fake.calls.borrow(),
        ["daemon-reload", &format!("enable --now {UNIT}")]
    );
}

/// With `XDG_CONFIG_HOME` set in the terminal only, the unit went to a folder
/// the manager doesn't read. Setup failed, or kept using the old unit.
#[test]
fn the_unit_goes_where_the_manager_reads_it() {
    let tmp = scratch("systemd-folder");
    let fake = Fake::new(tmp.join("of-the-manager/systemd/user"));
    let installed = fake.with(|manager| {
        let planned = definition(at("127.0.0.1", 7681, "/state"));
        manager.install(Path::new("/omp-pulse"), &planned, None)
    });
    assert_eq!(installed.unwrap().place, fake.unit().display().to_string());
    assert!(fake.unit().is_file());
}

/// Linux only: elsewhere Pulse's folders don't follow the XDG variables.
#[cfg(target_os = "linux")]
#[test]
fn a_service_is_read_back_with_the_folders_its_daemon_uses() {
    let tmp = scratch("systemd-registered");
    let mut fake = Fake::new(tmp.join("systemd/user"));
    let registered = |fake: &Fake| fake.with(|manager| manager.registered()).unwrap();
    assert_eq!(registered(&fake), None);

    // Stopped: the manager's own variables, then the unit's.
    std::fs::write(fake.unit(), OLD_UNIT).unwrap();
    let service = registered(&fake).unwrap();
    assert!(!service.running);
    assert_eq!(service.state_dir, Path::new("/of the/manager/omp-pulse"));
    assert_eq!(service.definition.serve.port, Some(9000));
    fake.environment = "\"XDG_STATE_HOME=/of the/unit\" RUST_LOG=debug".into();
    let service = registered(&fake).unwrap();
    assert_eq!(service.state_dir, Path::new("/of the/unit/omp-pulse"));
    assert_eq!(
        service.definition.by_hand[1],
        vars(&[("RUST_LOG", "debug")])[0]
    );

    // Running: what the daemon was started with, whatever the unit says now.
    fake.active = true;
    let command = "/opt/omp-pulse serve --port 9000".to_string();
    fake.daemon = Some((
        command.clone(),
        vars(&[
            ("XDG_STATE_HOME", "/daemon"),
            ("XDG_CONFIG_HOME", "/settings"),
        ]),
    ));
    let service = registered(&fake).unwrap();
    assert!(service.running);
    assert_eq!(service.state_dir, Path::new("/daemon/omp-pulse"));
    assert_eq!(service.config_dir, Path::new("/settings/omp-pulse"));
    fake.daemon = Some((format!("{command} --state-dir /named"), Vec::new()));
    assert_eq!(registered(&fake).unwrap().state_dir, Path::new("/named"));
}
