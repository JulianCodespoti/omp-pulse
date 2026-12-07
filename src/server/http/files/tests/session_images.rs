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
            project: project.canonicalize().unwrap(),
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
