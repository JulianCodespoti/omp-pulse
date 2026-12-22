//! Which file on the computer a read request may open.
//!
//! A read is confined to the chat's project folder, with one exception: a
//! file elsewhere opens, read-only, when the chat itself names it. Agents
//! leave their results in `/tmp`, `~/Downloads` or a sibling project, and a
//! reply that said "the report is at ~/Downloads/report.pdf" could only be
//! read by going back to the computer.
//!
//! INVARIANT: this is not a file browser. A path outside the folder opens only
//! when [`image_embeds::file_names_paths`] finds that exact path in the
//! transcript, whoever asks, and it never becomes writable: `post_file` keeps
//! using [`resolve_under_cwd`] alone.

use super::{download_error, image_embeds, project_cwd, resolve_under_cwd};
use axum::response::Response;
use serde_json::{Value, json};
use std::borrow::Cow;
use std::path::{Component, Path, PathBuf};

/// Paths one `/api/file-info` request may ask about.
pub(super) const MAX_INFO_PATHS: usize = 64;
/// Longer than any path a real file system accepts.
const MAX_PATH_BYTES: usize = 4096;

/// Where a requested path points, before asking whether the chat names it.
enum Place {
    /// In the project folder: readable and writable as it always was.
    Inside(PathBuf),
    /// Elsewhere: readable only if the chat names it.
    Outside(PathBuf),
}

/// A file a read may open.
pub(super) struct Readable {
    pub(super) path: PathBuf,
    /// Outside the project folder, or found under a decoded spelling a save
    /// would not resolve to the same file: never offered for editing.
    pub(super) read_only: bool,
}

/// Why a read may not open a file.
pub(super) enum Refusal {
    Path(&'static str),
    /// The project folder or the transcript itself cannot be read.
    Unavailable(Box<Response>),
}

/// `~/x` as a path under the home folder. Agents write it as often as the full
/// path, and only a shell expands it.
pub(super) fn expand_home<'a>(home: &Path, path: &'a str) -> Cow<'a, str> {
    match path.strip_prefix("~/") {
        Some(rest) => Cow::Owned(home.join(rest).to_string_lossy().into_owned()),
        None => Cow::Borrowed(path),
    }
}

fn place(cwd: Option<&Path>, home: &Path, requested: &str) -> Option<Place> {
    if requested.len() > MAX_PATH_BYTES
        || requested.contains('\0')
        || image_embeds::network_path(requested)
    {
        return None;
    }
    let expanded = expand_home(home, requested);
    if let Some(target) = cwd.and_then(|cwd| resolve_under_cwd(cwd, &expanded)) {
        return Some(Place::Inside(target));
    }
    let written = match cwd {
        Some(cwd) => cwd.join(&*expanded),
        None => PathBuf::from(&*expanded),
    };
    if !written.is_absolute() {
        return None;
    }
    let mut path = PathBuf::new();
    for part in written.components() {
        match part {
            Component::ParentDir => drop(path.pop()),
            Component::CurDir => {}
            part => path.push(part),
        }
    }
    // Written as a file of the project, so a link inside the project leads out
    // of it. A repository can carry such a link; the project's own files never
    // use the exception for files elsewhere.
    if cwd.is_some_and(|cwd| {
        path.starts_with(cwd) || cwd.canonicalize().is_ok_and(|real| path.starts_with(real))
    }) {
        return None;
    }
    // A missing file keeps its own path, so the read reports it as missing.
    Some(Place::Outside(path.canonicalize().unwrap_or(path)))
}

/// Where `requested` points, and whether only its percent-decoded spelling
/// exists: a Markdown link writes `my report.pdf` as `my%20report.pdf`. The
/// name as written is tried first, and a decoded one must not turn a relative
/// path absolute (`%2Fetc%2Fhosts`).
fn locate(cwd: Option<&Path>, home: &Path, requested: &str) -> Option<(Place, bool)> {
    let exists = |place: &Place| match place {
        Place::Inside(path) | Place::Outside(path) => path.exists(),
    };
    let written = place(cwd, home, requested);
    if !written.as_ref().is_some_and(exists)
        && let Some(decoded) = image_embeds::percent_decode(requested)
        && Path::new(&decoded).is_absolute() == Path::new(requested).is_absolute()
        && let Some(found) = place(cwd, home, &decoded).filter(exists)
    {
        return Some((found, true));
    }
    written.map(|place| (place, false))
}

/// The file `requested` names for the chat at `session`.
pub(super) fn resolve(session: &Path, home: &Path, requested: &str) -> Result<Readable, Refusal> {
    let cwd = project_cwd(session);
    match locate(cwd.as_deref().ok(), home, requested) {
        Some((Place::Inside(path), decoded)) => Ok(Readable {
            path,
            read_only: decoded,
        }),
        Some((Place::Outside(path), _)) => {
            match image_embeds::file_names_paths(session, &[requested]) {
                Ok(named) if named == [true] => Ok(Readable {
                    path,
                    read_only: true,
                }),
                Ok(_) => Err(Refusal::Path(
                    "This file is outside the chat’s folder, and the chat doesn’t name it.",
                )),
                Err(error) => Err(Refusal::Unavailable(Box::new(download_error(&error)))),
            }
        }
        // A project folder that is gone explains more than the path does.
        None => Err(match cwd {
            Ok(_) => Refusal::Path("This path leads outside the chat’s folder."),
            Err(response) => Refusal::Unavailable(response),
        }),
    }
}

/// Size and time of each requested file a read would open, in request order.
/// A path that is missing, is a folder, or may not be read is left out: the
/// answer never says which, so it cannot be used to probe the computer.
pub(super) fn info(session: &Path, home: &Path, requested: &[&str]) -> Vec<Value> {
    let cwd = project_cwd(session).ok();
    let places: Vec<(&str, Place)> = requested
        .iter()
        .filter_map(|path| Some((*path, locate(cwd.as_deref(), home, path)?.0)))
        .collect();
    let outside: Vec<&str> = places
        .iter()
        .filter(|(_, place)| matches!(place, Place::Outside(_)))
        .map(|(path, _)| *path)
        .collect();
    // One pass over the transcript for all of them; an unreadable one names nothing.
    let named = image_embeds::file_names_paths(session, &outside).unwrap_or_default();
    places
        .iter()
        .filter_map(|(path, place)| {
            let target = match place {
                Place::Inside(target) => target,
                Place::Outside(target) => {
                    let at = outside.iter().position(|named| named == path)?;
                    named.get(at).copied().unwrap_or(false).then_some(target)?
                }
            };
            let meta = std::fs::metadata(target).ok().filter(|m| m.is_file())?;
            Some(json!({
                "path": path,
                "size": meta.len(),
                "mtime": crate::sessions::index::mtime_ms(&meta),
            }))
        })
        .collect()
}

/// Content type of a raw download. The phone's share sheet picks which apps to
/// offer from it, so a document sent as bytes could only be saved, not opened.
pub(super) fn raw_mime(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "css" => "text/css",
        "js" => "application/javascript",
        "json" => "application/json",
        "csv" => "text/csv",
        "pdf" => "application/pdf",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "stl" => "model/stl",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        _ => "application/octet-stream",
    }
}
