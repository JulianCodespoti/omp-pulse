use super::testkit::{Route, Upstream, ok, other_png, png, tls_trusting_test_ca};
use super::*;
use crate::paths::testenv::scratch;
use std::time::Instant;

fn config(origin: &str) -> SavedImageConfig {
    SavedImageConfig {
        origins: vec![origin.to_string()],
        max_bytes: 1 << 20,
        timeout_secs: 5,
        max_concurrent: 2,
        store_max_bytes: 1 << 20,
    }
}

fn store(root: &Path, config: SavedImageConfig) -> Arc<SavedImages> {
    SavedImages::with_tls(root.to_path_buf(), config, tls_trusting_test_ca())
}

fn session(name: &str) -> PathBuf {
    PathBuf::from(format!("/sessions/{name}.jsonl"))
}

/// Every file under `root`, as (relative path, bytes).
fn files(root: &Path) -> Vec<(String, Vec<u8>)> {
    fn walk(dir: &Path, root: &Path, out: &mut Vec<(String, Vec<u8>)>) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, root, out);
            } else {
                let rel = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned();
                out.push((rel, fs::read(&path).unwrap()));
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out
}

#[tokio::test]
async fn an_approved_https_image_is_saved_and_reopens_after_the_upstream_is_gone() {
    let root = scratch("saved-images-roundtrip");
    let upstream = Upstream::start();
    upstream.route("/shot.png", ok(png()));
    let url = upstream.url("/shot.png");
    let s = session("a");

    let first = store(&root, config(&upstream.origin()));
    assert!(
        first.read(&s, &url).unwrap().is_none(),
        "unsaved before import"
    );
    let done = first.import(&s, &url).await.unwrap();
    assert_eq!(
        done,
        Imported {
            already_saved: false,
            bytes: png().len() as u64
        }
    );
    // One request, with nothing that identifies the user or session.
    let requests = upstream.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/shot.png");
    for (name, _) in &requests[0].headers {
        assert!(
            !matches!(
                name.as_str(),
                "cookie" | "authorization" | "proxy-authorization" | "referer" | "origin"
            ),
            "sent {name}"
        );
    }

    upstream.stop();
    // A brand-new store over the same directory: nothing in memory survives.
    let reopened = store(&root, config("https://127.0.0.1:1"));
    let saved = reopened
        .read(&s, &url)
        .unwrap()
        .expect("served from storage");
    assert_eq!(saved.bytes, png());
    assert_eq!(saved.mime, "image/png");
    // Importing again is a no-op that does not need the (stopped) upstream.
    let again = store(
        &root,
        config(&format!("https://127.0.0.1:{}", url_port(&url))),
    );
    let done = again.import(&s, &url).await.unwrap();
    assert!(done.already_saved);
    // Another conversation did not save it.
    assert!(reopened.read(&session("b"), &url).unwrap().is_none());
}

fn url_port(url: &str) -> u16 {
    url.rsplit(':')
        .next()
        .unwrap()
        .split('/')
        .next()
        .unwrap()
        .parse()
        .unwrap()
}

#[tokio::test]
async fn the_store_holds_no_url_and_is_private() {
    let root = scratch("saved-images-private").join("saved-images");
    let upstream = Upstream::start();
    upstream.route("/secret-path/img.png", ok(png()));
    let url = format!(
        "{}?sig=TOP-SECRET-TOKEN",
        upstream.url("/secret-path/img.png")
    );
    let s = session("private");
    store(&root, config(&upstream.origin()))
        .import(&s, &url)
        .await
        .unwrap();
    let all = files(&root);
    assert_eq!(all.len(), 2, "one blob and one key: {all:?}");
    for (name, bytes) in &all {
        for needle in [
            "TOP-SECRET-TOKEN",
            "secret-path",
            "127.0.0.1",
            "private.jsonl",
        ] {
            assert!(!name.contains(needle), "{name} names {needle}");
            assert!(
                !String::from_utf8_lossy(bytes).contains(needle),
                "{name} holds {needle}"
            );
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for dir in [root.clone(), root.join("blobs"), root.join("keys")] {
            let mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "{}", dir.display());
        }
        for dir in [root.join("blobs"), root.join("keys")] {
            for entry in fs::read_dir(dir).unwrap() {
                let mode = entry.unwrap().metadata().unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600);
            }
        }
    }
    // Nothing is left half-written.
    assert!(all.iter().all(|(name, _)| !name.contains(".tmp-")));
}

#[tokio::test]
async fn identical_bytes_are_stored_once_and_each_url_stays_distinct_per_session() {
    let root = scratch("saved-images-dedup");
    let upstream = Upstream::start();
    upstream.route("/a.png", ok(png()));
    upstream.route("/b.png", ok(png()));
    upstream.route("/c.png", ok(other_png()));
    let s = store(&root, config(&upstream.origin()));
    for (name, path) in [("one", "/a.png"), ("one", "/b.png"), ("two", "/a.png")] {
        s.import(&session(name), &upstream.url(path)).await.unwrap();
    }
    s.import(&session("one"), &upstream.url("/c.png"))
        .await
        .unwrap();
    let blobs = fs::read_dir(root.join("blobs")).unwrap().count();
    let keys = fs::read_dir(root.join("keys")).unwrap().count();
    assert_eq!((blobs, keys), (2, 4));
    assert_eq!(
        s.read(&session("one"), &upstream.url("/c.png"))
            .unwrap()
            .unwrap()
            .bytes,
        other_png()
    );
    // A second import of a saved URL does not call the upstream again.
    let before = upstream.request_count();
    s.import(&session("one"), &upstream.url("/a.png"))
        .await
        .unwrap();
    assert_eq!(upstream.request_count(), before);
}

#[tokio::test]
async fn an_unapproved_origin_is_refused_without_any_request() {
    let root = scratch("saved-images-origin");
    let upstream = Upstream::start();
    upstream.route("/shot.png", ok(png()));
    let s = store(&root, config("https://127.0.0.1:1"));
    assert!(matches!(
        s.import(&session("o"), &upstream.url("/shot.png")).await,
        Err(ImportError::OriginNotAllowed)
    ));
    // Disabled by default: an empty list approves nothing.
    let none = store(&root, SavedImageConfig::default());
    assert!(matches!(
        none.import(&session("o"), &upstream.url("/shot.png")).await,
        Err(ImportError::OriginNotAllowed)
    ));
    assert_eq!(upstream.request_count(), 0);
}

#[tokio::test]
async fn urls_that_could_leave_the_approved_origin_are_refused() {
    let root = scratch("saved-images-shape");
    let upstream = Upstream::start();
    let s = store(&root, config(&upstream.origin()));
    let port = upstream.port;
    let userinfo = [
        format!("https://user:pw@127.0.0.1:{port}/a.png"),
        format!("https://127.0.0.1:{port}@evil.example/a.png"),
        format!("https://evil.example@127.0.0.1:{port}/a.png"),
    ];
    let other = [
        format!("http://127.0.0.1:{port}/a.png"),
        format!("HTTP://127.0.0.1:{port}/a.png"),
        format!("ftp://127.0.0.1:{port}/a.png"),
        format!("//127.0.0.1:{port}/a.png"),
        format!("https://127.0.0.1:{port}\\@evil.example/a.png"),
        format!("https://127.0.0.1:{port}/a b.png"),
        format!("https://127.0.0.1:{port}/a\n.png"),
        format!("https://127.0.0.1:{port}/é.png"),
        format!("https://127.0.0.1:{port}/{}", "a".repeat(MAX_URL_BYTES)),
        String::new(),
    ];
    for url in userinfo.iter().chain(other.iter()) {
        assert!(
            matches!(s.check_url(url), Err(ImportError::InvalidUrl)),
            "{url:?} was not rejected as invalid"
        );
    }
    // A look-alike host or another port is a different origin.
    for url in [
        format!("https://127.0.0.1:{}/a.png", port.wrapping_add(1)),
        format!("https://127.0.0.1.evil.example:{port}/a.png"),
        "https://127.0.0.1/a.png".to_string(),
    ] {
        assert!(
            matches!(s.check_url(&url), Err(ImportError::OriginNotAllowed)),
            "{url}"
        );
    }
    // Host case and an explicit default port normalise to the same origin.
    // (`Config` normalises the operator's spelling before the store sees it.)
    let origin = normalize_https_origin("HTTPS://Images.Example.TS.net:443/").unwrap();
    let s = store(&root, config(&origin));
    s.check_url("https://images.example.ts.net/a.png?sig=1#frag")
        .unwrap();
    s.check_url("https://IMAGES.example.ts.net:443/a.png")
        .unwrap();
    assert_eq!(upstream.request_count(), 0);
}

#[tokio::test]
async fn redirects_are_not_followed() {
    let root = scratch("saved-images-redirect");
    let upstream = Upstream::start();
    upstream.route("/start.png", Route::Redirect(upstream.url("/final.png")));
    upstream.route("/final.png", ok(png()));
    let s = store(&root, config(&upstream.origin()));
    let url = upstream.url("/start.png");
    let result = s.import(&session("r"), &url).await;
    assert!(matches!(result, Err(ImportError::Fetch(_))), "{result:?}");
    let paths: Vec<_> = upstream.requests().into_iter().map(|r| r.path).collect();
    assert_eq!(paths, ["/start.png"], "the redirect target was fetched");
    assert!(s.read(&session("r"), &url).unwrap().is_none());
}

#[tokio::test]
async fn svg_html_and_other_non_raster_bytes_are_never_saved() {
    let root = scratch("saved-images-type");
    let upstream = Upstream::start();
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#;
    let html = b"<!doctype html><script>alert(1)</script>";
    upstream.route("/x.svg", ok(svg.to_vec()));
    upstream.route("/x.png", ok(html.to_vec())); // `.png` and image headers lie
    upstream.route("/empty.png", ok(Vec::new()));
    upstream.route("/text.png", ok(b"\x89PNG not really".to_vec()));
    upstream.route(
        "/err.png",
        Route::Body {
            status: 404,
            body: png(),
            length: true,
        },
    );
    let s = store(&root, config(&upstream.origin()));
    for (path, expected) in [
        ("/x.svg", "unsupported"),
        ("/x.png", "unsupported"),
        ("/empty.png", "unsupported"),
        ("/text.png", "unsupported"),
        ("/err.png", "fetch"),
    ] {
        let result = s.import(&session("t"), &upstream.url(path)).await;
        match (expected, &result) {
            ("unsupported", Err(ImportError::UnsupportedType)) => {}
            ("fetch", Err(ImportError::Fetch(_))) => {}
            _ => panic!("{path}: {result:?}"),
        }
        assert!(
            s.read(&session("t"), &upstream.url(path))
                .unwrap()
                .is_none()
        );
    }
    assert!(
        files(&root).is_empty(),
        "something was stored: {:?}",
        files(&root)
    );
}

#[test]
fn raster_formats_are_recognised_by_content_alone() {
    assert_eq!(sniff_raster(&png()), Some("image/png"));
    assert_eq!(
        sniff_raster(&[0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10]),
        Some("image/jpeg")
    );
    assert_eq!(
        sniff_raster(b"GIF89a\x01\x00\x01\x00\x00\x00"),
        Some("image/gif")
    );
    assert_eq!(
        sniff_raster(b"RIFF\x1a\0\0\0WEBPVP8 \0\0\0\0"),
        Some("image/webp")
    );
    assert_eq!(
        sniff_raster(b"\0\0\0\x1cftypavif\0\0\0\0mif1"),
        Some("image/avif")
    );
    for not_raster in [
        &b"<svg xmlns='http://www.w3.org/2000/svg'/>"[..],
        b"<?xml version='1.0'?><svg/>",
        b"<!DOCTYPE html><html></html>",
        b"%PDF-1.7 ....................",
        b"RIFF\x1a\0\0\0WAVEfmt \0\0\0\0",
        b"\0\0\0\x1cftypmp42\0\0\0\0isom",
        b"",
    ] {
        assert_eq!(sniff_raster(not_raster), None, "{not_raster:?}");
    }
}

#[tokio::test]
async fn images_over_the_size_cap_are_refused_whether_or_not_the_length_is_declared() {
    let root = scratch("saved-images-size");
    let upstream = Upstream::start();
    let mut big = png();
    big.resize(4096, 0);
    upstream.route("/declared.png", ok(big.clone()));
    upstream.route(
        "/streamed.png",
        Route::Body {
            status: 200,
            body: big.clone(),
            length: false,
        },
    );
    let mut cfg = config(&upstream.origin());
    cfg.max_bytes = 1024;
    let s = store(&root, cfg);
    for path in ["/declared.png", "/streamed.png"] {
        let result = s.import(&session("s"), &upstream.url(path)).await;
        assert!(
            matches!(result, Err(ImportError::TooLarge)),
            "{path}: {result:?}"
        );
    }
    assert!(files(&root).is_empty());
    // The same image under a larger cap is accepted: the cap, not the image, refused it.
    let mut cfg = config(&upstream.origin());
    cfg.max_bytes = 8192;
    store(&root, cfg)
        .import(&session("s"), &upstream.url("/streamed.png"))
        .await
        .unwrap();
}

#[tokio::test]
async fn the_storage_quota_is_enforced_but_a_saved_copy_stays_readable() {
    let root = scratch("saved-images-quota");
    let upstream = Upstream::start();
    let first = png();
    let mut second = other_png();
    second.extend_from_slice(&[0; 64]);
    upstream.route("/1.png", ok(first.clone()));
    upstream.route("/2.png", ok(second));
    let mut cfg = config(&upstream.origin());
    cfg.store_max_bytes = first.len() as u64 + 8;
    let s = store(&root, cfg);
    s.import(&session("q"), &upstream.url("/1.png"))
        .await
        .unwrap();
    let result = s.import(&session("q"), &upstream.url("/2.png")).await;
    assert!(
        matches!(result, Err(ImportError::QuotaExceeded)),
        "{result:?}"
    );
    assert!(
        s.read(&session("q"), &upstream.url("/2.png"))
            .unwrap()
            .is_none()
    );
    assert_eq!(
        s.read(&session("q"), &upstream.url("/1.png"))
            .unwrap()
            .unwrap()
            .bytes,
        first
    );
    // The same bytes saved for another conversation add no blob, so fit.
    upstream.route("/1-copy.png", ok(first));
    s.import(&session("q2"), &upstream.url("/1-copy.png"))
        .await
        .unwrap();
}

#[tokio::test]
async fn concurrent_imports_are_bounded_and_one_image_is_not_fetched_twice_at_once() {
    let root = scratch("saved-images-busy");
    let upstream = Upstream::start();
    upstream.route("/slow.png", Route::Gated(png()));
    upstream.route("/other.png", ok(other_png()));
    let mut cfg = config(&upstream.origin());
    cfg.max_concurrent = 1;
    let s = store(&root, cfg);
    let (first_store, first_url) = (Arc::clone(&s), upstream.url("/slow.png"));
    let first = tokio::spawn(async move { first_store.import(&session("c"), &first_url).await });
    let started = Instant::now();
    while upstream.request_count() == 0 {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "first import never started"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // The only slot is taken: another image is turned away, not queued.
    let result = s.import(&session("c"), &upstream.url("/other.png")).await;
    assert!(matches!(result, Err(ImportError::Busy)), "{result:?}");
    assert_eq!(upstream.request_count(), 1);
    upstream.open_gate();
    first.await.unwrap().unwrap();
    // The slot is free again.
    s.import(&session("c"), &upstream.url("/other.png"))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_host_that_never_answers_times_out() {
    let root = scratch("saved-images-timeout");
    let upstream = Upstream::start();
    upstream.route("/hang.png", Route::Gated(png()));
    let mut cfg = config(&upstream.origin());
    cfg.timeout_secs = 1;
    let s = store(&root, cfg);
    let started = Instant::now();
    let result = s.import(&session("h"), &upstream.url("/hang.png")).await;
    assert!(matches!(result, Err(ImportError::Timeout)), "{result:?}");
    assert!(started.elapsed() < Duration::from_secs(4));
    assert!(files(&root).is_empty());
    upstream.stop();
}

#[tokio::test]
async fn an_untrusted_certificate_is_refused() {
    // The default store trusts public roots only: the private test CA is not one.
    let root = scratch("saved-images-cert");
    let upstream = Upstream::start();
    upstream.route("/a.png", ok(png()));
    let s = SavedImages::with_tls(
        root.clone(),
        config(&upstream.origin()),
        ureq::tls::TlsConfig::default(),
    );
    let result = s.import(&session("x"), &upstream.url("/a.png")).await;
    assert!(matches!(result, Err(ImportError::Fetch(_))), "{result:?}");
    assert!(files(&root).is_empty());
}

#[test]
fn a_damaged_or_swapped_blob_is_never_served_as_an_image() {
    let root = scratch("saved-images-damaged");
    let s = store(&root, SavedImageConfig::default());
    let (key, blob) = (
        key_for(&session("d"), "https://x.example/a.png"),
        "ab".repeat(32),
    );
    create_private_dir(&s.blobs()).unwrap();
    create_private_dir(&s.keys()).unwrap();
    write_private_atomic(&s.keys(), &key, blob.as_bytes()).unwrap();
    // Key points at a blob that is not there.
    assert!(
        s.read(&session("d"), "https://x.example/a.png")
            .unwrap()
            .is_none()
    );
    // A blob that is HTML is not an image, whatever the store says.
    write_private_atomic(&s.blobs(), &blob, b"<script>alert(1)</script>").unwrap();
    assert!(
        s.read(&session("d"), "https://x.example/a.png")
            .unwrap()
            .is_none()
    );
    // A key file that is not a hash is ignored (no path traversal).
    write_private_atomic(&s.keys(), &key, b"../../etc/passwd").unwrap();
    assert!(
        s.read(&session("d"), "https://x.example/a.png")
            .unwrap()
            .is_none()
    );
}

#[test]
fn leftover_temp_files_from_a_crash_are_swept_when_a_store_opens() {
    let root = scratch("saved-images-sweep");
    let first = store(&root, SavedImageConfig::default());
    create_private_dir(&first.blobs()).unwrap();
    fs::write(first.blobs().join(".tmp-dead"), b"partial").unwrap();
    fs::write(first.blobs().join("keepme"), b"x").unwrap();
    let _second = store(&root, SavedImageConfig::default());
    assert!(!first.blobs().join(".tmp-dead").exists());
    assert!(first.blobs().join("keepme").exists());
}

#[tokio::test]
async fn a_refused_save_leaves_no_orphan_blob() {
    let root = scratch("saved-images-no-orphan");
    let upstream = Upstream::start();
    upstream.route("/1.png", ok(png()));
    upstream.route("/2.png", ok(other_png()));
    let mut s = store(&root, config(&upstream.origin()));
    // Key quota of one: the second (new bytes, new key) must be refused
    // before its blob is written.
    Arc::get_mut(&mut s).unwrap().max_keys = 1;
    s.import(&session("k"), &upstream.url("/1.png"))
        .await
        .unwrap();
    let result = s.import(&session("k"), &upstream.url("/2.png")).await;
    assert!(
        matches!(result, Err(ImportError::QuotaExceeded)),
        "{result:?}"
    );
    assert_eq!(fs::read_dir(root.join("blobs")).unwrap().count(), 1);
    assert_eq!(fs::read_dir(root.join("keys")).unwrap().count(), 1);
    assert!(
        s.read(&session("k"), &upstream.url("/2.png"))
            .unwrap()
            .is_none()
    );
    // Re-saving an existing key is not a new key, so it still works.
    s.import(&session("k"), &upstream.url("/1.png"))
        .await
        .unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn a_failed_key_write_removes_the_blob_it_just_created_but_keeps_shared_ones() {
    use std::os::unix::fs::PermissionsExt;
    let root = scratch("saved-images-key-fail");
    let upstream = Upstream::start();
    upstream.route("/1.png", ok(png()));
    upstream.route("/2.png", ok(other_png()));
    let s = store(&root, config(&upstream.origin()));
    s.import(&session("a"), &upstream.url("/1.png"))
        .await
        .unwrap();
    let keys = root.join("keys");
    // Root ignores directory modes; skip the proof rather than fake it.
    fs::set_permissions(&keys, fs::Permissions::from_mode(0o500)).unwrap();
    if fs::File::create(keys.join(".probe")).is_ok() {
        fs::set_permissions(&keys, fs::Permissions::from_mode(0o700)).unwrap();
        return;
    }
    // New bytes, key write fails: the new blob is removed.
    let result = s.import(&session("a"), &upstream.url("/2.png")).await;
    assert!(matches!(result, Err(ImportError::Storage(_))), "{result:?}");
    // Same bytes as an existing blob under another key: the shared blob stays.
    let shared = s.import(&session("b"), &upstream.url("/1.png")).await;
    assert!(matches!(shared, Err(ImportError::Storage(_))), "{shared:?}");
    fs::set_permissions(&keys, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(fs::read_dir(root.join("blobs")).unwrap().count(), 1);
    assert_eq!(
        s.read(&session("a"), &upstream.url("/1.png"))
            .unwrap()
            .unwrap()
            .bytes,
        png()
    );
}

#[test]
fn the_import_cap_can_never_exceed_what_is_served_back() {
    let root = scratch("saved-images-ceiling");
    let cfg = SavedImageConfig {
        max_bytes: u64::MAX,
        ..Default::default()
    };
    let s = store(&root, cfg);
    assert_eq!(s.config.max_bytes, MAX_SERVED_BYTES);
}

#[test]
fn an_absurd_concurrency_limit_cannot_panic_the_store() {
    let root = scratch("saved-images-permits");
    let cfg = SavedImageConfig {
        max_concurrent: usize::MAX,
        ..Default::default()
    };
    let s = store(&root, cfg);
    assert_eq!(
        s.permits.available_permits(),
        crate::types::SAVED_IMAGE_MAX_CONCURRENT_CEILING
    );
}
