//! omp's own ownership lease, the fourth layer of [`super::guard`].
//!
//! An omp holds one lease per session it writes and tells any other omp about
//! it (`get_session_lease`: 18.14.1, 19.4.11 and 19.8.9 have it, 18.10.4 does
//! not). It finds what no process scan can: a chat opened from inside a
//! running terminal omp, and an RPC omp that is not ours. Only an omp can ask,
//! so the child that is about to open the file does.
//!
//! "Held" is proof. "Free" is not, and no other check is skipped for it:
//! 18.14.1 takes the lease with its first write, 19.8.9 has called a held chat
//! free, and two omps with different state folders never see each other's
//! leases ([`warn_if_apart`]).

use serde_json::Value;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

/// Whether omp's answer to `get_session_lease` says `session_id` is held.
pub(crate) fn is_held(report: &Value, session_id: &str) -> bool {
    report["held"]
        .as_array()
        .is_some_and(|held| held.iter().any(|id| id == session_id))
}

/// Say once when the omp behind a new desktop link keeps its leases in another
/// folder than the daemon's agents. A login service does not get what a shell
/// profile exports, and then neither side knows which chats the other has open.
pub(crate) fn warn_if_apart(pid: i32) {
    static SAID: AtomicBool = AtomicBool::new(false);
    if SAID.load(Ordering::Relaxed) {
        return;
    }
    let ours = std::env::var_os(STATE_HOME);
    let Some(theirs) = state_home_of(pid) else {
        return;
    };
    if lease_folder(ours.as_deref()) != lease_folder(theirs.as_deref())
        && !SAID.swap(true, Ordering::Relaxed)
    {
        tracing::warn!(
            pid,
            terminal = ?theirs.unwrap_or_default(),
            daemon = ?ours.unwrap_or_default(),
            "omp in the terminal and omp-pulse's agents have different XDG_STATE_HOME folders, so omp cannot tell when both have the same chat open; set the terminal's value for the omp-pulse service"
        );
    }
}

const STATE_HOME: &str = "XDG_STATE_HOME";

/// `XDG_STATE_HOME` as the process has it. `None` when its environment cannot
/// be read.
fn state_home_of(pid: i32) -> Option<Option<OsString>> {
    let pid = Pid::from_u32(u32::try_from(pid).ok()?);
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing()
            .without_tasks()
            .with_environ(UpdateKind::Always),
    );
    let environ = sys.process(pid)?.environ();
    if environ.is_empty() {
        return None;
    }
    Some(environ.iter().find_map(|entry| {
        let entry = entry.to_str()?;
        let value = entry.strip_prefix(STATE_HOME)?.strip_prefix('=')?;
        Some(value.into())
    }))
}

/// Where omp keeps its leases (`dirs.ts` of 19.4.11 and 19.8.9): under the state
/// home if it has an `omp` folder, else under `~/.omp` (`None`).
fn lease_folder(state_home: Option<&OsStr>) -> Option<PathBuf> {
    let folder = Path::new(state_home?).join("omp");
    (folder.is_absolute() && folder.is_dir()).then_some(folder)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_an_explicit_held_counts() {
        let report = json!({"held": ["a"], "unknown": ["b"]});
        assert!(is_held(&report, "a"));
        for id in ["b", "c", ""] {
            assert!(!is_held(&report, id), "{id:?}");
        }
        for report in [
            json!({}),
            json!(null),
            json!({"held": "a"}),
            json!({"held": {"a": true}}),
        ] {
            assert!(!is_held(&report, "a"), "{report}");
        }
    }

    /// omp falls back to `~/.omp` until the state home has an `omp` folder, so
    /// a different value alone does not keep two omps apart.
    #[test]
    fn omps_are_apart_only_when_their_leases_land_in_different_folders() {
        let root = crate::paths::testenv::scratch("lease-folder");
        let (used, unused) = (root.join("used"), root.join("unused"));
        std::fs::create_dir_all(used.join("omp")).unwrap();
        std::fs::create_dir_all(&unused).unwrap();
        let folder = |path: &Path| lease_folder(Some(path.as_os_str()));
        assert_ne!(folder(&used), lease_folder(None));
        assert_eq!(folder(&unused), lease_folder(None));
        assert_eq!(lease_folder(Some(OsStr::new(""))), lease_folder(None));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_state_home_is_read_from_the_other_process() {
        use std::io::{Read as _, Write as _};
        use std::process::Stdio;
        let run = |value: Option<&str>| {
            let mut command = std::process::Command::new("cat");
            command.stdin(Stdio::piped()).stdout(Stdio::piped());
            command.env("PATH", env!("PATH")).env_remove(STATE_HOME);
            if let Some(value) = value {
                command.env(STATE_HOME, value);
            }
            let mut process = command.spawn().unwrap();
            // Its environment can be read once it runs, which this shows.
            process.stdin.as_mut().unwrap().write_all(b"x").unwrap();
            let echoed = process.stdout.as_mut().unwrap().read_exact(&mut [0]);
            echoed.unwrap();
            let read = state_home_of(process.id() as i32);
            process.kill().unwrap();
            process.wait().unwrap();
            read
        };
        assert_eq!(run(Some("/x/state")), Some(Some("/x/state".into())));
        assert_eq!(run(None), Some(None));
        assert_eq!(state_home_of(i32::MAX), None);
    }
}
