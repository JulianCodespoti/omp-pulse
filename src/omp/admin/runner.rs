//! Run omp's CLI with a bounded lifetime and capture, using its own argument
//! parser rather than a shell. Also supplies the provider login process setup.

use super::{AdminError, Result};
use serde::de::DeserializeOwned;
use std::{
    ffi::OsString,
    future::Future,
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::{Child, Command},
    sync::Semaphore,
    time::timeout,
};

const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_STDOUT: usize = 2 * 1024 * 1024;
const MAX_STDERR: usize = 64 * 1024;
const MAX_ERROR: usize = 4096;
// Large concurrent settings and discovery reads must not boot an unbounded
// number of omp processes on the phone.
const MAX_PROCESSES: usize = 3;
static PROCESSES: Semaphore = Semaphore::const_new(MAX_PROCESSES);

/// Whether an omp of a settings request is running.
#[cfg(unix)]
pub(crate) fn working() -> bool {
    PROCESSES.available_permits() < MAX_PROCESSES
}

pub(crate) trait Runner: Sync {
    fn run(&self, cwd: &Path, args: Vec<OsString>) -> impl Future<Output = Result<Vec<u8>>> + Send;
}

pub(crate) struct Cli<'a> {
    binary: &'a Path,
}

impl<'a> Cli<'a> {
    pub(crate) fn new(binary: &'a Path) -> Self {
        Self { binary }
    }

    pub(crate) fn binary(&self) -> Result<PathBuf> {
        // Resolve before changing cwd, so a relative PATH entry cannot choose
        // an executable from a project supplied by the phone.
        let absolute = std::path::absolute(self.binary)
            .map_err(|error| AdminError::io("Could not resolve the omp executable", error))?;
        let path = if absolute.is_file() || self.binary.components().count() != 1 {
            absolute
        } else if let Some(paths) = std::env::var_os("PATH") {
            std::env::split_paths(&paths)
                .filter_map(|directory| std::path::absolute(directory.join(self.binary)).ok())
                .find_map(resolve_executable)
                .unwrap_or(absolute)
        } else {
            absolute
        };
        let path = resolve_executable(path).ok_or_else(|| {
            AdminError::new("omp_unavailable", "The omp executable could not be found.")
        })?;
        // Windows' standard Command starts cmd.exe for batch files, which
        // would put phone-provided arguments through a shell after all.
        #[cfg(windows)]
        if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
        {
            return Err(AdminError::new(
                "omp_unavailable",
                "Use the native omp.exe for omp administration.",
            ));
        }
        Ok(path)
    }
}

fn resolve_executable(path: PathBuf) -> Option<PathBuf> {
    #[cfg(windows)]
    let path = if path.extension().is_none() && !path.is_file() {
        path.with_extension("exe")
    } else {
        path
    };
    path.is_file().then_some(path)
}

impl Runner for Cli<'_> {
    async fn run(&self, cwd: &Path, args: Vec<OsString>) -> Result<Vec<u8>> {
        let operation = async {
            let _slot = PROCESSES.acquire().await.map_err(|_| {
                AdminError::new("omp_unavailable", "omp administration is shutting down.")
            })?;
            let binary = self.binary()?;
            let child = omp_command(&binary)
                .args(args)
                .current_dir(cwd)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|error| AdminError::io("Could not start omp", error))?;
            capture(OwnedChild(child)).await
        };
        timeout(COMMAND_TIMEOUT, operation)
            .await
            .map_err(|_| AdminError::new("omp_timeout", "omp did not answer within 30 seconds."))?
    }
}

pub(super) fn args<const N: usize>(parts: [&str; N]) -> Vec<OsString> {
    parts.into_iter().map(OsString::from).collect()
}

pub(super) async fn json<T: DeserializeOwned>(
    runner: &impl Runner,
    cwd: &Path,
    args: Vec<OsString>,
    command: &str,
) -> Result<T> {
    let output = runner.run(cwd, args).await?;
    serde_json::from_slice(&output).map_err(|_| AdminError::unexpected(command))
}

/// Drop also kills the process group when the HTTP caller goes away while a
/// native write still holds a per-key permit.
struct OwnedChild(Child);

impl Drop for OwnedChild {
    fn drop(&mut self) {
        if self.0.id().is_some() {
            kill_tree(&mut self.0);
        }
    }
}

async fn capture(mut owned: OwnedChild) -> Result<Vec<u8>> {
    let child = &mut owned.0;
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err(AdminError::new(
            "omp_io_error",
            "omp did not provide output pipes.",
        ));
    };
    // Read both pipes first. Waiting for exit first can deadlock on a full
    // pipe, and a helper inheriting stdio must not outlive our deadline.
    let (stdout, stderr) = tokio::try_join!(
        read_bounded(stdout, MAX_STDOUT),
        read_bounded(stderr, MAX_STDERR)
    )?;
    let status = child
        .wait()
        .await
        .map_err(|error| AdminError::io("Could not wait for omp", error))?;
    if status.success() {
        Ok(stdout)
    } else {
        Err(cli_failure(&stdout, &stderr, status.code()))
    }
}

pub(crate) async fn read_bounded(reader: impl AsyncRead + Unpin, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|error| AdminError::io("Could not read omp output", error))?;
    if bytes.len() > limit {
        return Err(AdminError::new(
            "omp_output_too_large",
            "omp returned too much output.",
        ));
    }
    Ok(bytes)
}

pub(super) fn clean_text(text: &str) -> String {
    let mut clean = crate::omp::ansi::strip(text).into_owned();
    clean.retain(|c| !c.is_control() || c == '\n' || c == '\t');
    clean
}

fn cli_failure(stdout: &[u8], stderr: &[u8], status: Option<i32>) -> AdminError {
    let error = if stderr.iter().any(|byte| !byte.is_ascii_whitespace()) {
        stderr
    } else {
        stdout
    };
    let lossy = String::from_utf8_lossy(error);
    let clean = clean_text(&lossy);
    let text = clean.trim();
    let message = if text.is_empty() {
        status.map_or_else(
            || "omp exited before completing the command.".into(),
            |code| format!("omp exited with code {code}."),
        )
    } else {
        text[..text.floor_char_boundary(MAX_ERROR)].to_owned()
    };
    AdminError::new("omp_failed", message)
}

pub(crate) fn omp_command(bin: &Path) -> Command {
    let mut cmd = Command::new(bin);
    cmd.kill_on_drop(true);
    // Own process group so a kill reaches whatever omp itself started.
    #[cfg(unix)]
    cmd.process_group(0);
    // No console window flashing up when the daemon runs as a Windows service.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.as_std_mut().creation_flags(0x0800_0000);
    }
    cmd
}

pub(crate) fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id().and_then(|pid| i32::try_from(pid).ok()) {
        // SAFETY: kill(2) takes plain integers and touches no memory.
        unsafe { libc::kill(-pid, libc::SIGKILL) };
    }
    // Elsewhere only omp itself is killed; its helpers exit when their stdio closes.
    let _ = child.start_kill();
}

pub(crate) struct Scratch(PathBuf);

impl Scratch {
    pub(crate) async fn new() -> Result<Self> {
        let path =
            std::env::temp_dir().join(format!("omp-pulse-admin-{:032x}", rand::random::<u128>()));
        #[cfg(unix)]
        let create = {
            let mut builder = tokio::fs::DirBuilder::new();
            builder.mode(0o700);
            builder.create(&path).await
        };
        #[cfg(not(unix))]
        let create = tokio::fs::create_dir(&path).await;
        create
            .map_err(|error| AdminError::io("Could not create omp's scratch directory", error))?;
        Ok(Self(path))
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.0)
            && error.kind() != io::ErrorKind::NotFound
        {
            tracing::warn!(%error, "Could not remove omp's scratch directory");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn oversize_output_is_refused_instead_of_parsing_a_partial_document() {
        let result = read_bounded(&b"oversize"[..], 3)
            .await
            .expect_err("capture cap");
        assert_eq!(result.code, "omp_output_too_large");
    }

    #[test]
    fn process_failure_uses_bounded_plain_omp_text() {
        let message = format!("\u{1b}[31mDenied\u{1b}[0m: {}", "é".repeat(MAX_ERROR));
        let error = cli_failure(b"unused", message.as_bytes(), Some(1));
        assert_eq!(error.code, "omp_failed");
        assert!(error.message.starts_with("Denied: "));
        assert!(error.message.len() <= MAX_ERROR);
        assert!(!error.message.contains('\u{1b}'));
    }
}
