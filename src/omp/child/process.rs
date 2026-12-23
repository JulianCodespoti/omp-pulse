//! The process behind a registered child: one this daemon started, or one it
//! was handed by the daemon it replaced.

use std::future::Future;
use std::io;
use std::pin::pin;
use std::process::ExitStatus;
use std::task::{Context, Poll};
use tokio::process::Child as TokioChild;

pub(super) enum Process {
    Started(TokioChild),
    #[cfg(unix)]
    Inherited(Inherited),
}

impl Process {
    /// `None` once the exit has been observed: the number may be someone
    /// else's by then.
    #[cfg(unix)]
    pub(super) fn id(&self) -> Option<u32> {
        match self {
            Self::Started(process) => process.id(),
            #[cfg(unix)]
            Self::Inherited(process) => process.exited.is_none().then_some(process.pid as u32),
        }
    }

    pub(super) fn start_kill(&mut self) -> io::Result<()> {
        match self {
            Self::Started(process) => process.start_kill(),
            #[cfg(unix)]
            Self::Inherited(process) => process.kill(),
        }
    }

    /// Tokio 1.53.1 wait is cancel-safe and caches completed status on Child,
    /// so its future can be made anew for every poll.
    pub(super) fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<ExitStatus>> {
        match self {
            Self::Started(process) => pin!(process.wait()).poll(cx),
            #[cfg(unix)]
            Self::Inherited(process) => process.poll_wait(cx),
        }
    }
}

#[cfg(unix)]
pub(super) use inherited::{Inherited, exit_of};

#[cfg(unix)]
mod inherited {
    use super::*;
    use std::os::unix::process::ExitStatusExt as _;
    use std::pin::Pin;
    use tokio::signal::unix::{SignalKind, signal};

    /// A child of this process that an earlier program in it started. The
    /// kernel still counts it as ours, so it can be waited for; tokio has no way
    /// to make its own handle for one.
    pub(in crate::omp::child) struct Inherited {
        pub(super) pid: i32,
        exit: Pin<Box<dyn Future<Output = io::Result<ExitStatus>> + Send>>,
        pub(super) exited: Option<ExitStatus>,
    }

    impl Inherited {
        pub(in crate::omp::child) fn new(pid: i32) -> Self {
            Self {
                pid,
                exit: Box::pin(exit_of(pid)),
                exited: None,
            }
        }

        pub(super) fn kill(&self) -> io::Result<()> {
            if self.exited.is_some() {
                return Ok(());
            }
            // SAFETY: kill(2) takes plain integers and touches no memory.
            match unsafe { libc::kill(self.pid, libc::SIGKILL) } {
                0 => Ok(()),
                _ => Err(io::Error::last_os_error()),
            }
        }

        pub(super) fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<ExitStatus>> {
            if let Some(status) = self.exited {
                return Poll::Ready(Ok(status));
            }
            let exit = std::task::ready!(self.exit.as_mut().poll(cx));
            if let Ok(status) = exit {
                self.exited = Some(status);
            }
            Poll::Ready(exit)
        }
    }

    /// As `kill_on_drop` does for one we started.
    impl Drop for Inherited {
        fn drop(&mut self) {
            let _ = self.kill();
        }
    }

    /// Wait for our child `pid` to exit, and reap it.
    pub(in crate::omp::child) async fn exit_of(pid: i32) -> io::Result<ExitStatus> {
        // Before the first look, or an exit in between would go unnoticed.
        let mut signals = signal(SignalKind::child())?;
        loop {
            let mut status = 0;
            // SAFETY: waitpid(2) writes the status to the integer it is given.
            match unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) } {
                0 => {
                    signals.recv().await;
                }
                -1 => {
                    let error = io::Error::last_os_error();
                    if error.kind() != io::ErrorKind::Interrupted {
                        return Err(error);
                    }
                }
                _ => return Ok(ExitStatus::from_raw(status)),
            }
        }
    }
}
