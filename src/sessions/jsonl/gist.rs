//! One plain line for what an agent wrote: the first sentence, without its Markdown.
//!
//! The chat list shows it under a title, where some 45 characters fit. The start of
//! the text itself did not do: it was a heading, a code fence, or the tag and the
//! braces that a scheduled run writes for the program that reads it.

/// Longer than a phone is wide, for a tablet and a screen reader.
const MAX_CHARS: usize = 120;
/// "Done." says too little, so the sentence after it comes along.
const MIN_CHARS: usize = 24;
/// The first sentence is in here, or it is not one.
const LOOK_AT_BYTES: usize = 4096;

/// `None` when `text` holds nothing that a person would read.
pub fn gist(text: &str) -> Option<String> {
    let mut end = text.len().min(LOOK_AT_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let text = super::without_block_markers(&text[..end]);
    let mut heading = None;
    let mut said = String::new();
    let mut fenced = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with("```") || line.starts_with("~~~") {
            fenced = !fenced;
            if said.is_empty() {
                continue;
            }
            break;
        }
        if fenced {
            continue;
        }
        let line = match line.strip_prefix("<<<") {
            Some(tagged) => tagged.trim_start_matches(|c: char| !c.is_whitespace()),
            None => line,
        }
        .trim_start();
        if line.starts_with('{') {
            return headline(&text).map(|found| cut(&found));
        }
        if let Some(title) = line.strip_prefix('#') {
            heading.get_or_insert_with(|| title.trim_start_matches('#').trim().to_owned());
            continue;
        }
        let item = without_list_mark(line);
        // The end of the paragraph, or the next item of a list.
        let ends = line.is_empty() || item.len() != line.len();
        if ends && !said.is_empty() {
            break;
        }
        // A table, a rule or a comment has no sentence in it.
        if line.starts_with(['|', '<']) || !item.contains(char::is_alphanumeric) {
            continue;
        }
        if !said.is_empty() {
            said.push(' ');
        }
        said.push_str(item);
    }
    let said = plain(&said);
    let said = if said.is_empty() {
        plain(&heading?)
    } else {
        said
    };
    (!said.is_empty()).then(|| cut(first_sentence(&said)))
}

/// What a message that is JSON calls itself.
fn headline(json: &str) -> Option<String> {
    ["\"headline\"", "\"title\"", "\"summary\""]
        .iter()
        .find_map(|key| {
            let value = json.split_once(key)?.1.trim_start().strip_prefix(':')?;
            // The rest can be cut off, so only the string itself is parsed.
            let mut read = serde_json::Deserializer::from_str(value).into_iter::<String>();
            read.next()?.ok()
        })
        .filter(|found| !found.trim().is_empty())
}

fn without_list_mark(line: &str) -> &str {
    let number = line.trim_start_matches(|c: char| c.is_ascii_digit());
    let marks = if number.len() < line.len() {
        [". ", ") ", ""]
    } else {
        ["- ", "* ", "> "]
    };
    marks
        .iter()
        .filter(|mark| !mark.is_empty())
        .find_map(|mark| number.strip_prefix(mark))
        .map_or(line, str::trim_start)
}

/// Links become their words; marks of emphasis and code go. `_` stays: it is in more
/// file names than in emphasis.
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        let link = rest.strip_prefix("![").or_else(|| rest.strip_prefix('['));
        if let Some((words, after)) = link.and_then(|link| link.split_once("]("))
            && !words.contains('[')
            && let Some((_, after)) = after.split_once(')')
        {
            out.push_str(&words.replace(['*', '`', '~'], ""));
            rest = after;
            continue;
        }
        if !matches!(c, '*' | '`' | '~') {
            out.push(c);
        }
        rest = &rest[c.len_utf8()..];
    }
    super::collapse_ws(&out)
}

fn first_sentence(text: &str) -> &str {
    for (count, (at, c)) in text.char_indices().enumerate() {
        if count + 1 < MIN_CHARS || !matches!(c, '.' | '!' | '?') {
            continue;
        }
        let after = &text[at + 1..];
        // "e.g. a file" and "19.8.9" go on.
        let next = after.strip_prefix(' ').and_then(|next| next.chars().next());
        if next.is_some_and(|next| !next.is_lowercase()) {
            return &text[..=at];
        }
    }
    text
}

fn cut(text: &str) -> String {
    let text = text.trim_end_matches([':', ' ']);
    match text.char_indices().nth(MAX_CHARS) {
        Some((at, _)) => format!("{}…", text[..at].trim_end()),
        None => text.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn is(text: &str, expected: &str) {
        assert_eq!(gist(text).as_deref(), Some(expected), "{text}");
    }

    #[test]
    fn a_reply_becomes_its_first_sentence() {
        is(
            "**The update is live, and your phone has been on it since 12:37.** The recording looks healthy.",
            "The update is live, and your phone has been on it since 12:37.",
        );
        is("Uploads are 3× faster", "Uploads are 3× faster");
        is(
            "Pulse runs omp 19.8.9 now, e.g. on the phone. Next: tests.",
            "Pulse runs omp 19.8.9 now, e.g. on the phone.",
        );
        is(
            "See [the pull request](https://x.test/33) and `app_state.rs` for it",
            "See the pull request and app_state.rs for it",
        );
        is(
            "Two lines of\none paragraph\n\nand another",
            "Two lines of one paragraph",
        );
    }

    #[test]
    fn a_word_alone_takes_the_next_sentence_along() {
        is(
            "**Sorted. ARN can now deploy without you.**\n- Sav has access",
            "Sorted. ARN can now deploy without you.",
        );
        is("Done.", "Done.");
    }

    #[test]
    fn what_is_not_a_sentence_is_passed_over() {
        is(
            "## Summary\n\n- First thing done\n- Second",
            "First thing done",
        );
        is("```sh\nnpm test\n```\nAll 40 pass", "All 40 pass");
        is(
            "| a | b |\n|---|---|\n\nThe table is above",
            "The table is above",
        );
        is(":::note\nRestart omp once\n:::", "Restart omp once");
        is("## Only a heading", "Only a heading");
        is("Here is what changed:\n\n1. This", "Here is what changed");
        for nothing in ["", " \n", "---", "```\ncode\n```", "{\"a\": 1}"] {
            assert_eq!(gist(nothing), None, "{nothing}");
        }
    }

    #[test]
    fn a_message_for_a_program_is_known_by_its_headline() {
        is(
            "<<<BRIEF {\"headline\":\"Reconcile 8 \\\"RSM\\\" hours\",\"lines\":[\"Cyntia",
            "Reconcile 8 \"RSM\" hours",
        );
        is("{\n  \"title\": \"Nightly run\"\n}", "Nightly run");
        is(
            "<<<PROPOSAL\nShorter drafts by default",
            "Shorter drafts by default",
        );
    }

    #[test]
    fn a_long_text_is_cut_between_characters() {
        let long = gist(&"é".repeat(5000)).unwrap();
        assert_eq!(long.chars().count(), MAX_CHARS + 1);
        assert!(long.ends_with('…'));
    }
}
