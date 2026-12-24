//! What the Windows logon task starts: the daemon, without a window.
//!
//! A program with a console gets a window at every logon, and closing that
//! window ended Pulse with every turn in it. The daemon can't simply let go of
//! its console, because each omp it starts would then open a window of its
//! own. So this process lets go of its console and runs the daemon with a
//! hidden one, which those omp processes share.
//!
//! It does two more things the task can't. Task Scheduler repeats a start that
//! failed, not a program that failed, so the daemon is restarted here. And
//! ending the task ends this process only, so a job object takes the daemon and
//! its omp processes along.

use std::ffi::OsString;
use std::fs::File;
use std::path::Path;

use super::task_scheduler::unescaped;

/// The command line that the task gives this program, back from the ASCII it is
/// registered in. Any other command line stays as it is.
pub fn arguments(argv: impl Iterator<Item = OsString>) -> Vec<OsString> {
    let mut argv: Vec<OsString> = argv.collect();
    if matches!(argv.get(1..3), Some([service, run]) if service == "service" && run == "run") {
        for word in &mut argv[3..] {
            if let Some(text) = word.to_str().map(unescaped) {
                *word = text.into();
            }
        }
    }
    argv
}

/// The daemon's log. Its folder used to be named in every message and stay
/// empty, because a task's output goes nowhere.
fn open_log(dir: &Path, limit: u64) -> std::io::Result<File> {
    let file = dir.join("service.log");
    if std::fs::metadata(&file).is_ok_and(|log| log.len() > limit) {
        std::fs::rename(&file, dir.join("service.old.log"))?;
    }
    File::options().create(true).append(true).open(&file)
}

#[cfg(windows)]
pub use windows::{keep_output, run};

#[cfg(windows)]
mod windows {
    use std::os::windows::io::{AsRawHandle as _, FromRawHandle as _, OwnedHandle};
    use std::os::windows::process::CommandExt as _;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};
    use windows_sys::Win32::System::Console::{
        FreeConsole, GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };
    use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, GetCurrentProcess};

    use super::{Path, open_log};
    use crate::cli::BackgroundArgs;

    /// Past this size the log starts again, with the previous one kept beside it.
    const LOG_LIMIT: u64 = 5 * 1024 * 1024;
    /// Between two starts of a daemon that failed.
    const PAUSE: Duration = Duration::from_secs(5);

    /// Keep this process's own output from the programs that it starts.
    ///
    /// Windows gives a program every inheritable handle of the one that starts
    /// it, also when its output goes elsewhere. A Tern window that Pulse had
    /// opened so held the daemon's log after the daemon was gone, and the shell
    /// that starts Pulse with `>> daemon.log` could not open that file again:
    /// Pulse stayed down after an update. A program that is to share the output
    /// still does, because std gives it a copy of the handle.
    pub fn keep_output() {
        for output in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            // SAFETY: neither call has a precondition. One without a handle
            // fails, and then there is nothing to keep.
            unsafe { SetHandleInformation(GetStdHandle(output), HANDLE_FLAG_INHERIT, 0) };
        }
    }

    /// Run the daemon until it ends by itself.
    pub fn run(args: &BackgroundArgs, log_dir: &Path) -> Result<(), String> {
        // SAFETY: it takes no arguments, and only fails without a console.
        unsafe { FreeConsole() };
        let _ends_with_us = own_job().map_err(|e| format!("cannot create a job object: {e}"))?;
        let exe =
            std::env::current_exe().map_err(|e| format!("cannot find this program's path: {e}"))?;
        std::fs::create_dir_all(log_dir)
            .map_err(|e| format!("cannot create {}: {e}", log_dir.display()))?;
        loop {
            let log = open_log(log_dir, LOG_LIMIT)
                .and_then(|log| Ok((log.try_clone()?, log)))
                .map_err(|e| format!("cannot write a log in {}: {e}", log_dir.display()))?;
            let ended = Command::new(&exe)
                .args(args.serve.argv())
                .envs(args.env.iter().filter_map(|pair| pair.split_once('=')))
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(log.0)
                .stderr(log.1)
                .status();
            if ended.is_ok_and(|status| status.success()) {
                return Ok(());
            }
            std::thread::sleep(PAUSE);
        }
    }

    /// Put this process, and so everything it starts, into a job that Windows
    /// ends when the returned handle goes, which is when this process does.
    fn own_job() -> std::io::Result<OwnedHandle> {
        // SAFETY: both pointers may be null: default security and no name.
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: the handle is valid, ours alone and closed nowhere else.
        let job = unsafe { OwnedHandle::from_raw_handle(job) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the information class matches the struct, whose size is given.
        let joined = unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of_val(&limits) as u32,
            ) != 0
                && AssignProcessToJobObject(job.as_raw_handle(), GetCurrentProcess()) != 0
        };
        if joined {
            Ok(job)
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::open_log;
    use std::io::Write as _;

    #[test]
    fn a_long_log_starts_again_and_keeps_the_previous_one() {
        let dir = crate::paths::testenv::scratch("service-log");
        for line in ["first", "second", "third"] {
            writeln!(open_log(&dir, 8).unwrap(), "{line}").unwrap();
        }
        let read = |name: &str| std::fs::read_to_string(dir.join(name)).unwrap();
        assert_eq!(read("service.old.log"), "first\nsecond\n");
        assert_eq!(read("service.log"), "third\n");
    }
}
