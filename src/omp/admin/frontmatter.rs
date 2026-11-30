//! Read only bounded Markdown frontmatter; never expose a skill or agent body.

use serde::de::DeserializeOwned;
use std::path::Path;
use tokio::io::AsyncReadExt;

const MAX_FRONTMATTER: u64 = 64 * 1024;

pub(super) async fn read<T: DeserializeOwned>(path: &Path) -> Option<T> {
    if !tokio::fs::metadata(path).await.ok()?.is_file() {
        return None;
    }
    let mut file = tokio::fs::File::open(path)
        .await
        .ok()?
        .take(MAX_FRONTMATTER);
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).await.ok()?;
    let frontmatter = parse_document(&bytes)?;
    serde_yaml_ng::from_slice(frontmatter).ok()
}

fn parse_document(mut bytes: &[u8]) -> Option<&[u8]> {
    bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    // omp's Markdown parser repairs a leading HTML comment before metadata.
    while let Some(comment) = bytes.trim_ascii_start().strip_prefix(b"<!--") {
        let close = comment.windows(3).position(|window| window == b"-->")?;
        bytes = comment.get(close + 3..)?.trim_ascii_start();
    }
    let open = bytes.iter().position(|byte| *byte == b'\n')?;
    if bytes
        .get(..open)?
        .strip_suffix(b"\r")
        .unwrap_or(bytes.get(..open)?)
        != b"---"
    {
        return None;
    }
    let body = bytes.get(open + 1..)?;
    let mut start = 0;
    for line in body.split_inclusive(|byte| *byte == b'\n') {
        if line.trim_ascii_end() == b"---" {
            return body.get(..start);
        }
        start += line.len();
    }
    None
}
