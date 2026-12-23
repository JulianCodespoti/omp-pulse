//! The files that a turn's commands left behind: only results, only from while
//! one of them ran, within bounds, and only for who may read files at all.

use super::*;
use axum::body::to_bytes;
use std::time::{Duration, UNIX_EPOCH};

/// 2026-03-02T10:00:00Z, when the fixture's turn begins.
const TEN: i64 = 1_772_445_600_000;

fn at(second: i64) -> String {
    let second = 36_000 + second;
    format!(
        "2026-03-02T{:02}:{:02}:{:02}.000Z",
        second / 3_600,
        second / 60 % 60,
        second % 60
    )
}

/// The entries omp writes for one command: the call, its start and its result.
fn command(
    id: &str,
    command: &str,
    from: i64,
    to: i64,
    output: &str,
    details: Value,
) -> [Value; 3] {
    [
        json!({"type":"message","id":format!("a-{id}"),"timestamp":at(from),"message":{"role":"assistant","content":[
            {"type":"toolCall","id":id,"name":"bash","arguments":{"command":command}},
        ]}}),
        json!({"type":"custom","customType":"tool_execution_start","id":format!("s-{id}"),"timestamp":at(from),
            "data":{"toolCallId":id,"toolName":"bash","startedAt":at(from)}}),
        json!({"type":"message","id":format!("r-{id}"),"timestamp":at(to),"message":{"role":"toolResult","toolCallId":id,"toolName":"bash",
            "content":[{"type":"text","text":output}],"details":details,"isError":false}}),
    ]
}

struct Fixture {
    root: PathBuf,
    cfg: Config,
    session: PathBuf,
}

impl Fixture {
    /// A chat in `project` whose turn runs `one` from 10:00:10 to 10:00:20 and
    /// `two` from 10:01:00 to 10:01:30, and ends with the reply `end`.
    fn new() -> Self {
        let mut entries = vec![
            json!({"type":"message","id":"u","timestamp":at(0),"message":{"role":"user","content":"Go"}}),
        ];
        entries.extend(command(
            "one",
            "python report.py",
            10,
            20,
            "Saved the totals",
            json!({}),
        ));
        entries.extend(command(
            "two",
            "node chart.mjs --to out/named.svg",
            60,
            90,
            "ok",
            json!({}),
        ));
        entries.push(json!({"type":"message","id":"end","timestamp":at(95),"message":{"role":"assistant","content":"Done."}}));
        Self::with(&entries)
    }

    fn with(entries: &[Value]) -> Self {
        let root = std::env::temp_dir().join(format!(
            "pulse-changed-files-{}-{:032x}",
            std::process::id(),
            rand::random::<u128>(),
        ));
        std::fs::create_dir_all(root.join("sessions")).unwrap();
        std::fs::create_dir_all(root.join("project")).unwrap();
        // macOS keeps its temporary folder behind a link.
        let root = root.canonicalize().unwrap();
        let session = root.join("sessions").join("chat.jsonl");
        let header = json!({"type":"session","version":3,"cwd":root.join("project")});
        let lines: Vec<String> = std::iter::once(&header)
            .chain(entries)
            .map(Value::to_string)
            .collect();
        std::fs::write(&session, lines.join("\n") + "\n").unwrap();
        Self {
            cfg: test_config(&root),
            root,
            session,
        }
    }

    /// A file in the project that last changed this many seconds after ten.
    fn file(&self, path: &str, second: i64) {
        let path = self.root.join("project").join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "x").unwrap();
        touch(&path, second);
    }

    /// Another chat of the same folder with a line at each of these seconds.
    fn other_chat(&self, seconds: &[i64]) {
        let path = self.root.join("sessions").join("other.jsonl");
        let lines: Vec<String> = seconds
            .iter()
            .map(|second| json!({"type":"message","id":format!("o{second}"),"timestamp":at(*second),"message":{"role":"user","content":"x"}}).to_string())
            .collect();
        std::fs::write(&path, lines.join("\n") + "\n").unwrap();
        touch(&path, *seconds.last().unwrap());
    }

    async fn ask(&self, body: Value) -> (StatusCode, Value) {
        let response = changed_files_sync(&self.cfg, Some(Json(body)));
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    async fn changed(&self, calls: &[&str]) -> Vec<(String, bool)> {
        let body = json!({"sessionPath": self.session, "reply": "end", "calls": calls});
        let (status, body) = self.ask(body).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let files = body["files"].as_array().unwrap();
        files
            .iter()
            .map(|file| {
                (
                    file["path"].as_str().unwrap().to_owned(),
                    file["named"].as_bool().unwrap(),
                )
            })
            .collect()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn touch(path: &FsPath, second: i64) {
    let time = UNIX_EPOCH + Duration::from_millis((TEN + second * 1_000) as u64);
    let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
    file.set_modified(time).unwrap();
}

fn named(path: &str) -> (String, bool) {
    (path.into(), true)
}
fn unnamed(path: &str) -> (String, bool) {
    (path.into(), false)
}

#[tokio::test]
async fn results_from_while_a_command_ran_are_found_newest_first() {
    let f = Fixture::new();
    f.file("out/named.svg", 75);
    f.file("out/deep/totals.CSV", 15);
    f.file("before.pdf", 5);
    f.file("between.pdf", 40);
    f.file("after.pdf", 91);
    // By-products, hidden folders, source code and notes are no results.
    for path in [
        "node_modules/a/logo.png",
        "target/doc/index.html",
        ".cache/shot.png",
        ".shot.png",
        "src/main.rs",
        "notes.md",
    ] {
        f.file(path, 70);
    }
    assert_eq!(
        f.changed(&["one", "two"]).await,
        [named("out/named.svg"), unnamed("out/deep/totals.CSV")]
    );
    assert_eq!(
        f.changed(&["one"]).await,
        [unnamed("out/deep/totals.CSV")],
        "only the calls asked about count"
    );
    assert!(
        f.changed(&["elsewhere"]).await.is_empty(),
        "a call of no such turn proves nothing"
    );
}

#[tokio::test]
async fn a_command_in_the_background_lasts_until_its_own_result() {
    let running = json!({"async":{"state":"running","jobId":"render-1","type":"bash"}});
    let mut entries: Vec<Value> = command(
        "job",
        "blender -b scene.blend",
        10,
        70,
        "[backgrounded as render-1]",
        running,
    )
    .into();
    entries.push(json!({"type":"message","id":"end","timestamp":at(75),"message":{"role":"assistant","content":"Rendering."}}));
    let f = Fixture::with(&entries);
    f.file("early.mp4", 65);
    assert!(
        f.changed(&["job"]).await.is_empty(),
        "while it runs its files are half written"
    );

    entries.push(json!({"type":"custom","customType":"job_result","id":"late","timestamp":at(300),"data":{"toolCallId":"job","toolName":"bash",
        "result":{"content":[{"type":"text","text":"done"}],"details":{"exitCode":0,"async":{"state":"completed","jobId":"render-1","type":"bash"}}}}}));
    let f = Fixture::with(&entries);
    f.file("film.mp4", 295);
    f.file("next.mp4", 310);
    assert_eq!(f.changed(&["job"]).await, [unnamed("film.mp4")]);
}

#[tokio::test]
async fn another_chat_at_work_leaves_only_what_the_commands_name() {
    let f = Fixture::new();
    f.file("out/named.svg", 75);
    f.file("whose.png", 80);
    let both = [unnamed("whose.png"), named("out/named.svg")];
    // It was over long before the turn, or began after it.
    f.other_chat(&[-900, -600]);
    assert_eq!(f.changed(&["one", "two"]).await, both);
    f.other_chat(&[600, 900]);
    assert_eq!(f.changed(&["one", "two"]).await, both);
    f.other_chat(&[30, 900]);
    assert_eq!(f.changed(&["one", "two"]).await, [named("out/named.svg")]);
}

// Windows needs a privilege to make a link.
#[cfg(unix)]
#[tokio::test]
async fn links_are_never_followed() {
    let f = Fixture::new();
    let outside = f.root.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("private.pdf"), "x").unwrap();
    touch(&outside.join("private.pdf"), 70);
    let project = f.root.join("project");
    std::os::unix::fs::symlink(&outside, project.join("folder")).unwrap();
    std::os::unix::fs::symlink(outside.join("private.pdf"), project.join("file.pdf")).unwrap();
    assert!(f.changed(&["one", "two"]).await.is_empty());
}

#[test]
fn the_walk_stops_at_each_of_its_limits() {
    let f = Fixture::new();
    for name in ["a.png", "b.png", "c.png", "one/d.png", "one/two/e.png"] {
        f.file(name, 70);
    }
    let project = f.root.join("project");
    let runs = [crate::sessions::jsonl::CallRun {
        started_ms: TEN,
        ended_ms: TEN + 100_000,
        words: String::new(),
    }];
    let found = |depth, entries, files, time| {
        let limits = changed::Limits {
            depth,
            entries,
            files,
            time: Duration::from_millis(time),
        };
        changed::walk(&project, &runs, &limits).len()
    };
    assert_eq!(found(8, 100, 24, 60_000), 5);
    assert_eq!(found(1, 100, 24, 60_000), 3);
    assert_eq!(found(2, 100, 24, 60_000), 4);
    assert_eq!(found(8, 0, 24, 60_000), 0);
    assert_eq!(found(8, 100, 2, 60_000), 2);
    assert_eq!(found(8, 100, 24, 0), 0);
}

#[tokio::test]
async fn a_question_it_cannot_place_is_refused() {
    let f = Fixture::new();
    f.file("a.png", 70);
    let session = json!(f.session);
    let many: Vec<String> = (0..=changed::MAX_CALLS)
        .map(|call| call.to_string())
        .collect();
    for body in [
        json!({"sessionPath": f.root.join("project").join("a.png"), "reply": "end", "calls": ["two"]}),
        json!({"reply": "end", "calls": ["two"]}),
        json!({"sessionPath": session, "calls": ["two"]}),
        json!({"sessionPath": session, "reply": "end", "calls": many}),
    ] {
        let (status, answer) = f.ask(body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body} {answer}");
    }
    let (status, answer) = f
        .ask(json!({"sessionPath": session, "reply": "gone", "calls": ["two"]}))
        .await;
    assert_eq!((status, &answer["files"]), (StatusCode::OK, &json!([])));
}
