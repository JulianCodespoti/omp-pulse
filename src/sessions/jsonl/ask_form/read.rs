//! From a form's markup to its questions, and what the agent wrote around them.
//!
//! The form is walked once, in document order. INVARIANT: everything a person
//! could read in it ends up in exactly one place: a question's title or
//! choices, its content before the title, between the title and the choices or
//! after them, or the form's closing content. The phone draws those in order,
//! so nothing the agent explained is lost and nothing moves.
//!
//! Which controls there are, and what each submits, follows omp's own form
//! dialog (`html-form/parse.ts`).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use super::content::{Block, Cell, Inline, Span, Style, plain, split_at};
use super::markup::{Element, Node};
use super::{Card, Choice, Content, Control, Form, FormQuestion, Group, OTHER, TextField, svg};

/// A title is a line to act on. A paragraph longer than this is searched for
/// the sentence that asks.
const LONG_TITLE: usize = 120;

enum Item {
    Block(Block),
    /// Where a question's control stands: an index into `Reader::fields`.
    Field(usize),
    /// An index into `Reader::cards`.
    Card(usize),
    Open(Vec<Span>),
    Close,
}

/// The words, and anything else, that stand for one control.
#[derive(Clone, Default)]
struct Label {
    spans: Vec<Span>,
    blocks: Vec<Block>,
}

impl Label {
    fn is_empty(&self) -> bool {
        self.spans.is_empty() && self.blocks.is_empty()
    }

    fn of(text: &str) -> Self {
        Self {
            spans: words(text),
            blocks: Vec::new(),
        }
    }

    /// Without words, a picture is known by its description.
    fn text(&self) -> String {
        let text = plain(&self.spans);
        if text.is_empty() {
            self.blocks
                .iter()
                .find_map(|block| match block {
                    Block::Image { alt, .. } => Some(alt.clone()),
                    Block::Svg(picture) => Some(picture.label.clone()),
                    Block::Missing { label } => Some(label.clone()),
                    _ => None,
                })
                .unwrap_or_default()
        } else {
            text
        }
    }
}

struct Field {
    label: Label,
    /// What a control nobody labelled is called.
    name: String,
    question: FormQuestion,
    control: Control,
}

struct CardText {
    name: String,
    options: Vec<String>,
    blocks: Vec<Block>,
}

struct Reader<'a> {
    items: Vec<Item>,
    line: Inline,
    fields: Vec<Field>,
    groups: Vec<Group>,
    hidden: Vec<(String, String)>,
    cards: Vec<CardText>,
    /// Labels that name their control by its id, and stand elsewhere.
    detached: HashMap<&'a str, &'a Element>,
    /// The labels of the deck being read.
    deck: Option<(String, String)>,
    /// Reading words only: a card, a table cell, or what is outside the form.
    words_only: bool,
    fieldsets: usize,
    quotes: usize,
    pictures: svg::Budget,
    /// The question of a form whose controls submit nothing.
    fallback: Option<String>,
}

fn is_control(element: &Element) -> bool {
    matches!(element.name.as_str(), "input" | "select" | "textarea")
}

fn is_choice(element: &Element) -> bool {
    element.name == "input" && matches!(input_type(element).as_str(), "radio" | "checkbox")
}

fn input_type(element: &Element) -> String {
    element.attr("type").unwrap_or("text").to_ascii_lowercase()
}

/// A control the person answers, unlike a hidden value or a button.
fn is_answerable(element: &Element) -> bool {
    is_control(element)
        && (element.name != "input"
            || !matches!(
                input_type(element).as_str(),
                "hidden" | "button" | "file" | "image" | "reset" | "submit"
            ))
}

/// Text and what is set within a line of it.
fn is_phrase(node: &Node) -> bool {
    match node {
        Node::Text(_) => true,
        Node::Element(element) => {
            matches!(
                element.name.as_str(),
                "a" | "b"
                    | "strong"
                    | "i"
                    | "em"
                    | "code"
                    | "kbd"
                    | "samp"
                    | "tt"
                    | "mark"
                    | "s"
                    | "del"
                    | "small"
                    | "span"
                    | "sub"
                    | "sup"
                    | "u"
                    | "abbr"
                    | "font"
            ) && element.all(&is_control).is_empty()
        }
    }
}

fn words(text: &str) -> Vec<Span> {
    let mut line = Inline::default();
    line.push(text, &Style::default());
    line.finish()
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn asks(spans: &[Span]) -> bool {
    plain(spans)
        .trim_end_matches(|c: char| c.is_whitespace() || matches!(c, ')' | '"' | '”' | '*'))
        .ends_with('?')
}

/// Where a link may lead. A script or an inline document is no place to go.
fn link(href: Option<&str>) -> Option<String> {
    let href = href?.trim();
    let scheme = href
        .split_once(':')
        .map(|(scheme, _)| scheme.to_ascii_lowercase())
        .filter(|scheme| {
            !scheme.is_empty()
                && scheme
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
        });
    let known = scheme.is_none_or(|scheme| {
        scheme.len() == 1
            || matches!(
                scheme.as_str(),
                "http" | "https" | "mailto" | "tel" | "file" | "local" | "artifact"
            )
    });
    (known && !href.is_empty() && !href.starts_with('#')).then(|| href.to_owned())
}

pub(super) fn read(root: &Element) -> Form {
    let form = root
        .all(&|element| element.name == "form")
        .into_iter()
        .next();
    let scope = form.unwrap_or(root);
    let ids: HashSet<&str> = scope
        .all(&is_control)
        .iter()
        .filter_map(|control| control.attr("id"))
        .collect();
    let mut detached = HashMap::new();
    for label in scope.all(&|element| element.name == "label") {
        if let Some(id) = label.attr("for").filter(|id| ids.contains(id))
            && label.all(&is_control).is_empty()
        {
            detached.entry(id).or_insert(label);
        }
    }
    let mut reader = Reader {
        items: Vec::new(),
        line: Inline::default(),
        fields: Vec::new(),
        groups: Vec::new(),
        hidden: Vec::new(),
        cards: Vec::new(),
        detached,
        deck: None,
        words_only: form.is_some(),
        fieldsets: 0,
        quotes: 0,
        pictures: svg::Budget::default(),
        fallback: None,
    };
    reader.walk(root, form, &Style::default());
    reader.flush(false);
    reader.finish()
}

impl<'a> Reader<'a> {
    fn walk(&mut self, element: &'a Element, form: Option<&'a Element>, style: &Style) {
        self.nodes(&element.children, form, style);
    }

    fn nodes(&mut self, nodes: &'a [Node], form: Option<&'a Element>, style: &Style) {
        let mut at = 0;
        while let Some(node) = nodes.get(at) {
            at += 1;
            match node {
                Node::Text(text) => self.line.push(text, style),
                // `<input type="radio"> SQLite`: without a label, the words
                // behind a choice are its own.
                Node::Element(child) if !self.words_only && is_choice(child) => {
                    let mut label = self.own_label(child);
                    if label.is_empty() {
                        let end = nodes[at..]
                            .iter()
                            .position(|node| !is_phrase(node))
                            .map_or(nodes.len(), |end| at + end);
                        label = self.label_in(&nodes[at..end]);
                        at = end;
                    }
                    self.control(child, Some(label));
                }
                Node::Element(child) if form.is_some_and(|form| std::ptr::eq(form, child)) => {
                    self.flush(false);
                    self.words_only = false;
                    self.walk(child, None, &Style::default());
                    self.flush(false);
                    self.words_only = true;
                }
                Node::Element(child) => self.element(child, form, style),
            }
        }
    }

    fn element(&mut self, element: &'a Element, form: Option<&'a Element>, style: &Style) {
        let mut inner = style.clone();
        match element.name.as_str() {
            "button" | "head" | "link" | "meta" | "noscript" => return,
            "br" => return self.line.newline(),
            "hr" => {
                self.flush(false);
                return self.items.push(Item::Block(Block::Rule));
            }
            "input" | "select" | "textarea" => return self.control(element, None),
            "label" => return self.label(element, style),
            "fieldset" if self.fieldsets == 0 && !self.words_only => return self.fieldset(element),
            "booldeck" if !self.words_only => {
                self.flush(false);
                let of = |name: &str, other: &str| {
                    let label = one_line(element.attr(name).unwrap_or(""));
                    if label.is_empty() {
                        other.to_owned()
                    } else {
                        label
                    }
                };
                self.deck = Some((of("yes", "Yes"), of("no", "No")));
                self.words_only = true;
                self.walk(element, None, style);
                self.flush(false);
                self.words_only = false;
                self.deck = None;
                return;
            }
            "card" if self.deck.is_some() => return self.card(element),
            "ul" | "ol" => return self.list(element, style),
            "table" => return self.table(element),
            "pre" => return self.code(element),
            "img" => {
                self.flush(false);
                let alt = one_line(element.attr("alt").unwrap_or(""));
                if let Some(block) = self.pictures.image(element.attr("src").unwrap_or(""), alt) {
                    self.items.push(Item::Block(block));
                }
                return;
            }
            "svg" => {
                self.flush(false);
                let block = self.pictures.svg(&element.source, "");
                return self.items.push(Item::Block(block));
            }
            // The phone does not play or embed these; the way to them is a link.
            "video" | "audio" | "iframe" | "embed" | "object" => {
                self.flush(false);
                let nested = element.all(&|child| child.name == "source");
                let source = link(
                    element
                        .attr("src")
                        .or_else(|| element.attr("data"))
                        .or_else(|| nested.first().and_then(|source| source.attr("src"))),
                );
                if let Some(href) = source {
                    let style = Style {
                        href: Some(href.clone()),
                        ..Style::default()
                    };
                    self.line
                        .push(element.attr("title").unwrap_or(&href), &style);
                }
                return self.flush(false);
            }
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "summary" | "legend" | "dt" | "caption" => {
                self.flush(false);
                self.walk(element, form, style);
                return self.flush(true);
            }
            "blockquote" => {
                self.flush(false);
                self.quotes += 1;
                self.walk(element, form, style);
                self.flush(false);
                self.quotes -= 1;
                return;
            }
            "address" | "article" | "aside" | "body" | "card" | "center" | "dd" | "details"
            | "div" | "dl" | "fieldset" | "figcaption" | "figure" | "footer" | "form"
            | "header" | "li" | "main" | "nav" | "p" | "section" | "tr" | "td" | "th" => {
                self.flush(false);
                self.walk(element, form, style);
                return self.flush(false);
            }
            "b" | "strong" => inner.bold = true,
            "i" | "em" | "cite" | "dfn" | "var" => inner.italic = true,
            "code" | "kbd" | "samp" | "tt" => inner.code = true,
            "mark" | "ins" => inner.mark = true,
            "s" | "del" | "strike" => inner.strike = true,
            "sup" => inner.sup = true,
            "sub" => inner.sub = true,
            "a" => inner.href = link(element.attr("href")).or(inner.href),
            _ => {}
        }
        self.walk(element, form, &inner);
    }

    fn flush(&mut self, heading: bool) {
        let spans = self.line.finish();
        if !spans.is_empty() {
            self.items.push(Item::Block(Block::Text {
                spans,
                heading,
                quote: self.quotes > 0 && !heading,
            }));
        }
    }

    /// What `element` says, apart from any control in it.
    fn blocks(&mut self, element: &'a Element) -> Vec<Block> {
        self.blocks_in(&element.children)
    }

    fn blocks_in(&mut self, nodes: &'a [Node]) -> Vec<Block> {
        let items = std::mem::take(&mut self.items);
        let line = std::mem::take(&mut self.line);
        let quotes = std::mem::take(&mut self.quotes);
        let words_only = std::mem::replace(&mut self.words_only, true);
        self.nodes(nodes, None, &Style::default());
        self.flush(false);
        self.words_only = words_only;
        self.quotes = quotes;
        self.line = line;
        std::mem::replace(&mut self.items, items)
            .into_iter()
            .filter_map(|item| match item {
                Item::Block(block) => Some(block),
                _ => None,
            })
            .collect()
    }

    /// The words of a label, and what it holds besides them: further lines, or
    /// a picture (which a terminal can only name).
    fn label_of(&mut self, element: &'a Element) -> Label {
        self.label_in(&element.children)
    }

    fn label_in(&mut self, nodes: &'a [Node]) -> Label {
        let mut blocks = self.blocks_in(nodes);
        let Some(at) = blocks.iter().position(|block| block.spans().is_some()) else {
            return Label {
                spans: Vec::new(),
                blocks,
            };
        };
        let Block::Text { spans, .. } = blocks.remove(at) else {
            return Label::default();
        };
        let text = plain(&spans);
        let (first, rest) = split_at(&spans, text.find('\n').unwrap_or(text.len()));
        if !rest.is_empty() {
            blocks.insert(
                at,
                Block::Text {
                    spans: rest,
                    heading: false,
                    quote: false,
                },
            );
        }
        Label {
            spans: first,
            blocks,
        }
    }

    fn label(&mut self, element: &'a Element, style: &Style) {
        let controls = element.all(&is_control);
        if controls.is_empty() {
            let named = element
                .attr("for")
                .and_then(|id| self.detached.get(id))
                .is_some_and(|label| std::ptr::eq(*label, element));
            if !named || self.words_only {
                self.walk(element, None, style);
            }
            return;
        }
        self.flush(false);
        let label = self.label_of(element);
        if self.words_only {
            return self.say(label);
        }
        for control in controls {
            self.control(control, Some(label.clone()));
        }
    }

    /// Words that name no control the form submits are still words.
    fn say(&mut self, label: Label) {
        if !label.spans.is_empty() {
            self.items.push(Item::Block(Block::Text {
                spans: label.spans,
                heading: false,
                quote: false,
            }));
        }
        self.items.extend(label.blocks.into_iter().map(Item::Block));
    }

    fn own_label(&mut self, control: &'a Element) -> Label {
        let detached = control
            .attr("id")
            .and_then(|id| self.detached.get(id).copied());
        if let Some(label) = detached {
            let label = self.label_of(label);
            if !label.is_empty() {
                return label;
            }
        }
        Label::of(
            control
                .attr("aria-label")
                .or_else(|| control.attr("title"))
                .unwrap_or(""),
        )
    }

    fn fieldset(&mut self, element: &'a Element) {
        self.flush(false);
        let legend = element.elements().find(|child| child.name == "legend");
        let label = legend.map_or_else(Label::default, |legend| self.label_of(legend));
        if self.fallback.is_none() && !label.spans.is_empty() {
            self.fallback = Some(plain(&label.spans));
        }
        self.items.push(Item::Open(label.spans));
        self.items.extend(label.blocks.into_iter().map(Item::Block));
        self.fieldsets += 1;
        let at = element.children.iter().position(|node| {
            matches!(node, Node::Element(child)
                if legend.is_some_and(|legend| std::ptr::eq(legend, child)))
        });
        let (lead, rest) = match at {
            Some(at) => (&element.children[..at], &element.children[at + 1..]),
            None => (&element.children[..0], element.children.as_slice()),
        };
        self.nodes(lead, None, &Style::default());
        self.nodes(rest, None, &Style::default());
        self.flush(false);
        self.fieldsets -= 1;
        self.items.push(Item::Close);
    }

    fn card(&mut self, element: &'a Element) {
        self.flush(false);
        let deck = self.deck.take();
        let blocks = self.blocks(element);
        self.deck = deck;
        let name = element.attr("name").unwrap_or("").to_owned();
        if name.is_empty() {
            return self.items.extend(blocks.into_iter().map(Item::Block));
        }
        let (yes, no) = self.deck.clone().unwrap_or_default();
        let of = |name: &str, deck: String| {
            let label = one_line(element.attr(name).unwrap_or(""));
            if label.is_empty() { deck } else { label }
        };
        let mut options = vec![of("yes", yes), of("no", no)];
        if options[0] == options[1] {
            options = vec!["Yes".into(), "No".into()];
        }
        self.items.push(Item::Card(self.cards.len()));
        self.cards.push(CardText {
            name,
            options,
            blocks,
        });
    }

    fn list(&mut self, element: &'a Element, style: &Style) {
        self.flush(false);
        if !self.words_only && !element.all(&is_control).is_empty() {
            self.walk(element, None, style);
            return self.flush(false);
        }
        let items: Vec<Vec<Block>> = element
            .elements()
            .filter(|child| child.name == "li")
            .map(|item| self.blocks(item))
            .filter(|item| !item.is_empty())
            .collect();
        let strays: Vec<&Element> = element
            .elements()
            .filter(|child| child.name != "li")
            .collect();
        if !items.is_empty() {
            self.items.push(Item::Block(Block::List {
                items,
                ordered: element.name == "ol",
                start: element
                    .attr("start")
                    .and_then(|start| start.trim().parse().ok()),
            }));
        }
        for stray in strays {
            self.element(stray, None, style);
        }
        self.flush(false);
    }

    fn code(&mut self, element: &'a Element) {
        self.flush(false);
        let child = element.elements().find(|child| child.name == "code");
        let class = |element: &Element, wanted: &str| {
            element
                .attr("class")
                .unwrap_or("")
                .split_whitespace()
                .find_map(|class| class.strip_prefix(wanted).map(str::to_owned))
        };
        let is_mermaid = |element: &Element| {
            element
                .attr("class")
                .unwrap_or("")
                .split_whitespace()
                .any(|class| matches!(class, "mermaid" | "language-mermaid" | "lang-mermaid"))
        };
        let raw = element.raw_text();
        let text = raw
            .strip_prefix("\r\n")
            .or_else(|| raw.strip_prefix('\n'))
            .unwrap_or(&raw)
            .trim_end()
            .to_owned();
        if !text.is_empty() {
            let block = if is_mermaid(element) || child.is_some_and(is_mermaid) {
                Block::Mermaid { source: text }
            } else {
                Block::Code {
                    text,
                    lang: class(child.unwrap_or(element), "language-")
                        .or_else(|| class(element, "language-")),
                }
            };
            self.items.push(Item::Block(block));
        }
        let pictures = element.all(&|child| matches!(child.name.as_str(), "img" | "svg"));
        for picture in pictures {
            self.element(picture, None, &Style::default());
        }
    }

    fn table(&mut self, element: &'a Element) {
        self.flush(false);
        let mut rows = Vec::new();
        rows_of(element, &mut rows);
        if let Some(caption) = element.elements().find(|child| child.name == "caption") {
            self.element(caption, None, &Style::default());
        }
        if self.words_only || element.all(&is_control).is_empty() {
            let rows: Vec<Vec<Cell>> = rows
                .iter()
                .map(|(row, in_head)| {
                    cells(row)
                        .map(|cell| Cell {
                            blocks: self.blocks(cell),
                            head: *in_head || cell.name == "th",
                            columns: span_of(cell, "colspan"),
                            rows: span_of(cell, "rowspan"),
                        })
                        .collect::<Vec<_>>()
                })
                .filter(|row| row.iter().any(|cell| !cell.blocks.is_empty()))
                .collect();
            if !rows.is_empty() {
                self.items.push(Item::Block(Block::Table { rows }));
            }
            return;
        }
        self.question_table(&rows);
    }

    /// A table with controls in it is a set of questions. Its rows are either
    /// the choices of one question (a radio in every row) or questions of
    /// their own (a choice in every column).
    fn question_table(&mut self, rows: &[(&'a Element, bool)]) {
        let key = |control: &Element| {
            (
                input_type(control),
                control.attr("name").unwrap_or("").to_owned(),
            )
        };
        let in_row = |row: &'a Element| -> Vec<&'a Element> {
            cells(row)
                .flat_map(|cell| cell.all(&is_answerable))
                .collect()
        };
        let runs_down = |control: &Element| {
            let wanted = key(control);
            let counts: Vec<usize> = rows
                .iter()
                .map(|(row, _)| {
                    in_row(row)
                        .into_iter()
                        .filter(|other| is_choice(other) && key(other) == wanted)
                        .count()
                })
                .collect();
            is_choice(control)
                && counts.iter().all(|&count| count <= 1)
                && counts.iter().sum::<usize>() > 1
        };
        let mut heads = Heads::default();
        let mut opened = HashSet::new();
        for (row, _) in rows {
            let controls = in_row(row);
            if controls.is_empty() {
                let texts: Vec<Vec<Block>> = cells(row).map(|cell| self.blocks(cell)).collect();
                if cells(row).all(|cell| cell.name == "th") {
                    self.unsaid(heads);
                    heads = Heads {
                        at: self.items.len(),
                        columns: texts,
                        said: RefCell::default(),
                    };
                } else {
                    let blocks = texts.into_iter().flatten().map(Item::Block);
                    self.items.extend(blocks);
                }
                continue;
            }
            let head = |column: usize| heads.say(column);
            // What the row says beside its controls, and which column says it.
            let mut said: Vec<(usize, Vec<Block>)> = Vec::new();
            for (column, cell) in cells(row).enumerate() {
                if cell.all(&is_answerable).is_empty() {
                    let blocks = self.blocks(cell);
                    if !blocks.is_empty() {
                        said.push((column, blocks));
                    }
                }
            }
            let is_choices = controls.iter().all(|control| runs_down(control));
            let has_choices = controls.iter().any(|control| is_choice(control));
            let row_text = super::content::text(
                &said
                    .iter()
                    .flat_map(|(_, blocks)| blocks.clone())
                    .collect::<Vec<_>>(),
            )
            .replace('\n', " · ");
            if !is_choices && has_choices {
                let blocks = said.iter().flat_map(|(_, blocks)| blocks.clone());
                self.items.extend(blocks.map(Item::Block));
            }
            for (column, cell) in cells(row).enumerate() {
                for control in cell.all(&is_answerable) {
                    let wrapped = cell
                        .all(&|element| element.name == "label")
                        .into_iter()
                        .find(|label| {
                            label
                                .all(&is_control)
                                .iter()
                                .any(|inner| std::ptr::eq(*inner, control))
                        });
                    let mut own = match wrapped {
                        Some(label) => self.label_of(label),
                        None => self.own_label(control),
                    };
                    if own.is_empty() {
                        own = self.label_of(cell);
                    }
                    let label = if is_choices {
                        if opened.insert(key(control)) && controls.len() > 1 {
                            self.say(Label::of(&head(column)));
                        }
                        choice_of_row(own, &said, &head)
                    } else if has_choices {
                        if own.is_empty() {
                            Label::of(&head(column))
                        } else {
                            own
                        }
                    } else {
                        let name = if own.is_empty() {
                            head(column)
                        } else {
                            own.text()
                        };
                        let parts: Vec<&str> = [row_text.as_str(), name.as_str()]
                            .into_iter()
                            .filter(|part| !part.is_empty())
                            .collect();
                        Label {
                            spans: words(&parts.join(" · ")),
                            blocks: own.blocks,
                        }
                    };
                    self.control(control, Some(label));
                }
            }
        }
        self.unsaid(heads);
    }

    /// The headings that no question or choice of the table took for its words
    /// (the one over the names of the rows) stand over the table.
    fn unsaid(&mut self, heads: Heads) {
        let said = heads.said.into_inner();
        let left = heads.columns.into_iter().enumerate();
        let blocks: Vec<Item> = left
            .filter(|(column, _)| !said.contains(column))
            .flat_map(|(_, blocks)| blocks.into_iter().map(Item::Block))
            .collect();
        self.items.splice(heads.at..heads.at, blocks);
    }

    fn control(&mut self, element: &'a Element, label: Option<Label>) {
        self.flush(false);
        let name = element.attr("name").unwrap_or("").to_owned();
        if !self.words_only && element.name == "input" && input_type(element) == "hidden" {
            if !name.is_empty() {
                let value = element.attr("value").unwrap_or("").to_owned();
                self.hidden.push((name, value));
            }
            return;
        }
        if self.words_only || !is_answerable(element) {
            return;
        }
        let label = match label {
            Some(label) if !label.is_empty() => label,
            _ => self.own_label(element),
        };
        if name.is_empty() {
            // The form submits nothing for it, so there is nothing to answer.
            if self.fallback.is_none() {
                self.fallback = self.items.iter().rev().find_map(|item| match item {
                    Item::Block(block) => block.spans().map(plain),
                    _ => None,
                });
            }
            return self.say(label);
        }
        if is_choice(element) {
            return self.choice(element, name, label);
        }
        let mut control = Control::default();
        let mut question = FormQuestion::default();
        if element.name == "select" {
            question.multi = element.has("multiple");
            self.options(element, &name, &mut question, &mut control);
        } else {
            control.text = Some(text_field(element, &name));
        }
        self.add_field(Field {
            label,
            name: one_line(&name.replace(['_', '-'], " ")),
            question,
            control,
        });
    }

    fn add_field(&mut self, field: Field) {
        self.items.push(Item::Field(self.fields.len()));
        self.fields.push(field);
    }

    fn options(
        &mut self,
        select: &'a Element,
        name: &str,
        question: &mut FormQuestion,
        control: &mut Control,
    ) {
        let group = self.groups.len();
        let mut listed: Vec<(&'a Element, Option<String>, bool)> = Vec::new();
        for child in select.elements() {
            if child.name == "optgroup" {
                let title = one_line(child.attr("label").unwrap_or(""));
                let off = child.has("disabled");
                let title = Some(title).filter(|title| !title.is_empty());
                listed.extend(child.elements().map(|option| (option, title.clone(), off)));
            } else {
                listed.push((child, None, false));
            }
        }
        listed.retain(|(option, ..)| option.name == "option");
        let marked = listed.iter().any(|(option, ..)| option.has("selected"));
        for (option, title, off) in &listed {
            let text = one_line(&option.raw_text());
            let value = option
                .attr("value")
                .map_or_else(|| text.clone(), str::to_owned);
            let label = if text.is_empty() {
                one_line(&value)
            } else {
                text
            };
            let disabled = *off || option.has("disabled");
            let choice = Choice {
                group: title.clone(),
                ..Choice::default()
            };
            let picked = option.has("selected")
                || (!marked && !question.multi && !disabled && control.initial_options.is_empty());
            add_choice(
                question,
                control,
                label,
                choice,
                (group, value),
                disabled,
                picked,
            );
        }
        control.select = true;
        self.groups.push(Group {
            checkbox: question.multi,
            select: true,
            name: name.to_owned(),
            total: listed.len(),
            required: select.has("required"),
            ..Group::default()
        });
    }

    fn choice(&mut self, element: &'a Element, name: String, label: Label) {
        let checkbox = input_type(element) == "checkbox";
        let value = element.attr("value");
        let known = self
            .groups
            .iter()
            .position(|group| !group.select && group.checkbox == checkbox && group.name == name);
        let index = known.unwrap_or_else(|| {
            self.groups.push(Group {
                checkbox,
                name: name.clone(),
                ..Group::default()
            });
            self.groups.len() - 1
        });
        let field = match self.groups[index].question {
            Some(field) => field,
            None => {
                let field = self.fields.len();
                self.groups[index].question = Some(field);
                self.add_field(Field {
                    label: Label::default(),
                    name: one_line(&name.replace(['_', '-'], " ")),
                    question: FormQuestion {
                        multi: checkbox,
                        ..FormQuestion::default()
                    },
                    control: Control::default(),
                });
                field
            }
        };
        // What stands between two choices stays between them.
        let tail = self
            .items
            .iter()
            .rposition(|item| !matches!(item, Item::Block(_)));
        let before = match tail {
            Some(at) if matches!(self.items[at], Item::Field(last) if last == field) => self
                .items
                .drain(at + 1..)
                .filter_map(|item| match item {
                    Item::Block(block) => Some(block),
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        };
        let text = [label.text(), one_line(value.unwrap_or("")), name.clone()]
            .into_iter()
            .find(|text| !text.is_empty())
            .unwrap_or_default();
        let group = &mut self.groups[index];
        group.total += 1;
        group.required |= element.has("required");
        group.offers_other |= OTHER.is_match(&text);
        let submit = value.unwrap_or("on").to_owned();
        let disabled = element.has("disabled");
        if disabled {
            group.disabled_values.push(submit.clone());
        }
        let styled = label
            .spans
            .iter()
            .any(|span| span.style != Style::default());
        let choice = Choice {
            spans: if styled { label.spans } else { Vec::new() },
            blocks: label.blocks,
            before,
            ..Choice::default()
        };
        let Field {
            question, control, ..
        } = &mut self.fields[field];
        let checked =
            element.has("checked") && !disabled && (checkbox || control.initial_options.is_empty());
        if checked && !checkbox {
            question.recommended = Some(question.options.len());
        }
        add_choice(
            question,
            control,
            text,
            choice,
            (index, submit),
            disabled,
            checked,
        );
    }

    fn finish(self) -> Form {
        let Self {
            items,
            fields,
            groups,
            hidden,
            cards,
            fallback,
            ..
        } = self;
        let mut placed: Vec<Option<Content>> = fields.iter().map(|_| None).collect();
        let mut dealt: Vec<Option<Content>> = cards.iter().map(|_| None).collect();
        // Blocks waiting for the question they lead up to: from before the
        // fieldset being read, and from inside it.
        let (mut carried, mut own): (Vec<Block>, Vec<Block>) = Default::default();
        let mut legend: Vec<Span> = Vec::new();
        let mut last: Option<Item> = None;
        let mut open_count = 0;
        for (at, item) in items.iter().enumerate() {
            match item {
                Item::Block(block) => own.push(block.clone()),
                Item::Open(title) => {
                    carried.append(&mut own);
                    legend.clone_from(title);
                    last = None;
                    open_count = items[at + 1..]
                        .iter()
                        .take_while(|item| !matches!(item, Item::Close))
                        .filter(|item| matches!(item, Item::Field(_) | Item::Card(_)))
                        .count();
                }
                Item::Close => {
                    let title = std::mem::take(&mut legend);
                    if !title.is_empty() {
                        carried.push(Block::heading(title));
                    }
                    // What closes a fieldset is about the question in it.
                    let after = match &last {
                        Some(Item::Field(field)) => placed[*field].as_mut(),
                        Some(Item::Card(card)) => dealt[*card].as_mut(),
                        _ => None,
                    };
                    match after {
                        Some(content) => content.after.append(&mut own),
                        None => carried.append(&mut own),
                    }
                    open_count = 0;
                }
                Item::Field(index) => {
                    let place = Place {
                        carried: std::mem::take(&mut carried),
                        own: std::mem::take(&mut own),
                        legend: std::mem::take(&mut legend),
                        is_only: open_count == 1,
                    };
                    placed[*index] = Some(title_field(&fields[*index], &groups, place));
                    last = Some(Item::Field(*index));
                }
                Item::Card(index) => {
                    let mut lead = std::mem::take(&mut carried);
                    if !legend.is_empty() {
                        lead.push(Block::heading(std::mem::take(&mut legend)));
                    }
                    lead.append(&mut own);
                    dealt[*index] = Some(title_card(&cards[*index], lead));
                    last = Some(Item::Card(*index));
                }
            }
        }
        carried.append(&mut own);
        let mut form = Form {
            groups,
            hidden,
            after: carried,
            ..Form::default()
        };
        for (mut field, content) in fields.into_iter().zip(placed) {
            let content = content.unwrap_or_default();
            field.question.question = plain(&content.title);
            field.control.content = content;
            form.questions.push(field.question);
            form.controls.push(field.control);
        }
        for (card, content) in cards.into_iter().zip(dealt) {
            let content = content.unwrap_or_default();
            form.cards.push(Card {
                name: card.name,
                question: FormQuestion {
                    question: plain(&content.title),
                    options: card.options,
                    ..FormQuestion::default()
                },
                content,
            });
        }
        form.fallback_question = form
            .cards
            .first()
            .map(|card| card.question.question.clone())
            .or(fallback)
            .or_else(|| {
                let texts: Vec<String> = form
                    .after
                    .iter()
                    .filter_map(|block| block.spans().map(plain))
                    .collect();
                texts
                    .iter()
                    .rev()
                    .find(|text| text.trim_end().ends_with('?'))
                    .or_else(|| texts.first())
                    .cloned()
            });
        form
    }
}

/// The rows of `table`, not of a table inside it, each with whether it is in the head.
fn rows_of<'a>(table: &'a Element, rows: &mut Vec<(&'a Element, bool)>) {
    for child in table.elements() {
        match child.name.as_str() {
            "tr" => rows.push((child, table.name == "thead")),
            "thead" | "tbody" | "tfoot" => rows_of(child, rows),
            _ => {}
        }
    }
}

fn cells(row: &Element) -> impl Iterator<Item = &Element> {
    row.elements()
        .filter(|cell| matches!(cell.name.as_str(), "td" | "th"))
}

fn span_of(cell: &Element, name: &str) -> u32 {
    cell.attr(name)
        .and_then(|span| span.trim().parse().ok())
        .unwrap_or(1)
        .clamp(1, 100)
}

/// The headings of a table with controls in it, and which were said beside a
/// control already.
#[derive(Default)]
struct Heads {
    /// Where the table starts among the items.
    at: usize,
    columns: Vec<Vec<Block>>,
    said: RefCell<HashSet<usize>>,
}

impl Heads {
    fn say(&self, column: usize) -> String {
        let blocks = self.columns.get(column).map_or(&[][..], Vec::as_slice);
        self.said.borrow_mut().insert(column);
        super::content::text(blocks)
    }
}

/// A row as one choice: its first words name it, the other columns say more.
fn choice_of_row(
    own: Label,
    said: &[(usize, Vec<Block>)],
    head: &dyn Fn(usize) -> String,
) -> Label {
    let mut label = own;
    let repeats = said
        .iter()
        .any(|(_, blocks)| super::content::text(blocks) == plain(&label.spans));
    if repeats {
        label.spans.clear();
    }
    let mut rest = said.iter();
    if label.spans.is_empty()
        && let Some((_, blocks)) = rest.next()
    {
        let mut blocks = blocks.clone();
        if let Some(at) = blocks.iter().position(|block| block.spans().is_some())
            && let Block::Text { spans, .. } = blocks.remove(at)
        {
            label.spans = spans;
        }
        label.blocks.extend(blocks);
    }
    for (column, blocks) in rest {
        let mut blocks = blocks.clone();
        if let Some(Block::Text { spans, .. }) = blocks.first_mut()
            && let name = head(*column)
            && !name.is_empty()
        {
            spans.insert(
                0,
                Span {
                    text: format!("{name}: "),
                    style: Style::default(),
                },
            );
        }
        label.blocks.extend(blocks);
    }
    label
}

fn text_field(element: &Element, name: &str) -> TextField {
    let kind = if element.name == "textarea" {
        "textarea".to_owned()
    } else {
        input_type(element)
    };
    let number = |key: &str| {
        element
            .attr(key)
            .and_then(|value| value.trim().parse().ok())
    };
    let length = |key: &str| {
        element
            .attr(key)
            .and_then(|value| value.trim().parse().ok())
    };
    let initial = if element.name == "textarea" {
        let raw = element.raw_text();
        raw.strip_prefix("\r\n")
            .or_else(|| raw.strip_prefix('\n'))
            .unwrap_or(&raw)
            .to_owned()
    } else if kind == "password" {
        String::new()
    } else {
        element.attr("value").unwrap_or("").to_owned()
    };
    TextField {
        name: name.to_owned(),
        required: element.has("required"),
        min: number("min"),
        max: number("max"),
        min_length: length("minlength"),
        max_length: length("maxlength"),
        placeholder: element
            .attr("placeholder")
            .or_else(|| element.attr("title"))
            .unwrap_or("")
            .to_owned(),
        // A date's limits are dates.
        range: ["min", "max"].map(|key| element.attr(key).unwrap_or("").trim().to_owned()),
        initial,
        kind,
    }
}

/// Add one choice. Its label is how the phone names it in an answer, so two
/// choices of one question never share one.
fn add_choice(
    question: &mut FormQuestion,
    control: &mut Control,
    label: String,
    mut choice: Choice,
    submits: (usize, String),
    disabled: bool,
    picked: bool,
) {
    let taken =
        |label: &str, control: &Control| control.choices.iter().any(|choice| choice.label == label);
    choice.label = label;
    if taken(&choice.label, control) {
        let plain = std::mem::take(&mut choice.label);
        choice.label = format!("{plain} ({})", submits.1);
        let mut number = 2;
        while taken(&choice.label, control) {
            choice.label = format!("{plain} ({number})");
            number += 1;
        }
        choice.spans.clear();
    }
    choice.disabled = disabled;
    if !disabled {
        if picked {
            control.initial_options.push(question.options.len());
        }
        question.options.push(choice.label.clone());
        control.options.push(submits);
    }
    control.choices.push(choice);
}

/// What leads up to a control.
struct Place {
    /// From before its fieldset.
    carried: Vec<Block>,
    own: Vec<Block>,
    /// Its fieldset's legend, if no earlier control took it.
    legend: Vec<Span>,
    /// The only control of its fieldset.
    is_only: bool,
}

/// Name a question and put what stands around it before or after its name.
fn title_field(field: &Field, groups: &[Group], place: Place) -> Content {
    let Place {
        carried: mut before,
        mut own,
        legend,
        is_only,
    } = place;
    let has_text = |blocks: &[Block]| blocks.iter().any(|block| block.spans().is_some());
    let lone = !field.control.select
        && matches!(field.control.options.as_slice(), [(group, _)]
            if groups[*group].checkbox && groups[*group].total == 1);
    // One checkbox asks with its own words, unless a question introduces it.
    let introduced = (is_only && !legend.is_empty())
        || own.iter().rev().find_map(Block::spans).is_some_and(asks);
    let label = if lone && !introduced {
        let choice = &field.control.choices[0];
        Label {
            spans: if choice.spans.is_empty() {
                words(&choice.label)
            } else {
                choice.spans.clone()
            },
            blocks: Vec::new(),
        }
    } else {
        field.label.clone()
    };
    if !label.spans.is_empty() {
        if !legend.is_empty() {
            before.push(Block::heading(legend));
        }
        before.append(&mut own);
        return Content {
            before,
            title: label.spans,
            blocks: label.blocks,
            after: Vec::new(),
        };
    }
    let is_text = field.control.text.is_some();
    if !legend.is_empty() {
        // "Retry" over "Which failures?": the one that asks is the question.
        let outdone = !asks(&legend) && own.iter().filter_map(Block::spans).any(asks);
        if !outdone && (is_only || (!is_text && !has_text(&own))) {
            let mut blocks = label.blocks;
            blocks.append(&mut own);
            return Content {
                before,
                title: legend,
                blocks,
                after: Vec::new(),
            };
        }
        before.push(Block::heading(legend));
    } else if !has_text(&own) {
        // A fieldset without a legend: the words are in front of it.
        before.append(&mut own);
        own = std::mem::take(&mut before);
    }
    let Some(at) = asking(&own) else {
        before.append(&mut own);
        return Content {
            before,
            title: words(&field.name),
            blocks: label.blocks,
            after: Vec::new(),
        };
    };
    let mut content = title_from(own, at);
    before.append(&mut content.before);
    content.before = before;
    content.blocks.extend(label.blocks);
    content
}

fn title_card(card: &CardText, mut lead: Vec<Block>) -> Content {
    let Some(at) = card.blocks.iter().position(|block| block.spans().is_some()) else {
        let title = Label {
            spans: Vec::new(),
            blocks: card.blocks.clone(),
        }
        .text();
        return Content {
            before: lead,
            title: words(if title.is_empty() { &card.name } else { &title }),
            blocks: card.blocks.clone(),
            after: Vec::new(),
        };
    };
    let mut content = title_from(card.blocks.clone(), at);
    lead.append(&mut content.before);
    content.before = lead;
    content
}

/// Which of the texts leading up to a control asks for it: the last one that
/// is a question, else the last heading, else the last text.
fn asking(blocks: &[Block]) -> Option<usize> {
    let last = |wanted: &dyn Fn(&Block) -> bool| blocks.iter().rposition(wanted);
    last(&|block| block.spans().is_some_and(asks))
        .or_else(|| last(&|block| matches!(block, Block::Text { heading: true, .. })))
        .or_else(|| last(&|block| block.spans().is_some()))
}

/// Take the title out of the text at `at`. A long paragraph is titled by the
/// words it leads with in bold, or by its closing question.
fn title_from(mut blocks: Vec<Block>, at: usize) -> Content {
    let mut after = blocks.split_off(at + 1);
    let title = match blocks.pop() {
        Some(Block::Text { spans, .. }) => spans,
        _ => Vec::new(),
    };
    let text = plain(&title);
    let paragraph = |spans| Block::Text {
        spans,
        heading: false,
        quote: false,
    };
    if text.chars().count() > LONG_TITLE {
        let lead: usize = title
            .iter()
            .take_while(|span| span.style.bold)
            .map(|span| span.text.len())
            .sum();
        if lead >= 8 && lead < text.len() && text[..lead].chars().count() <= LONG_TITLE {
            let (title, rest) = split_at(&title, lead);
            after.insert(0, paragraph(rest));
            return Content {
                before: blocks,
                title,
                blocks: after,
                after: Vec::new(),
            };
        }
        if asks(&title)
            && let Some(cut) = text
                .trim_end()
                .trim_end_matches('?')
                .rfind(['.', '!', '?', ':', '\n'])
            && text[cut + 1..].starts_with(char::is_whitespace)
        {
            let (rest, title) = split_at(&title, cut + 1);
            blocks.push(paragraph(rest));
            return Content {
                before: blocks,
                title,
                blocks: after,
                after: Vec::new(),
            };
        }
    }
    Content {
        before: blocks,
        title,
        blocks: after,
        after: Vec::new(),
    }
}
