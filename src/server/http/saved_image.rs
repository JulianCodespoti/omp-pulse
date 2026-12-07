//! `GET`/`POST /api/saved-image`: durable copies of remote images a conversation
//! embeds. The store, its guards and its limits live in
//! [`crate::server::saved_images`]; this file only resolves the session, checks
//! the conversation really embeds the URL, and maps outcomes to HTTP.
//!
//! - `GET ?session=S&url=U` (read role) serves saved bytes and NEVER fetches:
//!   404 `not_saved` when the image was not imported.
//! - `POST {session, url}` (control role) is the explicit import control. It is
//!   never triggered by viewing a conversation.

use super::*;
use crate::server::saved_images::{ImportError, SavedImages};
use axum::extract::{Query, State};
use std::path::PathBuf;

#[derive(Deserialize)]
pub(super) struct SavedImageQuery {
    session: Option<String>,
    url: Option<String>,
}

fn coded(status: StatusCode, code: &str, message: &str) -> Response {
    json_response(
        status,
        json!({ "ok": false, "code": code, "error": message }),
    )
}

pub(super) async fn saved_image_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SavedImageQuery>,
) -> Response {
    let Some(session) = q
        .session
        .as_deref()
        .and_then(|raw| resolve_session_path(&state.cfg, raw))
    else {
        return coded(
            StatusCode::BAD_REQUEST,
            "invalid_session",
            "invalid session path",
        );
    };
    read_saved(&state.saved_images, session, q.url.unwrap_or_default()).await
}

pub(super) async fn saved_image_import(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body_value(body);
    let Some(session) = body
        .get("session")
        .and_then(Value::as_str)
        .and_then(|raw| resolve_session_path(&state.cfg, raw))
    else {
        return coded(
            StatusCode::BAD_REQUEST,
            "invalid_session",
            "invalid session path",
        );
    };
    let url = body
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    import_saved(&state.saved_images, session, url).await
}

/// Serve the saved copy of `url` for `session`, or 404. Pure local read.
pub(super) async fn read_saved(
    store: &Arc<SavedImages>,
    session: PathBuf,
    url: String,
) -> Response {
    if url.is_empty() {
        return coded(StatusCode::BAD_REQUEST, "invalid_url", "url required");
    }
    let store = Arc::clone(store);
    let read = tokio::task::spawn_blocking(move || store.read(&session, &url)).await;
    match read {
        Ok(Ok(Some(image))) => {
            let mut response = Response::new(Body::from(image.bytes));
            let headers = response.headers_mut();
            headers.insert(
                header::CONTENT_TYPE,
                header::HeaderValue::from_static(image.mime),
            );
            headers.insert(
                header::CACHE_CONTROL,
                header::HeaderValue::from_static("private, no-store"),
            );
            // A saved image is only ever an `<img>`; if the URL is opened as a
            // document it still gets no scripting and no sniffing.
            headers.insert(
                header::X_CONTENT_TYPE_OPTIONS,
                header::HeaderValue::from_static("nosniff"),
            );
            headers.insert(
                header::CONTENT_SECURITY_POLICY,
                header::HeaderValue::from_static("sandbox; default-src 'none'"),
            );
            response
        }
        Ok(Ok(None)) => coded(
            StatusCode::NOT_FOUND,
            "not_saved",
            "this image has not been saved",
        ),
        _ => coded(
            StatusCode::INTERNAL_SERVER_ERROR,
            "storage_failed",
            "saved images are unavailable",
        ),
    }
}

/// Import `url` for `session` after confirming the conversation embeds exactly
/// that URL. The embed check runs BEFORE any outbound request.
pub(super) async fn import_saved(
    store: &Arc<SavedImages>,
    session: PathBuf,
    url: String,
) -> Response {
    // Cheap, local refusals first: shape, credentials, operator origin list.
    if let Err(error) = store.check_url(&url) {
        return import_error(error);
    }
    let embedded = {
        let (session, url) = (session.clone(), url.clone());
        tokio::task::spawn_blocking(move || files::session_embeds_remote_image(&session, &url))
            .await
    };
    match embedded {
        Ok(Ok(true)) => {}
        Ok(Ok(false)) => {
            return coded(
                StatusCode::FORBIDDEN,
                "not_embedded",
                "image not embedded in this conversation",
            );
        }
        Ok(Err(error)) if error.kind() == std::io::ErrorKind::NotFound => {
            return coded(StatusCode::NOT_FOUND, "no_session", "session not found");
        }
        _ => {
            return coded(
                StatusCode::INTERNAL_SERVER_ERROR,
                "session_unreadable",
                "the conversation could not be read",
            );
        }
    }
    match store.import(&session, &url).await {
        Ok(done) => ok(json!({
            "ok": true,
            "alreadySaved": done.already_saved,
            "bytes": done.bytes,
        })),
        Err(error) => import_error(error),
    }
}

fn import_error(error: ImportError) -> Response {
    match error {
        ImportError::InvalidUrl => coded(
            StatusCode::BAD_REQUEST,
            "invalid_url",
            "only plain https:// image links can be saved",
        ),
        ImportError::OriginNotAllowed => coded(
            StatusCode::FORBIDDEN,
            "origin_not_allowed",
            "this host is not on the computer's saved-image allow-list",
        ),
        ImportError::Busy => coded(
            StatusCode::TOO_MANY_REQUESTS,
            "import_busy",
            "another image is being saved; try again in a moment",
        ),
        ImportError::TooLarge => coded(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            "the image is larger than the saved-image size limit",
        ),
        ImportError::UnsupportedType => coded(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_type",
            "only PNG, JPEG, GIF, WebP and AVIF images can be saved",
        ),
        ImportError::QuotaExceeded => coded(
            StatusCode::INSUFFICIENT_STORAGE,
            "store_full",
            "the saved-image store is full",
        ),
        ImportError::Timeout => coded(
            StatusCode::GATEWAY_TIMEOUT,
            "fetch_timeout",
            "the image host did not answer in time",
        ),
        ImportError::Fetch(reason) => coded(StatusCode::BAD_GATEWAY, "fetch_failed", &reason),
        ImportError::Storage(error) => {
            tracing::warn!(%error, "saved image store write failed");
            coded(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage_failed",
                "the image could not be written to the saved-image store",
            )
        }
    }
}

#[cfg(test)]
mod tests;
