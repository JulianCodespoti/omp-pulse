use super::*;
use crate::paths::testenv::scratch;
use crate::server::saved_images::testkit::{Upstream, ok, png, tls_trusting_test_ca};
use crate::types::SavedImageConfig;
use axum::body::to_bytes;

fn store(root: &std::path::Path, origin: &str) -> Arc<SavedImages> {
    SavedImages::with_tls(
        root.join("saved-images"),
        SavedImageConfig {
            origins: vec![origin.to_string()],
            ..Default::default()
        },
        tls_trusting_test_ca(),
    )
}

/// A session file whose transcript embeds `body` (JSONL string content).
fn session_with(dir: &std::path::Path, text: &str) -> PathBuf {
    let path = dir.join("s.jsonl");
    let line = json!({ "type": "message", "message": { "role": "assistant", "content": text } });
    std::fs::write(&path, format!("{line}\n")).unwrap();
    path
}

async fn body_json(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn saving_an_embedded_image_serves_it_back_even_after_the_upstream_stops() {
    let dir = scratch("saved-image-http");
    let upstream = Upstream::start();
    upstream.route("/mock.png", ok(png()));
    let url = upstream.url("/mock.png");
    let session = session_with(&dir, &format!("![mock]({url})"));
    let s = store(&dir, &upstream.origin());

    // Viewing is not saving: GET never fetches.
    let response = read_saved(&s, session.clone(), url.clone()).await;
    let (status, body) = body_json(response).await;
    assert_eq!(
        (status, body["code"].as_str()),
        (StatusCode::NOT_FOUND, Some("not_saved"))
    );
    assert_eq!(upstream.request_count(), 0);

    let (status, body) = body_json(import_saved(&s, session.clone(), url.clone()).await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
    assert_eq!(upstream.request_count(), 1);

    upstream.stop();
    // A fresh store (a daemon restart) over the same directory still serves it.
    let reopened = store(&dir, "https://127.0.0.1:1");
    let response = read_saved(&reopened, session, url).await;
    assert_eq!(response.status(), StatusCode::OK);
    let headers = response.headers().clone();
    assert_eq!(headers[header::CONTENT_TYPE], "image/png");
    assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert!(
        headers[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap()
            .contains("sandbox")
    );
    assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert_eq!(bytes.as_ref(), png().as_slice());
}

#[tokio::test]
async fn a_url_the_conversation_does_not_embed_is_never_fetched() {
    let dir = scratch("saved-image-http-embed");
    let upstream = Upstream::start();
    upstream.route("/mock.png", ok(png()));
    upstream.route("/other.png", ok(png()));
    let session = session_with(&dir, &format!("![mock]({})", upstream.url("/mock.png")));
    let s = store(&dir, &upstream.origin());
    let (status, body) =
        body_json(import_saved(&s, session.clone(), upstream.url("/other.png")).await).await;
    assert_eq!(
        (status, body["code"].as_str()),
        (StatusCode::FORBIDDEN, Some("not_embedded"))
    );
    // A prefix of an embedded URL is not the embedded URL.
    let (status, _) =
        body_json(import_saved(&s, session.clone(), upstream.url("/mock.pn")).await).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // A missing conversation is not an embed either.
    let (status, _) =
        body_json(import_saved(&s, dir.join("gone.jsonl"), upstream.url("/mock.png")).await).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(upstream.request_count(), 0);
}

#[tokio::test]
async fn an_unapproved_host_and_bad_urls_fail_with_codes_before_any_request() {
    let dir = scratch("saved-image-http-origin");
    let upstream = Upstream::start();
    let url = upstream.url("/mock.png");
    let session = session_with(&dir, &format!("![mock]({url})"));
    let unapproved = store(&dir, "https://images.example.ts.net");
    let (status, body) = body_json(import_saved(&unapproved, session.clone(), url).await).await;
    assert_eq!(
        (status, body["code"].as_str()),
        (StatusCode::FORBIDDEN, Some("origin_not_allowed"))
    );
    let approved = store(&dir, &upstream.origin());
    for bad in [
        String::new(),
        "http://127.0.0.1/a.png".to_string(),
        format!("https://u:p@127.0.0.1:{}/a.png", upstream.port),
    ] {
        let (status, body) = body_json(import_saved(&approved, session.clone(), bad).await).await;
        assert_eq!(
            (status, body["code"].as_str()),
            (StatusCode::BAD_REQUEST, Some("invalid_url"))
        );
    }
    let (status, _) = body_json(read_saved(&approved, session, String::new()).await).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(upstream.request_count(), 0);
}

#[tokio::test]
async fn failures_map_to_distinct_statuses() {
    let dir = scratch("saved-image-http-fail");
    let upstream = Upstream::start();
    upstream.route("/page.png", ok(b"<html></html>".to_vec()));
    let url = upstream.url("/page.png");
    let session = session_with(&dir, &format!("<img src=\"{url}\" width=\"340\">"));
    let s = store(&dir, &upstream.origin());
    let (status, body) = body_json(import_saved(&s, session.clone(), url.clone()).await).await;
    assert_eq!(
        (status, body["code"].as_str()),
        (StatusCode::UNSUPPORTED_MEDIA_TYPE, Some("unsupported_type"))
    );
    // And nothing was kept.
    let (status, _) = body_json(read_saved(&s, session, url).await).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
