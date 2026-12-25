//! `/api/image` regressions: embedded-only, confined relative paths, bounded reads.

use super::*;
use axum::body::to_bytes;

struct Fixture {
    root: PathBuf,
    project: PathBuf,
    session: PathBuf,
}

impl Fixture {
    fn new(text: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "pulse-session-image-{:032x}",
            rand::random::<u128>()
        ));
        let project = root.join("project");
        std::fs::create_dir_all(project.join("shots")).unwrap();
        let session = root.join("session.jsonl");
        let header = json!({"type":"session","version":3,"cwd":project});
        let message = json!({"type":"message","message":{"role":"assistant","content":[{"type":"text","text":text}]}});
        std::fs::write(&session, format!("{header}\n{message}\n")).unwrap();
        Self {
            root: root.canonicalize().unwrap(),
            // Use the cwd as written in the chat; canonicalize() on Windows
            // introduces a verbatim device prefix that /api/image rejects.
            project,
            session,
        }
    }

    fn get(&self, path: &str) -> Response {
        session_image_response(&self.session, path)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// A picture in a question is part of what is asked. It is read where omp's own
/// dialog would read it: from the project folder, or wherever the agent points.
#[tokio::test]
async fn a_question_grants_the_pictures_it_shows_and_no_others() {
    let f = Fixture::new("Look at shots/other.png");
    let outside = f.root.join("beside.png");
    std::fs::write(&outside, b"OUT").unwrap();
    std::fs::write(f.project.join("shots/a b.png"), b"AAA").unwrap();
    std::fs::write(f.project.join("shots/other.png"), b"NO").unwrap();
    let absolute = f.project.join("shots").join("a b.png");
    let html = format!(
        r#"<form><p>Which?</p><img src="shots/a%20b.png" alt="A" style="x"><img src="../beside.png"><img src="{}">
        <pre>&lt;img src="shots/other.png"></pre><label>Pick <input name="p"></label></form>"#,
        absolute.display()
    );
    let call = json!({"type":"message","message":{"role":"assistant","content":[
        {"type":"toolCall","id":"c","name":"ask","arguments":{"html":html}}]}});
    let mut entries = std::fs::read_to_string(&f.session).unwrap();
    entries.push_str(&format!("{call}\n"));
    std::fs::write(&f.session, entries).unwrap();
    for (path, bytes) in [
        ("shots/a%20b.png", "AAA"),
        ("../beside.png", "OUT"),
        (&*absolute.to_string_lossy(), "AAA"),
    ] {
        let response = f.get(path);
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(body(response).await, bytes.as_bytes());
    }
    assert_eq!(f.get("shots/other.png").status(), StatusCode::FORBIDDEN);
    assert_eq!(
        f.get("../project/shots/other.png").status(),
        StatusCode::FORBIDDEN
    );
}

async fn body(response: Response) -> Vec<u8> {
    to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap()
        .to_vec()
}

#[tokio::test]
async fn relative_embeds_resolve_from_the_session_folder() {
    let f = Fixture::new(
        "![a](shots/a.png) <img src=\"./shots/b.PNG\" width=\"340\"> `![c](shots/c.png)`",
    );
    std::fs::write(f.project.join("shots/a.png"), b"AAA").unwrap();
    std::fs::write(f.project.join("shots/b.PNG"), b"BBB").unwrap();
    std::fs::write(f.project.join("shots/c.png"), b"CCC").unwrap();
    for (path, bytes) in [
        ("shots/a.png", "AAA"),
        ("./shots/a.png", "AAA"),
        ("shots/b.PNG", "BBB"),
        ("./shots/b.PNG", "BBB"),
    ] {
        let response = f.get(path);
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(response.headers()["content-type"], "image/png");
        assert_eq!(response.headers()["cache-control"], "private, no-store");
        assert_eq!(body(response).await, bytes.as_bytes());
    }
    // Inline code is not an embed, and a file that exists is not served on its own.
    assert_eq!(f.get("shots/c.png").status(), StatusCode::FORBIDDEN);
    assert_eq!(f.get("shots/missing.png").status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn relative_paths_cannot_leave_the_project_folder() {
    let f = Fixture::new(
        "![a](../outside.png) ![b](shots/../../outside.png) ![c](shots/../shots/in.png)",
    );
    std::fs::write(f.root.join("outside.png"), b"SECRET").unwrap();
    std::fs::write(f.project.join("shots/in.png"), b"IN").unwrap();
    for path in [
        "../outside.png",
        "shots/../../outside.png",
        "shots/../shots/in.png",
    ] {
        assert_eq!(f.get(path).status(), StatusCode::FORBIDDEN, "{path}");
    }
}

// Creating symlinks on Windows can require a privilege the test runner lacks.
#[cfg(unix)]
#[tokio::test]
async fn workspace_symlinks_cannot_expose_an_image_outside_the_project() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new("![a](link/outside.png) ![b](leak.png)");
    std::fs::write(f.root.join("outside.png"), b"OUT").unwrap();
    symlink(&f.root, f.project.join("link")).unwrap();
    symlink(f.root.join("outside.png"), f.project.join("leak.png")).unwrap();
    for path in ["link/outside.png", "leak.png"] {
        assert_eq!(f.get(path).status(), StatusCode::FORBIDDEN, "{path}");
    }
}

#[tokio::test]
async fn absolute_and_file_url_embeds_keep_working_and_still_need_an_embed() {
    let f = Fixture::new("![a](/tmp/x.png)");
    let outside = f.session.with_file_name("abs.png");
    std::fs::write(&outside, b"ABS").unwrap();
    let path = outside.to_str().unwrap().replace('\\', "/");
    let uri = if path.starts_with('/') {
        format!("file://{path}")
    } else {
        format!("file:///{path}")
    };
    let embedding = Fixture::new(&format!("![a](<{path}>) ![b](<{uri}>)"));
    for path in [path, uri] {
        let response = embedding.get(&path);
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(body(response).await, b"ABS");
        assert_eq!(f.get(&path).status(), StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn bad_requests_are_refused_before_any_read() {
    let f = Fixture::new("![a](notes.txt) ![b](shots) ![c](shots/dir.png)");
    std::fs::write(f.project.join("notes.txt"), b"text").unwrap();
    std::fs::create_dir(f.project.join("shots/dir.png")).unwrap();
    assert_eq!(f.get("").status(), StatusCode::BAD_REQUEST);
    assert_eq!(f.get("notes.txt").status(), StatusCode::BAD_REQUEST);
    assert_eq!(f.get("a\0.png").status(), StatusCode::BAD_REQUEST);
    assert_eq!(f.get("shots/dir.png").status(), StatusCode::BAD_REQUEST);
    let missing = session_image_response(&f.root.join("no-such.jsonl"), "a.png");
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn svg_keeps_its_sandbox_headers() {
    let f = Fixture::new("![a](vector.svg)");
    std::fs::write(f.project.join("vector.svg"), b"<svg onload=alert(1)/>").unwrap();
    let response = f.get("vector.svg");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "image/svg+xml");
    assert!(
        response.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .starts_with("sandbox")
    );
    assert_eq!(response.headers()["x-content-type-options"], "nosniff");
}

#[test]
fn image_reads_are_capped_on_bytes_read_not_just_metadata() {
    let f = Fixture::new("");
    let big = f.project.join("big.png");
    let file = std::fs::File::create(&big).unwrap();
    file.set_len(MAX_SESSION_IMAGE).unwrap();
    assert_eq!(
        read_session_image(&big).unwrap().len() as u64,
        MAX_SESSION_IMAGE
    );
    file.set_len(MAX_SESSION_IMAGE + 1).unwrap();
    assert_eq!(
        read_session_image(&big)
            .err()
            .unwrap()
            .into_response()
            .status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(
        read_session_image(&f.project.join("shots"))
            .err()
            .unwrap()
            .into_response()
            .status(),
        StatusCode::BAD_REQUEST
    );
}

#[test]
fn mime_types_follow_the_extension_only() {
    assert_eq!(image_mime("/tmp/drawing.SVG"), Some("image/svg+xml"));
    assert!(image_mime("/tmp/a.WEBP").is_some() && image_mime("/etc/passwd").is_none());
}

#[tokio::test]
async fn percent_encoded_spellings_try_the_exact_name_first_then_the_decoded_one() {
    let f = Fixture::new(
        "![a](shots/my%20shot.png) ![b](<shots/my other.png>) ![c](shots/both%20.png) ![d](%2e%2e/outside.png) ![e](%2Ftmp%2Fx.png)",
    );
    std::fs::write(f.project.join("shots/my shot.png"), b"DECODED").unwrap();
    std::fs::write(f.project.join("shots/my other.png"), b"SPACED").unwrap();
    std::fs::write(f.project.join("shots/both .png"), b"DECODED-BOTH").unwrap();
    std::fs::write(f.project.join("shots/both%20.png"), b"EXACT").unwrap();
    std::fs::write(f.root.join("outside.png"), b"SECRET").unwrap();
    for (path, bytes) in [
        ("shots/my%20shot.png", "DECODED"),
        ("shots/my shot.png", "DECODED"),
        ("shots/my other.png", "SPACED"),
        ("shots/both%20.png", "EXACT"),
    ] {
        let response = f.get(path);
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(body(response).await, bytes.as_bytes());
    }
    // Decoding may never turn a workspace path into `..` or an absolute path.
    assert_eq!(f.get("%2e%2e/outside.png").status(), StatusCode::FORBIDDEN);
    assert_eq!(f.get("%2Ftmp%2Fx.png").status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn metadata_and_non_message_entries_do_not_grant_reads() {
    let f = Fixture::new("plain text");
    let notes = json!({"type":"message","message":{"role":"assistant","content":[
        {"type":"toolCall","name":"x","arguments":{"text":"![a](shots/a.png)"}}]}});
    let result = json!({"type":"message","message":{"role":"toolResult","content":[
        {"type":"text","text":"![a](shots/a.png)"}]}});
    let mut text = std::fs::read_to_string(&f.session).unwrap();
    text.push_str(&format!("{notes}\n{result}\n"));
    std::fs::write(&f.session, text).unwrap();
    std::fs::write(f.project.join("shots/a.png"), b"AAA").unwrap();
    assert_eq!(f.get("shots/a.png").status(), StatusCode::FORBIDDEN);
    assert_eq!(
        f.get(&f.project.join("shots/a.png").display().to_string())
            .status(),
        StatusCode::FORBIDDEN
    );
}

/// `sandbox:` images resolve under an explicit root, so no test touches the
/// process environment or the real `/mnt/data`.
mod sandbox {
    use super::*;

    const TEXT: &str = "![a](sandbox:/mnt/data/rooms/a%20b.png) \
        [full](sandbox:/mnt/data/full.PNG) [vec](sandbox:/mnt/data/v.svg) \
        [link](sandbox:/mnt/data/rooms/../full.png) ![j](sandbox:/mnt/data/j.jpg) \
        [t](sandbox:/mnt/data/t.png) ![s](sandbox:/mnt/data/s.png) `[c](sandbox:/mnt/data/c.png)`";

    fn mount(f: &Fixture) -> PathBuf {
        let mount = f.root.join("mount");
        std::fs::create_dir_all(mount.join("rooms")).unwrap();
        mount
    }

    fn get(f: &Fixture, mount: &FsPath, path: &str) -> Response {
        sandbox_image_response(&f.session, path, Some(mount))
    }

    #[tokio::test]
    async fn embedded_and_linked_images_are_served_from_the_root_with_their_own_type() {
        let f = Fixture::new(TEXT);
        let mount = mount(&f);
        std::fs::write(mount.join("rooms/a b.png"), b"AAA").unwrap();
        std::fs::write(mount.join("full.PNG"), b"FULL").unwrap();
        std::fs::write(mount.join("j.jpg"), b"JJJ").unwrap();
        for (path, mime, bytes) in [
            ("sandbox:/mnt/data/rooms/a%20b.png", "image/png", "AAA"),
            ("sandbox:/mnt/data/rooms/a b.png", "image/png", "AAA"),
            ("sandbox:/mnt/data/full.PNG", "image/png", "FULL"),
            ("sandbox:/mnt/data/j.jpg", "image/jpeg", "JJJ"),
        ] {
            let response = sandbox_image_response(&f.session, path, Some(&mount));
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            assert_eq!(response.headers()["content-type"], mime);
            assert_eq!(response.headers()["cache-control"], "private, no-store");
            assert_eq!(body(response).await, bytes.as_bytes());
        }
        // Through the public entry point a sandbox URI is never a project path.
        std::fs::write(f.project.join("full.PNG"), b"PROJECT").unwrap();
        assert_ne!(f.get("sandbox:/mnt/data/full.PNG").status(), StatusCode::OK);
    }

    #[test]
    fn nothing_is_served_without_an_embed_or_with_a_near_miss() {
        let f = Fixture::new(TEXT);
        let mount = mount(&f);
        for name in [
            "rooms/a b.png",
            "full.PNG",
            "v.svg",
            "c.png",
            "other.png",
            "full.png",
        ] {
            std::fs::write(mount.join(name), b"X").unwrap();
        }
        for (path, status) in [
            // Present on disk but never embedded or linked.
            ("sandbox:/mnt/data/other.png", StatusCode::FORBIDDEN),
            ("sandbox:/mnt/data/c.png", StatusCode::FORBIDDEN),
            ("sandbox:/mnt/data/full.png", StatusCode::FORBIDDEN),
            // Embedded but missing on disk.
            ("sandbox:/mnt/data/j.jpg", StatusCode::NOT_FOUND),
            // Refused before any lookup: SVG, traversal, prefixes, queries.
            ("sandbox:/mnt/data/v.svg", StatusCode::BAD_REQUEST),
            (
                "sandbox:/mnt/data/rooms/../full.png",
                StatusCode::BAD_REQUEST,
            ),
            ("sandbox:/mnt/data/full.PNG?x=1", StatusCode::BAD_REQUEST),
            ("sandbox:/mnt/data/full.PNG#x", StatusCode::BAD_REQUEST),
            ("sandbox:/mnt/database/full.PNG", StatusCode::BAD_REQUEST),
            ("sandbox://mnt/data/full.PNG", StatusCode::BAD_REQUEST),
            ("Sandbox:/mnt/data/full.PNG", StatusCode::BAD_REQUEST),
            (
                "sandbox:/mnt/data/rooms%2Fa%20b.png",
                StatusCode::BAD_REQUEST,
            ),
        ] {
            assert_eq!(get(&f, &mount, path).status(), status, "{path}");
        }
        // A deployment with an unusable root has no images, not other ones.
        let none = sandbox_image_response(&f.session, "sandbox:/mnt/data/full.PNG", None);
        assert_eq!(none.status(), StatusCode::NOT_FOUND);
    }

    #[cfg(unix)]
    #[test]
    fn links_in_the_root_cannot_leave_it_or_change_the_type() {
        use std::os::unix::fs::symlink;
        let f = Fixture::new(
            "![t](sandbox:/mnt/data/t.png) ![s](sandbox:/mnt/data/s.png) ![j](sandbox:/mnt/data/j.png)",
        );
        let mount = mount(&f);
        std::fs::write(f.root.join("secret.png"), b"SECRET").unwrap();
        std::fs::write(mount.join("real.jpg"), b"JPG").unwrap();
        symlink(f.root.join("secret.png"), mount.join("s.png")).unwrap();
        symlink(f.root.join("session.jsonl"), mount.join("t.png")).unwrap();
        symlink("real.jpg", mount.join("j.png")).unwrap();
        assert_eq!(
            get(&f, &mount, "sandbox:/mnt/data/s.png").status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            get(&f, &mount, "sandbox:/mnt/data/t.png").status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            get(&f, &mount, "sandbox:/mnt/data/j.png").status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn a_directory_is_not_an_image() {
        let f = Fixture::new("![d](sandbox:/mnt/data/dir.png)");
        let mount = mount(&f);
        std::fs::create_dir(mount.join("dir.png")).unwrap();
        assert_eq!(
            get(&f, &mount, "sandbox:/mnt/data/dir.png").status(),
            StatusCode::BAD_REQUEST
        );
    }
}
