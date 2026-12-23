//! The omp-pulse daemon as a library. `src/bin/omp-pulse/main.rs` wires it into
//! the `omp-pulse` binary.
//!
//! One module per subsystem: `server` (what the phone talks to), `omp` (driving
//! omp processes), `sessions` (session files on disk), `authority` (who may
//! write each session and what it is doing) and `terminal` (the laptop's
//! terminals). Configuration, paths, the CLI definition, service installation,
//! the self-test and the counters are crate-wide and sit at the top level.

pub mod authority;
pub mod cli;
pub mod doctor;
pub mod metrics;
pub mod omp;
pub mod paths;
pub mod plugins;
pub mod server;
pub mod service;
pub mod sessions;
pub mod setup;
#[cfg(unix)]
pub mod swap;
pub mod tailscale;
pub mod task;
pub mod telemetry;
pub mod terminal;
pub mod types;

/// Run blocking work on the calling thread, handing its runtime worker's other
/// tasks to another thread meanwhile: the daemon runs two workers, and every
/// socket is served by one of them. A current-thread runtime (unit tests)
/// cannot hand work off and just blocks.
pub(crate) fn blocking_in_place<T>(work: impl FnOnce() -> T) -> T {
    use tokio::runtime::{Handle, RuntimeFlavor};
    match Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(work)
        }
        _ => work(),
    }
}
