//! Questions out of an `ask` call's `html` form, what the agent wrote around
//! them, and the form data an answer submits.
//!
//! omp 18.18 sends `ask` as `{html: "<form>…</form>"}` and renders it with its
//! form dialog; older builds sent a `questions` array. The session file records
//! the call and nothing else until every question is answered, so the pending-ask
//! fallback and the history rows have only this form to read. Desktop-linked
//! omp and 19.1+ RPC children also send the form's HTML, which is read here
//! and answered with [`Form::data`].
//!
//! WHY the whole form is read, not only its controls: the phone once showed
//! "Is it on?" and two answers, while the paragraphs that said what "it" was
//! and what to do were dropped here. [`read`] keeps all of it, in order.
//!
//! [`markup`] is the HTML as a tree, [`read`] finds the questions in it,
//! [`content`] is what a question carries, [`svg`] its drawn pictures.

use regex::Regex;
use serde_json::{Map, Value, json};
use std::borrow::Cow;
use std::sync::LazyLock;

pub(crate) mod content;
mod markup;
mod read;
mod svg;

use content::{Block, Span};

/// One question the form asks. `recommended` is the pre-checked radio.
/// `options` are the ones that can be picked.
#[derive(Debug, Clone, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct FormQuestion {
    pub question: String,
    pub options: Vec<String>,
    pub recommended: Option<usize>,
    pub multi: bool,
}

/// What stands around one question, in the order it was written: before its
/// title, between the title and the control, and after the control.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub(crate) struct Content {
    pub before: Vec<Block>,
    pub title: Vec<Span>,
    pub blocks: Vec<Block>,
    pub after: Vec<Block>,
}

/// One choice as it is shown, also one that cannot be picked.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub(crate) struct Choice {
    /// Names it in an answer; no other choice of its question has the same.
    pub label: String,
    /// The label in its own styles, when it has any.
    pub spans: Vec<Span>,
    /// What its label says besides that line.
    pub blocks: Vec<Block>,
    /// What stands between it and the choice above it.
    pub before: Vec<Block>,
    /// The `<optgroup>` it is in.
    pub group: Option<String>,
    pub disabled: bool,
}

/// A form as the questions it asks, with what answering each one submits.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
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
    /// What stands after the last question.
    pub after: Vec<Block>,
}

/// Phone presentation for a form question. Control names and submitted values
/// stay on the daemon.
pub(crate) struct LiveQuestion<'a> {
    pub question: &'a FormQuestion,
    pub content: &'a Content,
    pub required: bool,
    pub allow_custom: bool,
    /// Indices into `question.options`.
    pub initial_options: &'a [usize],
    /// Every choice as shown; none for a text box or a deck card.
    pub choices: &'a [Choice],
    pub text: Option<&'a TextField>,
    /// A `<select>`: the agent expects a long list.
    pub is_select: bool,
    /// A card of a deck: a quick yes or no.
    pub is_card: bool,
}

/// An answer to one question: the option labels picked and any typed text.
pub(crate) struct FormAnswer<'a> {
    pub selected: Vec<&'a str>,
    pub custom: Option<&'a str>,
}

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
struct Control {
    /// The group and value each option submits, parallel to the question's
    /// options. Empty for a text control.
    options: Vec<(usize, String)>,
    text: Option<TextField>,
    initial_options: Vec<usize>,
    choices: Vec<Choice>,
    select: bool,
    content: Content,
}

impl Control {
    /// The group offers "Other" only when omp's native dialog does.
    fn other_group(&self, groups: &[Group]) -> Option<usize> {
        let (group, _) = self.options.first()?;
        groups[*group].takes_other().then_some(*group)
    }
}

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
struct Card {
    name: String,
    question: FormQuestion,
    #[serde(default)]
    content: Content,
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
    /// The question that shows this group, assigned by the reader.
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
#[serde(default)]
pub(crate) struct TextField {
    name: String,
    /// The input `type`, or `textarea`.
    pub kind: String,
    pub required: bool,
    min: Option<f64>,
    max: Option<f64>,
    pub min_length: Option<usize>,
    pub max_length: Option<usize>,
    pub placeholder: String,
    /// `min` and `max` as written.
    pub range: [String; 2],
    pub initial: String,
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
                let group = control
                    .options
                    .first()
                    .map(|(index, _)| &self.groups[*index]);
                LiveQuestion {
                    question,
                    content: &control.content,
                    required: control.text.as_ref().is_some_and(|field| field.required)
                        || group.is_some_and(|group| group.required),
                    allow_custom: control.text.is_some()
                        || control.other_group(&self.groups).is_some(),
                    initial_options: &control.initial_options,
                    choices: &control.choices,
                    text: control.text.as_ref(),
                    is_select: control.select,
                    is_card: false,
                }
            })
            .chain(self.cards.iter().map(|card| LiveQuestion {
                question: &card.question,
                content: &card.content,
                required: false,
                allow_custom: false,
                initial_options: &[],
                choices: &[],
                text: None,
                is_select: false,
                is_card: true,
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

pub(crate) fn parse(html: &str) -> Form {
    read::read(&markup::read(html))
}

/// The addresses of the pictures `html` shows by reference.
pub(crate) fn image_sources(html: &str) -> Vec<String> {
    let form = parse(html);
    let mut found = Vec::new();
    for live in form.live_questions() {
        let Content {
            before,
            blocks,
            after,
            ..
        } = live.content;
        for blocks in [before, blocks, after] {
            content::image_sources(blocks, &mut found);
        }
        for choice in live.choices {
            content::image_sources(&choice.before, &mut found);
            content::image_sources(&choice.blocks, &mut found);
        }
    }
    content::image_sources(&form.after, &mut found);
    found.into_iter().map(str::to_owned).collect()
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
        if let Some(end) = rest.as_bytes().iter().take(33).position(|&b| b == b';') {
            let entity = &rest[..end];
            let ch = match entity {
                "nbsp" => Some(' '),
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if !entity.starts_with('#') => {
                    if let Some(text) = named_entity(entity) {
                        out.push_str(&text);
                        rest = &rest[end + 1..];
                        continue;
                    }
                    None
                }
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

/// `&rarr;` and the two thousand like it. The Markdown reader knows them all.
fn named_entity(name: &str) -> Option<String> {
    if name.is_empty() || !name.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        return None;
    }
    let written = format!("&{name};");
    let text: String = pulldown_cmark::Parser::new(&written)
        .filter_map(|event| match event {
            pulldown_cmark::Event::Text(text) => Some(text.into_string()),
            _ => None,
        })
        .collect();
    (!text.is_empty() && text != written).then_some(text)
}

#[cfg(test)]
mod tests;
