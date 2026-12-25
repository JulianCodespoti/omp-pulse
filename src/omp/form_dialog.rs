//! Translate omp's native HTML dialogs to the phone's question sheet and map
//! checked answers back to values keyed by form control name.

use serde_json::{Value, json};

use crate::sessions::jsonl::ask_form::content::{Block, Span, Style};
use crate::sessions::jsonl::ask_form::{self, Choice, Form, FormAnswer, LiveQuestion};

pub(super) const METHOD: &str = "form";

/// Project the form into one `ask` using the native request id and timeout.
/// Keep the parsed form on the daemon: the phone neither renders raw HTML nor
/// needs the names and values of hidden fields. A form without questions is
/// not offered on the phone.
pub(super) fn open(frame: &Value, id: &str) -> Option<(Value, Form)> {
    let form = ask_form::parse(frame.get("html").and_then(Value::as_str)?);
    let mut request = project(&form)?;
    request["type"] = json!("extension_ui_request");
    request["id"] = json!(id);
    request["method"] = json!("ask");
    if let Some(timeout) = frame.get("timeout") {
        request["timeout"] = timeout.clone();
    }
    Some((request, form))
}

/// The form as the phone shows it: its questions, each with what the agent
/// wrote around it, and what closes the form. `None` when it asks nothing.
pub(crate) fn project(form: &Form) -> Option<Value> {
    let questions: Vec<Value> = form
        .live_questions()
        .enumerate()
        .map(|(index, live)| question(index, &live))
        .collect();
    if questions.is_empty() {
        return None;
    }
    let mut out = json!({ "questions": questions });
    put_blocks(&mut out, "after", &form.after);
    Some(out)
}

fn question(index: usize, live: &LiveQuestion<'_>) -> Value {
    let question = live.question;
    let options: Vec<Value> = if live.choices.is_empty() {
        question
            .options
            .iter()
            .map(|label| json!({ "label": label }))
            .collect()
    } else {
        live.choices.iter().map(option).collect()
    };
    // `options` counts only what can be picked; the phone also lists the rest.
    let shown: Vec<usize> = live
        .choices
        .iter()
        .enumerate()
        .filter(|(_, choice)| !choice.disabled)
        .map(|(at, _)| at)
        .collect();
    let at = |option: usize| shown.get(option).copied().unwrap_or(option);
    let mut out = json!({
        "id": format!("q{index}"),
        "question": question.question,
        "multi": question.multi,
        "options": options,
    });
    let mut meta = json!({ "required": live.required, "allowCustom": live.allow_custom });
    if !live.initial_options.is_empty() {
        let initial: Vec<usize> = live
            .initial_options
            .iter()
            .map(|&option| at(option))
            .collect();
        meta["initialOptions"] = json!(initial);
    }
    if live.is_card {
        meta["card"] = json!(true);
    }
    if live.is_select {
        meta["select"] = json!(true);
    }
    if let Some(field) = live.text {
        if !field.initial.is_empty() {
            meta["initialText"] = json!(field.initial);
        }
        match field.kind.as_str() {
            "password" => meta["secret"] = json!(true),
            "textarea" => meta["multiline"] = json!(true),
            "text" => {}
            kind => meta["kind"] = json!(kind),
        }
        let [min, max] = &field.range;
        for (key, value) in [
            ("placeholder", &field.placeholder),
            ("min", min),
            ("max", max),
        ] {
            if !value.is_empty() {
                meta[key] = json!(value);
            }
        }
        for (key, value) in [
            ("minLength", field.min_length),
            ("maxLength", field.max_length),
        ] {
            if let Some(value) = value {
                meta[key] = json!(value);
            }
        }
    }
    out["form"] = meta;
    if is_styled(&live.content.title) {
        out["title"] = json!(live.content.title);
    }
    put_blocks(&mut out, "before", &live.content.before);
    put_blocks(&mut out, "blocks", &live.content.blocks);
    put_blocks(&mut out, "after", &live.content.after);
    if let Some(recommended) = question.recommended {
        out["recommended"] = json!(at(recommended));
    }
    out
}

fn option(choice: &Choice) -> Value {
    let mut out = json!({ "label": choice.label });
    if is_styled(&choice.spans) {
        out["title"] = json!(choice.spans);
    }
    if let Some(group) = &choice.group {
        out["group"] = json!(group);
    }
    if choice.disabled {
        out["disabled"] = json!(true);
    }
    put_blocks(&mut out, "before", &choice.before);
    put_blocks(&mut out, "blocks", &choice.blocks);
    out
}

fn is_styled(spans: &[Span]) -> bool {
    spans.iter().any(|span| span.style != Style::default())
}

fn put_blocks(out: &mut Value, key: &str, blocks: &[Block]) {
    if !blocks.is_empty() {
        out[key] = json!(blocks);
    }
}

/// Translate an `answers` reply already checked against the phone's questions.
/// Required fields and other form constraints are checked here, before a pipe
/// handoff could make omp reject the tool call. Cancellation needs no mapping.
pub(super) fn submit(form: &Form, reply: &Value) -> Result<Value, String> {
    let answers = reply
        .get("answers")
        .and_then(Value::as_array)
        .ok_or_else(|| "every question needs an answer".to_string())?;
    let answers: Vec<FormAnswer<'_>> = answers
        .iter()
        .map(|answer| FormAnswer {
            selected: answer
                .get("selectedOptions")
                .and_then(Value::as_array)
                .map(|labels| labels.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default(),
            custom: answer.get("customInput").and_then(Value::as_str),
        })
        .collect();
    let data = form.data(&answers)?;
    let mut response = json!({ "type": "extension_ui_response", "id": reply["id"] });
    response["data"] = Value::Object(data);
    Ok(response)
}
