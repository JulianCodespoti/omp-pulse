//! The question an omp `ask` HTML form puts first, resolved the way omp titles
//! its fields: a control's own label, else the text block right before it, else
//! its fieldset's legend, else a lone option's label, else its name.

use super::tail::decode_entities;
use std::collections::HashMap;

enum Tok<'a> {
    Text(&'a str),
    Open { name: String, raw: &'a str },
    Close(String),
}

fn tokenize(html: &str) -> Vec<Tok<'_>> {
    let bytes = html.as_bytes();
    let mut out = Vec::new();
    let (mut text_from, mut i) = (0, 0);
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if html[i..].starts_with("<!--") {
            if i > text_from {
                out.push(Tok::Text(&html[text_from..i]));
            }
            i = html[i + 4..]
                .find("-->")
                .map_or(html.len(), |e| i + 4 + e + 3);
            text_from = i;
            continue;
        }
        let closing = bytes.get(i + 1) == Some(&b'/');
        let name_start = i + 1 + usize::from(closing);
        let name_len = html[name_start..]
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
            .count();
        if name_len == 0 || !bytes[name_start].is_ascii_alphabetic() {
            i += 1;
            continue;
        }
        let attrs_start = name_start + name_len;
        let mut quote = None;
        let mut end = None;
        for (off, b) in html[attrs_start..].bytes().enumerate() {
            match (quote, b) {
                (Some(q), b) if b == q => quote = None,
                (Some(_), _) => {}
                (None, b'"' | b'\'') => quote = Some(b),
                (None, b'>') => {
                    end = Some(attrs_start + off);
                    break;
                }
                _ => {}
            }
        }
        let Some(end) = end else { break };
        if i > text_from {
            out.push(Tok::Text(&html[text_from..i]));
        }
        let name = html[name_start..attrs_start].to_ascii_lowercase();
        out.push(if closing {
            Tok::Close(name)
        } else {
            Tok::Open {
                name,
                raw: &html[attrs_start..end],
            }
        });
        i = end + 1;
        text_from = i;
    }
    if text_from < html.len() {
        out.push(Tok::Text(&html[text_from..]));
    }
    out
}

/// A tag's attribute: `Some("")` for a bare boolean attribute.
fn attr(raw: &str, key: &str) -> Option<String> {
    let mut rest = raw;
    loop {
        rest = rest.trim_start_matches(|c: char| c.is_whitespace() || c == '/');
        if rest.is_empty() {
            return None;
        }
        let name_len = rest
            .find(|c: char| c.is_whitespace() || c == '=' || c == '/')
            .unwrap_or(rest.len());
        let name = &rest[..name_len];
        rest = rest[name_len..].trim_start();
        let mut value = "";
        if let Some(after) = rest.strip_prefix('=') {
            let after = after.trim_start();
            match after.chars().next() {
                Some(q @ ('"' | '\'')) => {
                    let body = &after[1..];
                    let close = body.find(q).unwrap_or(body.len());
                    value = &body[..close];
                    rest = body.get(close + 1..).unwrap_or("");
                }
                _ => {
                    let len = after.find(char::is_whitespace).unwrap_or(after.len());
                    value = &after[..len];
                    rest = &after[len..];
                }
            }
        }
        if name.eq_ignore_ascii_case(key) {
            return Some(decode_entities(value));
        }
    }
}

fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

const SKIPPED: [&str; 10] = [
    "button", "head", "iframe", "link", "meta", "noscript", "script", "style", "template", "title",
];
const VOID: [&str; 2] = ["link", "meta"];
const BLOCK: [&str; 18] = [
    "address",
    "article",
    "aside",
    "blockquote",
    "dd",
    "details",
    "div",
    "dl",
    "dt",
    "figure",
    "figcaption",
    "footer",
    "header",
    "li",
    "main",
    "nav",
    "p",
    "section",
];
const HEADING: [&str; 7] = ["h1", "h2", "h3", "h4", "h5", "h6", "summary"];
const IGNORED_INPUTS: [&str; 5] = ["button", "file", "image", "reset", "submit"];

fn is_control(name: &str) -> bool {
    matches!(name, "input" | "select" | "textarea")
}

/// Index of the `</name>` closing the element opened before `from` (nested
/// same-name elements are skipped), or the token count when unclosed.
fn close_of(toks: &[Tok], from: usize, name: &str) -> usize {
    let mut depth = 1;
    for (k, t) in toks.iter().enumerate().skip(from) {
        match t {
            Tok::Open { name: n, .. } if n == name => depth += 1,
            Tok::Close(n) if n == name => {
                depth -= 1;
                if depth == 0 {
                    return k;
                }
            }
            _ => {}
        }
    }
    toks.len()
}

fn has_control(toks: &[Tok]) -> bool {
    toks.iter()
        .any(|t| matches!(t, Tok::Open { name, .. } if is_control(name)))
}

/// Text of a label-like element, skipping its controls (and a select's
/// options): omp's `spansOf`.
fn spans_text(toks: &[Tok]) -> String {
    let mut out = String::new();
    let mut i = 0;
    while i < toks.len() {
        match &toks[i] {
            Tok::Text(t) => out.push_str(&decode_entities(t)),
            Tok::Open { name, raw } => {
                if name == "select"
                    || name == "textarea"
                    || name == "svg"
                    || SKIPPED.contains(&name.as_str())
                {
                    i = close_of(toks, i + 1, name);
                } else if name == "img" {
                    out.push_str(&attr(raw, "alt").unwrap_or_default());
                } else if name == "br"
                    || BLOCK.contains(&name.as_str())
                    || HEADING.contains(&name.as_str())
                {
                    out.push(' ');
                }
            }
            Tok::Close(name) => {
                if BLOCK.contains(&name.as_str()) || HEADING.contains(&name.as_str()) {
                    out.push(' ');
                }
            }
        }
        i += 1;
    }
    flat(&out)
}

/// Text of each `<option>` of a select's body.
fn option_labels(body: &[Tok]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut open = false;
    for t in body {
        match t {
            Tok::Open { name, .. } if name == "option" => {
                out.push(String::new());
                open = true;
            }
            Tok::Close(n) if n == "option" => open = false,
            Tok::Text(text) if open => {
                if let Some(last) = out.last_mut() {
                    last.push_str(&decode_entities(text));
                }
            }
            _ => {}
        }
    }
    out
}

struct Walker<'t, 'a> {
    toks: &'t [Tok<'a>],
    label_for: HashMap<String, String>,
    group_sizes: HashMap<(String, String), usize>,
    inline: String,
    caption: Option<String>,
    title: String,
    fieldset_depth: usize,
    legend_at: Option<usize>,
    first_text: Option<String>,
    first_alt: Option<String>,
    cards: Vec<(String, usize, usize)>,
}

impl<'t, 'a> Walker<'t, 'a> {
    fn new(toks: &'t [Tok<'a>]) -> Self {
        let mut ids = std::collections::HashSet::new();
        let mut group_sizes: HashMap<(String, String), usize> = HashMap::new();
        for t in toks {
            let Tok::Open { name, raw } = t else { continue };
            if !is_control(name) {
                continue;
            }
            if let Some(id) = attr(raw, "id") {
                ids.insert(id);
            }
            if name == "input" {
                let ty = attr(raw, "type").unwrap_or_default().to_ascii_lowercase();
                if ty == "radio" || ty == "checkbox" {
                    let key = (ty, attr(raw, "name").unwrap_or_default());
                    *group_sizes.entry(key).or_default() += 1;
                }
            }
        }
        let mut label_for = HashMap::new();
        for (i, t) in toks.iter().enumerate() {
            let Tok::Open { name, raw } = t else { continue };
            if name != "label" {
                continue;
            }
            let end = close_of(toks, i + 1, "label");
            let inner = &toks[i + 1..end.min(toks.len())];
            if has_control(inner) {
                continue;
            }
            if let Some(target) = attr(raw, "for")
                && ids.contains(&target)
            {
                label_for.entry(target).or_insert_with(|| spans_text(inner));
            }
        }
        Self {
            toks,
            label_for,
            group_sizes,
            inline: String::new(),
            caption: None,
            title: String::new(),
            fieldset_depth: 0,
            legend_at: None,
            first_text: None,
            first_alt: None,
            cards: Vec::new(),
        }
    }

    fn flush(&mut self) {
        let text = flat(&std::mem::take(&mut self.inline));
        if !text.is_empty() {
            self.first_text.get_or_insert_with(|| text.clone());
            self.caption = Some(text);
        }
    }

    fn other_block(&mut self) {
        self.flush();
        self.caption = None;
    }

    /// The first named field's question, or None when the walk ends first.
    fn walk(&mut self) -> Option<String> {
        let toks = self.toks;
        let mut i = 0;
        while i < toks.len() {
            match &toks[i] {
                Tok::Text(t) => self.inline.push_str(&decode_entities(t)),
                Tok::Close(name) => match name.as_str() {
                    "fieldset" => {
                        self.flush();
                        self.fieldset_depth = self.fieldset_depth.saturating_sub(1);
                        if self.fieldset_depth == 0 {
                            self.caption = None;
                            self.title.clear();
                        }
                    }
                    n if BLOCK.contains(&n) || HEADING.contains(&n) || n == "legend" => {
                        self.flush()
                    }
                    _ => {}
                },
                Tok::Open { name, raw } => {
                    let name = name.as_str();
                    if SKIPPED.contains(&name) {
                        if !VOID.contains(&name) {
                            i = close_of(toks, i + 1, name);
                        }
                    } else {
                        match name {
                            "br" => self.inline.push('\n'),
                            "hr" => self.flush(),
                            "input" | "select" | "textarea" => {
                                let (found, next) = self.control(i, None);
                                if found.is_some() {
                                    return found;
                                }
                                i = next;
                            }
                            "label" => {
                                let end = close_of(toks, i + 1, "label");
                                let inner = &toks[(i + 1).min(toks.len())..end.min(toks.len())];
                                if has_control(inner) {
                                    self.flush();
                                    let text = spans_text(inner);
                                    let mut k = i + 1;
                                    while k < end {
                                        if matches!(&toks[k], Tok::Open { name, .. } if is_control(name))
                                        {
                                            let (found, next) = self.control(k, Some(&text));
                                            if found.is_some() {
                                                return found;
                                            }
                                            k = next;
                                        }
                                        k += 1;
                                    }
                                    i = end;
                                } else if attr(raw, "for")
                                    .is_some_and(|t| self.label_for.contains_key(&t))
                                {
                                    i = end;
                                }
                            }
                            "fieldset" => {
                                if self.fieldset_depth == 0 {
                                    self.flush();
                                    self.caption = None;
                                    let end = close_of(toks, i + 1, "fieldset");
                                    self.legend_at = None;
                                    self.title.clear();
                                    let mut depth = 0;
                                    for k in i + 1..end.min(toks.len()) {
                                        match &toks[k] {
                                            Tok::Open { name, .. } if name == "fieldset" => {
                                                depth += 1
                                            }
                                            Tok::Close(n) if n == "fieldset" => depth -= 1,
                                            Tok::Open { name, .. }
                                                if name == "legend" && depth == 0 =>
                                            {
                                                let lend =
                                                    close_of(toks, k + 1, "legend").min(toks.len());
                                                self.title = spans_text(&toks[k + 1..lend]);
                                                self.legend_at = Some(k);
                                                break;
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                                self.fieldset_depth += 1;
                            }
                            "legend" => {
                                self.flush();
                                if self.legend_at == Some(i) {
                                    i = close_of(toks, i + 1, "legend");
                                }
                            }
                            "booldeck" => {
                                self.flush();
                                let end = close_of(toks, i + 1, "booldeck");
                                for k in i + 1..end.min(toks.len()) {
                                    if let Tok::Open { name, raw } = &toks[k]
                                        && name == "card"
                                    {
                                        let cend = close_of(toks, k + 1, "card");
                                        self.cards.push((
                                            attr(raw, "name").unwrap_or_default(),
                                            k + 1,
                                            cend,
                                        ));
                                    }
                                }
                                i = end;
                            }
                            "ul" | "ol" | "table" => {
                                let end = close_of(toks, i + 1, name);
                                if has_control(&toks[(i + 1).min(toks.len())..end.min(toks.len())])
                                {
                                    self.flush();
                                } else {
                                    self.other_block();
                                    i = end;
                                }
                            }
                            "pre" | "svg" => {
                                self.other_block();
                                i = close_of(toks, i + 1, name);
                            }
                            "img" => {
                                if attr(raw, "src").is_some_and(|s| !s.trim().is_empty()) {
                                    self.other_block();
                                    if self.first_alt.is_none() {
                                        self.first_alt = attr(raw, "alt")
                                            .map(|a| flat(&a))
                                            .filter(|a| !a.is_empty());
                                    }
                                }
                            }
                            n if BLOCK.contains(&n) || HEADING.contains(&n) => self.flush(),
                            _ => {}
                        }
                    }
                }
            }
            i += 1;
        }
        None
    }

    /// Handle the control opened at `idx`. Returns the question when it is a
    /// named field, plus the index of the last token the control spans.
    fn control(&mut self, idx: usize, wrapping: Option<&str>) -> (Option<String>, usize) {
        let toks = self.toks;
        let Tok::Open { name: tag, raw } = &toks[idx] else {
            return (None, idx);
        };
        self.flush();
        let end = match tag.as_str() {
            "select" | "textarea" => close_of(toks, idx + 1, tag),
            _ => idx,
        };
        let next = end.min(toks.len().saturating_sub(1));
        let name = attr(raw, "name").unwrap_or_default();
        let detached = || {
            attr(raw, "id")
                .and_then(|id| self.label_for.get(&id).cloned())
                .or_else(|| attr(raw, "aria-label"))
                .or_else(|| attr(raw, "title"))
                .map(|l| flat(&l))
                .unwrap_or_default()
        };
        let label = wrapping
            .map(flat)
            .filter(|l| !l.is_empty())
            .unwrap_or_else(detached);
        let name_label = || name.replace(['_', '-'], " ");
        let (own, lone) = match tag.as_str() {
            "textarea" => (
                if label.is_empty() {
                    name_label()
                } else {
                    label
                },
                String::new(),
            ),
            "select" => {
                let options = option_labels(&toks[idx + 1..end.min(toks.len())]);
                let lone = if options.len() == 1 {
                    options[0].clone()
                } else {
                    String::new()
                };
                (label, lone)
            }
            _ => {
                let ty = attr(raw, "type")
                    .unwrap_or_else(|| "text".into())
                    .to_ascii_lowercase();
                if IGNORED_INPUTS.contains(&ty.as_str()) || ty == "hidden" {
                    return (None, next);
                }
                if ty == "radio" || ty == "checkbox" {
                    let alone = self.group_sizes.get(&(ty, name.clone())).copied() == Some(1);
                    let lone = if alone {
                        if label.is_empty() {
                            attr(raw, "value").unwrap_or_else(|| name.clone())
                        } else {
                            label
                        }
                    } else {
                        String::new()
                    };
                    (String::new(), lone)
                } else {
                    (
                        if label.is_empty() {
                            name_label()
                        } else {
                            label
                        },
                        String::new(),
                    )
                }
            }
        };
        if name.is_empty() {
            self.caption = None;
            return (None, next);
        }
        let caption = self.caption.take().unwrap_or_default();
        let question = [own, caption, self.title.clone(), lone, name]
            .into_iter()
            .map(|c| flat(&c))
            .find(|c| !c.is_empty())
            .unwrap_or_default();
        (Some(question), next)
    }
}

/// The first question of an `ask` form, or None when the form holds no named
/// field or card (omp refuses such a form, so it can never be pending).
pub(super) fn first_question(html: &str) -> Option<String> {
    let all = tokenize(html);
    let scope = all
        .iter()
        .position(|t| matches!(t, Tok::Open { name, .. } if name == "form"))
        .map(|open| (open + 1, close_of(&all, open + 1, "form").min(all.len())))
        .unwrap_or((0, all.len()));
    let toks = &all[scope.0..scope.1];
    let mut walker = Walker::new(toks);
    if let Some(question) = walker.walk() {
        return Some(question);
    }
    let (card_name, start, end) = walker.cards.iter().find(|(n, ..)| !n.is_empty())?.clone();
    let mut card = Walker::new(&toks[start.min(toks.len())..end.min(toks.len())]);
    card.walk();
    card.flush();
    Some(card.first_text.or(card.first_alt).unwrap_or(card_name))
}
