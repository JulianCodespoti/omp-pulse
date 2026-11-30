//! Driving omp processes and CLI administration: daemon RPC children, the
//! desktop link, and the dialogs, feedback and titles they produce.

pub(crate) mod admin;
pub mod ansi;
pub mod autotitle;
pub mod child;
pub mod desktop;
mod form_dialog;
pub mod ui_dialog;
pub mod ui_feedback;
