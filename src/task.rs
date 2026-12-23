//! Spawning work, in a shape that compiles in pieces.
//!
//! tokio's scheduler is generic over what it runs, so every `tokio::spawn` puts a
//! copy of its whole future into the few codegen units that hold tokio's own
//! code. Those held every async function of the daemon, and one changed line in
//! any of them compiled all of it again: 33 s of work where 12 s do. A boxed
//! future is the same type to tokio wherever it comes from, and is compiled where
//! it is written. It costs one allocation a task, which has several.
//!
//! `src/omp/child/` still spawns through tokio: it was measured to make no
//! difference there.

use std::pin::Pin;

use tokio::task::JoinHandle;

/// [`tokio::spawn`].
// Inlined, or this function's own copies would be what brings them all together.
#[inline(always)]
#[track_caller]
pub fn spawn<T: Send + 'static>(future: impl Future<Output = T> + Send + 'static) -> JoinHandle<T> {
    let future: Pin<Box<dyn Future<Output = T> + Send>> = Box::pin(future);
    tokio::spawn(future)
}

/// [`tokio::task::spawn_blocking`].
#[inline(always)]
#[track_caller]
pub fn spawn_blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> JoinHandle<T> {
    let work: Box<dyn FnOnce() -> T + Send> = Box::new(work);
    tokio::task::spawn_blocking(work)
}
