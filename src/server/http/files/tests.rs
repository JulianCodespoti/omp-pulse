use super::*;

mod changed_files;
mod file_read;
mod file_write;
mod internal_resources;
mod outside_files;
mod path_containment;
mod session_images;

/// A daemon whose home folder and sessions live under `root`.
fn test_config(root: &FsPath) -> Config {
    Config {
        host: "127.0.0.1".into(),
        port: 0,
        sessions_root: root.join("sessions"),
        omp_bin: root.join("no-transport-executable"),
        public_dir: None,
        token_hash: None,
        max_children: 0,
        push_store_path: root.join("push.json"),
        vapid_path: root.join("vapid.json"),
        state_dir: root.join("state"),
        home: root.to_path_buf(),
        watch_interval_ms: 250,
        ws_queue_cap: 4,
        ws_queue_bytes: 1 << 20,
        child_idle_secs: 900,
        child_unwatched_secs: 300,
        child_recent_secs: 0,
        child_rss_mb: 0,
        child_lean_js: false,
        prewarm_on_attach: false,
        owner_cache_ms: 3000,
        ws_deflate_min: 4096,
        paths: Arc::new(crate::paths::Paths::default()),
        asr_python: None,
        asr_model_dir: None,
        asr_threads: 1,
        terminal: crate::types::TerminalPreference::Auto,
        saved_images: Default::default(),
        previews: Default::default(),
    }
}

#[test]
fn failed_downloads_have_error_status_not_successful_file_bytes() {
    for (kind, status) in [
        (std::io::ErrorKind::NotFound, StatusCode::NOT_FOUND),
        (std::io::ErrorKind::PermissionDenied, StatusCode::FORBIDDEN),
        (std::io::ErrorKind::Other, StatusCode::INTERNAL_SERVER_ERROR),
    ] {
        assert_eq!(
            download_error(&std::io::Error::new(kind, "fixture")).status(),
            status
        );
    }
}

#[test]
fn missing_project_folder_is_a_structured_404_not_a_fallback() {
    let root = std::env::temp_dir().join(format!(
        "pulse-project-root-{:032x}",
        rand::random::<u128>()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let project = root.join("project");
    std::fs::create_dir(&project).unwrap();
    let session = root.join("session.jsonl");
    std::fs::write(
        &session,
        json!({"type":"session","version":3,"cwd":project}).to_string(),
    )
    .unwrap();
    assert_eq!(project_cwd(&session).ok().unwrap(), project);
    std::fs::remove_dir(&project).unwrap();
    let response = *project_cwd(&session).err().unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    std::fs::remove_dir_all(root).unwrap();
}
