//! A question in plain words, for where the phone cannot draw it: a
//! notification, and Director, which reads and answers on someone's behalf.

use serde_json::Value;

use crate::sessions::jsonl::ask_form::content::{self, Block};

fn blocks(value: &Value, key: &str) -> Vec<Block> {
    content::from_wire(value.get(key))
}

fn text_at<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("").trim()
}

fn list<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn push(out: &mut String, line: &str) {
    let line = line.trim();
    if !line.is_empty() {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line);
    }
}

fn options(question: &Value, out: &mut String) {
    for option in list(question, "options") {
        push(out, &content::text(&blocks(option, "before")));
        let mut line = format!("- {}", text_at(option, "label"));
        if option.get("disabled").and_then(Value::as_bool) == Some(true) {
            line.push_str(" (cannot be picked)");
        }
        push(out, &line);
        push(out, text_at(option, "description"));
        push(out, &content::text(&blocks(option, "blocks")));
    }
}

/// All of a request: what the agent wrote, each question and its choices.
pub fn whole(request: &Value) -> String {
    let mut out = String::new();
    for key in ["title", "message"] {
        push(&mut out, text_at(request, key));
    }
    for question in list(request, "questions") {
        push(&mut out, &content::text(&blocks(question, "before")));
        push(&mut out, text_at(question, "header"));
        push(&mut out, text_at(question, "question"));
        push(&mut out, &content::text(&blocks(question, "blocks")));
        options(question, &mut out);
        push(&mut out, &content::text(&blocks(question, "after")));
    }
    for option in list(request, "options").filter_map(Value::as_str) {
        push(&mut out, &format!("- {option}"));
    }
    push(&mut out, &content::text(&blocks(request, "after")));
    out
}

/// The addresses of the pictures a request shows, as written.
pub fn pictures(request: &Value) -> Vec<String> {
    let mut all = blocks(request, "after");
    for question in list(request, "questions") {
        all.extend(
            ["before", "blocks", "after"]
                .iter()
                .flat_map(|key| blocks(question, key)),
        );
        for option in list(question, "options") {
            all.extend(
                ["before", "blocks"]
                    .iter()
                    .flat_map(|key| blocks(option, key)),
            );
        }
    }
    let mut sources = Vec::new();
    content::image_sources(&all, &mut sources);
    sources.into_iter().map(str::to_owned).collect()
}

/// What a notification says for a request.
pub struct Notice {
    pub text: String,
    /// The text is all there is to know before answering. Only then may the
    /// notification offer the answers themselves.
    pub is_whole: bool,
}

/// The question first, since a notification may show one line, then why it is
/// asked, in at most `max` bytes.
pub fn notice(request: &Value, question: &str, max: usize) -> Notice {
    let mut text = question.to_owned();
    let mut is_whole = true;
    let mut say = |more: &str| push(&mut text, more);
    let asked: Vec<&Value> = list(request, "questions").collect();
    if let Some(first) = asked.first() {
        let around: Vec<Block> = ["before", "blocks", "after"]
            .iter()
            .flat_map(|key| blocks(first, key))
            .chain(blocks(request, "after"))
            .collect();
        is_whole = asked.len() == 1
            && around.iter().all(Block::is_plain)
            && list(first, "options").all(|option| {
                ["before", "blocks", "description", "preview", "disabled"]
                    .iter()
                    .all(|key| option.get(*key).is_none_or(Value::is_null))
            });
        say(text_at(first, "header"));
        say(&content::text(&around));
        if asked.len() > 1 {
            say(&match asked.len() - 1 {
                1 => "And 1 more question".to_owned(),
                more => format!("And {more} more questions"),
            });
        }
    } else {
        // omp's field-by-field ask puts the form's context in the title, over
        // the question; a confirmation has its own message.
        let title = text_at(request, "title");
        say(title.strip_suffix(question).unwrap_or(title));
        say(text_at(request, "message"));
    }
    if text.len() > max {
        let mut end = max.saturating_sub('…'.len_utf8());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        // Not in the middle of a word, unless it is one long one.
        if let Some(space) = text[..end].rfind(char::is_whitespace)
            && end - space < 40
        {
            end = space;
        }
        text.truncate(text[..end].trim_end().len());
        text.push('…');
        is_whole = false;
    }
    Notice { text, is_whole }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn form(html: &str) -> Value {
        crate::omp::form_dialog::project(&crate::sessions::jsonl::ask_form::parse(html)).unwrap()
    }

    #[test]
    fn a_notice_leads_with_the_question_and_says_why() {
        let request = form(
            "<form><p>Wireless debugging is <b>off</b>.</p><fieldset><legend>Is it on?</legend>\
             <label><input type=radio name=a value=y> Yes</label>\
             <label><input type=radio name=a value=n> No</label></fieldset></form>",
        );
        let whole = notice(&request, "Is it on?", 1000);
        assert_eq!(whole.text, "Is it on?\nWireless debugging is off.");
        assert!(whole.is_whole);
        let cut = notice(&request, "Is it on?", 24);
        assert_eq!(cut.text, "Is it on?\nWireless…");
        assert!(!cut.is_whole, "answering needs what was cut");
    }

    #[test]
    fn a_notice_that_leaves_something_out_is_not_whole() {
        for around in [
            "<img src=shot.png alt=Shot>",
            "<table><tr><td>a</td><td>b</td></tr></table>",
            "<pre>diff</pre>",
        ] {
            let request = form(&format!(
                "<form>{around}<p>Keep it?</p><input type=checkbox name=k></form>"
            ));
            assert!(!notice(&request, "Keep it?", 1000).is_whole, "{around}");
        }
        let two =
            form("<form><label>A <input name=a></label><label>B <input name=b></label></form>");
        let two = notice(&two, "A", 1000);
        assert_eq!(two.text, "A\nAnd 1 more question");
        assert!(!two.is_whole);
        let described = json!({"questions": [{"id": "q", "question": "Which?",
            "options": [{"label": "A", "description": "Costs money"}]}]});
        assert!(!notice(&described, "Which?", 1000).is_whole);
    }

    #[test]
    fn older_asks_and_confirmations_keep_their_context() {
        let field = json!({"title": "Deploy plan\nstaging first\n\nWhich region?"});
        assert_eq!(
            notice(&field, "Which region?", 1000).text,
            "Which region?\nDeploy plan\nstaging first"
        );
        let confirm = json!({"title": "Delete it?", "message": "42 files"});
        assert_eq!(
            notice(&confirm, "Delete it?", 1000).text,
            "Delete it?\n42 files"
        );
    }

    #[test]
    fn the_whole_question_reads_in_order() {
        let request = form(
            "<form><p>Two ways.</p><fieldset><legend>Which?</legend><p>Both work.</p>\
             <label><input type=radio name=a value=x> X<br>Fast</label>\
             <label><input type=radio name=a value=y disabled> Y</label></fieldset><p>Thanks.</p></form>",
        );
        assert_eq!(
            whole(&request),
            "Two ways.\nWhich?\nBoth work.\n- X\nFast\n- Y (cannot be picked)\nThanks."
        );
    }
}
