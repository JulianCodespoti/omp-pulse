//! An `ask` form's HTML as a tree.
//!
//! Agents write this HTML by hand, so it is read as a browser would read it:
//! `<p>`, `<li>`, `<td>` and the like may be left open, a stray closing tag
//! means nothing, and unknown tags are kept. Nothing here fetches, runs or
//! styles anything. The tree is at most [`MAX_DEPTH`] deep whatever was sent,
//! so walking it cannot exhaust the stack.

use super::{ATTR, TOKEN, decode};

/// Elements nested deeper than this give their content to the one around them.
const MAX_DEPTH: usize = 64;

#[derive(Debug)]
pub(super) enum Node {
    Text(String),
    Element(Element),
}

#[derive(Debug, Default)]
pub(super) struct Element {
    pub name: String,
    attrs: Vec<(String, String)>,
    pub children: Vec<Node>,
    /// An `<svg>` as it was written. It is a picture, not part of the form.
    pub source: String,
}

impl Element {
    pub fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    pub fn has(&self, name: &str) -> bool {
        self.attr(name).is_some()
    }

    pub fn elements(&self) -> impl Iterator<Item = &Element> {
        self.children.iter().filter_map(|node| match node {
            Node::Element(element) => Some(element),
            Node::Text(_) => None,
        })
    }

    /// Every element below this one that `wanted` accepts, in document order.
    pub fn all<'a>(&'a self, wanted: &dyn Fn(&Element) -> bool) -> Vec<&'a Element> {
        let mut found = Vec::new();
        self.collect(wanted, &mut found);
        found
    }

    fn collect<'a>(&'a self, wanted: &dyn Fn(&Element) -> bool, found: &mut Vec<&'a Element>) {
        for element in self.elements() {
            if wanted(element) {
                found.push(element);
            }
            element.collect(wanted, found);
        }
    }

    /// Its text as written, tags dropped.
    pub fn raw_text(&self) -> String {
        let mut out = String::new();
        self.push_raw(&mut out);
        out
    }

    fn push_raw(&self, out: &mut String) {
        for node in &self.children {
            match node {
                Node::Text(text) => out.push_str(text),
                Node::Element(element) if element.name == "br" => out.push('\n'),
                Node::Element(element) => element.push_raw(out),
            }
        }
    }
}

fn is_void(name: &str) -> bool {
    matches!(
        name,
        "area"
            | "base"
            | "br"
            | "col"
            | "embed"
            | "hr"
            | "img"
            | "input"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
    )
}

/// Opening one of these ends a paragraph that was left open.
fn ends_paragraph(name: &str) -> bool {
    matches!(
        name,
        "address"
            | "article"
            | "aside"
            | "blockquote"
            | "booldeck"
            | "card"
            | "details"
            | "div"
            | "dl"
            | "fieldset"
            | "figcaption"
            | "figure"
            | "footer"
            | "form"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "header"
            | "hr"
            | "legend"
            | "main"
            | "nav"
            | "ol"
            | "p"
            | "pre"
            | "section"
            | "table"
            | "ul"
    )
}

/// What an opening `name` ends when it was left open, and what that search may
/// not look past.
fn implied_ends(name: &str) -> (&'static [&'static str], &'static [&'static str]) {
    match name {
        "li" => (&["li"], &["ul", "ol"]),
        "dt" | "dd" => (&["dt", "dd"], &["dl"]),
        "option" => (&["option"], &["select"]),
        "optgroup" => (&["optgroup", "option"], &["select"]),
        "td" | "th" => (&["td", "th"], &["tr", "table"]),
        "tr" => (&["tr"], &["table"]),
        "thead" | "tbody" | "tfoot" => (&["thead", "tbody", "tfoot", "tr", "caption"], &["table"]),
        "card" => (&["card"], &["booldeck"]),
        "label" => (&["label"], &["td", "th", "li", "fieldset"]),
        "select" => (&["select"], &["label"]),
        _ => (&[], &[]),
    }
}

/// Whether `</name>` stays inside an open `element`: a stray `</p>` in a cell
/// ends nothing outside it, but `</thead>` ends the cells left open in it.
fn is_scope(element: &str, name: &str) -> bool {
    match name {
        "form" | "fieldset" | "booldeck" | "body" | "html" => false,
        "table" | "thead" | "tbody" | "tfoot" | "tr" | "td" | "th" | "caption" => {
            matches!(element, "table" | "card")
        }
        _ => matches!(element, "table" | "td" | "th" | "caption" | "card"),
    }
}

struct Tree {
    stack: Vec<Element>,
}

impl Tree {
    fn add(&mut self, node: Node) {
        if let Some(top) = self.stack.last_mut() {
            top.children.push(node);
        }
    }

    fn end(&mut self) {
        if self.stack.len() < 2 {
            return;
        }
        if let Some(element) = self.stack.pop() {
            if self.stack.len() > MAX_DEPTH {
                if let Some(top) = self.stack.last_mut() {
                    top.children.extend(element.children);
                }
            } else {
                self.add(Node::Element(element));
            }
        }
    }

    fn end_to(&mut self, at: usize) {
        while self.stack.len() > at.max(1) {
            self.end();
        }
    }

    fn open(&mut self, element: Element) {
        if ends_paragraph(&element.name) {
            let open = self
                .stack
                .iter()
                .rposition(|open| open.name == "p" || is_scope(&open.name, "p"));
            if let Some(at) = open.filter(|&at| self.stack[at].name == "p") {
                self.end_to(at);
            }
        }
        let (ends, stops) = implied_ends(&element.name);
        if !ends.is_empty() {
            // The outermost one that was left open, so a `<tbody>` ends its row too.
            let floor = self
                .stack
                .iter()
                .rposition(|open| stops.contains(&open.name.as_str()))
                .map_or(0, |at| at + 1);
            if let Some(at) = self.stack[floor..]
                .iter()
                .position(|open| ends.contains(&open.name.as_str()))
            {
                self.end_to(floor + at);
            }
        }
        if is_void(&element.name) {
            self.add(Node::Element(element));
        } else {
            self.stack.push(element);
        }
    }

    fn close(&mut self, name: &str) {
        let found = self
            .stack
            .iter()
            .rposition(|open| open.name == name || is_scope(&open.name, name));
        if let Some(at) = found.filter(|&at| at > 0 && self.stack[at].name == name) {
            self.end_to(at);
        }
    }
}

/// Where the raw text of a `name` element ends: before its closing tag, and after it.
fn raw_end(html: &str, from: usize, name: &str) -> (usize, usize) {
    let mut at = from;
    while let Some(found) = html[at..].find("</") {
        let start = at + found;
        let rest = &html[start + 2..];
        if rest
            .get(..name.len())
            .is_some_and(|tag| tag.eq_ignore_ascii_case(name))
        {
            let end = html[start..]
                .find('>')
                .map_or(html.len(), |end| start + end + 1);
            return (start, end);
        }
        at = start + 2;
    }
    (html.len(), html.len())
}

/// Where the `<svg>` whose opening tag ends at `from` ends, if it does.
fn svg_end(html: &str, from: usize) -> Option<usize> {
    let mut depth = 1;
    let mut at = from;
    while let Some(token) = TOKEN.captures_at(html, at) {
        at = token.get(0)?.end();
        if !token
            .get(2)
            .is_some_and(|name| name.as_str().eq_ignore_ascii_case("svg"))
        {
            continue;
        }
        if token.get(1).is_some_and(|slash| slash.as_str() == "/") {
            depth -= 1;
            if depth == 0 {
                return Some(at);
            }
        } else if !token
            .get(3)
            .is_some_and(|rest| rest.as_str().ends_with('/'))
        {
            depth += 1;
        }
    }
    None
}

fn attributes(source: &str) -> Vec<(String, String)> {
    let mut attrs: Vec<(String, String)> = Vec::new();
    for attr in ATTR.captures_iter(source) {
        let name = attr[1].to_ascii_lowercase();
        if attrs.iter().any(|(known, _)| *known == name) {
            continue;
        }
        let value = (2..=4)
            .find_map(|group| attr.get(group))
            .map_or_else(String::new, |value| decode(value.as_str()).into_owned());
        attrs.push((name, value));
    }
    attrs
}

pub(super) fn read(html: &str) -> Element {
    let mut tree = Tree {
        stack: vec![Element::default()],
    };
    let mut at = 0;
    while let Some(token) = TOKEN.captures_at(html, at) {
        let Some(whole) = token.get(0) else { break };
        at = whole.end();
        let Some(name) = token.get(2) else {
            let Some(text) = token.get(4).map(|text| text.as_str()) else {
                continue;
            };
            // `<!doctype html>` and `<?xml …?>` say nothing.
            if text == "<" && html[at..].starts_with(['!', '?']) {
                at = html[at..].find('>').map_or(html.len(), |end| at + end + 1);
                continue;
            }
            tree.add(Node::Text(decode(text).into_owned()));
            continue;
        };
        let name = name.as_str().to_ascii_lowercase();
        if token.get(1).is_some_and(|slash| slash.as_str() == "/") {
            tree.close(&name);
            continue;
        }
        let rest = token.get(3).map_or("", |rest| rest.as_str());
        let mut element = Element {
            attrs: attributes(rest),
            name,
            ..Element::default()
        };
        match element.name.as_str() {
            "script" | "style" | "template" | "title" => {
                (_, at) = raw_end(html, at, &element.name);
            }
            "textarea" => {
                let (end, next) = raw_end(html, at, "textarea");
                element
                    .children
                    .push(Node::Text(decode(&html[at..end]).into_owned()));
                at = next;
                tree.add(Node::Element(element));
            }
            "svg" => {
                // `<svg/>` has no closing tag and nothing in it.
                if rest.ends_with('/') {
                    continue;
                }
                if let Some(end) = svg_end(html, at) {
                    element.source = html[whole.start()..end].to_owned();
                    at = end;
                }
                tree.add(Node::Element(element));
            }
            _ => tree.open(element),
        }
    }
    tree.end_to(1);
    tree.stack.pop().unwrap_or_default()
}
