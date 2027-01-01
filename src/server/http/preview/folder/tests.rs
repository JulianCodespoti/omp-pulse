//! Folder grants: which pages open, and what a granted page may read.

use super::*;
use axum::body::to_bytes;

struct Fixture {
    root: PathBuf,
    project: PathBuf,
    outside: PathBuf,
    session: PathBuf,
}

impl Fixture {
    /// A project folder and a folder outside it; the assistant's reply is `text`.
    fn new(text: &str) -> Self {
        // Hidden, as the folder of a worktree often is.
        let root = std::env::temp_dir().join(format!(
            ".pulse-page-preview-{:032x}",
            rand::random::<u128>()
        ));
        let project = root.join("project");
        let outside = root.join("outside");
        std::fs::create_dir_all(project.join("out")).unwrap();
        std::fs::create_dir_all(project.join("assets")).unwrap();
        std::fs::create_dir_all(project.join(".git")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(
            project.join("out").join("report.html"),
            "<html><head></head><body>hi</body></html>",
        )
        .unwrap();
        std::fs::write(project.join("out").join("my report.html"), "<p>spaced</p>").unwrap();
        std::fs::write(project.join("assets").join("app.css"), "body{}").unwrap();
        std::fs::write(project.join("data.json"), "{}").unwrap();
        std::fs::write(project.join(".env"), "SECRET=1").unwrap();
        std::fs::write(project.join(".git").join("config"), "x").unwrap();
        std::fs::write(project.join("notes.rs"), "fn main() {}").unwrap();
        std::fs::write(outside.join("report.html"), "<img src=\"chart.png\">").unwrap();
        std::fs::write(outside.join("chart.png"), [0x89, b'P', b'N', b'G']).unwrap();
        let session = root.join("session.jsonl");
        let header = json!({"type":"session","version":3,"cwd":project});
        let message = json!({"type":"message","message":{"role":"assistant","content":[{"type":"text","text":text}]}});
        std::fs::write(&session, format!("{header}\n{message}\n")).unwrap();
        Self {
            root,
            project,
            outside,
            session,
        }
    }

    fn outside_page(&self) -> String {
        self.outside.join("report.html").display().to_string()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn status(result: Result<Page, Refusal>) -> StatusCode {
    match result {
        Ok(_) => StatusCode::OK,
        Err((status, _)) => status,
    }
}

#[test]
fn a_project_page_opens_with_the_project_folder_as_its_root() {
    let fx = Fixture::new("Done.");
    for written in ["out/report.html", "./out/report.html"] {
        let page = resolve_page(&fx.session, written).unwrap();
        assert_eq!(page.grant.root, fx.project.canonicalize().unwrap());
        assert_eq!(page.entry, "out/report.html");
        assert!(page.grant.data_files);
    }
    // An absolute path or file URL into the project needs no mention either.
    let absolute = fx
        .project
        .join("out")
        .join("report.html")
        .display()
        .to_string();
    assert_eq!(
        resolve_page(&fx.session, &absolute).unwrap().entry,
        "out/report.html"
    );
}

#[test]
fn a_percent_encoded_name_finds_the_file() {
    let fx = Fixture::new("Done.");
    let page = resolve_page(&fx.session, "out/my%20report.html").unwrap();
    assert_eq!(page.entry, "out/my report.html");
    assert_eq!(encode_path(&page.entry), "out/my%20report.html");
}

#[test]
fn only_html_pages_open() {
    let fx = Fixture::new("Done.");
    assert_eq!(
        status(resolve_page(&fx.session, "notes.rs")),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        status(resolve_page(&fx.session, "out/missing.html")),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        status(resolve_page(&fx.session, "../outside/report.html")),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        status(resolve_page(&fx.session, "//server/share/x.html")),
        StatusCode::BAD_REQUEST
    );
}

#[test]
fn a_page_outside_the_project_opens_only_when_a_message_names_it() {
    let silent = Fixture::new("Done.");
    assert_eq!(
        status(resolve_page(&silent.session, &silent.outside_page())),
        StatusCode::FORBIDDEN
    );

    let named = Fixture::new("placeholder");
    let page_path = named.outside_page();
    let message = json!({"type":"message","message":{"role":"assistant","content":[{"type":"text","text":format!("Report: {page_path}")}]}});
    let header = json!({"type":"session","version":3,"cwd":named.project});
    std::fs::write(&named.session, format!("{header}\n{message}\n")).unwrap();
    let page = resolve_page(&named.session, &page_path).unwrap();
    assert_eq!(page.grant.root, named.outside.canonicalize().unwrap());
    assert_eq!(page.entry, "report.html");
}

#[test]
fn a_mention_in_a_tool_result_grants_nothing() {
    let fx = Fixture::new("Done.");
    let page_path = fx.outside_page();
    let header = json!({"type":"session","version":3,"cwd":fx.project});
    let tool = json!({"type":"message","message":{"role":"toolResult","content":[{"type":"text","text":page_path}]}});
    std::fs::write(&fx.session, format!("{header}\n{tool}\n")).unwrap();
    assert_eq!(
        status(resolve_page(&fx.session, &page_path)),
        StatusCode::FORBIDDEN
    );
}

#[test]
fn a_granted_folder_serves_web_files_but_never_hidden_or_foreign_ones() {
    let fx = Fixture::new("Done.");
    let grant = resolve_page(&fx.session, "out/report.html").unwrap().grant;
    assert_eq!(
        read_file(&grant, "assets/app.css").unwrap().0,
        "text/css; charset=utf-8"
    );
    assert_eq!(
        read_file(&grant, "data.json").unwrap().0,
        "application/json"
    );
    assert_eq!(
        read_file(&grant, "out/").unwrap_err().0,
        StatusCode::NOT_FOUND
    );
    for refused in [
        ".env",
        ".git/config",
        "notes.rs",
        "out/../.env",
        "../outside/report.html",
        "C:/x.html",
    ] {
        assert_eq!(
            read_file(&grant, refused).unwrap_err().0,
            StatusCode::NOT_FOUND,
            "{refused}"
        );
    }
}

#[test]
fn a_shared_root_serves_page_assets_but_no_data_files() {
    let fx = Fixture::new("Done.");
    let grant = FolderGrant {
        root: fx.project.canonicalize().unwrap(),
        data_files: false,
    };
    assert!(read_file(&grant, "assets/app.css").is_ok());
    assert_eq!(
        read_file(&grant, "data.json").unwrap_err().0,
        StatusCode::NOT_FOUND
    );
}

// A root-absolute reference resolves only on a filesystem rooted at `/`.
#[cfg(unix)]
#[test]
fn an_absolute_reference_under_the_root_is_served() {
    let fx = Fixture::new("Done.");
    let grant = resolve_page(&fx.session, "out/report.html").unwrap().grant;
    let css = fx
        .project
        .canonicalize()
        .unwrap()
        .join("assets")
        .join("app.css");
    let rest = css.display().to_string();
    assert!(read_file(&grant, rest.trim_start_matches('/')).is_ok());
    // An absolute path outside the root is not.
    let foreign = fx
        .outside
        .canonicalize()
        .unwrap()
        .join("chart.png")
        .display()
        .to_string();
    assert!(read_file(&grant, foreign.trim_start_matches('/')).is_err());
}

// Symlinks need no privilege only on Unix.
#[cfg(unix)]
#[test]
fn a_symlink_out_of_the_root_is_not_followed() {
    let fx = Fixture::new("Done.");
    std::os::unix::fs::symlink(
        fx.outside.join("chart.png"),
        fx.project.join("assets").join("leak.png"),
    )
    .unwrap();
    std::os::unix::fs::symlink(
        fx.project.join(".git"),
        fx.project.join("assets").join("git"),
    )
    .unwrap();
    let grant = resolve_page(&fx.session, "out/report.html").unwrap().grant;
    assert!(read_file(&grant, "assets/leak.png").is_err());
    assert!(read_file(&grant, "assets/git/config").is_err());
}

#[tokio::test]
async fn a_served_page_is_read_only_and_its_absolute_references_stay_in_the_preview() {
    let fx = Fixture::new("Done.");
    std::fs::write(
        fx.project.join("out").join("abs.html"),
        "<link href=\"/assets/app.css\"><script src=\"//cdn.example/x.js\"></script><img src='file:///tmp/a.png'>",
    )
    .unwrap();
    let grant = resolve_page(&fx.session, "out/abs.html").unwrap().grant;
    let get = Request::builder()
        .method(Method::GET)
        .body(Body::empty())
        .unwrap();
    let app = "https://desk.ts.net";
    let response = serve(grant.clone(), app, "tok", "out/abs.html".into(), get).await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let html = String::from_utf8(body.to_vec()).unwrap();
    assert!(html.contains("href=\"/p/tok/assets/app.css\""), "{html}");
    assert!(html.contains("src=\"//cdn.example/x.js\""), "{html}");
    assert!(html.contains("src='/p/tok/tmp/a.png'"), "{html}");

    let post = Request::builder()
        .method(Method::POST)
        .body(Body::empty())
        .unwrap();
    let response = serve(grant, app, "tok", "out/abs.html".into(), post).await;
    assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
}

#[tokio::test]
async fn every_preview_response_is_sandboxed_even_outside_the_iframe() {
    let fx = Fixture::new("Done.");
    let grant = resolve_page(&fx.session, "out/report.html").unwrap().grant;
    let token = issue(grant, "https://desk.ts.net".into());
    for (token, rest) in [(token.as_str(), "out/report.html"), ("unknown", "x.html")] {
        let get = Request::builder()
            .method(Method::GET)
            .body(Body::empty())
            .unwrap();
        let response = answer(token, rest.to_string(), get).await;
        let csp = response
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .unwrap();
        assert!(csp.to_str().unwrap().starts_with("sandbox "), "{rest}");
    }
}

#[tokio::test]
async fn a_page_may_read_what_it_is_made_of_but_no_data_and_no_other_page() {
    let fx = Fixture::new("Done.");
    let grant = resolve_page(&fx.session, "out/report.html").unwrap().grant;
    for (rest, allowed) in [
        ("assets/app.css", true),
        ("data.json", false),
        ("out/report.html", false),
    ] {
        let get = Request::builder()
            .method(Method::GET)
            .body(Body::empty())
            .unwrap();
        let response = serve(grant.clone(), "", "tok", rest.to_string(), get).await;
        assert_eq!(response.status(), StatusCode::OK, "{rest}");
        let cross = response.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN);
        assert_eq!(cross.is_some(), allowed, "{rest}");
    }
}
