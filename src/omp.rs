//! Driving omp processes and CLI administration: daemon RPC children, the
//! desktop link, and the dialogs, feedback and titles they produce.

pub(crate) mod admin;
pub mod ansi;
pub(crate) mod ask_words;
pub mod autotitle;
pub mod child;
pub mod desktop;
pub(crate) mod form_dialog;
pub mod ui_dialog;
pub mod ui_feedback;
