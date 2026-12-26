//! The knowledge ledger, opt-in switch and read counters. Separate small files
//! keep tool discovery and ordinary reads independent of notebook size.

use super::Book;
use crate::omp::desktop::{read_file_bounded, write_private_atomic};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::fs::{self, OpenOptions};
use std::io::ErrorKind;
use std::path::Path;

const LIMIT: u64 = 16 * 1024 * 1024;
const LEDGER: &str = "knowledge.json";
const COUNTS: &str = "knowledge-usage.json";
const SETTING: &str = "knowledge-mode.json";

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    #[default]
    Off,
    Capture,
    Use,
}

#[derive(Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ModeChange {
    pub mode: Mode,
    pub revision: u64,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Usage {
    searches: u64,
    history_searches: u64,
    reads: u64,
    returned_bytes: u64,
}

fn read<T: Default + DeserializeOwned>(dir: &Path, name: &str, limit: u64) -> Result<T, String> {
    let bytes = match read_file_bounded(&dir.join("director").join(name), limit) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(T::default()),
        Err(_) => return Err(format!("Cannot read {name}. Nothing was replaced.")),
    };
    serde_json::from_slice(&bytes).map_err(|_| format!("Invalid {name}. Nothing was replaced."))
}

fn update<T: Default + DeserializeOwned + Serialize, R>(
    dir: &Path,
    name: &str,
    limit: u64,
    change: impl FnOnce(&mut T) -> Result<R, String>,
) -> Result<R, String> {
    let folder = dir.join("director");
    fs::create_dir_all(&folder).map_err(|_| "Cannot create the knowledge directory.")?;
    // INVARIANT: lock a stable neighbour, not the file we replace. Old and
    // new daemons can overlap briefly during an upgrade.
    let guard = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .read(true)
        .open(folder.join("knowledge.lock"))
        .map_err(|_| "Cannot open the knowledge lock.")?;
    guard
        .lock()
        .map_err(|_| "Cannot lock the knowledge ledger.")?;
    let mut value = read(dir, name, limit)?;
    let result = change(&mut value)?;
    let bytes = serde_json::to_vec(&value).map_err(|_| "Cannot encode knowledge.")?;
    if bytes.len() as u64 > limit {
        return Err(format!(
            "{name} reached its size limit. No history was replaced."
        ));
    }
    write_private_atomic(&folder.join(name), &bytes).map_err(|_| format!("Cannot save {name}."))?;
    Ok(result)
}

pub(crate) fn load(dir: &Path) -> Result<Book, String> {
    read(dir, LEDGER, LIMIT)
}

pub(crate) fn write<R>(
    dir: &Path,
    change: impl FnOnce(&mut Book) -> Result<R, String>,
) -> Result<R, String> {
    update(dir, LEDGER, LIMIT, change)
}

pub(crate) fn mode(dir: &Path) -> Result<ModeChange, String> {
    read(dir, SETTING, 1024)
}

pub(crate) fn set_mode(dir: &Path, change: ModeChange) -> Result<ModeChange, String> {
    update(dir, SETTING, 1024, |current: &mut ModeChange| {
        if change.revision != current.revision {
            return Err("The setting has changed. Refresh Knowledge first.".into());
        }
        current.revision = current
            .revision
            .checked_add(1)
            .ok_or("No setting revisions left.")?;
        current.mode = change.mode;
        Ok(ModeChange {
            mode: current.mode,
            revision: current.revision,
        })
    })
}

pub(crate) fn usage(dir: &Path) -> Result<Usage, String> {
    read(dir, COUNTS, 1024)
}

/// Aggregate byte counts only. Neither the query, content, paths, nor which
/// sessions consulted the library are part of the counters.
pub(crate) fn record_read(
    dir: &Path,
    setting: &ModeChange,
    operation: &str,
    bytes: usize,
) -> Result<(), String> {
    update(dir, COUNTS, 1024, |counts: &mut Usage| {
        // A history scan can outlive a change of mode. Recheck under the
        // same lock as set_mode; switching off and on also cancels old reads.
        if setting.mode != Mode::Use || mode(dir)? != *setting {
            return Err("Knowledge settings changed. Try again.".into());
        }
        match operation {
            "search" => counts.searches = counts.searches.saturating_add(1),
            "history" => counts.history_searches = counts.history_searches.saturating_add(1),
            _ => counts.reads = counts.reads.saturating_add(1),
        }
        counts.returned_bytes = counts.returned_bytes.saturating_add(bytes as u64);
        Ok(())
    })
}
