use super::*;

/// A state directory with published clients, and what a daemon with the identity
/// `daemon-a` serves from it.
struct Fixture {
    state: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let state =
            std::env::temp_dir().join(format!("omp-pulse-assets-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&state);
        std::fs::create_dir_all(published::root(&state)).unwrap();
        Self { state }
    }

    /// A client whose page and lazy chunk say which one it is.
    fn client(&self, id: &str, chunk: &str) {
        let dir = published::root(&self.state).join(id);
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        let write = |name: &str, body: &str| std::fs::write(dir.join(name), body).unwrap();
        write("release-id", &format!("{id}\n"));
        write("index.html", &format!("page {id}"));
        write("index.html.br", &format!("br page {id}"));
        write("index.html.gz", &format!("gz page {id}"));
        write("notes.html", &format!("notes {id}"));
        write(&format!("assets/{chunk}"), &format!("chunk {id}"));
        write(&format!("assets/{chunk}.br"), &format!("br chunk {id}"));
    }

    fn name(&self, pointer: &str, release: &str) {
        let pointer = published::root(&self.state).join(pointer);
        std::fs::write(pointer, format!("{release}\n")).unwrap();
    }

    fn served(&self) -> Served {
        let root = published::root(&self.state);
        Served::new(None, Published::load(&root, "daemon-a"))
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.state);
    }
}

fn body(served: &Served, path: &str, accept: &str) -> Option<String> {
    let asset = served.find(path, accept)?;
    let bytes = match asset.source {
        Source::Embedded(bytes) => bytes.to_vec(),
        Source::File(path) => std::fs::read(path).unwrap(),
    };
    Some(String::from_utf8(bytes).unwrap())
}

#[test]
fn capabilities_advertise_complete_receipt_session_binding_v1() {
    assert!(CAPABILITIES.contains(&"commandReceipts"));
    let binding = CAPABILITIES
        .iter()
        .filter(|value| **value == "receipt-session-binding-v1");
    assert_eq!(binding.count(), 1);
}

#[test]
fn a_daemon_serves_the_client_published_for_it() {
    let fixture = Fixture::new("own");
    fixture.client("client-a", "Chat-aaaaaaaa.js");
    fixture.client("client-b", "Chat-bbbbbbbb.js");
    fixture.name("for-daemon-a", "client-b");
    fixture.name("for-daemon-b", "client-a");
    let served = fixture.served();
    assert_eq!(&*served.client_id, "client-b");
    for path in ["/app/", "/app/index.html", "app/", "/app"] {
        assert_eq!(body(&served, path, "").unwrap(), "page client-b", "{path}");
    }
    assert_eq!(served.find("/app/", "").unwrap().content_type, "text/html");
    let chunk = served.find("/app/assets/Chat-bbbbbbbb.js", "").unwrap();
    assert_eq!(chunk.content_type, "text/javascript");
}

#[test]
fn an_open_page_still_finds_the_chunks_of_the_client_it_came_from() {
    let fixture = Fixture::new("retired");
    fixture.client("client-a", "Chat-aaaaaaaa.js");
    fixture.client("client-b", "Chat-bbbbbbbb.js");
    fixture.name("for-daemon-a", "client-b");
    let served = fixture.served();
    let old = |accept| body(&served, "/app/assets/Chat-aaaaaaaa.js", accept);
    assert_eq!(old("").unwrap(), "chunk client-a");
    assert_eq!(old("br").unwrap(), "br chunk client-a");
    // Only what has a hash in its name: anything else would be the old page.
    std::fs::remove_file(published::root(&fixture.state).join("client-b/notes.html")).unwrap();
    assert!(body(&fixture.served(), "/app/notes.html", "").is_none());
}

#[test]
fn stored_codings_are_served_as_the_browser_accepts_them() {
    let fixture = Fixture::new("codings");
    fixture.client("client-a", "Chat-aaaaaaaa.js");
    fixture.name("for-daemon-a", "client-a");
    let served = fixture.served();
    let page = |accept| served.find("/app/", accept).unwrap().encoding;
    assert_eq!(page("gzip, deflate, br, zstd"), Some(Encoding::Br));
    assert_eq!(page("gzip, deflate"), Some(Encoding::Gzip));
    assert_eq!(page(""), None);
    assert_eq!(body(&served, "/app/", "br").unwrap(), "br page client-a");
    // Not stored in any coding.
    assert_eq!(served.find("/app/notes.html", "br").unwrap().encoding, None);
}

#[test]
fn a_pointer_can_name_nothing_but_a_finished_client_beside_it() {
    let fixture = Fixture::new("pointer");
    fixture.client("client-a", "Chat-aaaaaaaa.js");
    let outside = fixture.state.join("elsewhere");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("index.html"), "outside").unwrap();
    std::fs::write(outside.join("release-id"), "elsewhere").unwrap();
    // Half written, or renamed: not the client its name says.
    std::fs::create_dir_all(published::root(&fixture.state).join("client-c")).unwrap();
    for name in [
        "",
        "../elsewhere",
        "..",
        "client-a/assets",
        "gone",
        "client-c",
    ] {
        fixture.name("for-daemon-a", name);
        let served = fixture.served();
        assert!(served.published.client.is_none(), "{name:?}");
        assert_eq!(Some(&*served.client_id), embedded::ID.or(Some("dev")));
    }
}

#[test]
fn no_request_leaves_the_published_files() {
    let fixture = Fixture::new("escape");
    fixture.client("client-a", "Chat-aaaaaaaa.js");
    fixture.client("client-b", "Chat-bbbbbbbb.js");
    fixture.name("for-daemon-a", "client-b");
    std::fs::write(fixture.state.join("token"), "secret").unwrap();
    std::fs::write(fixture.state.join("token-aaaaaaaa.js"), "secret").unwrap();
    let served = fixture.served();
    for path in [
        "/",
        "",
        "..",
        "/nope.js",
        "/app/../../token",
        "/app/../../../token",
        "/app/..\\..\\..\\token",
        "/app/assets/../../../token-aaaaaaaa.js",
        "/app//etc/passwd",
        "/app/C:/token-aaaaaaaa.js",
        "/app/assets",
        "/app/assets/",
        "/app/assets/ééééééé.js",
        "/app/for-daemon-a",
        "/client-a/index.html",
    ] {
        assert!(served.find(path, "br, gzip").is_none(), "{path}");
    }
}

#[cfg(unix)] // Making a link needs a privilege on Windows.
#[test]
fn a_link_among_the_published_files_is_not_followed() {
    let fixture = Fixture::new("link");
    fixture.client("client-a", "Chat-aaaaaaaa.js");
    fixture.name("for-daemon-a", "client-a");
    let token = fixture.state.join("token");
    std::fs::write(&token, "secret").unwrap();
    let link = published::root(&fixture.state).join("client-a/token");
    std::os::unix::fs::symlink(token, link).unwrap();
    assert!(fixture.served().find("/app/token", "").is_none());
}

#[test]
fn the_android_app_is_served_once_it_is_complete() {
    let fixture = Fixture::new("apk");
    let dir = published::root(&fixture.state).join("apk-7");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("app-release.apk"), "apk").unwrap();
    fixture.name("apk", "apk-7");
    assert!(fixture.served().find("/app-release.apk", "").is_none());
    std::fs::write(dir.join("app-release.json"), "{}").unwrap();
    let served = fixture.served();
    let apk = served.find("/app-release.apk", "br").unwrap();
    assert_eq!(apk.content_type, "application/octet-stream");
    assert_eq!(body(&served, "/app-release.json", "").unwrap(), "{}");
}

#[test]
fn a_file_of_the_override_directory_wins_as_it_is() {
    let fixture = Fixture::new("override");
    fixture.client("client-a", "Chat-aaaaaaaa.js");
    fixture.name("for-daemon-a", "client-a");
    // The override mirrors the web paths: the client's files live under `app/`.
    let dir = fixture.state.join("live");
    std::fs::create_dir_all(dir.join("app")).unwrap();
    std::fs::write(dir.join("app").join("index.html"), "live page").unwrap();
    let served = Served {
        override_dir: Some(dir),
        ..fixture.served()
    };
    let page = served.find("/app/", "br, gzip").unwrap();
    assert_eq!((page.encoding, page.content_type), (None, "text/html"));
    assert_eq!(body(&served, "/app/", "br, gzip").unwrap(), "live page");
    // One it does not have comes from the client.
    assert_eq!(
        body(&served, "/app/notes.html", "").unwrap(),
        "notes client-a"
    );
    assert!(served.find("/app/../../token", "").is_none());
}

#[cfg(feature = "embedded-client")]
#[test]
fn a_daemon_nothing_is_published_for_serves_the_client_it_carries() {
    let fixture = Fixture::new("embedded");
    fixture.client("client-a", "Chat-aaaaaaaa.js");
    fixture.name("for-daemon-b", "client-a");
    let served = fixture.served();
    assert_eq!(&*served.client_id, embedded::ID.unwrap());
    let page = served.find("/app/", "").unwrap();
    assert_eq!(page.content_type, "text/html");
    assert!(matches!(page.source, Source::Embedded(html) if html.len() > 1000));
    for (path, content_type) in [
        ("/app/sw.js", "text/javascript"),
        // No leading slash is fine (the axum wildcard passes rel without it).
        ("app/sw.js", "text/javascript"),
        ("/app/manifest.webmanifest", "application/manifest+json"),
        ("/app/icon-192.png", "image/png"),
        ("/app/icon.svg", "image/svg+xml"),
    ] {
        assert_eq!(served.find(path, "").unwrap().content_type, content_type);
    }
    // A page of a client that was published before keeps its chunks as well.
    let old = body(&served, "/app/assets/Chat-aaaaaaaa.js", "");
    assert_eq!(old.unwrap(), "chunk client-a");
}

/// One test, because what is served is one per process.
#[test]
fn a_running_daemon_notices_what_is_published_and_refuses_to_start_with_nothing() {
    let fixture = Fixture::new("running");
    let (seen, changes) = std::sync::mpsc::channel();
    let started = start(&fixture.state, None, move || {
        let _ = seen.send(client_id());
    });
    match embedded::ID {
        Some(id) => {
            started.unwrap();
            assert_eq!(&*client_id(), id);
        }
        None => {
            let refusal = started.unwrap_err();
            assert!(refusal.contains(&format!("for-{DAEMON_ID}")), "{refusal}");
        }
    }
    fixture.client("client-a", "Chat-aaaaaaaa.js");
    let root = published::root(&fixture.state);
    std::fs::write(root.join(".new"), "client-a\n").unwrap();
    std::fs::rename(root.join(".new"), published::pointer(&root, DAEMON_ID)).unwrap();
    let deadline = std::time::Duration::from_secs(10);
    assert_eq!(&*changes.recv_timeout(deadline).unwrap(), "client-a");
    assert_eq!(client_for(&fixture.state).unwrap(), "client-a");
    start(&fixture.state, None, || ()).unwrap();
    *SERVED.write().unwrap() = None;
    *WATCH.lock().unwrap() = None;
}

#[test]
fn accept_encoding_prefers_brotli_and_honours_refusals() {
    use Encoding::{Br, Gzip};
    // Chrome over HTTPS, and over plain http (no br).
    assert_eq!(
        accepted_codings("gzip, deflate, br, zstd"),
        [Some(Br), Some(Gzip)]
    );
    assert_eq!(accepted_codings("gzip, deflate"), [None, Some(Gzip)]);
    assert_eq!(accepted_codings("BR;q=0.5"), [Some(Br), None]);
    assert_eq!(accepted_codings("br;q=0, gzip"), [None, Some(Gzip)]);
    assert_eq!(accepted_codings("gzip; q=0.0"), [None, None]);
    // Loopback requests reach the handler with the header stripped.
    assert_eq!(accepted_codings(""), [None, None]);
    assert_eq!(accepted_codings("identity, *"), [None, None]);
}
