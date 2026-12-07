//! The benign HTML `<img>` rules, ported from the web client's
//! `web/src/components/markdown-images.ts` so the daemon grants an image read
//! only for a tag the phone actually renders as a picture:
//!
//! * the tag may carry only `src`, `alt`, `width`, `height`, `title`,
//!   `loading`, `decoding` and `align`; any other attribute (`onerror`,
//!   `style`, `srcset`, ...) makes it plain text;
//! * the first of a repeated attribute wins; `src` may be quoted or bare;
//! * the source, after HTML entity decoding and trimming, must be a computer
//!   path or a credential-free `https` URL;
//! * a block-level HTML run is read only when it is nothing but such tags,
//!   whitespace and tidy layout wrappers (`p div center figure br`);
//! * inline tags inside `code pre kbd samp xmp script style textarea template
//!   noscript` are examples, not pictures (the caller tracks that).
//!
//! Keep this file and the TypeScript in step: a drift is safe in one
//! direction only (the daemon narrower than the phone).

use std::borrow::Cow;

const MAX_SRC_LENGTH: usize = 2048;
const TOLERATED: [&str; 8] = [
    "src", "alt", "width", "height", "title", "loading", "decoding", "align",
];
const WRAPPERS: [&str; 5] = ["p", "div", "center", "figure", "br"];
const ALIGNS: [&str; 4] = ["left", "center", "right", "justify"];
const LITERAL: [&str; 10] = [
    "code", "pre", "kbd", "samp", "xmp", "script", "style", "textarea", "template", "noscript",
];

/// JavaScript's `\s`.
fn is_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn is_control(c: char) -> bool {
    c <= '\u{1f}' || c == '\u{7f}'
}

/// A scheme-less path on the session's computer: workspace relative or
/// absolute. Mirrors `isComputerImagePath`.
pub(super) fn is_computer_image_path(src: &str) -> bool {
    if src.is_empty() || src.encode_utf16().count() > MAX_SRC_LENGTH {
        return false;
    }
    if has_scheme(src) || src.starts_with("//") || src.starts_with('#') || src.starts_with('?') {
        return false;
    }
    if src.contains('\\') || src.chars().any(is_control) {
        return false;
    }
    !["/api/", "/app/", "/assets/"]
        .iter()
        .any(|site| src.starts_with(site))
}

fn has_scheme(src: &str) -> bool {
    src.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && src
            .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-')))
            .is_some_and(|end| src[end..].starts_with(':'))
}

/// An `https` URL with a host and no credentials. Mirrors `isHttpsImage`.
pub(super) fn is_https_image(src: &str) -> bool {
    let Some(scheme) = src.get(..8) else {
        return false;
    };
    if !(scheme == "https://" || scheme == "HTTPS://")
        || src.encode_utf16().count() > MAX_SRC_LENGTH
        || src.chars().any(|c| is_control(c) || is_space(c))
    {
        return false;
    }
    let rest = &src[8..];
    let authority = &rest[..rest.find(['/', '\\', '?', '#']).unwrap_or(rest.len())];
    if authority.contains('@') {
        return false;
    }
    let host = if authority.starts_with('[') {
        authority.find(']').map_or("", |end| &authority[..=end])
    } else {
        authority.split(':').next().unwrap_or("")
    };
    !host.is_empty()
}

/// Decode `&amp; &lt; &gt; &quot; &apos; &nbsp;` and numeric references;
/// anything else, including control characters, stays as written.
pub(super) fn decode_entities(value: &str) -> Cow<'_, str> {
    if !value.contains('&') {
        return Cow::Borrowed(value);
    }
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        match entity(rest) {
            Some((decoded, len)) => {
                out.push(decoded);
                rest = &rest[len..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    Cow::Owned(out)
}

fn entity(text: &str) -> Option<(char, usize)> {
    let body = &text[1..];
    if let Some(numeric) = body.strip_prefix('#') {
        let (digits, radix, max) = match numeric.strip_prefix(['x', 'X']) {
            Some(hex) => (hex, 16, 6),
            None => (numeric, 10, 7),
        };
        let count = digits
            .bytes()
            .take_while(|b| (*b as char).is_digit(radix))
            .count();
        if count == 0 || count > max || digits.as_bytes().get(count) != Some(&b';') {
            return None;
        }
        let code = u32::from_str_radix(&digits[..count], radix).ok()?;
        if code < 0x20 || code == 0x7f {
            return None;
        }
        let prefix = text.len() - digits.len();
        return Some((char::from_u32(code)?, prefix + count + 1));
    }
    let count = body.bytes().take_while(u8::is_ascii_alphabetic).count();
    if body.as_bytes().get(count) != Some(&b';') {
        return None;
    }
    let decoded = match &body[..count] {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{a0}',
        _ => return None,
    };
    Some((decoded, count + 2))
}

struct Attribute<'a> {
    name: &'a str,
    value: Option<&'a str>,
}

fn skip_space(text: &str, pos: usize) -> usize {
    pos + text[pos..]
        .find(|c| !is_space(c))
        .unwrap_or(text.len() - pos)
}

/// One attribute at `pos`, which must start with whitespace. `None` when the
/// text there is not an attribute (the caller then expects the tag's end).
fn read_attribute(text: &str, pos: usize) -> Option<(Attribute<'_>, usize)> {
    let name_start = skip_space(text, pos);
    if name_start == pos {
        return None;
    }
    let name_len = text[name_start..]
        .find(|c: char| is_space(c) || matches!(c, '"' | '\'' | '<' | '>' | '/' | '=' | '`'))
        .unwrap_or(text.len() - name_start);
    if name_len == 0 {
        return None;
    }
    let name_end = name_start + name_len;
    let name = &text[name_start..name_end];
    let bare = Some((Attribute { name, value: None }, name_end));
    let eq = skip_space(text, name_end);
    if !text[eq..].starts_with('=') {
        return bare;
    }
    let value_start = skip_space(text, eq + 1);
    let rest = &text[value_start..];
    let (value, consumed) = match rest.chars().next() {
        Some(quote @ ('"' | '\'')) => match rest[1..].find(quote) {
            Some(close) => (&rest[1..1 + close], close + 2),
            None => return bare,
        },
        _ => {
            let mut end = 0;
            let mut chars = rest.char_indices().peekable();
            while let Some((at, c)) = chars.next() {
                let ok = !(is_space(c) || matches!(c, '"' | '\'' | '=' | '<' | '>' | '`'))
                    && (c != '/' || chars.peek().is_none_or(|&(_, next)| next != '>'));
                if !ok {
                    break;
                }
                end = at + c.len_utf8();
            }
            if end == 0 {
                return bare;
            }
            (&rest[..end], end)
        }
    };
    Some((
        Attribute {
            name,
            value: Some(value),
        },
        value_start + consumed,
    ))
}

/// The end of the tag: optional whitespace, optional `/`, then `>`.
fn tag_end(text: &str, pos: usize) -> Option<usize> {
    let rest = &text[skip_space(text, pos)..];
    let rest = rest.strip_prefix('/').unwrap_or(rest);
    rest.starts_with('>').then(|| text.len() - rest.len() + 1)
}

/// A `<name` or `</name` opener of one of `names` at `index`, followed by
/// whitespace, `/` or `>`: `(name, closing, index after the name)`.
fn open_tag<'a>(text: &'a str, index: usize, names: &[&str]) -> Option<(&'a str, bool, usize)> {
    let rest = text[index..].strip_prefix('<')?;
    let (closing, rest) = match rest.strip_prefix('/') {
        Some(rest) => (true, rest),
        None => (false, rest),
    };
    let len = rest
        .find(|c: char| !c.is_ascii_alphabetic())
        .unwrap_or(rest.len());
    let name = &rest[..len];
    let follows = rest[len..]
        .chars()
        .next()
        .is_some_and(|c| is_space(c) || c == '/' || c == '>');
    (follows && names.iter().any(|known| known.eq_ignore_ascii_case(name)))
        .then(|| (name, closing, text.len() - rest.len() + len))
}

/// One `<img ...>` tag starting exactly at `index`: the decoded source and
/// the index past its `>`, or `None` unless it is a complete, benign tag with
/// an embeddable source.
fn read_img_tag(text: &str, index: usize) -> Option<(String, usize)> {
    let (_, closing, mut pos) = open_tag(text, index, &["img"])?;
    if closing {
        return None;
    }
    let mut seen: Vec<String> = Vec::new();
    let mut src: Option<&str> = None;
    while let Some((attribute, next)) = read_attribute(text, pos) {
        pos = next;
        let name = attribute.name.to_ascii_lowercase();
        if !TOLERATED.contains(&name.as_str()) {
            return None;
        }
        if seen.contains(&name) {
            continue;
        }
        if name == "src" {
            src = attribute.value;
        }
        seen.push(name);
    }
    let end = tag_end(text, pos)?;
    let decoded = decode_entities(src?);
    let decoded = decoded.trim_matches(is_space);
    (is_computer_image_path(decoded)
        || is_https_image(decoded)
        || super::sandbox::parse(decoded).is_some())
    .then(|| (decoded.to_string(), end))
}

/// A tidy wrapper tag at `index` as `(name, closing, end)`.
fn read_wrapper_tag(text: &str, index: usize) -> Option<(String, bool, usize)> {
    let (name, closing, mut pos) = open_tag(text, index, &WRAPPERS)?;
    while let Some((attribute, next)) = read_attribute(text, pos) {
        pos = next;
        let tidy = !closing
            && attribute.name.eq_ignore_ascii_case("align")
            && attribute
                .value
                .is_some_and(|value| ALIGNS.iter().any(|a| a.eq_ignore_ascii_case(value)));
        if !tidy {
            return None;
        }
    }
    Some((name.to_ascii_lowercase(), closing, tag_end(text, pos)?))
}

/// Read a whole HTML run as pictures: `Some(sources)` only when the run is
/// nothing but benign `<img>` tags, whitespace and (when `wrappers`) tidy
/// layout wrappers. A comment, script, example, caption text, malformed or
/// unsafe tag, or odd wrapper anywhere makes the run text, never pictures.
pub(super) fn split_html_images(value: &str, wrappers: bool) -> Option<Vec<String>> {
    if !value
        .as_bytes()
        .windows(4)
        .any(|w| w.eq_ignore_ascii_case(b"<img"))
    {
        return None;
    }
    let mut out = Vec::new();
    let mut open: Vec<String> = Vec::new();
    let mut i = 0;
    while i < value.len() {
        let ch = value[i..].chars().next()?;
        if matches!(ch, ' ' | '\t' | '\n' | '\r') {
            i += 1;
            continue;
        }
        if ch != '<' {
            return None;
        }
        if let Some((src, end)) = read_img_tag(value, i) {
            out.push(src);
            i = end;
            continue;
        }
        if !wrappers {
            return None;
        }
        let (name, closing, end) = read_wrapper_tag(value, i)?;
        if name != "br" {
            if !closing {
                open.push(name);
            } else if !open.is_empty() && open.pop().as_deref() != Some(name.as_str()) {
                return None;
            }
        }
        i = end;
    }
    (!out.is_empty()).then_some(out)
}

/// Whether an inline tag opens (`Some(true)`) or closes (`Some(false)`) one of
/// the literal-example elements.
pub(super) fn literal_tag(tag: &str) -> Option<bool> {
    let (_, closing, _) = open_tag(tag, 0, &LITERAL)?;
    Some(!closing)
}
