//! Questions out of an `ask` call's `html` form, and the form data an answer
//! to them submits.
//!
//! omp 18.18 sends `ask` as `{html: "<form>…</form>"}` and renders it with its
//! form dialog; older builds sent a `questions` array. The session file records
//! the call and nothing else until every question is answered, so the pending-ask
//! fallback and the history rows have only this form to read. Desktop-linked
//! omp and 19.1+ RPC children also send the form's HTML, which is read here
//! and answered with [`Form::data`]. This is not an HTML parser: it
//! understands the controls the phone can project: named choices, text boxes,
//! hidden values, boolean deck cards, and the SVG pictures drawn beside them
//! (see [`svg`]).

use regex::Regex;
use serde_json::{Map, Value, json};
use std::sync::LazyLock;
use std::{borrow::Cow, collections::HashMap};

mod svg;
pub(crate) use svg::SvgBlock;
use svg::append_images;

/// One question the form asks. `recommended` is the pre-checked radio.
#[derive(Debug, Clone, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct FormQuestion {
    pub question: String,
    pub options: Vec<String>,
    pub recommended: Option<usize>,
    pub multi: bool,
}

/// A form as the questions it asks, with what answering each one submits.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct Form {
    pub questions: Vec<FormQuestion>,
    /// Title for metadata when there are no ordinary questions.
    pub(super) fallback_question: Option<String>,
    /// What each question submits, parallel to `questions`.
    controls: Vec<Control>,
    /// Radio and checkbox groups and selects, in document order.
    groups: Vec<Group>,
    /// Hidden inputs, submitted as written.
    hidden: Vec<(String, String)>,
    cards: Vec<Card>,
}

/// Phone presentation for a form question. Control names and submitted values
/// stay on the daemon.
pub(crate) struct LiveQuestion<'a> {
    pub question: &'a FormQuestion,
    pub required: bool,
    pub allow_custom: bool,
    pub initial_options: &'a [usize],
    pub initial_text: Option<&'a str>,
    pub secret: bool,
    pub multiline: bool,
    /// Pictures drawn for this question, bounded; shown as images only.
    pub images: &'a [SvgBlock],
}

/// An answer to one question: the option labels picked and any typed text.
pub(crate) struct FormAnswer<'a> {
    pub selected: Vec<&'a str>,
    pub custom: Option<&'a str>,
}

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
struct Control {
    /// The group and value each option submits, parallel to the question's
    /// options. Empty for a text control.
    options: Vec<(usize, String)>,
    text: Option<TextField>,
    initial_options: Vec<usize>,
    images: Vec<SvgBlock>,
}

impl Control {
    /// The group offers "Other" only when omp's native dialog does.
    fn other_group(&self, groups: &[Group]) -> Option<usize> {
        let (group, _) = self.options.first()?;
        groups[*group].takes_other().then_some(*group)
    }
}

/// One submitted field of choices. omp keys a group by control type and name
/// wherever its options sit in the form.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
struct Group {
    /// Checkboxes, or a `<select multiple>`.
    checkbox: bool,
    select: bool,
    name: String,
    /// Every option, disabled ones included: omp decides the shape from it.
    total: usize,
    required: bool,
    /// An option already labelled "Other…": omp then adds no free-text one.
    offers_other: bool,
    disabled_values: Vec<String>,
    /// The question that shows this group, assigned by the builder.
    question: Option<usize>,
}

impl Group {
    /// Submitted as a list, even an empty one, rather than one value.
    fn array(&self) -> bool {
        self.checkbox && self.total > 1
    }

    fn takes_other(&self) -> bool {
        !self.select && self.total >= 2 && !self.offers_other
    }
}

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
struct TextField {
    name: String,
    /// The input `type`, or `textarea`.
    kind: String,
    required: bool,
    min: Option<f64>,
    max: Option<f64>,
    min_length: Option<usize>,
    max_length: Option<usize>,
    initial: String,
}

impl TextField {
    /// The value omp's dialog would submit for `text`, or why it would not
    /// accept it. `pattern` and URL shape are left to the terminal's dialog:
    /// their rules are JavaScript's, and a wrong guess here would refuse an
    /// answer the terminal accepts.
    fn value(&self, text: &str, question: &str) -> Result<Value, String> {
        let refuse = |why: String| Err(format!("{question}: {why}"));
        if text.trim().is_empty() {
            return if self.required {
                refuse("an answer is required".into())
            } else {
                Ok(json!(text))
            };
        }
        let length = text.encode_utf16().count();
        if let Some(min) = self.min_length
            && length < min
        {
            return refuse(format!("needs at least {min} characters"));
        }
        if let Some(max) = self.max_length
            && length > max
        {
            return refuse(format!("at most {max} characters"));
        }
        match self.kind.as_str() {
            "number" | "range" => {
                let Some(number) = text.trim().parse::<f64>().ok().filter(|n| n.is_finite()) else {
                    return refuse("enter a number".into());
                };
                if let Some(min) = self.min
                    && number < min
                {
                    return refuse(format!("must be at least {min}"));
                }
                if let Some(max) = self.max
                    && number > max
                {
                    return refuse(format!("must be at most {max}"));
                }
                Ok(json!(number))
            }
            "email" if !EMAIL.is_match(text) => refuse("enter an email address".into()),
            _ => Ok(json!(text)),
        }
    }
}

impl Form {
    /// Ordinary controls first, then named deck cards, in their form order.
    pub(crate) fn live_questions(&self) -> impl Iterator<Item = LiveQuestion<'_>> {
        self.questions
            .iter()
            .zip(&self.controls)
            .map(|(question, control)| {
                let text = control.text.as_ref();
                let group = control
                    .options
                    .first()
                    .map(|(index, _)| &self.groups[*index]);
                LiveQuestion {
                    question,
                    required: text.is_some_and(|field| field.required)
                        || group.is_some_and(|group| group.required),
                    allow_custom: text.is_some() || control.other_group(&self.groups).is_some(),
                    initial_options: &control.initial_options,
                    initial_text: text
                        .filter(|field| !field.initial.is_empty())
                        .map(|field| field.initial.as_str()),
                    secret: text.is_some_and(|field| field.kind == "password"),
                    multiline: text.is_some_and(|field| field.kind == "textarea"),
                    images: &control.images,
                }
            })
            .chain(self.cards.iter().map(|card| LiveQuestion {
                question: &card.question,
                required: false,
                allow_custom: false,
                initial_options: &[],
                initial_text: None,
                secret: false,
                multiline: false,
                images: &card.images,
            }))
    }

    /// The form data omp's own dialog would submit for `answers`, one per
    /// question in order, following its rules: a hidden input submits its
    /// value; one radio or a lone checkbox submits a value or nothing; a
    /// checkbox group submits a list; typed "Other" text replaces a radio's
    /// value and joins a list; a deck verdict submits a boolean if picked.
    pub(crate) fn data(&self, answers: &[FormAnswer<'_>]) -> Result<Map<String, Value>, String> {
        if answers.len() != self.questions.len() + self.cards.len() {
            return Err("every question needs an answer".into());
        }
        let mut data = Map::new();
        for (name, value) in &self.hidden {
            data.insert(name.clone(), json!(value));
        }
        let mut picked: Vec<Vec<&str>> = vec![Vec::new(); self.groups.len()];
        let mut answers = answers.iter();
        for ((question, control), answer) in
            self.questions.iter().zip(&self.controls).zip(&mut answers)
        {
            if let Some(field) = &control.text {
                let value = field.value(answer.custom.unwrap_or(""), &question.question)?;
                if !field.name.is_empty() {
                    data.insert(field.name.clone(), value);
                }
                continue;
            }
            let mut indices = answer
                .selected
                .iter()
                .map(|label| {
                    question
                        .options
                        .iter()
                        .position(|option| option == label)
                        .ok_or_else(|| format!("\"{label}\" is not one of the options"))
                })
                .collect::<Result<Vec<_>, _>>()?;
            // omp submits picks in the form's order, not the order they were made.
            indices.sort_unstable();
            indices.dedup();
            for index in indices {
                let (group, value) = &control.options[index];
                if !picked[*group].contains(&value.as_str()) {
                    picked[*group].push(value);
                }
            }
            let typed = answer.custom.map(str::trim).filter(|text| !text.is_empty());
            if let Some(typed) = typed {
                let group = control
                    .other_group(&self.groups)
                    .ok_or_else(|| format!("{}: pick one of the options", question.question))?;
                if self.groups[group]
                    .disabled_values
                    .iter()
                    .any(|value| value == typed)
                    && !control.options.iter().any(|(_, value)| value == typed)
                {
                    continue;
                }
                if !self.groups[group].array() {
                    picked[group].clear();
                }
                if !picked[group].contains(&typed) {
                    picked[group].push(typed);
                }
            }
        }
        for (group, values) in self.groups.iter().zip(picked) {
            if group.required && values.is_empty() {
                return Err("a required question has no answer".into());
            }
            if group.name.is_empty() {
                continue;
            }
            if group.array() {
                data.insert(group.name.clone(), json!(values));
            } else if let Some(first) = values.first() {
                data.insert(group.name.clone(), json!(first));
            }
        }
        for (card, answer) in self.cards.iter().zip(answers) {
            match answer.selected.as_slice() {
                [] => {}
                [label] => {
                    let verdict = card
                        .question
                        .options
                        .iter()
                        .position(|option| option == label)
                        .ok_or_else(|| format!("\"{label}\" is not one of the options"))?;
                    data.insert(card.name.clone(), Value::Bool(verdict == 0));
                }
                _ => return Err("a deck card takes one verdict".into()),
            }
        }
        Ok(data)
    }
}

/// Comment | open/close tag (quoted attribute values may contain `>`) | text.
static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?s)<!--.*?-->|<(/?)([A-Za-z][A-Za-z0-9]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+|<)"#,
    )
    .expect("static regex")
});
static ATTR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"([A-Za-z_:][-A-Za-z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?"#)
        .expect("static regex")
});
static OTHER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*other\b").expect("static regex"));
static EMAIL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^\s@]+@[^\s@]+$").expect("static regex"));

#[cfg(test)]
fn questions(html: &str) -> Vec<FormQuestion> {
    parse(html).questions
}

pub(crate) fn parse(html: &str) -> Form {
    let mut builder = Builder::default();
    let mut in_form = false;
    let mut skipped: Option<(String, usize)> = None;
    // Where the `<svg>` being skipped began, to capture its source.
    let mut svg_start = 0;
    for token in TOKEN.captures_iter(html) {
        if builder.textarea.is_some()
            && !(token
                .get(2)
                .is_some_and(|name| name.as_str().eq_ignore_ascii_case("textarea"))
                && token.get(1).is_some_and(|slash| slash.as_str() == "/"))
        {
            builder.text(&token[0]);
            continue;
        }
        if let Some(name) = token.get(2) {
            let name = name.as_str().to_ascii_lowercase();
            let closing = token.get(1).is_some_and(|slash| !slash.as_str().is_empty());
            if let Some((tag, depth)) = &mut skipped {
                if *tag == name {
                    if closing {
                        *depth -= 1;
                        if *depth == 0 {
                            skipped = None;
                            if name == "svg"
                                && let Some(end) = token.get(0).map(|whole| whole.end())
                            {
                                builder.svg(&html[svg_start..end]);
                            }
                        }
                    } else {
                        *depth += 1;
                    }
                }
                continue;
            }
            if matches!(
                name.as_str(),
                "head" | "script" | "style" | "template" | "iframe" | "button" | "pre" | "svg"
            ) {
                if !closing {
                    if matches!(name.as_str(), "pre" | "svg") {
                        builder.flush_caption();
                        builder.loose.clear();
                    }
                    // `<svg/>` has no closing tag and nothing in it.
                    if name == "svg"
                        && token
                            .get(3)
                            .is_some_and(|attrs| attrs.as_str().ends_with('/'))
                    {
                        continue;
                    }
                    svg_start = token.get(0).map_or(0, |whole| whole.start());
                    skipped = Some((name, 1));
                }
                continue;
            }
            if name == "form" {
                if closing && in_form {
                    break;
                }
                if !closing && !in_form {
                    builder = Builder::default();
                    in_form = true;
                }
                continue;
            }
            let attrs = if !closing
                && matches!(
                    name.as_str(),
                    "input"
                        | "textarea"
                        | "select"
                        | "option"
                        | "label"
                        | "booldeck"
                        | "card"
                        | "img"
                ) {
                attributes(token.get(3).map_or("", |m| m.as_str()))
            } else {
                Vec::new()
            };
            builder.tag(&name, closing, &attrs);
            if name == "img" && !closing {
                let alt = attrs
                    .iter()
                    .find(|(key, _)| key == "alt")
                    .map_or("", |(_, value)| value.as_str());
                if let Some(block) = svg::from_img(token.get(3).map_or("", |m| m.as_str()), alt) {
                    builder.picture(block);
                }
            }
        } else if skipped.is_none()
            && let Some(text) = token.get(4)
        {
            builder.text(text.as_str());
        }
    }
    builder.finish()
}

fn attributes(source: &str) -> Vec<(String, String)> {
    ATTR.captures_iter(source)
        .filter_map(|attr| {
            let name = attr[1].to_ascii_lowercase();
            // In particular, never copy an inline picture's src or style
            // attribute merely to name the question next to it.
            if !matches!(
                name.as_str(),
                "id" | "name"
                    | "type"
                    | "for"
                    | "aria-label"
                    | "title"
                    | "alt"
                    | "value"
                    | "checked"
                    | "required"
                    | "disabled"
                    | "multiple"
                    | "min"
                    | "max"
                    | "minlength"
                    | "maxlength"
                    | "selected"
                    | "yes"
                    | "no"
            ) {
                return None;
            }
            let value = (2..=4)
                .find_map(|group| attr.get(group))
                .map_or_else(String::new, |value| decode(value.as_str()).into_owned());
            Some((name, value))
        })
        .collect()
}

fn decode(text: &str) -> Cow<'_, str> {
    let Some(first) = text.find('&') else {
        return Cow::Borrowed(text);
    };
    let mut out = String::with_capacity(text.len());
    out.push_str(&text[..first]);
    let mut rest = &text[first..];
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at + 1..];
        if let Some(end) = rest.as_bytes().iter().take(12).position(|&b| b == b';') {
            let entity = &rest[..end];
            let ch = match entity {
                "nbsp" => Some(' '),
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ => entity.strip_prefix('#').and_then(|digits| {
                    digits
                        .strip_prefix(['x', 'X'])
                        .map_or_else(
                            || digits.parse().ok(),
                            |hex| u32::from_str_radix(hex, 16).ok(),
                        )
                        .and_then(char::from_u32)
                }),
            };
            if let Some(ch) = ch {
                out.push(ch);
                rest = &rest[end + 1..];
                continue;
            }
        }
        out.push('&');
    }
    out.push_str(rest);
    Cow::Owned(out)
}

fn clean(text: &str) -> String {
    let decoded = decode(text);
    let mut words = decoded.split_whitespace();
    let Some(first) = words.next() else {
        return String::new();
    };
    let mut out = first.to_owned();
    for word in words {
        out.push(' ');
        out.push_str(word);
    }
    out
}

#[derive(Default)]
struct Choice {
    checkbox: bool,
    checked: bool,
    /// The `value` as a label of last resort.
    value: String,
    /// What picking it submits: the `value`, or `on` as a browser would.
    submit: String,
    name: String,
    id: Option<String>,
    label_hint: String,
    required: bool,
    disabled: bool,
}

#[derive(Default)]
struct Field {
    name: String,
    id: Option<String>,
    label_hint: String,
    options: Vec<String>,
    /// What each select option submits, parallel to `options`.
    values: Vec<String>,
    /// Every `<option>` of a select, disabled ones included.
    total: usize,
    multiple: bool,
    required: bool,
    /// Set for a text control; a select has options instead.
    text: Option<TextField>,
    initial_options: Vec<usize>,
}

#[derive(Default)]
struct Label {
    target: Option<String>,
    text: String,
    choice: Option<Choice>,
    fields: Vec<Field>,
}

struct Select {
    field: Field,
    option: Option<SelectOption>,
    marked: bool,
}

struct SelectOption {
    text: String,
    value: Option<String>,
    disabled: bool,
    selected: bool,
}

struct Textarea {
    field: Field,
    text: String,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct Card {
    name: String,
    question: FormQuestion,
    images: Vec<SvgBlock>,
}

struct DeckLabels {
    yes: String,
    no: String,
}

impl DeckLabels {
    fn read(attrs: &[(String, String)], parent: Option<&Self>) -> Self {
        let label = |key: &str| {
            attrs
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| clean(value))
                .filter(|value| !value.is_empty())
        };
        Self {
            yes: label("yes")
                .unwrap_or_else(|| parent.map_or_else(|| "Yes".into(), |p| p.yes.clone())),
            no: label("no").unwrap_or_else(|| parent.map_or_else(|| "No".into(), |p| p.no.clone())),
        }
    }

    fn options(self) -> Vec<String> {
        if self.yes == self.no {
            vec!["Yes".into(), "No".into()]
        } else {
            vec![self.yes, self.no]
        }
    }
}

struct CardHeading {
    name: String,
    labels: DeckLabels,
    text: String,
    first_text: Option<String>,
    alt: Option<String>,
    images: Vec<SvgBlock>,
}

impl CardHeading {
    fn finish_block(&mut self) {
        if self.first_text.is_none() {
            let text = clean(&self.text);
            if !text.is_empty() {
                self.first_text = Some(text);
            }
        }
        self.text.clear();
    }
}

fn caption_boundary(tag: &str) -> bool {
    matches!(
        tag,
        "address"
            | "article"
            | "aside"
            | "blockquote"
            | "dd"
            | "details"
            | "div"
            | "dl"
            | "dt"
            | "figure"
            | "figcaption"
            | "footer"
            | "header"
            | "li"
            | "main"
            | "nav"
            | "p"
            | "section"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "summary"
            | "hr"
    )
}

#[derive(Default)]
struct Fieldset {
    legend: String,
    choice_questions: Vec<usize>,
}

#[derive(Default)]
struct Fallback {
    legend: Option<String>,
    label: Option<String>,
    paragraph: Option<String>,
    in_paragraph: bool,
    saw_control: bool,
}

impl Fallback {
    fn question(self) -> Option<String> {
        self.legend.or(self.paragraph).or(self.label)
    }
}

#[derive(Default)]
struct Builder {
    out: Vec<FormQuestion>,
    /// What each question in `out` submits, parallel to it.
    controls: Vec<Control>,
    groups: Vec<Group>,
    hidden: Vec<(String, String)>,
    fieldsets: Vec<Fieldset>,
    fallback: Fallback,
    detached_labels: HashMap<String, String>,
    label_targets: Vec<(String, usize, Option<usize>)>,
    legend: Option<String>,
    label: Option<Label>,
    select: Option<Select>,
    /// A radio or checkbox outside a `<label>`: its text is the next text node.
    pending: Option<Choice>,
    textarea: Option<Textarea>,
    /// The most recent text outside any control: the prompt of what follows.
    loose: String,
    inline: String,
    deck: Option<DeckLabels>,
    card: Option<CardHeading>,
    cards: Vec<Card>,
    /// Pictures seen since the last question opened: they belong to the next.
    pending_images: Vec<SvgBlock>,
    svg_count: usize,
    svg_bytes: usize,
}

impl Builder {
    fn tag(&mut self, name: &str, closing: bool, attrs: &[(String, String)]) {
        let attr = |key: &str| {
            attrs
                .iter()
                .find(|(n, _)| n == key)
                .map(|(_, v)| v.as_str())
        };
        let has = |key: &str| attrs.iter().any(|(n, _)| n == key);
        if name == "booldeck" {
            self.flush_pending();
            self.flush_caption();
            self.loose.clear();
            self.finish_card();
            self.deck = (!closing).then(|| DeckLabels::read(attrs, None));
            return;
        }
        if let Some(deck) = &self.deck {
            match (name, closing) {
                ("card", false) => {
                    let labels = DeckLabels::read(attrs, Some(deck));
                    self.finish_card();
                    if let Some(name) = attr("name").filter(|name| !name.is_empty()) {
                        self.card = Some(CardHeading {
                            name: name.to_owned(),
                            labels,
                            text: String::new(),
                            first_text: None,
                            alt: None,
                            images: Vec::new(),
                        });
                    }
                }
                ("card", true) => self.finish_card(),
                ("img", false) => {
                    if let Some(card) = &mut self.card
                        && card.alt.is_none()
                    {
                        card.alt = attr("alt").map(clean).filter(|alt| !alt.is_empty());
                    }
                }
                _ if caption_boundary(name) => {
                    if let Some(card) = &mut self.card {
                        card.finish_block();
                    }
                }
                _ => {}
            }
            return;
        }
        match (name, closing) {
            ("fieldset", false) => {
                self.flush_pending();
                self.inline.clear();
                self.loose.clear();
                self.fieldsets.push(Fieldset::default());
            }
            ("fieldset", true) => {
                self.flush_pending();
                self.fieldsets.pop();
                self.inline.clear();
                self.loose.clear();
            }
            ("legend", false) => self.legend = Some(String::new()),
            ("legend", true) => {
                if let Some(text) = self.legend.take() {
                    let text = clean(&text);
                    if self.fallback.legend.is_none() && !text.is_empty() {
                        self.fallback.legend = Some(text.clone());
                    }
                    if let Some(fieldset) = self.fieldsets.last_mut() {
                        fieldset.legend = text;
                        for &index in &fieldset.choice_questions {
                            if self.out[index].question.is_empty() {
                                self.out[index].question.clone_from(&fieldset.legend);
                            }
                        }
                    }
                }
            }
            ("label", false) => {
                self.flush_pending();
                self.flush_caption();
                self.label = Some(Label {
                    target: attr("for").map(str::to_owned),
                    ..Label::default()
                });
            }
            ("label", true) => self.end_label(),
            ("input", false) => {
                self.flush_pending();
                self.flush_caption();
                self.fallback.saw_control = true;
                let kind = attr("type").unwrap_or("text").to_ascii_lowercase();
                match kind.as_str() {
                    "radio" | "checkbox" => {
                        let choice = Choice {
                            checkbox: kind == "checkbox",
                            checked: has("checked"),
                            value: clean(attr("value").unwrap_or("")),
                            submit: attr("value").unwrap_or("on").to_string(),
                            name: attr("name").unwrap_or("").to_string(),
                            id: attr("id").map(str::to_owned),
                            label_hint: clean(
                                attr("aria-label").or_else(|| attr("title")).unwrap_or(""),
                            ),
                            required: has("required"),
                            disabled: has("disabled"),
                        };
                        match &mut self.label {
                            Some(label) => label.choice = Some(choice),
                            None => self.pending = Some(choice),
                        }
                    }
                    "hidden" => {
                        if let Some(name) = attr("name").filter(|name| !name.is_empty()) {
                            self.hidden
                                .push((name.to_string(), attr("value").unwrap_or("").to_string()));
                        }
                    }
                    "button" | "file" | "image" | "reset" | "submit" => {}
                    // Every other type is a text box in omp's dialog.
                    _ => self.place_field(Self::field(attrs, &kind)),
                }
            }
            ("textarea", false) => {
                self.flush_pending();
                self.flush_caption();
                self.fallback.saw_control = true;
                self.textarea = Some(Textarea {
                    field: Self::field(attrs, "textarea"),
                    text: String::new(),
                });
            }
            ("textarea", true) => self.end_textarea(),
            ("select", false) => {
                self.flush_pending();
                self.flush_caption();
                self.fallback.saw_control = true;
                self.select = Some(Select {
                    field: Field {
                        name: attr("name").unwrap_or("").to_string(),
                        id: attr("id").map(str::to_owned),
                        label_hint: clean(
                            attr("aria-label").or_else(|| attr("title")).unwrap_or(""),
                        ),
                        multiple: has("multiple"),
                        required: has("required"),
                        ..Field::default()
                    },
                    option: None,
                    marked: false,
                });
            }
            ("option", false) => {
                self.end_option();
                if let Some(select) = &mut self.select {
                    select.option = Some(SelectOption {
                        text: String::new(),
                        value: attr("value").map(str::to_string),
                        disabled: has("disabled"),
                        selected: has("selected"),
                    });
                }
            }
            ("option", true) => self.end_option(),
            ("select", true) => {
                self.end_option();
                if let Some(mut select) = self.select.take() {
                    if !select.field.multiple && !select.marked && !select.field.options.is_empty()
                    {
                        select.field.initial_options.push(0);
                    }
                    self.place_field(select.field);
                }
            }
            ("br", false) => self.text(" "),
            ("img", false) => {
                self.flush_pending();
                self.flush_caption();
                self.loose.clear();
            }
            _ if caption_boundary(name) => {
                self.flush_pending();
                self.flush_caption();
                if name == "p" {
                    self.fallback.in_paragraph = !closing && !self.fallback.saw_control;
                }
            }
            _ => {}
        }
    }

    fn text(&mut self, raw: &str) {
        if self.deck.is_some() {
            if let Some(card) = &mut self.card
                && card.first_text.is_none()
            {
                card.text.push_str(raw);
            }
            return;
        }
        if let Some(textarea) = &mut self.textarea {
            textarea.text.push_str(raw);
            return;
        }
        if let Some(legend) = &mut self.legend {
            legend.push_str(raw);
        } else if let Some(select) = &mut self.select {
            if let Some(option) = &mut select.option {
                option.text.push_str(raw);
            }
        } else if let Some(label) = &mut self.label {
            label.text.push_str(raw);
        } else if self.pending.is_some() {
            let text = clean(raw);
            if !text.is_empty()
                && let Some(choice) = self.pending.take()
            {
                self.add_choice(choice, &text);
            }
        } else {
            self.inline.push_str(raw);
        }
    }

    /// An inline `<svg>` the form drew, as its source text.
    fn svg(&mut self, source: &str) {
        if let Some(block) = svg::block(source, "") {
            self.picture(block);
        }
    }

    /// Keep a picture for the question it belongs to: the open deck card, else
    /// the next question. A form's pictures are bounded in count and bytes;
    /// the rest are dropped rather than the form.
    fn picture(&mut self, block: SvgBlock) {
        if self.svg_count >= svg::MAX_PER_FORM
            || self.svg_bytes + block.svg.len() > svg::MAX_FORM_BYTES
        {
            return;
        }
        let images = if self.deck.is_some() {
            match &mut self.card {
                Some(card) => &mut card.images,
                None => return,
            }
        } else {
            &mut self.pending_images
        };
        if images.len() >= svg::MAX_PER_QUESTION {
            return;
        }
        self.svg_count += 1;
        self.svg_bytes += block.svg.len();
        images.push(block);
    }

    fn flush_caption(&mut self) {
        let text = clean(&self.inline);
        self.inline.clear();
        if !text.is_empty() {
            if self.fallback.in_paragraph {
                self.fallback.paragraph = Some(text.clone());
            }
            self.loose = text;
        }
    }

    fn finish_card(&mut self) {
        if let Some(mut card) = self.card.take() {
            card.finish_block();
            self.cards.push(Card {
                name: card.name.clone(),
                question: FormQuestion {
                    question: card.first_text.or(card.alt).unwrap_or(card.name),
                    options: card.labels.options(),
                    ..FormQuestion::default()
                },
                images: card.images,
            });
        }
    }

    fn finish(mut self) -> Form {
        self.end_textarea();
        self.end_option();
        self.end_label();
        self.flush_pending();
        self.flush_caption();
        self.finish_card();
        for (id, index, option) in self.label_targets {
            let Some(label) = self.detached_labels.get(&id) else {
                continue;
            };
            if let Some(option) = option {
                self.out[index].options[option].clone_from(label);
            } else {
                self.out[index].question.clone_from(label);
            }
        }
        let trailing = std::mem::take(&mut self.pending_images);
        let mut form = Form {
            groups: self.groups,
            fallback_question: self
                .cards
                .first()
                .map(|card| card.question.question.clone())
                .or_else(|| self.fallback.question()),
            cards: self.cards,
            hidden: self.hidden,
            ..Form::default()
        };
        for (mut question, control) in self.out.into_iter().zip(self.controls) {
            if question.question.is_empty() {
                if let Some(&(group, _)) = control.options.first() {
                    let group = &form.groups[group];
                    question.question = if group.total == 1 {
                        question.options[0].clone()
                    } else {
                        group.name.clone()
                    };
                } else {
                    continue;
                }
            }
            for ((group, _), label) in control.options.iter().zip(&question.options) {
                form.groups[*group].offers_other |= OTHER.is_match(label);
            }
            form.questions.push(question);
            form.controls.push(control);
        }
        // Pictures after the last control still belong to something.
        if let Some(card) = form.cards.last_mut() {
            append_images(&mut card.images, trailing);
        } else if let Some(control) = form.controls.last_mut() {
            append_images(&mut control.images, trailing);
        }
        form
    }

    fn open(&mut self, question: FormQuestion, mut control: Control) -> usize {
        append_images(
            &mut control.images,
            std::mem::take(&mut self.pending_images),
        );
        self.out.push(question);
        self.controls.push(control);
        self.out.len() - 1
    }

    /// The radio or checkbox group an input named `name` belongs to.
    fn group(&mut self, checkbox: bool, name: &str) -> usize {
        if let Some(index) = self
            .groups
            .iter()
            .position(|group| !group.select && group.checkbox == checkbox && group.name == name)
        {
            return index;
        }
        self.groups.push(Group {
            checkbox,
            name: name.to_string(),
            ..Group::default()
        });
        self.groups.len() - 1
    }

    fn end_option(&mut self) {
        if let Some(select) = &mut self.select
            && let Some(option) = select.option.take()
        {
            let field = &mut select.field;
            field.total += 1;
            select.marked |= option.selected;
            if option.disabled {
                return;
            }
            let text = clean(&option.text);
            let label = if text.is_empty() {
                option.value.as_deref().map_or_else(String::new, clean)
            } else {
                text.clone()
            };
            if option.selected && (field.multiple || field.initial_options.is_empty()) {
                field.initial_options.push(field.options.len());
            }
            field.options.push(label);
            field.values.push(option.value.unwrap_or(text));
        }
    }

    fn end_label(&mut self) {
        let Some(label) = self.label.take() else {
            return;
        };
        let text = clean(&label.text);
        if self.fallback.label.is_none() && !text.is_empty() {
            self.fallback.label = Some(text.clone());
        }
        if let Some(target) = label.target
            && label.choice.is_none()
            && label.fields.is_empty()
            && !text.is_empty()
        {
            self.detached_labels.entry(target).or_insert(text);
            return;
        }
        match label.choice {
            Some(choice) => self.add_choice(choice, &text),
            None => {
                for field in label.fields {
                    self.add_field(field, &text);
                }
            }
        }
    }

    fn flush_pending(&mut self) {
        if let Some(choice) = self.pending.take() {
            self.add_choice(choice, "");
        }
    }

    fn field(attrs: &[(String, String)], kind: &str) -> Field {
        let attr = |key: &str| {
            attrs
                .iter()
                .find(|(n, _)| n == key)
                .map(|(_, v)| v.as_str())
        };
        let name = attr("name").unwrap_or("").to_string();
        Field {
            id: attr("id").map(str::to_owned),
            label_hint: clean(attr("aria-label").or_else(|| attr("title")).unwrap_or("")),
            text: Some(TextField {
                name: name.clone(),
                kind: kind.to_string(),
                required: attr("required").is_some(),
                min: attr("min").and_then(|v| v.trim().parse().ok()),
                max: attr("max").and_then(|v| v.trim().parse().ok()),
                min_length: attr("minlength").and_then(|v| v.trim().parse().ok()),
                max_length: attr("maxlength").and_then(|v| v.trim().parse().ok()),
                initial: if kind == "password" {
                    String::new()
                } else {
                    attr("value").unwrap_or("").to_owned()
                },
            }),
            name,
            ..Field::default()
        }
    }

    fn end_textarea(&mut self) {
        if let Some(mut textarea) = self.textarea.take() {
            let text = textarea
                .text
                .strip_prefix("\r\n")
                .or_else(|| textarea.text.strip_prefix('\n'))
                .unwrap_or(&textarea.text);
            if let Some(field) = &mut textarea.field.text {
                field.initial = decode(text).into_owned();
            }
            self.place_field(textarea.field);
        }
    }

    /// A wrapping label is only known at `</label>`.
    fn place_field(&mut self, field: Field) {
        match &mut self.label {
            Some(label) => label.fields.push(field),
            None => self.add_field(field, ""),
        }
    }

    fn add_field(&mut self, field: Field, prompt: &str) {
        if field.name.is_empty() {
            self.loose.clear();
            return;
        }
        let question = if !prompt.is_empty() {
            prompt.to_owned()
        } else if !field.label_hint.is_empty() {
            field.label_hint
        } else if field.text.is_some() {
            clean(&field.name.replace(['_', '-'], " "))
        } else if !self.loose.is_empty() {
            std::mem::take(&mut self.loose)
        } else {
            self.fieldsets
                .last()
                .map(|fieldset| &fieldset.legend)
                .filter(|legend| !legend.is_empty())
                .or_else(|| (field.options.len() == 1).then(|| &field.options[0]))
                .unwrap_or(&field.name)
                .clone()
        };
        self.loose.clear();
        let id = field.id;
        let mut control = Control {
            options: Vec::new(),
            text: field.text,
            initial_options: field.initial_options,
            images: Vec::new(),
        };
        if control.text.is_none() {
            self.groups.push(Group {
                checkbox: field.multiple,
                select: true,
                name: field.name,
                total: field.total,
                required: field.required,
                ..Group::default()
            });
            let group = self.groups.len() - 1;
            control.options = field
                .values
                .into_iter()
                .map(|value| (group, value))
                .collect();
        }
        let index = self.open(
            FormQuestion {
                question,
                options: field.options,
                recommended: None,
                multi: field.multiple,
            },
            control,
        );
        if prompt.is_empty()
            && let Some(id) = id
        {
            self.label_targets.push((id, index, None));
        }
    }

    fn add_choice(&mut self, choice: Choice, label: &str) {
        if choice.name.is_empty() {
            self.loose.clear();
            return;
        }
        let text = [label, &choice.label_hint, &choice.value, &choice.name]
            .into_iter()
            .find(|text| !text.is_empty())
            .unwrap_or_default();
        let group = self.group(choice.checkbox, &choice.name);
        let entry = &mut self.groups[group];
        entry.total += 1;
        entry.required |= choice.required;
        // A disabled option counts towards its group but cannot be selected.
        if choice.disabled {
            entry.offers_other |= OTHER.is_match(text);
            entry.disabled_values.push(choice.submit);
            return;
        }
        let text = text.to_owned();
        let index = match self.groups[group].question {
            Some(index) => index,
            None => {
                let question = if !self.loose.is_empty() {
                    std::mem::take(&mut self.loose)
                } else {
                    self.fieldsets
                        .last()
                        .map_or_else(String::new, |fieldset| fieldset.legend.clone())
                };
                let index = self.open(
                    FormQuestion {
                        question,
                        ..FormQuestion::default()
                    },
                    Control::default(),
                );
                self.groups[group].question = Some(index);
                if let Some(fieldset) = self.fieldsets.last_mut() {
                    fieldset.choice_questions.push(index);
                }
                index
            }
        };
        let question = &mut self.out[index];
        question.multi |= choice.checkbox;
        if choice.checked && !choice.checkbox && question.recommended.is_none() {
            question.recommended = Some(question.options.len());
        }
        if choice.checked && (choice.checkbox || self.controls[index].initial_options.is_empty()) {
            self.controls[index]
                .initial_options
                .push(question.options.len());
        }
        if label.is_empty()
            && let Some(id) = choice.id
        {
            self.label_targets
                .push((id, index, Some(question.options.len())));
        }
        question.options.push(text);
        self.controls[index].options.push((group, choice.submit));
        let seen = std::mem::take(&mut self.pending_images);
        append_images(&mut self.controls[index].images, seen);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(question: &str, options: &[&str]) -> FormQuestion {
        FormQuestion {
            question: question.into(),
            options: options.iter().map(|o| o.to_string()).collect(),
            recommended: None,
            multi: false,
        }
    }

    #[test]
    fn a_radio_fieldset_is_one_single_choice_question() {
        let html = r#"<form><fieldset><legend>Pick a letter?</legend><label><input type="radio" name="letter" value="A"> A</label><label><input type="radio" name="letter" value="B"> B</label></fieldset></form>"#;
        assert_eq!(questions(html), vec![q("Pick a letter?", &["A", "B"])]);
    }

    #[test]
    fn checkboxes_are_multi_and_a_checked_radio_is_the_recommendation() {
        let html = r#"<form>
            <fieldset><legend>Which &amp; where?</legend>
              <label><input type="checkbox" name="w" value="web"> Web</label>
              <label><input type="checkbox" name="w" value="api" checked> API</label>
            </fieldset>
            <fieldset><legend>Ship now?</legend>
              <label><input type="radio" name="s" value="y"> Yes</label>
              <label><input type="radio" name="s" value="n" checked> No</label>
            </fieldset></form>"#;
        let got = questions(html);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].question, "Which & where?");
        assert!(got[0].multi);
        assert_eq!(got[0].recommended, None, "a checked box is not a pick");
        assert_eq!(got[1].options, ["Yes", "No"]);
        assert!(!got[1].multi);
        assert_eq!(got[1].recommended, Some(1));
    }

    #[test]
    fn text_controls_and_selects_are_questions_named_by_their_label() {
        let html = r#"<form>
            <label>Branch name <input type="text" name="branch"></label>
            <label>Notes <textarea name="notes">prefilled text</textarea></label>
            <label>Region <select name="r"><option>au</option><option value="us">US</option></select></label>
            <input type="hidden" name="x" value="y"><input type="submit" value="Go">
            </form>"#;
        assert_eq!(
            questions(html),
            vec![
                q("Branch name", &[]),
                q("Notes", &[]),
                q("Region", &["au", "US"])
            ]
        );
    }

    #[test]
    fn unwrapped_controls_use_following_text_the_legend_or_the_nearest_prompt() {
        let html = r#"<form>
            <p>Which database?</p>
            <input type="radio" name="db" value="sqlite"> SQLite
            <input type="radio" name="db" value="pg"> Postgres
            <fieldset><legend>About you</legend><input type="text" name="n" aria-label="Your name"></fieldset>
            </form>"#;
        assert_eq!(
            questions(html),
            vec![
                q("Which database?", &["SQLite", "Postgres"]),
                q("Your name", &[])
            ]
        );
    }

    #[test]
    fn a_form_with_no_controls_asks_nothing() {
        assert!(questions("<form><p>Just reading</p></form>").is_empty());
        assert!(questions("").is_empty());
    }

    #[test]
    fn forms_title_the_first_real_field_and_ignore_intro_and_outside_content() {
        for (html, expected) in [
            (
                "<input name=outside><form><p>Setup</p><label>Project &#110;ame <input name=n></label></form>",
                "Project name",
            ),
            (
                "<form><p>Setup</p><input id=a name=a><label for=a>Your name</label></form>",
                "Your name",
            ),
            (
                "<form><p>Which port?</p><input name=sentry_dsn></form>",
                "sentry dsn",
            ),
            (
                "<form><fieldset><legend>Settings</legend><input name=project_name><label><input name=rebuild type=checkbox> Rebuild</label></fieldset></form>",
                "project name",
            ),
            (
                "<form><fieldset><legend>Retry</legend><p>Which <b>failures?</b></p><label><input type=checkbox name=r value=a> 5xx</label><label><input type=checkbox name=r value=b> 4xx</label></fieldset></form>",
                "Which failures?",
            ),
            (
                "<form><section>Setup</section><section>Which store?</section><input name=s type=radio value=a><input name=s type=radio value=b></form>",
                "Which store?",
            ),
            (
                "<form><input type=submit><p>Skipped</p><input type=checkbox><p>Ship it?</p><input name=s type=radio value=y><input name=s type=radio value=n></form>",
                "Ship it?",
            ),
            (
                "<form><h2>Review</h2><pre>x</pre><label for=ok>I approve</label><input id=ok name=ok type=checkbox></form>",
                "I approve",
            ),
        ] {
            assert_eq!(questions(html)[0].question, expected);
        }
    }

    #[test]
    fn named_deck_cards_are_optional_boolean_verdicts() {
        let form = parse(
            "<form><booldeck no=Later><card><p>Unnamed</p></card>\
             <card name=ship yes=Deploy><p>Ship <b>v2?</b></p></card>\
             <card name=skip><p>Skip this</p></card>\
             <card name=archive><img alt='Archive v1?'></card></booldeck></form>",
        );
        assert_eq!(form.fallback_question.as_deref(), Some("Ship v2?"));
        assert!(
            form.questions.is_empty(),
            "file metadata uses the first deck title"
        );
        let data = form
            .data(&[
                answer(&["Deploy"], None),
                answer(&[], None),
                answer(&["Later"], None),
            ])
            .unwrap();
        assert_eq!(Value::Object(data), json!({"ship": true, "archive": false}));
    }

    fn answer<'a>(selected: &[&'a str], custom: Option<&'a str>) -> FormAnswer<'a> {
        FormAnswer {
            selected: selected.to_vec(),
            custom,
        }
    }

    #[test]
    fn an_answer_submits_what_omps_own_dialog_would() {
        let form = parse(
            r#"<form>
            <input type="hidden" name="ticket" value="T-1">
            <fieldset><legend>Database?</legend>
              <label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
              <label><input type="radio" name="db" value="pg"> Postgres</label>
            </fieldset>
            <fieldset><legend>Extras?</legend>
              <label><input type="checkbox" name="extras" value="cache"> Cache</label>
              <label><input type="checkbox" name="extras" value="queue"> Queue</label>
            </fieldset>
            <label><input type="checkbox" name="tests"> Write tests</label>
            <label>Region <select name="region"><option value="au">Sydney</option><option>us</option></select></label>
            <label>Replicas <input type="number" name="replicas" min="1" max="5"></label>
            <label>Notes <textarea name="notes"></textarea></label>
            </form>"#,
        );
        let labels: Vec<&str> = form.questions.iter().map(|q| q.question.as_str()).collect();
        assert_eq!(
            labels,
            [
                "Database?",
                "Extras?",
                "Write tests",
                "Region",
                "Replicas",
                "Notes"
            ]
        );
        let data = form
            .data(&[
                answer(&["Postgres"], None),
                answer(&["Queue", "Cache"], Some(" search ")),
                answer(&["Write tests"], None),
                answer(&["Sydney"], None),
                answer(&[], Some("3")),
                answer(&[], None),
            ])
            .expect("valid answers");
        assert_eq!(
            Value::Object(data),
            json!({
                "ticket": "T-1",
                "db": "pg",
                "extras": ["cache", "queue", "search"],
                "tests": "on",
                "region": "au",
                "replicas": 3.0,
                "notes": "",
            })
        );

        let data = form
            .data(&[
                answer(&[], Some("DuckDB")),
                answer(&[], None),
                answer(&[], None),
                answer(&["us"], None),
                answer(&[], Some("1")),
                answer(&[], Some("ship it")),
            ])
            .expect("valid answers");
        assert_eq!(
            Value::Object(data),
            json!({
                "ticket": "T-1",
                "db": "DuckDB",
                "extras": [],
                "region": "us",
                "replicas": 1.0,
                "notes": "ship it",
            }),
            "typed text replaces a radio; an empty group is an empty list; an unticked box submits nothing"
        );
    }

    #[test]
    fn answers_the_terminal_dialog_would_refuse_are_refused() {
        let form = parse(
            r#"<form>
            <label>Region <select name="region"><option>au</option><option>us</option></select></label>
            <fieldset><legend>Mode?</legend>
              <label><input type="radio" name="mode" value="a" required> Fast</label>
              <label><input type="radio" name="mode" value="b"> Other (say which)</label>
            </fieldset>
            <label>Replicas <input type="number" name="replicas" min="1" max="5" required></label>
            <label>Contact <input type="email" name="contact" maxlength="12"></label>
            </form>"#,
        );
        let fields: Vec<_> = form.live_questions().collect();
        assert!(
            !fields[1].allow_custom,
            "an explicit Other choice is not free text"
        );
        assert!(fields[2].required);
        assert!(!fields[3].required);
        let try_with = |region: FormAnswer<'_>,
                        mode: FormAnswer<'_>,
                        replicas: Option<&str>,
                        contact: Option<&str>| {
            form.data(&[region, mode, answer(&[], replicas), answer(&[], contact)])
                .map(Value::Object)
        };
        let ok = try_with(
            answer(&["au"], None),
            answer(&["Fast"], None),
            Some("2"),
            Some("a@b.c"),
        );
        assert_eq!(
            ok,
            Ok(json!({"region": "au", "mode": "a", "replicas": 2.0, "contact": "a@b.c"}))
        );
        for (why, got) in [
            (
                "a select offers no free text",
                try_with(
                    answer(&[], Some("eu")),
                    answer(&["Fast"], None),
                    Some("2"),
                    None,
                ),
            ),
            (
                "a group with its own Other option takes no free text",
                try_with(
                    answer(&["au"], None),
                    answer(&[], Some("slow")),
                    Some("2"),
                    None,
                ),
            ),
            (
                "a required group needs a pick",
                try_with(answer(&["au"], None), answer(&[], None), Some("2"), None),
            ),
            (
                "a required field needs text",
                try_with(answer(&["au"], None), answer(&["Fast"], None), None, None),
            ),
            (
                "a number field takes a number",
                try_with(
                    answer(&["au"], None),
                    answer(&["Fast"], None),
                    Some("two"),
                    None,
                ),
            ),
            (
                "a number above its maximum",
                try_with(
                    answer(&["au"], None),
                    answer(&["Fast"], None),
                    Some("9"),
                    None,
                ),
            ),
            (
                "an email field takes an address",
                try_with(
                    answer(&["au"], None),
                    answer(&["Fast"], None),
                    Some("2"),
                    Some("nope"),
                ),
            ),
            (
                "text over its maximum length",
                try_with(
                    answer(&["au"], None),
                    answer(&["Fast"], None),
                    Some("2"),
                    Some("someone@example.com"),
                ),
            ),
            (
                "a label that was never offered",
                try_with(
                    answer(&["eu"], None),
                    answer(&["Fast"], None),
                    Some("2"),
                    None,
                ),
            ),
        ] {
            assert!(got.is_err(), "{why}: {got:?}");
        }
        assert!(form.data(&[]).is_err(), "every question needs an answer");
    }

    #[test]
    fn a_disabled_option_is_not_offered_but_still_shapes_its_group() {
        let form = parse(
            r#"<form><fieldset><legend>Targets?</legend>
              <label><input type="checkbox" name="t" value="linux"> Linux</label>
              <label><input type="checkbox" name="t" value="plan9" disabled> Plan 9</label>
            </fieldset></form>"#,
        );
        assert_eq!(form.questions[0].options, ["Linux"]);
        let data = form.data(&[answer(&["Linux"], None)]).expect("valid");
        assert_eq!(Value::Object(data), json!({"t": ["linux"]}));
        assert_eq!(
            form.data(&[answer(&["Linux"], Some("plan9"))]).unwrap()["t"],
            json!(["linux"]),
            "typing the value of a disabled option cannot bypass the disabled state",
        );
    }

    const CHART: &str = r##"<svg viewBox="0 0 10 10" aria-label="Latency by region"><title>ignored</title><rect width="4" height="4"/></svg>"##;

    fn pictures(html: &str) -> Vec<Vec<(String, String)>> {
        parse(html)
            .live_questions()
            .map(|live| {
                live.images
                    .iter()
                    .map(|block| (block.svg.clone(), block.label.clone()))
                    .collect()
            })
            .collect()
    }

    #[test]
    fn an_inline_svg_is_a_block_of_the_question_it_precedes() {
        let html = format!(
            r#"<form><p>Intro</p>{CHART}<fieldset><legend>Which?</legend>
            <label><input type="radio" name="a" value="x"> X</label>
            <label><input type="radio" name="a" value="y"> Y</label></fieldset>
            <label>Why <input name="why"></label><svg><title>Closing &amp; notes</title></svg></form>"#
        );
        let got = pictures(&html);
        assert_eq!(got.len(), 2);
        assert_eq!(
            got[0],
            vec![(CHART.to_owned(), "Latency by region".to_owned())]
        );
        // After the last control it still belongs to the last question; its
        // label is the literal title with entities decoded.
        assert_eq!(got[1].len(), 1);
        assert_eq!(got[1][0].1, "Closing & notes");
        assert_eq!(questions(&html).len(), 2, "pictures are not questions");
    }

    #[test]
    fn an_svg_data_url_image_is_a_block_and_any_other_src_is_not() {
        let svg =
            r#"<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg>"#;
        use base64::Engine as _;
        let b64 = base64::engine::general_purpose::STANDARD.encode(svg);
        let pct = "data:image/svg+xml;charset=utf-8,%3Csvg%20viewBox%3D%220%200%202%202%22%3E%3C%2Fsvg%3E";
        let html = format!(
            r#"<form><img src="data:image/svg+xml;base64,{b64}" alt="Block &lt;diagram&gt;">
            <label>One <input name="one"></label>
            <img src='{pct}'><img src="https://example.test/a.svg" alt="remote">
            <img src="data:image/png;base64,AAAA" alt="png"><img src="/local/a.svg" alt="local">
            <label>Two <input name="two"></label></form>"#
        );
        let got = pictures(&html);
        assert_eq!(got[0].len(), 1);
        assert_eq!(
            got[0][0].0, svg,
            "the declaration is kept; the phone reads past it"
        );
        assert_eq!(got[0][0].1, "Block <diagram>", "labels stay literal text");
        assert_eq!(got[1].len(), 1);
        assert!(got[1][0].0.starts_with("<svg viewBox=\"0 0 2 2\">"));
    }

    #[test]
    fn markup_that_does_not_belong_in_a_picture_drops_the_picture_not_the_form() {
        for hostile in [
            r#"<svg><script>alert(1)</script></svg>"#,
            r#"<svg onload="x()"></svg>"#,
            r#"<svg><rect onclick='x()'/></svg>"#,
            r#"<svg><foreignObject><div>hi</div></foreignObject></svg>"#,
            r#"<svg><image href="https://example.test/p.png"/></svg>"#,
            r#"<svg><use xlink:href="https://example.test/s.svg#a"/></svg>"#,
            r#"<svg><rect style="fill:url(https://example.test/p)"/></svg>"#,
            r#"<svg><style>@import url(x.css);</style></svg>"#,
            r#"<svg><a href="javascript:x()"><text>t</text></a></svg>"#,
            r#"<svg><!DOCTYPE svg [<!ENTITY a "b">]></svg>"#,
            r#"<svg><?xml-stylesheet href="x"?></svg>"#,
        ] {
            let html = format!(r#"<form>{hostile}<label>Name <input name="n"></label></form>"#);
            assert_eq!(
                pictures(&html),
                vec![Vec::<(String, String)>::new()],
                "{hostile}"
            );
            assert_eq!(questions(&html).len(), 1, "{hostile}");
        }
        // The safe forms of the same constructs are kept.
        let safe = r##"<svg><defs><linearGradient id="g"/></defs><use href="#g"/><rect fill="url(#g)"/></svg>"##;
        let html = format!(r#"<form>{safe}<input name="n"></form>"#);
        assert_eq!(pictures(&html)[0].len(), 1);
    }

    #[test]
    fn a_self_closing_svg_does_not_swallow_the_rest_of_the_form() {
        let html = r#"<form><svg width="1"/><label>Name <input name="n"></label></form>"#;
        assert_eq!(questions(html).len(), 1);
        assert_eq!(pictures(html), vec![Vec::<(String, String)>::new()]);
    }

    #[test]
    fn pictures_are_bounded_by_size_per_question_and_per_form() {
        let big = format!("<svg><desc>{}</desc></svg>", "x".repeat(svg::MAX_SVG_BYTES));
        let html = format!(r#"<form>{big}<label>Name <input name="n"></label></form>"#);
        assert!(pictures(&html)[0].is_empty());

        let many = "<svg><rect/></svg>".repeat(svg::MAX_PER_QUESTION + 3);
        let html = format!(r#"<form>{many}<label>Name <input name="n"></label></form>"#);
        assert_eq!(pictures(&html)[0].len(), svg::MAX_PER_QUESTION);

        let mut html = String::from("<form>");
        for index in 0..svg::MAX_PER_FORM {
            html.push_str(&format!(
                r#"<svg><rect/></svg><svg><rect/></svg><label>Q{index} <input name="q{index}"></label>"#
            ));
        }
        html.push_str("</form>");
        let total: usize = pictures(&html).iter().map(Vec::len).sum();
        assert_eq!(total, svg::MAX_PER_FORM);

        let bulky = format!(
            "<svg><desc>{}</desc></svg>",
            "x".repeat(svg::MAX_SVG_BYTES - 64)
        );
        let html =
            format!(r#"<form>{bulky}{bulky}{bulky}<label>Name <input name="n"></label></form>"#);
        assert_eq!(pictures(&html)[0].len(), 2, "the form's byte budget holds");
    }

    #[test]
    fn a_picture_inside_a_deck_card_belongs_to_that_card() {
        let html = r#"<form><booldeck><card name="c1"><svg aria-label="Logo"><rect/></svg>Ship it?</card>
            <card name="c2">Skip it?</card></booldeck></form>"#;
        let got = pictures(html);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].len(), 1);
        assert_eq!(got[0][0].1, "Logo");
        assert!(got[1].is_empty());
    }
}
