//! What an agent wrote around its questions, as typed blocks.
//!
//! A form is more than its controls: the paragraphs, lists, tables, code and
//! pictures beside them say what is being asked and why. They reach the phone
//! as data that it draws itself, never as markup.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::svg::SvgBlock;

fn is_false(value: &bool) -> bool {
    !*value
}

fn is_one(value: &u32) -> bool {
    *value == 1
}

/// How a run of text is set.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Style {
    #[serde(skip_serializing_if = "is_false")]
    pub bold: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub italic: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub code: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub mark: bool,
    /// Struck out: shown plain, a withdrawn plan reads as the plan.
    #[serde(skip_serializing_if = "is_false")]
    pub strike: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub sup: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub sub: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub href: Option<String>,
}

/// A run of text in one style. A `\n` in it is a line break the agent wrote.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Span {
    pub text: String,
    #[serde(flatten)]
    pub style: Style,
}

/// One cell of a table.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Cell {
    pub blocks: Vec<Block>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub head: bool,
    #[serde(default = "one", skip_serializing_if = "is_one")]
    pub columns: u32,
    #[serde(default = "one", skip_serializing_if = "is_one")]
    pub rows: u32,
}

fn one() -> u32 {
    1
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub(crate) enum Block {
    Text {
        spans: Vec<Span>,
        #[serde(default, skip_serializing_if = "is_false")]
        heading: bool,
        #[serde(default, skip_serializing_if = "is_false")]
        quote: bool,
    },
    List {
        items: Vec<Vec<Block>>,
        #[serde(default, skip_serializing_if = "is_false")]
        ordered: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        start: Option<i64>,
    },
    Table {
        rows: Vec<Vec<Cell>>,
    },
    Code {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lang: Option<String>,
    },
    Mermaid {
        source: String,
    },
    /// A picture by its address, as the agent wrote it.
    Image {
        src: String,
        alt: String,
    },
    Svg(SvgBlock),
    Rule,
    /// A picture that cannot be sent. Said, because a question may be about it.
    Missing {
        label: String,
    },
}

impl Block {
    pub fn heading(spans: Vec<Span>) -> Self {
        Self::Text {
            spans,
            heading: true,
            quote: false,
        }
    }

    pub fn spans(&self) -> Option<&[Span]> {
        match self {
            Self::Text { spans, .. } => Some(spans),
            _ => None,
        }
    }

    /// Whether [`text`] says all of it.
    pub fn is_plain(&self) -> bool {
        match self {
            Self::Text { .. } | Self::Rule => true,
            Self::List { items, .. } => items.iter().flatten().all(Self::is_plain),
            _ => false,
        }
    }

    fn write(&self, out: &mut String) {
        let line = |out: &mut String, text: &str| {
            if !text.is_empty() {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(text);
            }
        };
        match self {
            Self::Text { spans, .. } => line(out, &plain(spans)),
            Self::List {
                items,
                ordered,
                start,
            } => {
                for (index, item) in items.iter().enumerate() {
                    let text = text(item);
                    if *ordered {
                        let number = start.unwrap_or(1).saturating_add(index as i64);
                        line(out, &format!("{number}. {text}"));
                    } else {
                        line(out, &format!("• {text}"));
                    }
                }
            }
            Self::Table { rows } => {
                for row in rows {
                    let cells: Vec<String> = row
                        .iter()
                        .map(|cell| text(&cell.blocks).replace('\n', " "))
                        .collect();
                    line(out, &cells.join(" | "));
                }
            }
            Self::Code { text, .. } => line(out, text),
            Self::Mermaid { source } => line(out, source),
            Self::Image { alt: label, .. }
            | Self::Svg(SvgBlock { label, .. })
            | Self::Missing { label } => line(
                out,
                &if label.is_empty() {
                    "[Picture]".to_owned()
                } else {
                    format!("[Picture: {label}]")
                },
            ),
            Self::Rule => {}
        }
    }
}

pub(crate) fn plain(spans: &[Span]) -> String {
    spans.iter().map(|span| span.text.as_str()).collect()
}

/// `blocks` as plain text, one line each.
pub(crate) fn text(blocks: &[Block]) -> String {
    let mut out = String::new();
    for block in blocks {
        block.write(&mut out);
    }
    out
}

/// The blocks a request for the phone carries under one of its keys.
pub(crate) fn from_wire(value: Option<&Value>) -> Vec<Block> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|block| Block::deserialize(block).ok())
        .collect()
}

/// The addresses of the pictures in `blocks`.
pub(crate) fn image_sources<'a>(blocks: &'a [Block], found: &mut Vec<&'a str>) {
    for block in blocks {
        match block {
            Block::Image { src, .. } => found.push(src),
            Block::List { items, .. } => {
                for item in items {
                    image_sources(item, found);
                }
            }
            Block::Table { rows } => {
                for cell in rows.iter().flatten() {
                    image_sources(&cell.blocks, found);
                }
            }
            _ => {}
        }
    }
}

/// Text as a browser lays it out: runs of white space are one space, and only
/// `<br>` breaks a line.
#[derive(Default)]
pub(super) struct Inline {
    spans: Vec<Span>,
    space: bool,
}

impl Inline {
    pub fn push(&mut self, text: &str, style: &Style) {
        for part in text.split_inclusive(char::is_whitespace) {
            let word = part.trim_end();
            if !word.is_empty() {
                self.word(word, style);
            }
            if word.len() < part.len() {
                self.space = true;
            }
        }
    }

    fn word(&mut self, word: &str, style: &Style) {
        let space = std::mem::take(&mut self.space)
            && self
                .spans
                .last()
                .is_some_and(|last| !last.text.ends_with('\n'));
        // The space beside a link, code or a struck-out word is not part of it.
        let holds_space =
            |style: &Style| style.href.is_none() && !(style.code || style.strike || style.mark);
        if let Some(last) = self.spans.last_mut() {
            if last.style == *style {
                if space {
                    last.text.push(' ');
                }
                last.text.push_str(word);
                return;
            }
            if space && holds_space(&last.style) {
                last.text.push(' ');
            } else if space && !holds_space(style) {
                self.spans.push(Span {
                    text: " ".into(),
                    style: Style::default(),
                });
            } else if space {
                self.spans.push(Span {
                    text: format!(" {word}"),
                    style: style.clone(),
                });
                return;
            }
        }
        self.spans.push(Span {
            text: word.to_owned(),
            style: style.clone(),
        });
    }

    pub fn newline(&mut self) {
        self.space = false;
        if let Some(last) = self.spans.last_mut() {
            last.text.push('\n');
        }
    }

    pub fn finish(&mut self) -> Vec<Span> {
        self.space = false;
        trimmed(std::mem::take(&mut self.spans))
    }
}

/// `spans` without white space at either end.
pub(super) fn trimmed(mut spans: Vec<Span>) -> Vec<Span> {
    while let Some(last) = spans.last_mut() {
        last.text.truncate(last.text.trim_end().len());
        if !last.text.is_empty() {
            break;
        }
        spans.pop();
    }
    while let Some(first) = spans.first_mut() {
        let lead = first.text.len() - first.text.trim_start().len();
        first.text.drain(..lead);
        if !first.text.is_empty() {
            break;
        }
        spans.remove(0);
    }
    spans
}

/// `spans` cut in two at a byte of their plain text.
pub(super) fn split_at(spans: &[Span], at: usize) -> (Vec<Span>, Vec<Span>) {
    let (mut head, mut tail) = (Vec::new(), Vec::new());
    let mut seen = 0;
    for span in spans {
        let cut = at.saturating_sub(seen).min(span.text.len());
        seen += span.text.len();
        for (part, into) in [
            (&span.text[..cut], &mut head),
            (&span.text[cut..], &mut tail),
        ] {
            if !part.is_empty() {
                into.push(Span {
                    text: part.to_owned(),
                    style: span.style.clone(),
                });
            }
        }
    }
    (trimmed(head), trimmed(tail))
}
