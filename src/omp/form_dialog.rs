//! Translate omp's native HTML dialogs to the phone's existing question sheet
//! and map checked answers back to values keyed by form control name.

use serde_json::{Value, json};

use crate::sessions::jsonl::ask_form::{self, Form, FormAnswer, SvgBlock};

pub(super) const METHOD: &str = "form";

/// Project the controls into one `ask` using the native request id and timeout.
/// Keep the parsed form on the daemon: the phone neither renders raw HTML nor
/// needs the names and values of hidden fields. A form without questions is
/// not offered on the phone.
pub(super) fn open(frame: &Value, id: &str) -> Option<(Value, Form)> {
    let form = ask_form::parse(frame.get("html").and_then(Value::as_str)?);
    let questions: Vec<Value> = form
        .live_questions()
        .enumerate()
        .map(|(index, live)| {
            let question = live.question;
            let options: Vec<Value> = question
                .options
                .iter()
                .map(|label| json!({ "label": label }))
                .collect();
            let mut out = json!({
                "id": format!("q{index}"),
                "question": question.question,
                "multi": question.multi,
            });
            out["options"] = Value::Array(options);
            let mut meta = json!({ "required": live.required, "allowCustom": live.allow_custom });
            if !live.initial_options.is_empty() {
                meta["initialOptions"] = json!(live.initial_options);
            }
            if let Some(initial) = live.initial_text {
                meta["initialText"] = json!(initial);
            }
            if live.secret {
                meta["secret"] = json!(true);
            }
            if live.multiline {
                meta["multiline"] = json!(true);
            }
            out["form"] = meta;
            if !live.images.is_empty() {
                out["blocks"] = live.images.iter().map(block).collect();
            }
            if let Some(recommended) = question.recommended {
                out["recommended"] = json!(recommended);
            }
            out
        })
        .collect();
    if questions.is_empty() {
        return None;
    }
    let mut request = json!({
        "type": "extension_ui_request",
        "id": id,
        "method": "ask",
    });
    request["questions"] = Value::Array(questions);
    if let Some(timeout) = frame.get("timeout") {
        request["timeout"] = timeout.clone();
    }
    Some((request, form))
}

/// A typed picture block. The phone draws `svg` only as an `<img>` and shows
/// `label` as literal text.
fn block(image: &SvgBlock) -> Value {
    json!({ "type": "svg", "svg": image.svg, "label": image.label })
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
