//! SVG pictures in an `ask` form, as the typed image blocks a question carries
//! to the phone.
//!
//! A form may draw a diagram with an inline `<svg>` or an `<img>` whose `src`
//! is an `image/svg+xml` data URL. Both are read here and nothing else is: an
//! `<img>` with any other `src` is never fetched or copied. The phone shows a
//! block only as an `<img>` (it runs no script and loads nothing external), so
//! the checks here keep the work and the payload bounded and refuse markup
//! that has no business in a picture. A picture that fails them is left out;
//! the question still works without it.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use regex::Regex;
use std::sync::LazyLock;

use super::{ATTR, TOKEN, clean, decode};

/// One picture's SVG text, after decoding a data URL.
pub(crate) const MAX_SVG_BYTES: usize = 48 * 1024;
/// Pictures one question carries.
pub(crate) const MAX_PER_QUESTION: usize = 4;
/// Pictures and bytes one form may capture in all.
pub(super) const MAX_PER_FORM: usize = 8;
pub(super) const MAX_FORM_BYTES: usize = 128 * 1024;
const MAX_LABEL_CHARS: usize = 200;

/// A typed SVG image block: the SVG document text and a literal label for it.
/// The label is plain text to show beside the picture or instead of it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct SvgBlock {
    pub svg: String,
    pub label: String,
}

/// Elements that carry or load something other than shapes and text.
static BANNED_ELEMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)<\s*(?:script|foreignobject|iframe|embed|object|link|meta|audio|video|canvas|base)[\s/>]")
        .expect("static regex")
});
/// Event handlers, whatever the element.
static HANDLER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)[\s"'/]on[a-z]+\s*="#).expect("static regex"));
/// A link target: only a fragment of the same document is allowed.
static HREF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))"#)
        .expect("static regex")
});
static URL_FN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))"#).expect("static regex")
});
static OPENING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)^(?:<\?xml[^>]*\?>\s*)?(?:<!--.*?-->\s*)*<svg[\s/>]").expect("static regex")
});
static TITLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<title(?:\s[^>]*)?>(.*?)</title>").expect("static regex"));

fn local_only(target: &str) -> bool {
    target.trim().starts_with('#')
}

fn captures_all_local(re: &Regex, text: &str) -> bool {
    re.captures_iter(text).all(|capture| {
        let target = (1..=3)
            .find_map(|group| capture.get(group))
            .map_or("", |m| m.as_str());
        local_only(&decode(target))
    })
}

fn literal(text: &str) -> String {
    let text = clean(text);
    match text.char_indices().nth(MAX_LABEL_CHARS) {
        Some((at, _)) => text[..at].to_owned(),
        None => text,
    }
}

/// An SVG document as a block, or `None` when it is empty, too large, not an
/// `<svg>` root, or contains script, embedded foreign content, event handlers,
/// entity or processing-instruction declarations, or any reference that leaves
/// the document. `label` is the caller's own name for it (an `<img>` alt);
/// without one the SVG's `aria-label` or `<title>` names it.
pub(super) fn block(source: &str, label: &str) -> Option<SvgBlock> {
    let svg = source.trim().trim_start_matches('\u{feff}');
    if svg.is_empty() || svg.len() > MAX_SVG_BYTES || !OPENING.is_match(svg) {
        return None;
    }
    let lower = svg.to_ascii_lowercase();
    if lower.contains("<!entity")
        || lower.contains("<!doctype")
        || lower.contains("javascript:")
        || lower.contains("@import")
        || BANNED_ELEMENT.is_match(svg)
        || HANDLER.is_match(svg)
        || !captures_all_local(&HREF, svg)
        || !captures_all_local(&URL_FN, svg)
    {
        return None;
    }
    // A prolog's `<?xml …?>` is allowed once, at the start; any other
    // processing instruction is not.
    let body = OPENING.find(svg).map_or(svg, |open| &svg[open.end()..]);
    if body.contains("<?") {
        return None;
    }
    let label = [label.to_owned(), root_label(svg), title(svg)]
        .into_iter()
        .map(|text| literal(&text))
        .find(|text| !text.is_empty())
        .unwrap_or_default();
    Some(SvgBlock {
        svg: svg.to_owned(),
        label,
    })
}

fn root_label(svg: &str) -> String {
    let Some(root) = TOKEN.captures(&svg[svg.find("<svg").unwrap_or(0)..]) else {
        return String::new();
    };
    let attrs = root.get(3).map_or("", |m| m.as_str());
    let mut label = String::new();
    for attr in ATTR.captures_iter(attrs) {
        let name = attr[1].to_ascii_lowercase();
        if name == "aria-label" || (name == "title" && label.is_empty()) {
            let value = (2..=4)
                .find_map(|group| attr.get(group))
                .map_or("", |value| value.as_str());
            label = decode(value).into_owned();
            if name == "aria-label" {
                break;
            }
        }
    }
    label
}

fn title(svg: &str) -> String {
    TITLE
        .captures(svg)
        .and_then(|title| title.get(1))
        .map_or_else(String::new, |text| text.as_str().to_owned())
}

/// The block an `<img>` draws, from its raw attribute text, when `src` is an
/// `image/svg+xml` data URL. Any other `src` yields nothing.
pub(super) fn from_img(raw_attrs: &str, alt: &str) -> Option<SvgBlock> {
    let src = ATTR.captures_iter(raw_attrs).find_map(|attr| {
        attr[1].eq_ignore_ascii_case("src").then(|| {
            let value = (2..=4)
                .find_map(|group| attr.get(group))
                .map_or("", |value| value.as_str());
            decode(value).into_owned()
        })
    })?;
    let head = src.get(..5)?;
    if !head.eq_ignore_ascii_case("data:") {
        return None;
    }
    let (meta, data) = src[5..].split_once(',')?;
    // A base64 payload is a third larger than its text; a percent-encoded
    // one up to three times. Refuse before decoding either.
    if data.len() > MAX_SVG_BYTES * 3 {
        return None;
    }
    let mut parts = meta.split(';').map(str::trim);
    if !parts.next()?.eq_ignore_ascii_case("image/svg+xml") {
        return None;
    }
    let bytes = if meta
        .rsplit(';')
        .next()
        .is_some_and(|last| last.trim().eq_ignore_ascii_case("base64"))
    {
        // Padding is optional on the wire; accept it either way.
        let compact: String = data
            .chars()
            .filter(|c| !c.is_ascii_whitespace() && *c != '=')
            .collect();
        STANDARD_NO_PAD.decode(compact).ok()?
    } else {
        percent_decode(data)?
    };
    block(std::str::from_utf8(&bytes).ok()?, alt)
}

fn percent_decode(text: &str) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = text.get(at + 1..at + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    Some(out)
}

/// Add `more` to a question's pictures, up to what one question may carry.
pub(super) fn append_images(into: &mut Vec<SvgBlock>, more: Vec<SvgBlock>) {
    let room = MAX_PER_QUESTION.saturating_sub(into.len());
    into.extend(more.into_iter().take(room));
}
