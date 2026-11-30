//! Questions out of an `ask` call's `html` form, and the form data an answer
//! to them submits.
//!
//! omp 18.18 sends `ask` as `{html: "<form>…</form>"}` and renders it with its
//! form dialog; older builds sent a `questions` array. The session file records
//! the call and nothing else until every question is answered, so the pending-ask
//! fallback and the history rows have only this form to read. Desktop-linked
//! omp and 19.1+ RPC children also send the form's HTML, which is read here
//! and answered with [`Form::data`]. This is not an HTML parser: it
//! understands exactly the controls the dialog renders (fieldset and
//! `name`-grouped radios and checkboxes, text-like inputs, textarea, select,
//! hidden inputs) and ignores every other tag.

use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// One question the form asks. `recommended` is the pre-checked radio.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct FormQuestion {
    pub question: String,
    pub options: Vec<String>,
    pub recommended: Option<usize>,
    pub multi: bool,
}

/// A form as the questions it asks, with what answering each one submits.
#[derive(Debug, Default)]
pub(crate) struct Form {
    pub questions: Vec<FormQuestion>,
    /// What each question submits, parallel to `questions`.
    controls: Vec<Control>,
    /// Radio and checkbox groups and selects, in document order.
    groups: Vec<Group>,
    /// Hidden inputs, submitted as written.
    hidden: Vec<(String, String)>,
}

/// An answer to one question: the option labels picked and any typed text.
pub(crate) struct FormAnswer<'a> {
    pub selected: Vec<&'a str>,
    pub custom: Option<&'a str>,
}

#[derive(Debug, Default)]
struct Control {
    /// The group and value each option submits, parallel to the question's
    /// options. Empty for a text control.
    options: Vec<(usize, String)>,
    text: Option<TextField>,
}

impl Control {
    /// The group typed "Other" text joins: only when every option is one
    /// group's and omp's dialog offers that group a free-text choice.
    fn other_group(&self, groups: &[Group]) -> Option<usize> {
        let (first, _) = self.options.first()?;
        (self.options.iter().all(|(group, _)| group == first) && groups[*first].takes_other())
            .then_some(*first)
    }
}

/// One submitted field of choices. omp keys a group by control type and name
/// wherever its options sit in the form, so a group can span questions.
#[derive(Debug, Default)]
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

#[derive(Debug, Default)]
struct TextField {
    name: String,
    /// The input `type`, or `textarea`.
    kind: String,
    required: bool,
    min: Option<f64>,
    max: Option<f64>,
    min_length: Option<usize>,
    max_length: Option<usize>,
}

impl TextField {
    /// The value omp's dialog would submit for `text`, or why it would not
    /// accept it. `pattern` and URL shape are left to the terminal's dialog:
    /// their rules are JavaScript's, and a wrong guess here would refuse an
    /// answer the terminal accepts.
    fn value(&self, text: &str, question: &str) -> Result<Value, String> {
        let refuse = |why: String| Err(format!("{question}: {why}"));
        if text.is_empty() {
            return if self.required {
                refuse("an answer is required".into())
            } else {
                Ok(json!(""))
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
                let Some(number) = text.parse::<f64>().ok().filter(|n| n.is_finite()) else {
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
    /// Whether question `index` may be left blank: a text control the form
    /// does not require.
    pub(crate) fn optional_text(&self, index: usize) -> bool {
        self.controls
            .get(index)
            .and_then(|control| control.text.as_ref())
            .is_some_and(|field| !field.required)
    }

    /// The form data omp's own dialog would submit for `answers`, one per
    /// question in order, following its rules: a hidden input submits its
    /// value; one radio or a lone checkbox submits a value or nothing; a
    /// checkbox group submits a list; typed "Other" text replaces a radio's
    /// value and joins a list; a control without a name submits nothing.
    pub(crate) fn data(&self, answers: &[FormAnswer<'_>]) -> Result<Map<String, Value>, String> {
        if answers.len() != self.questions.len() {
            return Err("every question needs an answer".into());
        }
        let mut data = Map::new();
        for (name, value) in &self.hidden {
            data.insert(name.clone(), json!(value));
        }
        let mut picked: Vec<Vec<&str>> = vec![Vec::new(); self.groups.len()];
        for ((question, control), answer) in self.questions.iter().zip(&self.controls).zip(answers)
        {
            let typed = answer.custom.map(str::trim).filter(|text| !text.is_empty());
            if let Some(field) = &control.text {
                let value = field.value(typed.unwrap_or(""), &question.question)?;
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
                picked[*group].push(value);
            }
            if let Some(typed) = typed {
                let group = control
                    .other_group(&self.groups)
                    .ok_or_else(|| format!("{}: pick one of the options", question.question))?;
                if !self.groups[group].array() {
                    picked[group].clear();
                }
                picked[group].push(typed);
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

/// Fallback prompt for a choice group that names nothing at all.
const UNNAMED_CHOICE: &str = "Choose an option";

pub(super) fn questions(html: &str) -> Vec<FormQuestion> {
    parse(html).questions
}

pub(crate) fn parse(html: &str) -> Form {
    let mut builder = Builder::default();
    for token in TOKEN.captures_iter(html) {
        if let Some(name) = token.get(2) {
            let attrs = attributes(token.get(3).map_or("", |m| m.as_str()));
            let closing = token.get(1).is_some_and(|slash| !slash.as_str().is_empty());
            builder.tag(&name.as_str().to_ascii_lowercase(), closing, &attrs);
        } else if let Some(text) = token.get(4) {
            builder.text(text.as_str());
        }
    }
    builder.finish()
}

fn attributes(source: &str) -> Vec<(String, String)> {
    ATTR.captures_iter(source)
        .map(|attr| {
            let value = (2..=4)
                .find_map(|group| attr.get(group))
                .map_or_else(String::new, |value| decode(value.as_str()));
            (attr[1].to_ascii_lowercase(), value)
        })
        .collect()
}

fn decode(text: &str) -> String {
    text.replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn clean(text: &str) -> String {
    decode(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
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
    required: bool,
    disabled: bool,
}

#[derive(Default)]
struct Field {
    name: String,
    placeholder: String,
    options: Vec<String>,
    /// What each select option submits, parallel to `options`.
    values: Vec<String>,
    /// Every `<option>` of a select, disabled ones included.
    total: usize,
    multiple: bool,
    required: bool,
    /// Set for a text control; a select has options instead.
    text: Option<TextField>,
}

#[derive(Default)]
struct Label {
    text: String,
    choice: Option<Choice>,
    fields: Vec<Field>,
}

struct Select {
    field: Field,
    /// The open `<option>`: its text so far, its `value` and whether it is disabled.
    option: Option<(String, Option<String>, bool)>,
}

#[derive(Default)]
struct Builder {
    out: Vec<FormQuestion>,
    /// What each question in `out` submits, parallel to it.
    controls: Vec<Control>,
    groups: Vec<Group>,
    hidden: Vec<(String, String)>,
    /// Indices of questions opened by a `<fieldset>`: dropped when no choice
    /// ever landed in them (a legend over a text field names that field).
    fieldset_questions: HashSet<usize>,
    fieldset: Option<usize>,
    by_name: HashMap<String, usize>,
    legend: Option<String>,
    label: Option<Label>,
    select: Option<Select>,
    /// A radio or checkbox outside a `<label>`: its text is the next text node.
    pending: Option<Choice>,
    in_textarea: bool,
    /// The most recent text outside any control: the prompt of what follows.
    loose: String,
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
        match (name, closing) {
            ("fieldset", false) => {
                self.flush_pending();
                let index = self.open(
                    FormQuestion {
                        question: self.loose.clone(),
                        ..FormQuestion::default()
                    },
                    Control::default(),
                );
                self.fieldset_questions.insert(index);
                self.fieldset = Some(index);
            }
            ("fieldset", true) => {
                self.flush_pending();
                self.fieldset = None;
            }
            ("legend", false) => self.legend = Some(String::new()),
            ("legend", true) => {
                if let (Some(text), Some(index)) = (self.legend.take(), self.fieldset) {
                    self.out[index].question = clean(&text);
                }
            }
            ("label", false) => {
                self.flush_pending();
                self.label = Some(Label::default());
            }
            ("label", true) => self.end_label(),
            ("input", false) => {
                self.flush_pending();
                let kind = attr("type").unwrap_or("text").to_ascii_lowercase();
                match kind.as_str() {
                    "radio" | "checkbox" => {
                        let choice = Choice {
                            checkbox: kind == "checkbox",
                            checked: has("checked"),
                            value: clean(attr("value").unwrap_or("")),
                            submit: attr("value").unwrap_or("on").to_string(),
                            name: attr("name").unwrap_or("").to_string(),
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
                    _ => self.field(attrs, &kind),
                }
            }
            ("textarea", false) => {
                self.flush_pending();
                self.in_textarea = true;
                self.field(attrs, "textarea");
            }
            ("textarea", true) => self.in_textarea = false,
            ("select", false) => {
                self.flush_pending();
                self.select = Some(Select {
                    field: Field {
                        name: attr("name").unwrap_or("").to_string(),
                        multiple: has("multiple"),
                        required: has("required"),
                        ..Field::default()
                    },
                    option: None,
                });
            }
            ("option", false) => {
                self.end_option();
                if let Some(select) = &mut self.select {
                    select.option = Some((
                        String::new(),
                        attr("value").map(str::to_string),
                        has("disabled"),
                    ));
                }
            }
            ("option", true) => self.end_option(),
            ("select", true) => {
                self.end_option();
                if let Some(select) = self.select.take() {
                    match &mut self.label {
                        Some(label) => label.fields.push(select.field),
                        None => self.add_field(select.field, ""),
                    }
                }
            }
            _ => {}
        }
    }

    fn text(&mut self, raw: &str) {
        if self.in_textarea {
            return;
        }
        if let Some(legend) = &mut self.legend {
            legend.push_str(raw);
        } else if let Some(select) = &mut self.select {
            if let Some((text, _, _)) = &mut select.option {
                text.push_str(raw);
            }
        } else if let Some(label) = &mut self.label {
            label.text.push_str(raw);
        } else {
            let text = clean(raw);
            if text.is_empty() {
                return;
            }
            match self.pending.take() {
                Some(choice) => self.add_choice(choice, &text),
                None => self.loose = text,
            }
        }
    }

    fn finish(mut self) -> Form {
        self.end_option();
        self.end_label();
        self.flush_pending();
        let mut form = Form {
            groups: self.groups,
            hidden: self.hidden,
            ..Form::default()
        };
        for (index, (mut question, control)) in self.out.into_iter().zip(self.controls).enumerate()
        {
            if question.options.is_empty() && self.fieldset_questions.contains(&index) {
                continue;
            }
            if question.question.is_empty() {
                question.question = match question.options.as_slice() {
                    [] => continue,
                    // A lone tick box is its own question, as in omp's dialog.
                    [only] => only.clone(),
                    _ => UNNAMED_CHOICE.to_string(),
                };
            }
            form.questions.push(question);
            form.controls.push(control);
        }
        form
    }

    fn open(&mut self, question: FormQuestion, control: Control) -> usize {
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
            && let Some((text, value, disabled)) = select.option.take()
        {
            select.field.total += 1;
            let text = clean(&text);
            let label = match &value {
                Some(value) if text.is_empty() => clean(value),
                _ => text.clone(),
            };
            if !label.is_empty() && !disabled {
                select.field.options.push(label);
                select.field.values.push(value.unwrap_or(text));
            }
        }
    }

    fn end_label(&mut self) {
        let Some(label) = self.label.take() else {
            return;
        };
        let text = clean(&label.text);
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

    /// A text control of the given input type. Inside a `<label>` the label
    /// text names it, which is only known at `</label>`; otherwise it is
    /// named at once.
    fn field(&mut self, attrs: &[(String, String)], kind: &str) {
        let attr = |key: &str| {
            attrs
                .iter()
                .find(|(n, _)| n == key)
                .map(|(_, v)| v.as_str())
        };
        let name = attr("name").unwrap_or("").to_string();
        let field = Field {
            placeholder: clean(attr("placeholder").unwrap_or("")),
            text: Some(TextField {
                name: name.clone(),
                kind: kind.to_string(),
                required: attr("required").is_some(),
                min: attr("min").and_then(|v| v.trim().parse().ok()),
                max: attr("max").and_then(|v| v.trim().parse().ok()),
                min_length: attr("minlength").and_then(|v| v.trim().parse().ok()),
                max_length: attr("maxlength").and_then(|v| v.trim().parse().ok()),
            }),
            name,
            ..Field::default()
        };
        match &mut self.label {
            Some(label) => label.fields.push(field),
            None => self.add_field(field, ""),
        }
    }

    fn add_field(&mut self, field: Field, prompt: &str) {
        let legend = self
            .fieldset
            .map(|index| self.out[index].question.clone())
            .unwrap_or_default();
        let question = [
            prompt,
            &legend,
            &field.placeholder,
            &self.loose,
            &field.name,
        ]
        .into_iter()
        .find(|candidate| !candidate.is_empty())
        .unwrap_or_default()
        .to_string();
        let mut control = Control {
            options: Vec::new(),
            text: field.text,
        };
        if control.text.is_none() {
            self.groups.push(Group {
                checkbox: field.multiple,
                select: true,
                name: field.name,
                total: field.total,
                required: field.required,
                offers_other: false,
            });
            let group = self.groups.len() - 1;
            control.options = field
                .values
                .into_iter()
                .map(|value| (group, value))
                .collect();
        }
        self.open(
            FormQuestion {
                question,
                options: field.options,
                recommended: None,
                multi: field.multiple,
            },
            control,
        );
    }

    fn add_choice(&mut self, choice: Choice, label: &str) {
        let text = if label.is_empty() {
            &choice.value
        } else {
            label
        };
        let group = self.group(choice.checkbox, &choice.name);
        let entry = &mut self.groups[group];
        entry.total += 1;
        entry.required |= choice.required;
        entry.offers_other |= OTHER.is_match(text);
        // A disabled option counts towards its group, as it does in omp's
        // dialog, but nobody can pick it.
        if text.is_empty() || choice.disabled {
            return;
        }
        let text = text.to_string();
        let index = match self.fieldset {
            Some(index) => index,
            None => match self.by_name.get(&choice.name) {
                Some(&index) if !choice.name.is_empty() => index,
                _ => {
                    let index = self.open(
                        FormQuestion {
                            question: self.loose.clone(),
                            ..FormQuestion::default()
                        },
                        Control::default(),
                    );
                    if !choice.name.is_empty() {
                        self.by_name.insert(choice.name.clone(), index);
                    }
                    index
                }
            },
        };
        let question = &mut self.out[index];
        question.multi |= choice.checkbox;
        if choice.checked && !choice.checkbox && question.recommended.is_none() {
            question.recommended = Some(question.options.len());
        }
        question.options.push(text);
        self.controls[index].options.push((group, choice.submit));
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
            <fieldset><legend>Your name</legend><input type="text" name="n"></fieldset>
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
        assert!(!form.optional_text(1), "a choice is never skipped as text");
        assert!(!form.optional_text(2), "a required field is not optional");
        assert!(form.optional_text(3));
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
    }
}
