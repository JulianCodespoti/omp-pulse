use super::*;
use crate::paths::testenv::scratch;
use crate::server::device_auth::DeviceRole;

/// The variable list of a definition, from readable literals.
pub(super) fn vars(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect()
}

fn service(state_dir: &Path, config_dir: &Path, definition: Definition) -> Registered {
    Registered {
        definition,
        running: true,
        state_dir: state_dir.to_path_buf(),
        config_dir: config_dir.to_path_buf(),
        detail: String::new(),
    }
}

/// A state folder as setup leaves it, with one phone paired to it or none.
fn state_folder(dir: PathBuf, paired: bool) -> PathBuf {
    let devices = DeviceRegistry::open(&dir).unwrap();
    std::fs::write(dir.join("token"), "owner").unwrap();
    if paired {
        let code = devices.issue_pairing_code(DeviceRole::Admin, None).unwrap();
        devices.redeem_pairing_code(&code.code, None).unwrap();
    }
    dir
}

/// Upgrading from a terminal with an `XDG_STATE_HOME` the service never had
/// started Pulse with new keys, and every phone had to pair again.
#[test]
fn the_folder_that_holds_the_pairings_is_the_one_in_use() {
    let tmp = scratch("state-choice");
    let empty = tmp.join("nothing-here");
    let paired = state_folder(tmp.join("paired"), true);
    // What a migrated legacy token makes of a folder nobody ever used.
    let unpaired = state_folder(tmp.join("unpaired"), false);
    let other = state_folder(tmp.join("other"), true);

    assert_eq!(choose_state_dir(Some(&paired), &unpaired, &empty), paired);
    assert_eq!(choose_state_dir(Some(&unpaired), &empty, &paired), paired);
    // Installed before there was anything to choose from, or removed since.
    assert_eq!(choose_state_dir(None, &unpaired, &paired), paired);
    assert_eq!(choose_state_dir(None, &empty, &unpaired), unpaired);
    // Two with pairings: the service's are the ones phones use now.
    assert_eq!(choose_state_dir(Some(&paired), &other, &empty), paired);
    assert_eq!(choose_state_dir(None, &empty, &tmp.join("nor-here")), empty);

    // A registry nobody can read is still somebody's.
    std::fs::write(unpaired.join("devices.json"), "damaged").unwrap();
    assert_eq!(choose_state_dir(None, &empty, &unpaired), unpaired);

    // The daemon that runs from this terminal's own folder is the one meant.
    let here = serde_json::json!({
        "bind": "127.0.0.1", "port": 1, "pid": std::process::id(), "version": "", "build": "",
    });
    let running = state_folder(tmp.join("running"), false);
    std::fs::write(running.join("daemon.json"), here.to_string()).unwrap();
    assert_eq!(choose_state_dir(Some(&paired), &running, &empty), running);
}

#[test]
fn a_service_with_a_credential_is_not_moved_to_another_folder() {
    let tmp = scratch("state-kept");
    let has = state_folder(tmp.join("has"), false);
    let named = tmp.join("named");
    let at = |dir: &Path| service(dir, &tmp, Definition::default());
    assert!(keeps_its_state(&at(&has), &has).is_ok());
    assert!(keeps_its_state(&at(&has), &named).is_err());
    assert!(keeps_its_state(&at(&named), &has).is_ok());
}

/// A reinstall without flags put a service that had its own address back to
/// the one in the config file.
#[test]
fn a_reinstall_keeps_the_address_the_service_has() {
    let serve = ServeArgs {
        bind: Some("192.168.1.5".into()),
        port: Some(9000),
        ..Default::default()
    };
    let definition = Definition {
        serve,
        ..Default::default()
    };
    let current = service(Path::new("/state"), Path::new("/config"), definition);
    let config = || ("127.0.0.1".to_string(), 7681);
    assert_eq!(
        address((None, None), Some(&current), config()),
        ("192.168.1.5".to_string(), 9000)
    );
    assert_eq!(
        address((None, Some(8000)), Some(&current), config()),
        ("192.168.1.5".to_string(), 8000)
    );
    assert_eq!(address((None, None), None, config()), config());
}

#[test]
fn an_install_updates_what_it_took_from_a_terminal_and_nothing_else() {
    let tmp = scratch("definition-plan");
    let state = tmp.join("state");
    let current = service(
        &state,
        &tmp,
        Definition {
            serve: ServeArgs {
                omp_bin: Some("/opt/omp".into()),
                ..Default::default()
            },
            carried: vars(&[("OMP_PROFILE", "old"), ("XDG_DATA_HOME", "/data")]),
            by_hand: vars(&[("XDG_CACHE_HOME", "/kept"), ("RUST_LOG", "debug")]),
        },
    );
    let (plan, notes) = Definition::plan(
        Some(&current),
        ("127.0.0.1", 7681),
        &state,
        &tmp,
        vars(&[
            ("OMP_PROFILE", "new"),
            ("PI_CONFIG_DIR", "work"),
            ("XDG_CACHE_HOME", "/terminal"),
        ]),
    );
    assert_eq!(
        plan.carried,
        vars(&[
            ("OMP_PROFILE", "new"),
            // Not in this terminal, and still what omp was set up with.
            ("XDG_DATA_HOME", "/data"),
            ("PI_CONFIG_DIR", "work"),
        ])
    );
    assert_eq!(plan.by_hand, current.definition.by_hand);
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert!(notes[0].contains("XDG_CACHE_HOME") && notes[0].contains("/kept"));
    // Flags that were added by hand stay, and the folder is always spelled out.
    assert_eq!(plan.serve.omp_bin, Some("/opt/omp".into()));
    assert_eq!(plan.serve.state_dir, Some(state));
}

/// `XDG_CONFIG_HOME` moves Pulse's own config folder along with omp's.
#[test]
fn the_service_does_not_lose_its_settings_to_the_terminals_config_folder() {
    let tmp = scratch("definition-config");
    let (has, wants) = (tmp.join("has"), tmp.join("wants"));
    std::fs::create_dir_all(&has).unwrap();
    let current = service(&tmp, &has, Definition::default());
    let carries = || {
        let terminal = vars(&[("XDG_CONFIG_HOME", "/wants")]);
        let address = ("127.0.0.1", 7681);
        let (plan, notes) = Definition::plan(Some(&current), address, &tmp, &wants, terminal);
        assert_eq!(plan.carried.is_empty(), !notes.is_empty());
        !plan.carried.is_empty()
    };
    assert!(carries(), "there is nothing to lose yet");
    std::fs::write(has.join("config.toml"), "").unwrap();
    assert!(!carries());
}

/// Homebrew deletes the folder with the old version, and the service pointed
/// into it. Unix only: making a link needs a privilege on Windows.
#[cfg(unix)]
#[test]
fn the_service_starts_the_name_on_path_and_not_a_versioned_folder() {
    let tmp = scratch("name-on-path");
    let versioned = tmp.join("Cellar/omp-pulse/0.4.1/bin");
    let bin = tmp.join("bin");
    let another = tmp.join("another");
    for dir in [&versioned, &bin, &another] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let exe = versioned.join("omp-pulse");
    std::fs::write(&exe, "").unwrap();
    std::fs::write(another.join("omp-pulse"), "").unwrap();
    std::os::unix::fs::symlink(&exe, bin.join("omp-pulse")).unwrap();
    let path = std::env::join_paths([&another, &bin]).unwrap();
    assert_eq!(name_on_path(&exe, &path), Some(bin.join("omp-pulse")));
    assert_eq!(name_on_path(&exe, another.as_os_str()), None);
}
