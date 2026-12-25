//! Recognition of images a conversation really embeds.
//!
//! `/api/image` and the saved-image import act on a file or URL only when the
//! conversation itself shows it: the text of a user or assistant message (or
//! a desktop-written prompt) embeds exactly that reference as a Markdown
//! image or as a benign HTML `<img>` tag, in a place the phone renders as a
//! picture. So does a question the agent asked: the phone draws the pictures
//! in an `ask` form. Metadata (`cwd`, titles), any other tool call, results,
//! thinking, and text that only mentions a path, links to it, or shows the
//! syntax in code or an HTML comment or script grant nothing.
//!
//! Markdown is read by `pulldown-cmark` (CommonMark, as the phone's parser
//! is); the HTML rules are ported from the phone in [`html_img`].
//!
//! `sandbox:` references are the one kind a Markdown *link* also grants, as the
//! phone opens a linked sandbox image as the picture itself (see [`sandbox`]).
//!
//! [`file_names_paths`] reuses the same bounded reader for files outside the
//! project folder: a page preview and a file read open one only when the chat
//! names it.

use crate::sessions::jsonl;
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use serde_json::Value;
use std::cell::Cell;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

mod html_img;
pub(super) mod sandbox;

/// An entry longer than this is skipped unread: no message the phone shows
/// as text is that large, and a tool result or pasted blob must not be parsed
/// in full per image request.
const MAX_ENTRY_BYTES: usize = 8 * 1024 * 1024;
/// Total entry bytes parsed per scan, so a huge transcript costs a bounded
/// amount of work however many entries mention an image.
const MAX_PARSED_BYTES: usize = 128 * 1024 * 1024;
/// Bytes of the first (newest) window a scan reads; each later one doubles.
const FIRST_WINDOW: u64 = 1024 * 1024;
const MAX_WINDOW: u64 = 64 * 1024 * 1024;

/// One embedded reference, as the conversation wrote it after Markdown and
/// HTML decoding.
enum Embed<'a> {
    /// A Markdown image destination: any URL the Markdown parser admits.
    Markdown(&'a str),
    /// An ordinary Markdown link destination, `[text](dest)`. Only a
    /// `sandbox:` image reference accepts it.
    Link(&'a str),
    /// A benign `<img>` source accepted by the phone's image renderer.
    Html(&'a str),
    /// A picture in a question the agent asked (`ask`), by its `src`.
    Question(&'a str),
}

/// True when the transcript file embeds the local reference `wanted`: an absolute
/// path or a workspace-relative path (never a URL), with any `file://` prefix
/// already removed. An embedded `file://` prefix, percent-escapes and leading
/// `./` segments on relative paths are tolerated.
///
/// Streamed newest first with bounded memory, as every scan here.
pub(super) fn file_embeds_local_image(session: &Path, wanted: &str) -> io::Result<bool> {
    scan_file(session, |embed| local_matches(embed, wanted))
}

/// True when the transcript embeds exactly this `http(s)` URL: byte for byte
/// the string the conversation wrote after Markdown or HTML entity decoding.
/// No percent-decoding, case folding or other canonicalisation is applied.
pub(super) fn file_embeds_remote_image(session: &Path, url: &str) -> io::Result<bool> {
    scan_file(session, |embed| remote_matches(embed, url))
}

/// For each of `wanted`, whether the chat names that path: the displayed text
/// of a user or assistant message (the texts [`displayed_texts`] yields) holds
/// it whole, or the agent wrote it with its `write` tool. The phone may open a
/// file outside the project folder that the chat names, as it would follow a
/// link, and nothing else out there. Paths are compared as written, never
/// resolved.
///
/// One scan for all of them, which ends once the last is found.
pub(in crate::server::http) fn file_names_paths(
    session: &Path,
    wanted: &[&str],
) -> io::Result<Vec<bool>> {
    // The file name rarely needs JSON escaping; a whole Windows path does
    // (`C:\\x`), so the cheap byte filter looks for the last segment only.
    let probes: Vec<&[u8]> = wanted
        .iter()
        .map(|path| path.rsplit(['/', '\\']).next().unwrap_or(path).as_bytes())
        .collect();
    let named = vec![Cell::new(false); wanted.len()];
    // A path ending in a separator names no file.
    let open = |i: &usize| !named[*i].get() && !probes[*i].is_empty();
    let left = || (0..wanted.len()).filter(open);
    if left().next().is_some() {
        any_entry(
            session,
            |line| {
                // Tool output is most of a transcript and grants nothing, so it
                // is passed over before looking for any name in it.
                let head = &line[..line.len().min(ENTRY_HEAD_BYTES)];
                !contains(head, br#""role":"toolResult""#)
                    && left().any(|i| contains(line, probes[i]))
            },
            &mut |entry| {
                for i in left() {
                    named[i].set(
                        wrote_file(entry, wanted[i])
                            || displayed_texts(entry, &mut |text| names_path(text, wanted[i]))
                            || jsonl::asked_forms(entry).any(|html| names_path(html, wanted[i])),
                    );
                }
                left().next().is_none()
            },
        )?;
    }
    Ok(named.into_iter().map(Cell::into_inner).collect())
}

/// Whether any embed in the displayed text of any transcript entry satisfies
/// `accept`.
fn scan_file(session: &Path, mut accept: impl FnMut(Embed<'_>) -> bool) -> io::Result<bool> {
    any_entry(session, mentions_embed, &mut |entry| {
        displayed_texts(entry, &mut |text| scan_text(text, &mut accept))
            || question_shows(entry, &mut |src| accept(Embed::Question(src)))
    })
}

/// Whether `accept` takes a picture that a question in `entry` shows.
fn question_shows(entry: &Value, accept: &mut dyn FnMut(&str) -> bool) -> bool {
    jsonl::asked_forms(entry).any(|html| {
        jsonl::ask_form::image_sources(html)
            .iter()
            .any(|src| accept(src))
    })
}

/// Whether `written` in a question is the local image the phone asks for as
/// `wanted`.
pub(super) fn question_image_is(written: &str, wanted: &str) -> bool {
    local_matches(
        Embed::Question(written),
        file_url_path(wanted).unwrap_or(wanted),
    )
}

/// True when a question the agent asked shows the local image `wanted`.
pub(super) fn file_asks_with_image(session: &Path, wanted: &str) -> io::Result<bool> {
    any_entry(session, mentions_embed, &mut |entry| {
        question_shows(entry, &mut |src| {
            local_matches(Embed::Question(src), wanted)
        })
    })
}

/// Whether `accept` takes any entry whose bytes pass the cheap `filter`.
///
/// Read newest first, in windows cut at line boundaries: the phone asks about
/// what its newest pages show. A scan from the start read all of a 343 MB
/// chat for each picture near its end, 19 s apiece on a Raspberry Pi.
fn any_entry(
    session: &Path,
    filter: impl Fn(&[u8]) -> bool,
    accept: &mut dyn FnMut(&Value) -> bool,
) -> io::Result<bool> {
    let mut file = File::open(session)?;
    let mut end = file.metadata()?.len();
    let mut window = FIRST_WINDOW;
    let mut parsed = 0;
    while end > 0 {
        let from = end.saturating_sub(window);
        let start = line_start(&mut file, from, end)?;
        window = (window * 2).min(MAX_WINDOW);
        let Some(start) = start else {
            // Look further back for the line's start, unless it is already
            // too long to be read: then only its own bytes are left behind.
            if end - from > MAX_ENTRY_BYTES as u64 {
                end = from;
            }
            continue;
        };
        file.seek(SeekFrom::Start(start))?;
        let entries = BufReader::with_capacity(64 * 1024, (&file).take(end - start));
        match scan_entries(entries, &mut parsed, &filter, accept)? {
            Scan::Found => return Ok(true),
            Scan::Spent => return Ok(false),
            Scan::Done => end = start,
        }
    }
    Ok(false)
}

/// How far into an entry its `role` is looked for before parsing it.
const ENTRY_HEAD_BYTES: usize = 512;

/// The assistant message `entry` calls the `write` tool on exactly `path`.
fn wrote_file(entry: &Value, path: &str) -> bool {
    let message = &entry["message"];
    message["role"] == "assistant"
        && message["content"].as_array().is_some_and(|blocks| {
            blocks.iter().any(|block| {
                block["type"] == "toolCall"
                    && block["name"]
                        .as_str()
                        .and_then(|name| name.rsplit(['.', ':', '/']).next())
                        == Some("write")
                    && block["arguments"]["path"] == path
            })
        })
}

/// `text` holds `path` as a whole path, not as part of a longer one: naming
/// `/home/me/notes.md.bak` or `/srv/home/me/notes.md` must not open
/// `/home/me/notes.md`. A sentence's own punctuation may follow it, and
/// `file://` may precede it.
fn names_path(text: &str, path: &str) -> bool {
    let word = |c: char| c.is_alphanumeric() || c == '_';
    text.match_indices(path).any(|(at, _)| {
        let (before, after) = (&text[..at], &text[at + path.len()..]);
        let starts = before.ends_with("file://")
            || (drive_path(path) && before.ends_with("file:///"))
            || !before
                .chars()
                .next_back()
                .is_some_and(|c| word(c) || matches!(c, '/' | '\\' | '.' | '-' | '~'));
        let mut rest = after.chars();
        let ends = match rest.next() {
            Some('.') => !rest.next().is_some_and(word),
            Some(c) => !word(c) && !matches!(c, '-' | '/' | '\\'),
            None => true,
        };
        starts && ends
    })
}

/// The start of the first line at or after `from` and before `end`. None when
/// one line covers the whole window.
fn line_start(file: &mut File, from: u64, end: u64) -> io::Result<Option<u64>> {
    if from == 0 {
        return Ok(Some(0));
    }
    // From the byte before, so a line starting exactly at `from` counts.
    file.seek(SeekFrom::Start(from - 1))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file.take(end - from + 1));
    let mut at = from - 1;
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok(None);
        }
        if let Some(newline) = chunk.iter().position(|&b| b == b'\n') {
            let start = at + newline as u64 + 1;
            return Ok((start < end).then_some(start));
        }
        let read = chunk.len();
        at += read as u64;
        reader.consume(read);
    }
}

/// True when the transcript embeds the sandbox image `wanted` as a Markdown
/// image or links to it as a Markdown link. Spellings of one file match: the
/// reference is compared after validation and per-segment percent-decoding.
///
/// Streamed with bounded memory.
pub(super) fn file_references_sandbox_image(
    session: &Path,
    wanted: &sandbox::SandboxImage,
) -> io::Result<bool> {
    scan_file(session, |embed| sandbox_matches(embed, wanted))
}

fn remote_matches(embed: Embed<'_>, url: &str) -> bool {
    (url.starts_with("https://") || url.starts_with("http://"))
        && match embed {
            Embed::Markdown(found) | Embed::Html(found) | Embed::Question(found) => found == url,
            Embed::Link(_) => false,
        }
}

fn sandbox_matches(embed: Embed<'_>, wanted: &sandbox::SandboxImage) -> bool {
    let (Embed::Markdown(found) | Embed::Link(found) | Embed::Html(found) | Embed::Question(found)) =
        embed;
    sandbox::parse(found).is_some_and(|image| image == *wanted)
}

fn drive_path(path: &str) -> bool {
    matches!(path.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic())
}

pub(in crate::server::http) fn network_path(path: &str) -> bool {
    matches!(path.as_bytes(), [b'/' | b'\\', b'/' | b'\\', ..])
}

/// Local file URLs have an empty authority. The browser represents a Windows
/// drive as `/C:/...` in the URL, but sends `C:/...` to the file reader.
pub(in crate::server::http) fn file_url_path(src: &str) -> Option<&str> {
    let path = src.strip_prefix("file://")?;
    let rest = path.strip_prefix('/')?;
    (!network_path(path)).then_some(if drive_path(rest) { rest } else { path })
}

fn local_matches(embed: Embed<'_>, wanted: &str) -> bool {
    let found = match embed {
        Embed::Html(src) => src,
        Embed::Markdown(dest) | Embed::Question(dest) => file_url_path(dest).unwrap_or(dest),
        Embed::Link(_) => return false,
    };
    let legacy_file = matches!(embed, Embed::Markdown(dest) | Embed::Question(dest)
            if file_url_path(dest).is_some() || drive_path(dest));
    if network_path(wanted) || (!legacy_file && !html_img::is_computer_image_path(found)) {
        return false;
    }
    let relative = !wanted.starts_with('/');
    let same = |candidate: &str| {
        candidate == wanted
            || (relative
                && !candidate.starts_with('/')
                && trim_dot_slash(candidate) == trim_dot_slash(wanted))
    };
    same(found) || percent_decode(found).is_some_and(|decoded| same(&decoded))
}

fn trim_dot_slash(mut path: &str) -> &str {
    while let Some(rest) = path.strip_prefix("./") {
        path = rest.trim_start_matches('/');
    }
    path
}

pub(in crate::server::http) fn percent_decode(text: &str) -> Option<String> {
    if !text.contains('%') {
        return None;
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2]))
        {
            out.push(hi << 4 | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex(byte: u8) -> Option<u8> {
    (byte as char).to_digit(16).map(|digit| digit as u8)
}

enum Scan {
    Found,
    /// `MAX_PARSED_BYTES` reached.
    Spent,
    Done,
}

fn scan_entries(
    mut reader: impl BufRead,
    parsed: &mut usize,
    filter: &impl Fn(&[u8]) -> bool,
    accept: &mut dyn FnMut(&Value) -> bool,
) -> io::Result<Scan> {
    let mut line = Vec::new();
    while read_entry(&mut reader, &mut line)? {
        // Cheap filter before paying for a JSON parse.
        if line.is_empty() || !filter(&line) {
            continue;
        }
        *parsed += line.len();
        if *parsed > MAX_PARSED_BYTES {
            return Ok(Scan::Spent);
        }
        let Ok(entry) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        if accept(&entry) {
            return Ok(Scan::Found);
        }
    }
    Ok(Scan::Done)
}

/// The next newline-terminated entry into `line`; an entry over
/// `MAX_ENTRY_BYTES` is consumed and left empty. False at end of input.
fn read_entry(reader: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<bool> {
    line.clear();
    let mut any = false;
    let mut skipping = false;
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok(any);
        }
        any = true;
        let (take, done) = match chunk.iter().position(|&b| b == b'\n') {
            Some(end) => (end, true),
            None => (chunk.len(), false),
        };
        if !skipping {
            line.extend_from_slice(&chunk[..take]);
            if line.len() > MAX_ENTRY_BYTES {
                skipping = true;
                line.clear();
            }
        }
        reader.consume(take + usize::from(done));
        if done {
            return Ok(true);
        }
    }
}

/// Call `scan` with each text the phone shows as a message's Markdown: the
/// text blocks of a `user` or `assistant` message (a user turn also as the
/// bare join of its blocks, as the phone concatenates them) and a
/// `collab-prompt` custom message. Stops when `scan` returns true.
fn displayed_texts(entry: &Value, scan: &mut dyn FnMut(&str) -> bool) -> bool {
    let (content, join) = match entry.get("type").and_then(Value::as_str) {
        Some("message") => {
            let Some(message) = entry.get("message") else {
                return false;
            };
            match message.get("role").and_then(Value::as_str) {
                Some("user") => (message.get("content"), true),
                Some("assistant") => (message.get("content"), false),
                _ => return false,
            }
        }
        Some("custom_message")
            if entry.get("customType").and_then(Value::as_str) == Some("collab-prompt") =>
        {
            (entry.get("content"), true)
        }
        _ => return false,
    };
    match content {
        Some(Value::String(text)) => scan(text),
        Some(Value::Array(blocks)) => {
            let texts: Vec<&str> = blocks
                .iter()
                .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .collect();
            texts.iter().any(|text| scan(text))
                || (join && texts.len() > 1 && scan(&texts.concat()))
        }
        _ => false,
    }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn contains_ignore_case(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

/// Cheap filter: could this text hold an image, an `<img>` tag or a
/// `sandbox:` link?
fn mentions_embed(text: &[u8]) -> bool {
    contains(text, b"![") || contains_ignore_case(text, b"img") || contains(text, b"sandbox:")
}

/// Parse `text` as Markdown and call `accept` with each image it renders,
/// until it returns true.
fn scan_text(text: &str, accept: &mut impl FnMut(Embed<'_>) -> bool) -> bool {
    if !mentions_embed(text.as_bytes()) {
        return false;
    }
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let mut block_html: Option<String> = None;
    // Depth inside inline `<code>`, `<script>` and the like within one block.
    let mut literal = 0usize;
    for event in Parser::new_ext(text, options) {
        match event {
            Event::Start(Tag::Image { dest_url, .. }) => {
                if accept(Embed::Markdown(&dest_url)) {
                    return true;
                }
            }
            Event::Start(Tag::Link { dest_url, .. }) => {
                if accept(Embed::Link(&dest_url)) {
                    return true;
                }
            }
            Event::Start(Tag::HtmlBlock) => block_html = Some(String::new()),
            Event::Html(chunk) => {
                if let Some(block) = block_html.as_mut() {
                    block.push_str(&chunk);
                }
            }
            Event::End(TagEnd::HtmlBlock) => {
                let block = block_html.take().unwrap_or_default();
                for src in html_img::split_html_images(&block, true).unwrap_or_default() {
                    if accept(Embed::Html(&src)) {
                        return true;
                    }
                }
            }
            Event::InlineHtml(tag) => match html_img::literal_tag(&tag) {
                Some(true) => literal += 1,
                Some(false) => literal = literal.saturating_sub(1),
                None if literal == 0 => {
                    for src in html_img::split_html_images(&tag, false).unwrap_or_default() {
                        if accept(Embed::Html(&src)) {
                            return true;
                        }
                    }
                }
                None => {}
            },
            Event::Start(
                Tag::Paragraph
                | Tag::Heading { .. }
                | Tag::TableCell
                | Tag::TableRow
                | Tag::Table(_)
                | Tag::Item
                | Tag::List(_)
                | Tag::BlockQuote(_),
            ) => literal = 0,
            _ => {}
        }
    }
    false
}

#[cfg(test)]
mod tests;
