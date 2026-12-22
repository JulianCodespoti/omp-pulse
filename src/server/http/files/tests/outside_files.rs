//! Reads of files outside the chat's project folder: only what the chat names,
//! only to read, and never through a link inside the project.

use super::*;
use axum::body::to_bytes;

struct Fixture {
    root: PathBuf,
    cfg: Config,
    session: PathBuf,
}

impl Fixture {
    /// A home folder holding `project` (the chat's folder) and `elsewhere`,
    /// with a transcript of the given entries.
    fn new(entries: &[Value]) -> Self {
        let root = std::env::temp_dir().join(format!(
            "pulse-outside-files-{}-{:032x}",
            std::process::id(),
            rand::random::<u128>(),
        ));
        for dir in ["sessions", "project", "elsewhere"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("project").join("in.md"), "inside").unwrap();
        for name in ["report.md", "report.md.bak", "secret.md"] {
            std::fs::write(root.join("elsewhere").join(name), name).unwrap();
        }
        let session = root.join("sessions").join("chat.jsonl");
        let header = json!({"type":"session","version":3,"cwd":root.join("project")});
        let lines: Vec<String> = std::iter::once(&header)
            .chain(entries)
            .map(Value::to_string)
            .collect();
        std::fs::write(&session, lines.join("\n") + "\n").unwrap();
        let cfg = test_config(&root);
        Self { root, cfg, session }
    }

    /// The path of `name` in `elsewhere`, as an agent would write it.
    fn elsewhere(&self, name: &str) -> String {
        self.root
            .join("elsewhere")
            .join(name)
            .to_string_lossy()
            .into_owned()
    }

    /// Append an assistant reply, so a test can name a path under its own root.
    fn reply(&self, text: &str) {
        self.append(&said("assistant", text));
    }

    fn append(&self, entry: &Value) {
        use std::io::Write as _;
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&self.session)
            .unwrap();
        writeln!(file, "{entry}").unwrap();
    }

    fn query(&self, path: &str) -> FilesQuery {
        FilesQuery {
            session: Some(self.session.to_string_lossy().into_owned()),
            path: Some(path.into()),
            search: None,
        }
    }

    async fn read(&self, path: &str) -> Value {
        let response = file_sync(&self.cfg, self.query(path));
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
    }

    fn raw(&self, path: &str) -> Response {
        let q = self.query(path);
        raw_file(&self.cfg, q.session, q.path)
    }

    async fn info(&self, paths: &[&str]) -> Vec<String> {
        let body = json!({"sessionPath": self.session, "paths": paths});
        let response = file_info_sync(&self.cfg, Some(Json(body)));
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        body["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| file["path"].as_str().unwrap().to_string())
            .collect()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn said(role: &str, text: &str) -> Value {
    json!({"type":"message","message":{"role":role,"content":[{"type":"text","text":text}]}})
}

#[tokio::test]
async fn a_file_the_chat_names_opens_read_only_and_cannot_be_saved() {
    let fx = Fixture::new(&[]);
    let path = fx.elsewhere("report.md");
    fx.reply(&format!("The report is at `{path}`."));

    let file = fx.read(&path).await;
    assert_eq!(file["ok"], true, "{file}");
    assert_eq!(file["content"], "report.md");
    assert_eq!(file["readOnly"], true);
    assert_eq!(fx.raw(&path).status(), StatusCode::OK);

    let save = json!({
        "sessionPath": fx.session, "path": path,
        "content": "overwritten", "expectedContent": "report.md",
    });
    let response = post_file_sync(&fx.cfg, |_| false, Some(Json(save)));
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["ok"], false);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "report.md");
}

#[tokio::test]
async fn a_file_the_chat_does_not_name_stays_closed() {
    let fx = Fixture::new(&[]);
    let path = fx.elsewhere("secret.md");
    // Tool output, thinking and a longer path all hold the text without naming the file.
    fx.append(&said("toolResult", &path));
    fx.append(&json!({"type":"message","message":{"role":"assistant","content":[{"type":"thinking","thinking":path}]}}));
    fx.reply(&format!("See {path}.bak, /srv{path} and {path}-old."));
    let file = fx.read(&path).await;
    assert_eq!(file["ok"], false);
    assert!(file.get("content").is_none());
    assert_eq!(fx.raw(&path).status(), StatusCode::FORBIDDEN);
    assert!(fx.info(&[&path]).await.is_empty());
}

#[tokio::test]
async fn home_and_parent_paths_open_as_the_agent_wrote_them() {
    let fx = Fixture::new(&[
        said(
            "assistant",
            "Saved to ~/elsewhere/report.md, and see ../elsewhere/secret.md.",
        ),
        said("user", "open ~/project/in.md"),
    ]);
    for path in ["~/elsewhere/report.md", "../elsewhere/secret.md"] {
        let file = fx.read(path).await;
        assert_eq!(file["ok"], true, "{path}: {file}");
        assert_eq!(file["readOnly"], true, "{path}");
    }
    // The same file by a path the chat never wrote.
    assert_eq!(fx.read("~/elsewhere/secret.md").await["ok"], false);
    // A `~/` path into the project is an ordinary project file.
    let inside = fx.read("~/project/in.md").await;
    assert_eq!(inside["content"], "inside");
    assert_eq!(inside["readOnly"], false);
}

#[tokio::test]
async fn a_link_with_an_encoded_name_opens_the_file_it_means() {
    let fx = Fixture::new(&[said(
        "assistant",
        "[Q1](~/elsewhere/my%20report.md) and [notes](my%20notes.md) and [x](%2Fetc%2Fhosts)",
    )]);
    std::fs::write(fx.root.join("elsewhere").join("my report.md"), "q1").unwrap();
    std::fs::write(fx.root.join("project").join("my notes.md"), "notes").unwrap();
    assert_eq!(fx.read("~/elsewhere/my%20report.md").await["content"], "q1");
    let inside = fx.read("my%20notes.md").await;
    assert_eq!(inside["content"], "notes");
    assert_eq!(inside["name"], "my notes.md");
    // A save would write `my%20notes.md`, so it is not offered.
    assert_eq!(inside["readOnly"], true);
    assert_eq!(fx.read("%2Fetc%2Fhosts").await["ok"], false);
}

#[tokio::test]
async fn a_file_the_agent_wrote_opens_without_a_mention() {
    let fx = Fixture::new(&[]);
    let (wrote, read) = (fx.elsewhere("report.md"), fx.elsewhere("secret.md"));
    fx.append(
        &json!({"type":"message","message":{"role":"assistant","content":[
            {"type":"toolCall","id":"1","name":"write","arguments":{"path":wrote,"content":"x"}},
            {"type":"toolCall","id":"2","name":"read","arguments":{"path":read}},
        ]}}),
    );
    assert_eq!(fx.read(&wrote).await["ok"], true);
    assert_eq!(fx.read(&read).await["ok"], false);
}

// Creating symlinks on Windows can require a privilege the test runner lacks.
#[cfg(unix)]
#[tokio::test]
async fn a_link_inside_the_project_never_leads_out_even_when_named() {
    let fx = Fixture::new(&[]);
    let link = fx.root.join("project").join("notes.md");
    std::os::unix::fs::symlink(fx.elsewhere("secret.md"), &link).unwrap();
    let absolute = link.to_string_lossy().into_owned();
    fx.reply(&format!("Read notes.md or {absolute} or ./notes.md"));
    for path in ["notes.md", "./notes.md", absolute.as_str()] {
        assert_eq!(fx.read(path).await["ok"], false, "{path}");
        assert_eq!(fx.raw(path).status(), StatusCode::FORBIDDEN, "{path}");
    }
}

#[tokio::test]
async fn a_folder_or_missing_file_is_refused_even_when_named() {
    let fx = Fixture::new(&[]);
    let (missing, folder) = (
        fx.elsewhere("gone.md"),
        fx.root.join("elsewhere").to_string_lossy().into_owned(),
    );
    fx.reply(&format!("{missing} and {folder}"));
    assert_eq!(fx.raw(&missing).status(), StatusCode::NOT_FOUND);
    assert_eq!(fx.raw(&folder).status(), StatusCode::BAD_REQUEST);
    assert_eq!(fx.read(&folder).await["error"], "not a file");
}

#[tokio::test]
async fn a_download_over_the_cap_is_refused() {
    let fx = Fixture::new(&[]);
    let path = fx.elsewhere("big.pdf");
    let file = std::fs::File::create(&path).unwrap();
    file.set_len(64 * 1024 * 1024 + 1).unwrap();
    fx.reply(&path);
    assert_eq!(fx.raw(&path).status(), StatusCode::PAYLOAD_TOO_LARGE);
    file.set_len(4).unwrap();
    let small = fx.raw(&path);
    assert_eq!(small.status(), StatusCode::OK);
    assert_eq!(small.headers()["content-type"], "application/pdf");
}

#[tokio::test]
async fn file_info_lists_only_files_the_chat_could_open() {
    let fx = Fixture::new(&[]);
    let (named, unnamed) = (fx.elsewhere("report.md"), fx.elsewhere("secret.md"));
    fx.reply(&format!("{named} and in.md"));
    assert_eq!(
        fx.info(&["in.md", &unnamed, "gone.md", &named, "."]).await,
        ["in.md".to_string(), named],
    );
    let many = vec!["in.md"; readable::MAX_INFO_PATHS + 1];
    let body = json!({"sessionPath": fx.session, "paths": many});
    assert_eq!(
        file_info_sync(&fx.cfg, Some(Json(body))).status(),
        StatusCode::BAD_REQUEST
    );
}
