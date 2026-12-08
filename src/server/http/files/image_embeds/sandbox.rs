//! `sandbox:` images: the references a hosted assistant writes for a file in
//! its own sandbox, such as `![Mockup](sandbox:/mnt/data/rooms/phone.png)`.
//!
//! Only one shape is recognised, and nothing else about a `sandbox:` string is
//! trusted: the exact lowercase prefix `sandbox:/mnt/data/` (no authority, no
//! other root, no look-alike directory such as `/mnt/database/`), followed by
//! one or more `/`-separated segments that name a raster image
//! (PNG, JPEG, GIF, WebP or AVIF). The reference carries no query or fragment.
//! Percent-escapes are decoded per segment, and a decoded segment may not be a
//! separator, `.`/`..`, a control character, a character Windows forbids in
//! file names, a Windows device name, or end in a dot or space. The rules are
//! the same on every platform so one transcript means the same thing
//! everywhere, and a path that is safe on Unix is not a Windows alias (`C:`,
//! `file.png:stream`, `NUL.png`) either.
//!
//! The virtual root `/mnt/data` maps to a directory on this computer: the same
//! path by default, or `OMP_PULSE_SANDBOX_IMAGE_ROOT` for a deployment that
//! keeps the files elsewhere. [`resolve`] canonicalises the result, so a
//! symlink or junction that leaves the root, or that renames a file to another
//! image type, is refused.

use std::path::{Path, PathBuf};

/// The environment variable that relocates the directory `/mnt/data` maps to.
const ROOT_ENV: &str = "OMP_PULSE_SANDBOX_IMAGE_ROOT";
const DEFAULT_ROOT: &str = "/mnt/data";
const SCHEME: &str = "sandbox:";
const PREFIX: &str = "sandbox:/mnt/data/";
/// The same bound the phone puts on an image source.
const MAX_URI_LENGTH: usize = 2048;

/// A validated reference: the decoded segments under the sandbox root and the
/// type its extension names. Two references are the same file exactly when
/// they are equal, however each was spelled.
#[derive(Debug, PartialEq, Eq)]
pub(in crate::server::http::files) struct SandboxImage {
    segments: Vec<String>,
    pub(in crate::server::http::files) mime: &'static str,
}

/// Why a validated reference could not be turned into a readable file.
#[derive(Debug)]
pub(in crate::server::http::files) enum ResolveError {
    /// The root or the file does not exist.
    Missing,
    /// The file resolves outside the root.
    Escapes,
    /// The file resolved to something that is not the image type it was named as.
    NotImage,
    Io(std::io::Error),
}

/// Whether `reference` claims to be a sandbox reference at all, in any
/// spelling. A claim that [`parse`] then refuses must not fall through to the
/// project-file rules.
pub(in crate::server::http::files) fn is_uri(reference: &str) -> bool {
    reference
        .get(..SCHEME.len())
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case(SCHEME))
}

/// The directory `/mnt/data` maps to, given the value of [`ROOT_ENV`]. Unset
/// or empty means the default; a relative value is a misconfiguration and has
/// no root rather than one that depends on the daemon's working directory.
pub(in crate::server::http::files) fn root_from(
    value: Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    match value.filter(|value| !value.is_empty()) {
        None => Some(PathBuf::from(DEFAULT_ROOT)),
        Some(value) => Some(PathBuf::from(value)).filter(|root| root.is_absolute()),
    }
}

pub(in crate::server::http::files) fn configured_root() -> Option<PathBuf> {
    root_from(std::env::var_os(ROOT_ENV))
}

/// The raster type a file extension names. SVG and everything else is
/// deliberately absent.
pub(in crate::server::http::files) fn raster_mime(file_name: &str) -> Option<&'static str> {
    let (stem, extension) = file_name.rsplit_once('.')?;
    if stem.is_empty() {
        return None;
    }
    Some(match extension.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        _ => return None,
    })
}

/// Validate a whole `sandbox:` reference. `None` for anything outside the
/// shape described in the module documentation.
pub(in crate::server::http::files) fn parse(reference: &str) -> Option<SandboxImage> {
    if reference.len() > MAX_URI_LENGTH {
        return None;
    }
    let tail = reference.strip_prefix(PREFIX)?;
    let mut segments = Vec::new();
    for raw in tail.split('/') {
        // Queries and fragments are not part of a file name, and a raw
        // backslash or control character is not a character of a URL path.
        if raw.is_empty() || raw.contains(['?', '#', '\\']) || raw.chars().any(char::is_control) {
            return None;
        }
        let segment = decode_segment(raw)?;
        if !safe_segment(&segment) {
            return None;
        }
        segments.push(segment);
    }
    let mime = raster_mime(segments.last()?)?;
    Some(SandboxImage { segments, mime })
}

/// Strict percent-decoding of one segment: a `%` must start a two-digit hex
/// escape, and the bytes must be UTF-8.
fn decode_segment(raw: &str) -> Option<String> {
    if !raw.contains('%') {
        return Some(raw.to_owned());
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = (*bytes.get(i + 1)? as char).to_digit(16)?;
            let lo = (*bytes.get(i + 2)? as char).to_digit(16)?;
            out.push((hi << 4 | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// A decoded segment that names an ordinary entry on Unix and on Windows.
fn safe_segment(segment: &str) -> bool {
    if segment.is_empty()
        || matches!(segment, "." | "..")
        || segment.ends_with(['.', ' '])
        || segment.chars().any(|c| {
            c.is_control() || matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*')
        })
    {
        return false;
    }
    // Windows resolves `NUL`, `con.txt` and `COM1.png` to devices.
    let stem = segment.split('.').next().unwrap_or_default().trim_end();
    let upper = stem.to_ascii_uppercase();
    let device = matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        upper.strip_prefix(prefix).is_some_and(|digit| {
            digit.len() == 1 && digit.as_bytes()[0].is_ascii_digit()
                || matches!(digit, "\u{b9}" | "\u{b2}" | "\u{b3}")
        })
    });
    !device
}

/// The canonical file `image` names under `root`, confined to `root`.
///
/// Symlinks and junctions are followed by canonicalisation and the result
/// must still lie strictly inside the canonical root and still name the same
/// raster type, so a link cannot reach another directory or present a
/// non-image (or an SVG) under an image name.
pub(in crate::server::http::files) fn resolve(
    root: &Path,
    image: &SandboxImage,
) -> Result<PathBuf, ResolveError> {
    let root = root.canonicalize().map_err(io_error)?;
    let mut candidate = root.clone();
    candidate.extend(&image.segments);
    let target = candidate.canonicalize().map_err(io_error)?;
    if target == root || !target.starts_with(&root) {
        return Err(ResolveError::Escapes);
    }
    let same_type = target
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(raster_mime)
        == Some(image.mime);
    if !same_type {
        return Err(ResolveError::NotImage);
    }
    Ok(target)
}

fn io_error(error: std::io::Error) -> ResolveError {
    if error.kind() == std::io::ErrorKind::NotFound {
        ResolveError::Missing
    } else {
        ResolveError::Io(error)
    }
}

#[cfg(test)]
mod tests;
