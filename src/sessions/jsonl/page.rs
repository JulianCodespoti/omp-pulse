//! Paged history and bounded transcript-tail reads. Tail consumers recover
//! pending tool approvals without replaying an entire session.

use super::*;
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::io;
use std::io::{BufRead, Read, Seek, SeekFrom};
use std::path::Path;

/// Max bytes read per forward chunk; the common watcher drain (a few appended
/// lines) completes inside the first `read`, so this bounds the allocation
/// without ever over-reading — the limit cut-off stops the reads entirely.
const FORWARD_CHUNK: usize = 256 * 1024;

// Give a reply its revision where we still have the actual bytes. A list
// refresh can overtake history, including a rewrite under the same entry id.
fn for_phone(entry: &mut Value, line: &[u8]) {
    super::slim::slim_entry(entry);
    if let Some(obj) = entry.as_object_mut() {
        obj.remove("replyRevision");
        if obj.get("type").is_some_and(|kind| kind == "message") {
            entry["replyRevision"] = Value::String(format!("{:016x}", stable_revision(line)));
        }
    }
}

/// Incremental forward read: parse complete newline-terminated JSONL lines
/// strictly after byte offset `after` through EOF, returning at most `limit`
/// entries (oldest→newest) plus `end_offset` = the byte offset just past the
/// last line consumed, so the caller can poll `after=end_offset` next.
///
/// Consumed-bytes semantics (replicating server.ts `readHistoryForward`):
/// when more than `limit` complete lines landed, `end_offset` advances ONLY
/// past the lines actually processed — never past unreturned entries (the
/// >200-lines/tick data-loss fix). Empty and unparseable (torn) lines are
/// > skipped but their bytes still count as consumed within the returned
/// > window. A trailing non-newline-terminated tail is never consumed; the
/// > client re-polls and picks it up once the newline lands.
///
/// The tail is read in 256 KiB chunks with early exit once `limit` entries
/// are parsed, so a long session costs only the bytes up to the batch cut —
/// never the whole [after, EOF) region, and never twice (the watcher used to
/// re-read the region `read_forward` had just read; docs/internals/performance.md F7/F12).
pub fn read_forward(path: &Path, after: u64, limit: usize) -> ForwardRead {
    let empty = || ForwardRead {
        entries: Vec::new(),
        end_offset: after,
    };
    let mut f = match fs::File::open(path) {
        Ok(f) => f,
        // File vanished between the caller's stat and here — nothing to
        // read; never throw on a racing delete.
        Err(_) => return empty(),
    };
    let size_hint = match f.metadata() {
        Ok(m) => m.len(),
        Err(_) => return empty(),
    };
    if after >= size_hint {
        return ForwardRead {
            entries: Vec::new(),
            end_offset: size_hint,
        };
    }
    if f.seek(SeekFrom::Start(after)).is_err() {
        return empty();
    }
    if limit == 0 {
        // The original loop breaks before processing any line, yet `consumed`
        // keeps its all-lines default, so end_offset still advances past every
        // complete line. Read to EOF tracking only the final-newline position.
        let mut chunk = [0u8; FORWARD_CHUNK];
        let mut last_nl: u64 = 0;
        let mut scanned: u64 = 0;
        loop {
            let n = match f.read(&mut chunk) {
                Ok(n) => n,
                Err(_) => return empty(),
            };
            if n == 0 {
                break;
            }
            if let Some(rel) = chunk[..n].iter().rposition(|&b| b == b'\n') {
                last_nl = scanned + rel as u64 + 1;
            }
            scanned += n as u64;
        }
        return ForwardRead {
            entries: Vec::new(),
            end_offset: after + last_nl,
        };
    }

    // Chunked reads with early exit: once `limit` entries are parsed the
    // unread tail can never be consumed (end_offset advances only past
    // processed lines), so it is never fetched — the old read_to_end pulled
    // the entire [after, EOF) region, including an arbitrarily large partial
    // line the watcher had already seen (docs/internals/performance.md F7/F12).
    let mut buf: Vec<u8> = Vec::new();
    let mut entries: Vec<Value> = Vec::new();
    // Relative offsets into `buf` (bytes past `after`).
    let mut line_start: u64 = 0; // start of the line currently being scanned
    let mut consumed_end: u64 = 0; // end of the last consumed line
    let mut last_newline_end: u64 = 0; // end of the final newline seen
    let mut chunk = [0u8; FORWARD_CHUNK];
    'outer: loop {
        let n = match f.read(&mut chunk) {
            Ok(n) => n,
            Err(_) => return empty(),
        };
        if n == 0 {
            break; // EOF
        }
        buf.extend_from_slice(&chunk[..n]);
        // `position` finds no newline when the buffer tail holds only an
        // incomplete line: leave the inner loop and read more (or stop at
        // EOF when the outer loop sees n == 0).
        while let Some(rel) = buf[line_start as usize..].iter().position(|&b| b == b'\n') {
            let nl = line_start as usize + rel;
            let line_end = nl as u64 + 1;
            if entries.len() < limit {
                let line = &buf[line_start as usize..nl];
                if !line.is_empty() {
                    if let Ok(mut v) = serde_json::from_slice::<Value>(line) {
                        for_phone(&mut v, line);
                        entries.push(v);
                    }
                    consumed_end = line_end;
                }
                line_start = line_end;
                last_newline_end = line_end;
            } else {
                // `limit` was reached before this line: the original loop
                // breaks at this point, so this line is not consumed and the
                // rest of the file is never read.
                break 'outer;
            }
        }
        if entries.len() >= limit {
            break;
        }
    }

    // Consumed-bytes semantics: when the limit cut the batch, advance only
    // past the lines actually processed; when the whole file was read, past
    // the final newline (empty and unparseable lines count in both windows).
    let consumed_bytes = if entries.len() >= limit {
        consumed_end
    } else {
        last_newline_end
    };
    ForwardRead {
        entries,
        end_offset: (after + consumed_bytes).min(after + buf.len() as u64),
    }
}

/// Which end of a line an offset was read at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineEdge {
    Start,
    End,
}

/// Where a reader's place in the file is now, given the entry `id` of the line
/// it was read at.
///
/// omp rewrites a session file to mark retries and to drop old tool output, and
/// every later line moves. An offset read before that points into the middle of
/// some other line or past the end: a phone asking by offset alone was told
/// there was nothing more, or skipped the line it landed in. The offset is
/// checked first, which costs one chunk; only a wrong one searches the file.
/// None when the file no longer has the line.
pub fn resolve_offset(path: &Path, offset: u64, id: &str, edge: LineEdge) -> Option<u64> {
    let is_boundary = offset == 0 || bytes_before(path, offset, 1).is_some_and(|b| b == b"\n");
    if is_boundary {
        let entries = match edge {
            LineEdge::Start => read_forward(path, offset, 1).entries,
            LineEdge::End => read_backward(path, Some(offset), 1).entries,
        };
        if entries.first().and_then(|entry| entry.get("id")?.as_str()) == Some(id) {
            return Some(offset);
        }
    }
    #[derive(serde::Deserialize)]
    struct EntryId {
        id: Option<String>,
    }
    let needle = format!("\"id\":\"{id}\"");
    let mut reader = io::BufReader::with_capacity(FORWARD_CHUNK, fs::File::open(path).ok()?);
    let (mut start, mut line) = (0u64, Vec::new());
    loop {
        line.clear();
        let end = start + reader.read_until(b'\n', &mut line).ok()? as u64;
        if !line.ends_with(b"\n") {
            return None;
        }
        // A parent link or a tool's output can name the entry too; only its own line has it as its id.
        if std::str::from_utf8(&line).is_ok_and(|line| line.contains(&needle))
            && serde_json::from_slice::<EntryId>(&line)
                .is_ok_and(|entry| entry.id.as_deref() == Some(id))
        {
            return Some(if edge == LineEdge::Start { start } else { end });
        }
        start = end;
    }
}

/// Up to `count` bytes that end at `offset`.
pub(crate) fn bytes_before(path: &Path, offset: u64, count: u64) -> Option<Vec<u8>> {
    let count = count.min(offset);
    let mut file = fs::File::open(path).ok()?;
    file.seek(SeekFrom::Start(offset - count)).ok()?;
    let mut bytes = vec![0u8; count as usize];
    file.read_exact(&mut bytes).ok()?;
    Some(bytes)
}

/// Incremental backward read: pages entries ending before byte offset
/// `before` (None = EOF). Returns up to `limit` entries in file order plus
/// `next_before` = the byte offset of the first (oldest) returned entry, so
/// the next call pages further back without overlap or loss; None when the
/// oldest returned entry is the file's first line (no older data).
///
/// Reads backward in ≤256 KiB chunks, accumulating a window until it holds
/// enough complete lines to satisfy `limit` (or the file start), so single
/// lines larger than one chunk are captured whole. Only the window's bytes
/// are read from the file — a 200-line page on the 44 MiB session costs
/// ~1 chunk instead of the whole-file `fs::read` that measured 36.4 ms and a
/// 319 MB RSS spike (docs/internals/performance.md F4). Only lines that parse as JSON are returned;
/// a missing file yields an empty page.
pub fn read_backward(path: &Path, before: Option<u64>, limit: usize) -> BackwardRead {
    let empty = |end_offset: u64| BackwardRead {
        entries: Vec::new(),
        next_before: None,
        end_offset,
    };
    let mut f = match fs::File::open(path) {
        Ok(f) => f,
        // Vanished between the caller's stat and here — empty page, never an error.
        Err(_) => return empty(0),
    };
    let file_size = match f.metadata() {
        Ok(m) => m.len(),
        Err(_) => return empty(0),
    };
    let mut end = match before {
        None => file_size,
        Some(b) => b.min(file_size),
    };
    if end == 0 {
        return empty(file_size);
    }

    let mut need = limit;
    // Newest → oldest parsed entries; unparseable (but non-empty) lines still
    // consume limit slots yet are dropped here — the original two-phase shape
    // (take bytes, parse at the end) with the parse hoisted to take time so no
    // per-line `to_vec` copy exists (docs/internals/performance.md F4).
    let mut newest_first: Vec<Value> = Vec::new();
    let mut oldest_start: Option<u64> = None;
    let mut acc_start = end;
    let mut win = WinBuf::new();
    let mut end_offset = file_size;
    let mut nl_count = 0usize; // newlines inside `win`
    let mut chunk = vec![0u8; BACKWARD_CHUNK as usize];
    while need > 0 && end > 0 {
        // Grow the window backward until it holds need+1 newlines (enough to
        // bound `need` complete lines) or reaches the file start.
        while acc_start > 0 && nl_count < need + 1 {
            let ws = acc_start.saturating_sub(BACKWARD_CHUNK);
            let n = (acc_start - ws) as usize;
            // A file that shrank mid-read tears the window: hand back an
            // empty page rather than a half window with wrong offsets
            // (racing files yield empty results — never an error or panic).
            if f.seek(SeekFrom::Start(ws)).is_err() || f.read_exact(&mut chunk[..n]).is_err() {
                return empty(file_size);
            }
            nl_count += count_newlines(&chunk[..n]);
            win.prepend(&chunk[..n]);
            acc_start = ws;
        }
        let window = win.window();
        // Segment the window on newlines, recording each segment's start
        // offset relative to the window so the oldest taken line's byte
        // offset is O(1) (the original re-summed parts[..idx] per take).
        let mut parts: Vec<(&[u8], u64)> = Vec::new();
        let mut rel: u64 = 0;
        for seg in window.split(|&b| b == b'\n') {
            parts.push((seg, rel));
            rel += seg.len() as u64 + 1;
        }
        // First segment is a partial line when the window starts mid-file;
        // last segment is a partial line when the window ends mid-file.
        let lo = if acc_start > 0 { 1 } else { 0 };
        let hi = if end < file_size {
            parts.len() - 1
        } else {
            parts.len()
        };
        let complete = &parts[lo..hi];
        // Only non-empty segments are real lines (an empty trailing segment
        // appears after the final newline); empty segments must not consume
        // limit slots.
        let real: Vec<usize> = (0..complete.len())
            .filter(|&i| !complete[i].0.is_empty())
            .collect();
        let take = need.min(real.len());
        if take > 0 {
            // Only this read's first window can end at EOF, so only it can
            // hold a line omp has not finished writing.
            let torn_tail =
                (end == file_size && window.last() != Some(&b'\n')).then_some(parts.len() - 1);
            // Take the NEWEST `take` real lines; push reversed so
            // newest_first stays newest-first.
            for &ri in real[real.len() - take..].iter().rev() {
                match serde_json::from_slice::<Value>(complete[ri].0) {
                    Ok(mut v) => {
                        for_phone(&mut v, complete[ri].0);
                        newest_first.push(v);
                    }
                    Err(_) if torn_tail == Some(lo + ri) => {
                        end_offset = acc_start + parts[lo + ri].1;
                    }
                    Err(_) => {}
                }
            }
            need -= take;
            let idx_in_parts = lo + real[real.len() - take];
            oldest_start = Some(acc_start + parts[idx_in_parts].1);
        }
        if need > 0 {
            // Everything accumulated was consumed; move to older data.
            end = acc_start;
            win.clear();
            nl_count = 0;
            acc_start = end;
        }
    }
    newest_first.reverse();
    BackwardRead {
        entries: newest_first,
        next_before: match oldest_start {
            Some(0) => None,
            other => other,
        },
        end_offset,
    }
}

/// A snapshot of at most `limit` tail bytes. The bytes read do not extend into
/// concurrent appends, and only newline-terminated records are traversed.
pub(crate) struct RecentLines {
    start: u64,
    bytes: Vec<u8>,
}

impl RecentLines {
    pub(crate) fn read(path: &Path, limit: u64) -> io::Result<Self> {
        let mut file = fs::File::open(path)?;
        let size = file.metadata()?.len();
        let start = size.saturating_sub(limit);
        file.seek(SeekFrom::Start(start))?;
        let mut bytes = Vec::new();
        file.take(size - start).read_to_end(&mut bytes)?;
        Ok(Self { start, bytes })
    }

    pub(crate) fn truncated(&self) -> bool {
        self.start != 0
    }

    #[cfg(test)]
    pub(crate) fn bytes_read(&self) -> u64 {
        self.bytes.len() as u64
    }

    /// Complete lines in reverse file order, with their absolute byte offsets.
    pub(crate) fn newest_first(&self) -> impl Iterator<Item = (u64, &[u8])> {
        let start = if self.truncated() {
            self.bytes
                .iter()
                .position(|&b| b == b'\n')
                .map_or(self.bytes.len(), |at| at + 1)
        } else {
            0
        };
        let end = self.bytes.iter().rposition(|&b| b == b'\n').unwrap_or(0);
        let lines = self.bytes.get(start..end).unwrap_or_default();
        let mut offset = self.start.saturating_add(end as u64).saturating_add(1);
        lines
            .rsplit(|&b| b == b'\n')
            .map(move |line| {
                offset = offset.saturating_sub(line.len() as u64 + 1);
                (offset, line)
            })
            .filter(|(_, line)| !line.is_empty())
    }
}

/// A checked prompt may go only to the chat the person read. Its title and
/// usage records may have changed. Tool results and moves in the tree count
/// even when they draw no row. On a torn, unreadable or huge tail we have
/// no witness, so leave the message for review rather than guessing.
pub(crate) fn reply_leaf(path: &Path, revision: u64) -> Option<String> {
    let tail = RecentLines::read(path, 2 * 1024 * 1024).ok()?;
    if !tail.bytes.ends_with(b"\n") {
        return None;
    }
    let mut leaf = None;
    for (_, line) in tail.newest_first() {
        let entry = serde_json::from_slice::<Value>(line).ok()?;
        let kind = entry.get("type")?.as_str()?;
        if matches!(kind, "title" | "session") {
            continue;
        }
        if leaf.is_none() {
            leaf = entry
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned);
        }
        if entry.get("activeLeafId").is_some() || entry["customType"] == "omp-pulse-goto" {
            return None;
        }
        match kind {
            "message" => {
                return (stable_revision(line) == revision)
                    .then_some(leaf)
                    .flatten();
            }
            "custom_message" | "compaction" | "branch_summary" | "job_result" => return None,
            _ => {}
        }
    }
    None
}

/// The newest unresolved request recorded near the end of the transcript.
/// Older approvals belong to finished turns, and a busy session must not
/// require replaying its whole history just to reconnect.
pub(crate) fn pending_tool_approval(path: &Path) -> Option<PendingToolApproval> {
    const APPROVAL_WINDOW_BYTES: u64 = 256 * 1024;
    let tail = RecentLines::read(path, APPROVAL_WINDOW_BYTES).ok()?;
    let mut resolved = HashSet::new();
    let mut results = HashSet::new();
    for (_, line) in tail.newest_first() {
        let Ok(entry) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        match entry.get("type").and_then(Value::as_str) {
            Some("custom") => match entry.get("customType").and_then(Value::as_str) {
                Some("session_exit") => break,
                Some("tool_approval_resolved") => {
                    if let Some(id) = entry.pointer("/data/toolCallId").and_then(Value::as_str) {
                        resolved.insert(id.to_owned());
                    }
                }
                Some("tool_approval_requested") => {
                    if let Some(request) = approval_request(&entry, &resolved, &results) {
                        return Some(request);
                    }
                }
                _ => {}
            },
            Some("message") => match entry.pointer("/message/role").and_then(Value::as_str) {
                Some("toolResult") => {
                    if let Some(id) = entry.pointer("/message/toolCallId").and_then(Value::as_str) {
                        results.insert(id.to_owned());
                    }
                }
                Some("assistant")
                    if matches!(
                        entry.pointer("/message/stopReason").and_then(Value::as_str),
                        Some("stop" | "length" | "error" | "aborted")
                    ) =>
                {
                    break;
                }
                _ => {}
            },
            Some("session" | "agent_end" | "turn_end" | "reset_boundary") => break,
            _ => {}
        }
    }
    None
}

fn approval_request(
    entry: &Value,
    resolved: &HashSet<String>,
    results: &HashSet<String>,
) -> Option<PendingToolApproval> {
    let data = entry.get("data")?;
    let id = data
        .get("toolCallId")?
        .as_str()
        .filter(|id| !id.is_empty())?;
    let name = data
        .get("toolName")?
        .as_str()
        .filter(|name| !name.is_empty())?;
    let parent = data.get("parentToolCallId").and_then(Value::as_str);
    // A fork or resume repairs an abandoned eval with a tool result only for
    // its outer call, not for each approval the eval opened inside it.
    if resolved.contains(id)
        || results.contains(id)
        || parent.is_some_and(|id| results.contains(id))
    {
        return None;
    }
    let requested_at_ms = data
        .get("requestedAt")
        .and_then(Value::as_str)
        .and_then(iso_utc_ms)
        .or_else(|| entry_time_ms(entry))
        .map_or(0, |at| at as u64);
    Some(PendingToolApproval {
        tool_call_id: id.to_owned(),
        tool_name: name.to_owned(),
        parent_tool_call_id: parent.map(str::to_owned),
        requested_at_ms,
    })
}

/// On-demand hydration for a single `toolResult`'s full text output.
///
/// Scans backward from EOF in bounded chunks (up to 32 MiB) using a raw-byte
/// `call_id` pre-filter so non-matching lines never pay `serde_json` parsing.
/// Returns `(output, capped, total_bytes)` capped at 512 KiB.
pub fn read_tool_result_output(path: &Path, call_id: &str) -> Option<(String, bool, usize)> {
    const MAX_SCAN_BYTES: u64 = 32 * 1024 * 1024;
    const MAX_OUTPUT_BYTES: usize = 512 * 1024;
    if call_id.is_empty() || call_id.len() > 256 {
        return None;
    }
    let needle = call_id.as_bytes();
    let tail = RecentLines::read(path, MAX_SCAN_BYTES).ok()?;
    for (_, line) in tail.newest_first() {
        if !line.windows(needle.len()).any(|w| w == needle) {
            continue;
        }
        let Ok(entry) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        // A command that went on in the background has its output in a second
        // record; the result before that only says that it went there.
        let late = entry.get("customType").and_then(Value::as_str) == Some("job_result");
        let (owner, msg) = if late {
            (entry.get("data"), entry.pointer("/data/result"))
        } else {
            (entry.get("message"), entry.get("message"))
        };
        let (Some(owner), Some(msg)) = (owner, msg) else {
            continue;
        };
        if !late && msg.get("role").and_then(Value::as_str) != Some("toolResult") {
            continue;
        }
        if owner.get("toolCallId").and_then(Value::as_str) != Some(call_id) {
            continue;
        }
        let mut full = String::new();
        let mut total_bytes = 0usize;
        let mut capped = false;
        match msg.get("content") {
            Some(Value::String(s)) => {
                total_bytes = s.len();
                if s.len() > MAX_OUTPUT_BYTES {
                    let mut cut = MAX_OUTPUT_BYTES;
                    while cut > 0 && !s.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    full.push_str(&s[..cut]);
                    capped = true;
                } else {
                    full.push_str(s);
                }
            }
            Some(Value::Array(items)) => {
                for item in items {
                    if item.get("type").and_then(Value::as_str) != Some("text") {
                        continue;
                    }
                    let Some(s) = item.get("text").and_then(Value::as_str) else {
                        continue;
                    };
                    total_bytes += s.len();
                    if full.len() < MAX_OUTPUT_BYTES {
                        let avail = MAX_OUTPUT_BYTES - full.len();
                        if s.len() > avail {
                            let mut cut = avail;
                            while cut > 0 && !s.is_char_boundary(cut) {
                                cut -= 1;
                            }
                            full.push_str(&s[..cut]);
                            capped = true;
                        } else {
                            full.push_str(s);
                        }
                    } else {
                        capped = true;
                    }
                }
            }
            _ => {}
        }
        return Some((full, capped, total_bytes));
    }
    None
}

/// Backward-growing read window: the accumulated bytes live right-aligned in
/// a buffer with free headroom at the front, so prepending the next (older)
/// chunk is O(chunk). The window is relocated only when it outgrows the
/// headroom, at doubling capacity — total copy cost O(final window) instead
/// of the original per-step re-copy of the whole accumulated window (docs/internals/performance.md
/// F4: 36.4 ms + a 319 MB RSS peak to return 70 KB from the 44 MiB file).
pub(super) struct WinBuf {
    buf: Vec<u8>,
    slack: usize, // free bytes at the FRONT of buf
    len: usize,   // occupied window length
}

impl WinBuf {
    pub(super) fn new() -> Self {
        WinBuf {
            buf: Vec::new(),
            slack: 0,
            len: 0,
        }
    }

    /// The accumulated window, oldest byte first.
    pub(super) fn window(&self) -> &[u8] {
        &self.buf[self.slack..self.slack + self.len]
    }

    /// Prepend `chunk` (the next-older bytes) to the window.
    pub(super) fn prepend(&mut self, chunk: &[u8]) {
        let n = chunk.len();
        if n == 0 {
            return;
        }
        if self.slack < n {
            let need = self.len + n;
            let new_cap = (need * 2).max(BACKWARD_CHUNK as usize);
            let new_slack = new_cap - need;
            self.buf.resize(new_cap, 0);
            // Relocate the window to the tail region (memmove); the chunk
            // then lands in the new headroom.
            self.buf
                .copy_within(self.slack..self.slack + self.len, new_slack);
            self.slack = new_slack;
        }
        self.buf[self.slack - n..self.slack].copy_from_slice(chunk);
        self.slack -= n;
        self.len += n;
    }

    /// Drop the window for the next (older) round; capacity is retained.
    pub(super) fn clear(&mut self) {
        self.slack = 0;
        self.len = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::jsonl::tests::scratch;

    #[test]
    fn the_reply_seen_offline_must_still_be_current() {
        let line =
            r#"{"type":"message","id":"one","message":{"role":"assistant","content":"before"}}"#;
        let path = scratch("offline-reply", &format!("{line}\n"));
        let page = read_backward(&path, None, 10);
        let stamp = &page.entries[0]["replyRevision"];
        let revision = u64::from_str_radix(stamp.as_str().unwrap(), 16).unwrap();
        assert_eq!(
            read_forward(&path, 0, 10).entries[0]["replyRevision"],
            *stamp
        );
        assert_eq!(reply_leaf(&path, revision).as_deref(), Some("one"));
        fs::write(
            &path,
            format!(
                r#"{line}
{{"type":"title","title":"new"}}
"#
            ),
        )
        .unwrap();
        assert_eq!(reply_leaf(&path, revision).as_deref(), Some("one"));
        for tail in [
            line.replace("before", "after") + "\n",
            "{\"type\":\"custom\",\"customType\":\"omp-pulse-goto\"}\n".to_owned(),
            "{\"type\":\"message\"".to_owned(),
            "not json\n".to_owned(),
        ] {
            fs::write(&path, format!("{line}\n{tail}")).unwrap();
            assert_eq!(reply_leaf(&path, revision), None);
        }
        fs::remove_file(&path).unwrap();
        assert_eq!(reply_leaf(&path, revision), None);
    }

    #[test]
    fn persisted_approval_only_clears_on_its_resolution_result_or_session_end() {
        let request = r#"{"type":"custom","customType":"tool_approval_requested","data":{"toolCallId":"waiting","parentToolCallId":"eval","toolName":"bash","approvalMode":"strict","requestedAt":"2026-11-20T01:23:45.001Z"}}"#;
        let other_resolution = r#"{"type":"custom","customType":"tool_approval_resolved","data":{"toolCallId":"other","toolName":"bash","approved":true}}"#;
        let other_result =
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"other"}}"#;
        let current_turn =
            r#"{"type":"message","message":{"role":"assistant","stopReason":"toolUse"}}"#;
        for (name, extra, waiting) in [
            ("unrelated", format!("{other_resolution}\n{other_result}\n{current_turn}\n"), true),
            ("resolved", r#"{"type":"custom","customType":"tool_approval_resolved","data":{"toolCallId":"waiting","approved":false}}"#.to_owned() + "\n", false),
            ("matching-result", r#"{"type":"message","message":{"role":"toolResult","toolCallId":"waiting"}}"#.to_owned() + "\n", false),
            ("outer-result", r#"{"type":"message","message":{"role":"toolResult","toolCallId":"eval"}}"#.to_owned() + "\n", false),
            ("session-exit", r#"{"type":"custom","customType":"session_exit","data":{"reason":"sigterm"}}"#.to_owned() + "\n", false),
            ("turn-end", r#"{"type":"message","message":{"role":"assistant","stopReason":"aborted"}}"#.to_owned() + "\n", false),
            ("torn", r#"{"type":"custom","customType":"tool_approval_resolved","data":{"toolCallId":"waiting"}}"#.to_owned(), true),
        ] {
            let path = scratch(name, &format!("{request}\n{extra}"));
            let approval = pending_tool_approval(&path);
            assert_eq!(approval.as_ref().map(|a| a.tool_call_id.as_str()), waiting.then_some("waiting"), "{name}");
            assert_eq!(approval.as_ref().map(|a| a.tool_name.as_str()), waiting.then_some("bash"), "{name}");
            fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn a_place_in_the_file_is_found_again_after_a_rewrite_moved_it() {
        let line = |id: &str, pad: usize| {
            format!(
                "{{\"type\":\"message\",\"id\":\"{id}\",\"parentId\":null,\"pad\":\"{}\"}}\n",
                "x".repeat(pad)
            )
        };
        let before = [line("a", 900), line("b", 10), line("c", 10)];
        let path = scratch("moved", &before.concat());
        let (start, end) = (
            before[0].len() as u64,
            (before[0].len() + before[1].len()) as u64,
        );
        assert_eq!(
            resolve_offset(&path, start, "b", LineEdge::Start),
            Some(start)
        );
        assert_eq!(resolve_offset(&path, end, "b", LineEdge::End), Some(end));

        // Old tool output was dropped. A later line quotes the id without being that line.
        let quote =
            "{\"type\":\"message\",\"id\":\"d\",\"parentId\":\"c\",\"text\":{\"id\":\"b\"}}\n";
        let after = [line("a", 0), quote.to_owned(), line("b", 10), line("c", 10)];
        fs::write(&path, after.concat()).unwrap();
        let moved = (after[0].len() + after[1].len()) as u64;
        assert_eq!(
            resolve_offset(&path, start, "b", LineEdge::Start),
            Some(moved)
        );
        assert_eq!(
            resolve_offset(&path, end, "b", LineEdge::End),
            Some(moved + after[2].len() as u64)
        );
        assert_eq!(resolve_offset(&path, end, "gone", LineEdge::End), None);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn read_backward_pages_across_chunk_boundary() {
        // Five ~400 KiB lines force the window to span several 256 KiB
        // chunks; paging with limit=2 must walk the whole file with no
        // overlap, no loss, and exact next_before offsets.
        let pad = "a".repeat(400_000);
        let mut content = String::new();
        let mut starts = [0u64; 5];
        for (i, slot) in starts.iter_mut().enumerate() {
            *slot = content.len() as u64;
            content.push_str(&format!("{{\"i\":{i},\"pad\":\"{pad}\"}}\n"));
        }
        let path = scratch("pages", &content);

        let p1 = read_backward(&path, None, 2);
        assert_eq!(p1.entries.len(), 2);
        assert_eq!(p1.entries[0]["i"], 3);
        assert_eq!(p1.entries[1]["i"], 4);
        assert_eq!(p1.next_before, Some(starts[3]));

        let p2 = read_backward(&path, p1.next_before, 2);
        assert_eq!(p2.entries.len(), 2);
        assert_eq!(p2.entries[0]["i"], 1);
        assert_eq!(p2.entries[1]["i"], 2);
        assert_eq!(p2.next_before, Some(starts[1]));

        let p3 = read_backward(&path, p2.next_before, 2);
        assert_eq!(p3.entries.len(), 1);
        assert_eq!(p3.entries[0]["i"], 0);
        assert_eq!(p3.next_before, None);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn read_backward_single_line_larger_than_chunk() {
        // A 2 MiB single line: the window must keep growing until it holds
        // the whole line, and the line must come back uncut.
        let pad = "a".repeat(2 * 1024 * 1024);
        let path = scratch("bigline", &format!("{{\"i\":0,\"pad\":\"{pad}\"}}\n"));
        let br = read_backward(&path, None, 10);
        assert_eq!(br.entries.len(), 1);
        assert_eq!(br.entries[0]["i"], 0);
        assert_eq!(
            br.entries[0]["pad"].as_str().unwrap().len(),
            2 * 1024 * 1024
        );
        assert_eq!(br.next_before, None);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn read_backward_next_before_reaches_first_line() {
        let path = scratch("firstline", "{\"i\":0}\n{\"i\":1}\n{\"i\":2}\n");
        let p1 = read_backward(&path, None, 2);
        assert_eq!(p1.entries.len(), 2);
        assert_eq!(p1.entries[0]["i"], 1);
        assert_eq!(p1.entries[1]["i"], 2);
        assert_eq!(p1.next_before, Some(8));
        // The second page lands on the file's first line: next_before is None
        // (the offset 0 is normalized), so the client stops paging.
        let p2 = read_backward(&path, p1.next_before, 2);
        assert_eq!(p2.entries.len(), 1);
        assert_eq!(p2.entries[0]["i"], 0);
        assert_eq!(p2.next_before, None);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn read_backward_page_with_unparseable_lines() {
        // "not json" lines consume limit slots (the window grows to
        // accommodate them) but are dropped from the page; next_before still
        // points at the oldest TAKEN line, which may itself be unparseable.
        let path = scratch(
            "unparseable",
            "not json\n{\"i\":1}\nnot json either\n{\"i\":2}\n",
        );
        let p1 = read_backward(&path, None, 2);
        assert_eq!(p1.entries.len(), 1);
        assert_eq!(p1.entries[0]["i"], 2);
        assert_eq!(p1.next_before, Some(17));
        let p2 = read_backward(&path, p1.next_before, 2);
        assert_eq!(p2.entries.len(), 1);
        assert_eq!(p2.entries[0]["i"], 1);
        assert_eq!(p2.next_before, None);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn read_backward_includes_parseable_unterminated_tail_at_eof() {
        // At EOF the trailing unterminated segment IS part of the complete
        // window (hi == parts.len()), so a parseable torn tail line is
        // returned on the first page — the stream's newest entry.
        let path = scratch("tail", "{\"i\":0}\n{\"i\":1}");
        let br = read_backward(&path, None, 10);
        assert_eq!(br.entries.len(), 2);
        assert_eq!(br.entries[0]["i"], 0);
        assert_eq!(br.entries[1]["i"], 1);
        assert_eq!(br.next_before, None);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn read_backward_end_offset_stops_before_a_torn_tail() {
        // A parseable tail was delivered, so the cursor may pass it.
        let path = scratch("end-parsed", "{\"i\":0}\n{\"i\":1}");
        assert_eq!(read_backward(&path, None, 10).end_offset, 15);
        let _ = std::fs::remove_file(&path);
        // A line omp is still writing was NOT delivered: the cursor must stop
        // at its start, or `?after=endOffset` skips it once it completes.
        let path = scratch("end-torn", "{\"i\":0}\n{\"i\":1,\"te");
        let br = read_backward(&path, None, 10);
        assert_eq!(br.entries.len(), 1);
        assert_eq!(br.end_offset, 8);
        let fr = read_forward_after_completion(&path, br.end_offset);
        assert_eq!(fr.entries.len(), 1);
        assert_eq!(fr.entries[0]["i"], 1);
        let _ = std::fs::remove_file(&path);
        // Terminated file: everything up to EOF is accounted for.
        let path = scratch("end-full", "{\"i\":0}\n{\"i\":1}\n");
        assert_eq!(read_backward(&path, None, 10).end_offset, 16);
        let _ = std::fs::remove_file(&path);
    }

    fn read_forward_after_completion(path: &Path, after: u64) -> ForwardRead {
        use std::io::Write as _;
        let mut f = std::fs::OpenOptions::new().append(true).open(path).unwrap();
        f.write_all(b"xt\":\"done\"}\n").unwrap();
        read_forward(path, after, 10)
    }

    #[test]
    fn read_backward_empty_and_missing_edge_cases() {
        let path = scratch("empty", "{\"i\":0}\n{\"i\":1}\n{\"i\":2}\n");
        // before == 0 → empty page, no next_before.
        let br = read_backward(&path, Some(0), 5);
        assert!(br.entries.is_empty());
        assert_eq!(br.next_before, None);
        // before beyond EOF is clamped to the file size (acts like None).
        let br = read_backward(&path, Some(999), 5);
        assert_eq!(br.entries.len(), 3);
        assert_eq!(br.next_before, None);
        // limit == 0 → empty page, no next_before.
        let br = read_backward(&path, None, 0);
        assert!(br.entries.is_empty());
        assert_eq!(br.next_before, None);
        let _ = std::fs::remove_file(&path);

        let missing = std::env::temp_dir().join(format!(
            "omp-pulse-jsonl-{}-missing.jsonl",
            std::process::id()
        ));
        let br = read_backward(&missing, None, 5);
        assert!(br.entries.is_empty());
        assert_eq!(br.next_before, None);
    }

    #[test]
    fn read_forward_limit_cuts_batch_without_data_loss() {
        let path = scratch("flimit", "{\"i\":0}\n{\"i\":1}\n{\"i\":2}\n{\"i\":3}\n");
        let f1 = read_forward(&path, 0, 2);
        assert_eq!(f1.entries.len(), 2);
        assert_eq!(f1.entries[0]["i"], 0);
        assert_eq!(f1.entries[1]["i"], 1);
        // The consumed-bytes fix: end_offset advances ONLY past the returned
        // entries (16 = past {"i":1}\n), never past the unreturned ones.
        assert_eq!(f1.end_offset, 16);
        let f2 = read_forward(&path, f1.end_offset, 2);
        assert_eq!(f2.entries.len(), 2);
        assert_eq!(f2.entries[0]["i"], 2);
        assert_eq!(f2.entries[1]["i"], 3);
        assert_eq!(f2.end_offset, 32);
        let f3 = read_forward(&path, f2.end_offset, 2);
        assert!(f3.entries.is_empty());
        assert_eq!(f3.end_offset, 32);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn read_forward_trailing_partial_not_consumed_until_newline() {
        let path = scratch("fpartial", "{\"i\":0}\n{\"i\":1}");
        let f1 = read_forward(&path, 0, 10);
        assert_eq!(f1.entries.len(), 1);
        assert_eq!(f1.entries[0]["i"], 0);
        // {"i":1} is not newline-terminated: never consumed.
        assert_eq!(f1.end_offset, 8);
        std::fs::write(&path, "{\"i\":0}\n{\"i\":1}\n").unwrap();
        let f2 = read_forward(&path, f1.end_offset, 10);
        assert_eq!(f2.entries.len(), 1);
        assert_eq!(f2.entries[0]["i"], 1);
        assert_eq!(f2.end_offset, 16);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn read_forward_after_past_end_returns_size_hint() {
        let path = scratch("fpast", "{\"i\":0}\n{\"i\":1}\n{\"i\":2}\n{\"i\":3}\n");
        let f = read_forward(&path, 100, 5);
        assert!(f.entries.is_empty());
        assert_eq!(f.end_offset, 32); // NOT 100: clamped to the file size
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn read_forward_empty_lines_consume_window_bytes() {
        let path = scratch("fempty", "{\"i\":0}\n\n{\"i\":2}\n");
        let f1 = read_forward(&path, 0, 1);
        assert_eq!(f1.entries.len(), 1);
        assert_eq!(f1.entries[0]["i"], 0);
        assert_eq!(f1.end_offset, 8);
        let f2 = read_forward(&path, f1.end_offset, 1);
        assert_eq!(f2.entries.len(), 1);
        assert_eq!(f2.entries[0]["i"], 2);
        // The empty line between the entries is within the consumed window.
        assert_eq!(f2.end_offset, 17);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn read_forward_limit_zero_reads_all_complete_lines() {
        // limit == 0 keeps the original all-lines end_offset advance but
        // returns nothing (matches the old loop's default `consumed`).
        let path = scratch("fzero", "{\"i\":0}\n{\"i\":1}\n{\"i\":2}\n{\"i\":3}\n");
        let f = read_forward(&path, 0, 0);
        assert!(f.entries.is_empty());
        assert_eq!(f.end_offset, 32);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn read_forward_line_spanning_chunks_is_captured_whole() {
        let pad = "a".repeat(400_000);
        let path = scratch(
            "fbig",
            &format!("{{\"i\":0,\"pad\":\"{pad}\"}}\n{{\"i\":1}}\n"),
        );
        let f = read_forward(&path, 0, 10);
        assert_eq!(f.entries.len(), 2);
        assert_eq!(f.entries[0]["pad"].as_str().unwrap().len(), 400_000);
        assert_eq!(f.entries[1]["i"], 1);
        assert_eq!(f.end_offset, std::fs::metadata(&path).unwrap().len());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn read_forward_missing_file_returns_after() {
        let missing = std::env::temp_dir().join(format!(
            "omp-pulse-jsonl-{}-fmissing.jsonl",
            std::process::id()
        ));
        let f = read_forward(&missing, 42, 5);
        assert!(f.entries.is_empty());
        assert_eq!(f.end_offset, 42);
    }
}
