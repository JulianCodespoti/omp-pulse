//! Documents attached to a message: saved with the conversation's own files so
//! the agent can open them with `local://`, as omp's prompt channel carries
//! only text and images.

use super::*;
use axum::{
    body::Bytes,
    extract::{Query, State},
    http::StatusCode,
    response::Response,
};
use serde::Deserialize;
use serde_json::json;
use std::{
    fs, io,
    io::Write as _,
    path::{Path as FsPath, PathBuf},
    sync::Arc,
};

pub(super) const MAX_BYTES: usize = 32 * 1024 * 1024;
const TOO_LARGE: &str = "This PDF is over 32 MB. Try a smaller one.";
/// Readers accept a PDF whose header follows some leading bytes.
const HEADER_WINDOW: usize = 1024;
const MAX_STEM_CHARS: usize = 80;

#[derive(Deserialize)]
pub(super) struct AttachmentQuery {
    session: String,
    name: String,
}

/// `POST /api/attachment?session=&name=` with the PDF as the body. Answers
/// `{ok, name}`: the file's name under `local://`.
pub(super) async fn save_attachment(
    State(state): State<Arc<AppState>>,
    Query(q): Query<AttachmentQuery>,
    body: Bytes,
) -> Response {
    let Some(session) = resolve_session_path(&state, &q.session) else {
        return err_status(StatusCode::BAD_REQUEST, "invalid session path");
    };
    // The session file may not exist yet: omp writes it with the first message.
    if !session.parent().is_some_and(FsPath::is_dir) {
        return err_status(StatusCode::NOT_FOUND, "conversation folder not found");
    }
    if !is_pdf(&body) {
        return err_status(StatusCode::UNSUPPORTED_MEDIA_TYPE, "This file isn’t a PDF.");
    }
    let saved = crate::task::spawn_blocking(move || {
        save(&session.with_extension("").join("local"), &q.name, &body)
    })
    .await;
    match saved {
        Ok(Ok(name)) => ok(json!({ "ok": true, "name": name })),
        Ok(Err(error)) => {
            tracing::warn!(%error, "could not save an attached document");
            err_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Couldn’t save the file on the computer.",
            )
        }
        Err(_) => err_status(StatusCode::INTERNAL_SERVER_ERROR, "attachment task failed"),
    }
}

/// A JSON 413 in place of axum's plain text one, so the phone can show it.
pub(super) async fn size_limit(
    request: axum::extract::Request,
    next: middleware::Next,
) -> Response {
    let response = next.run(request).await;
    if response.status() == StatusCode::PAYLOAD_TOO_LARGE {
        return err_status(StatusCode::PAYLOAD_TOO_LARGE, TOO_LARGE);
    }
    response
}

fn is_pdf(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(HEADER_WINDOW)]
        .windows(5)
        .any(|window| window == b"%PDF-")
}

/// The phone's file name reduced to one safe path component that also reads
/// unescaped inside a Markdown link.
fn safe_stem(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let stem = match base
        .len()
        .checked_sub(4)
        .and_then(|at| base.split_at_checked(at))
    {
        Some((stem, extension)) if extension.eq_ignore_ascii_case(".pdf") => stem,
        _ => base,
    };
    let plain: String = stem
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                ' '
            }
        })
        .take(MAX_STEM_CHARS)
        .collect();
    let spaced = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = spaced.trim_matches([' ', '.', '-']);
    if trimmed.is_empty() {
        "document".into()
    } else {
        trimmed.into()
    }
}

/// Save under a free name, never replacing a file. The same document again
/// (a retry after a lost reply) reuses the copy already there.
fn save(dir: &FsPath, name: &str, bytes: &[u8]) -> io::Result<String> {
    fs::create_dir_all(dir)?;
    // The caller's path is canonical up to `local`, so a link there shows as a difference.
    if crate::paths::canonicalize_plain(dir)? != dir {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the conversation's folder is a link",
        ));
    }
    let stem = safe_stem(name);
    for copy in 1.. {
        let name = if copy == 1 {
            format!("{stem}.pdf")
        } else {
            format!("{stem}-{copy}.pdf")
        };
        let target = dir.join(&name);
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
        {
            Ok(mut file) => {
                let written = file.write_all(bytes).and_then(|()| file.sync_all());
                if written.is_err() {
                    let _ = fs::remove_file(&target);
                }
                return written.map(|()| name);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                if same_file(&target, bytes) {
                    return Ok(name);
                }
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("the copy counter is unbounded")
}

fn same_file(path: &PathBuf, bytes: &[u8]) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() == bytes.len() as u64)
        && fs::read(path).is_ok_and(|existing| existing == bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_stay_one_plain_component() {
        for (given, stem) in [
            ("Building report.pdf", "Building report"),
            ("../../etc/passwd", "passwd"),
            ("C:\\Users\\d\\Plan (v2)?.PDF", "Plan v2"),
            ("résumé.pdf", "résumé"),
            ("..pdf", "document"),
            ("", "document"),
        ] {
            assert_eq!(safe_stem(given), stem, "{given}");
        }
    }

    #[test]
    fn a_retry_reuses_its_copy_and_another_document_never_replaces_it() {
        let root =
            std::env::temp_dir().join(format!("pulse-attach-{:032x}", rand::random::<u128>()));
        fs::create_dir_all(&root).unwrap();
        let root = crate::paths::canonicalize_plain(&root).unwrap();
        let dir = root.join("local");
        assert_eq!(save(&dir, "a.pdf", b"%PDF-1").unwrap(), "a.pdf");
        assert_eq!(save(&dir, "a.pdf", b"%PDF-1").unwrap(), "a.pdf");
        assert_eq!(save(&dir, "a.pdf", b"%PDF-2").unwrap(), "a-2.pdf");
        assert_eq!(fs::read(dir.join("a.pdf")).unwrap(), b"%PDF-1");
        #[cfg(unix)]
        {
            let link = root.join("link");
            std::os::unix::fs::symlink(&dir, &link).unwrap();
            assert!(save(&link, "b.pdf", b"%PDF-1").is_err());
            assert!(!dir.join("b.pdf").exists());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_a_pdf_header_counts() {
        assert!(is_pdf(b"%PDF-1.7\n"));
        assert!(is_pdf(b"\xef\xbb\xbf\n%PDF-1.4"));
        assert!(!is_pdf(b"PK\x03\x04"));
        assert!(!is_pdf(b""));
    }
}
