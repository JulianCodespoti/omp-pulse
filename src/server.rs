//! What the phone talks to: the HTTP and WebSocket API, the per-client fan-out
//! hub and its delta encoding, notifications, paired devices, the embedded web
//! app, and the features behind individual endpoints (dictation, git changes).

pub mod asr;
pub mod assets;
pub mod computers;
pub mod delta;
pub mod device_auth;
pub mod director_brief;
pub mod director_drafts;
pub mod director_jobs;
pub mod director_memory;
pub mod director_room;
pub mod director_talk;
pub mod director_twins;
pub mod git_changes;
pub mod http;
pub(crate) mod library;
pub mod preview;
pub mod push;
pub mod saved_images;
pub mod ws;
