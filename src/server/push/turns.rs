//! What a finished turn says on a lock screen: the agent's reply as one plain
//! line.

use super::*;

/// Flatten an assistant message's content to a single short line.
/// Strips markdown so the notification shade (plain BigTextStyle/MessagingStyle)
/// never shows literal `**`, `` ` ``, `#` etc.
pub fn summarise_assistant(message: &serde_json::Value) -> Option<String> {
    let content = message.get("content")?;
    let mut text = String::new();
    if let Some(s) = content.as_str() {
        text.push_str(s);
    } else if let Some(parts) = content.as_array() {
        for part in parts {
            if part.get("type").and_then(|t| t.as_str()) == Some("text")
                && let Some(s) = part.get("text").and_then(|t| t.as_str())
            {
                text.push_str(s);
            }
        }
    }
    let flat = crate::sessions::jsonl::without_block_markers(&text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = flat.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = strip_notify_markup(trimmed);
    let trimmed2 = stripped.trim();
    if trimmed2.is_empty() {
        return None;
    }
    let mut out: String = trimmed2.chars().take(NOTIFY_BODY_MAX).collect();
    if trimmed2.chars().count() > NOTIFY_BODY_MAX {
        out.push('…');
    }
    Some(out)
}

/// Strip markdown markup for notification payloads — notifications render as
/// plain text (BigTextStyle / MessagingStyle), so `**bold**`, `` `code` ``,
/// `# heading`, `> quote`, `[text](url)` etc. must be flattened. This is
/// intentionally small and dependency-free; it covers the tokens the agent
/// actually emits in summaries (bold, inline code, code fences, headings,
/// links) without pulling in a markdown parser.
pub fn strip_notify_markup(s: &str) -> String {
    // `_` is intentionally absent: underscores are never stripped, so a
    // string carrying only underscores skips the walk entirely.
    if !s
        .chars()
        .any(|c| matches!(c, '*' | '`' | '~' | '#' | '>' | '['))
    {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '`' => {
                while chars.peek() == Some(&'`') {
                    chars.next();
                }
            }
            // Bold/italic runs only: a lone `*` is arithmetic (`2 * 3`), not
            // markup. `*italic*` survives — conservative direction.
            '*' => {
                if chars.peek() == Some(&'*') {
                    while chars.peek() == Some(&'*') {
                        chars.next();
                    }
                } else {
                    out.push(c);
                }
            }
            // Underscores are NEVER stripped: snake_case (`omp_store.ts`),
            // dunder (`__init__`) and ~/paths render literally, and they
            // dwarf emphasis usage in agent summaries. Same for lone `~`.
            '_' => {
                out.push(c);
            }
            '~' => {
                if chars.peek() == Some(&'~') {
                    while chars.peek() == Some(&'~') {
                        chars.next();
                    }
                } else {
                    out.push(c);
                }
            }
            // Headings and quotes only at LINE starts: `#`/`>` after a space
            // mid-line is `fixed #42` / `count > 0`, not markup. (The old
            // check treated any space as line start, and the summariser
            // collapses whitespace first, so it fired almost everywhere.)
            '#' | '>' => {
                let at_line_start = out.is_empty() || out.ends_with('\n');
                if at_line_start {
                    if chars.peek() == Some(&' ') {
                        chars.next();
                    }
                } else {
                    out.push(c);
                }
            }
            '[' => {
                let mut link_text = String::new();
                let mut found_close = false;
                for nc in chars.by_ref() {
                    if nc == ']' {
                        found_close = true;
                        break;
                    }
                    link_text.push(nc);
                }
                if found_close {
                    if chars.peek() == Some(&'(') {
                        chars.next();
                        let mut depth = 1usize;
                        for nc in chars.by_ref() {
                            if nc == '(' {
                                depth += 1;
                            } else if nc == ')' {
                                depth -= 1;
                                if depth == 0 {
                                    break;
                                }
                            }
                        }
                        out.push_str(&strip_notify_markup(&link_text));
                    } else {
                        out.push('[');
                        out.push_str(&link_text);
                        out.push(']');
                    }
                } else {
                    out.push('[');
                    out.push_str(&link_text);
                }
            }
            _ => out.push(c),
        }
    }
    let lines: Vec<String> = out
        .lines()
        .map(|line| {
            let t = line.trim_start();
            let stripped = if t.starts_with("- ") || t.starts_with("* ") {
                &t[2..]
            } else {
                t
            };
            stripped.to_string()
        })
        .collect();
    let joined = if lines.len() > 1 {
        lines
            .join(" ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        lines.join(" ")
    };
    joined.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::push;

    #[test]
    fn strip_markup_preserves_filenames_and_comparisons() {
        // Filenames and comparisons are the most common notification
        // content: the shade must show text that is right, not merely
        // unstyled.
        assert_eq!(
            strip_notify_markup("updated src/omp_store.ts"),
            "updated src/omp_store.ts"
        );
        assert_eq!(
            strip_notify_markup("__init__.py created"),
            "__init__.py created"
        );
        assert_eq!(
            strip_notify_markup("in ~/Coding/omp-pulse"),
            "in ~/Coding/omp-pulse"
        );
        assert_eq!(
            strip_notify_markup("count > 0 after fix"),
            "count > 0 after fix"
        );
        assert_eq!(strip_notify_markup("fixed #42"), "fixed #42");
        assert_eq!(strip_notify_markup("2 * 3"), "2 * 3");
    }

    #[test]
    fn strip_markup_flattens_real_markup() {
        assert_eq!(strip_notify_markup("**done**"), "done");
        assert_eq!(strip_notify_markup("`code`"), "code");
        assert_eq!(strip_notify_markup("# Heading"), "Heading");
        assert_eq!(strip_notify_markup("[text](http://x)"), "text");
    }

    #[test]
    fn summarise_assistant_reads_text_parts_and_ignores_the_rest() {
        // Thinking and tool blocks must never reach a lock screen.
        let msg = serde_json::json!({
            "content": [
                { "type": "thinking", "thinking": "SECRET REASONING" },
                { "type": "text", "text": "Done." },
                { "type": "toolCall", "id": "c1", "name": "bash" },
                { "type": "text", "text": " Tests pass." },
            ]
        });
        assert_eq!(
            push::summarise_assistant(&msg).as_deref(),
            Some("Done. Tests pass.")
        );
    }

    #[test]
    fn summarise_assistant_accepts_bare_string_content() {
        let msg = serde_json::json!({ "content": "Just a string" });
        assert_eq!(
            push::summarise_assistant(&msg).as_deref(),
            Some("Just a string")
        );
    }

    #[test]
    fn summarise_assistant_collapses_whitespace_to_one_line() {
        let msg = serde_json::json!({ "content": "line one\n\n  line   two\t" });
        assert_eq!(
            push::summarise_assistant(&msg).as_deref(),
            Some("line one line two")
        );
    }

    #[test]
    fn summarise_assistant_reads_rich_blocks_as_plain_text() {
        let msg = serde_json::json!({ "content":
            "Faster now.\n\n:::stats\n- 240 → 61 ms · latency\n:::\n:::warning Before shipping\nRerun e2e.\n:::\n> [!NOTE] Slow disk\nUses std::env." });
        assert_eq!(
            push::summarise_assistant(&msg).as_deref(),
            Some(
                "Faster now. - 240 → 61 ms · latency Before shipping Rerun e2e. Slow disk Uses std::env."
            )
        );
    }

    #[test]
    fn summarise_assistant_truncates_and_marks_it() {
        let long = "x".repeat(push::NOTIFY_BODY_MAX + 50);
        let msg = serde_json::json!({ "content": long });
        let out = push::summarise_assistant(&msg).expect("some text");
        assert_eq!(
            out.chars().count(),
            push::NOTIFY_BODY_MAX + 1,
            "body plus the ellipsis"
        );
        assert!(out.ends_with('…'));
    }

    #[test]
    fn summarise_assistant_declines_when_there_is_nothing_to_say() {
        // A turn that produced only tool calls has no readable text, and the
        // caller must fall back rather than push an empty body.
        let msg = serde_json::json!({ "content": [{ "type": "toolCall", "id": "c1" }] });
        assert_eq!(push::summarise_assistant(&msg), None);
        let blank = serde_json::json!({ "content": "   \n  " });
        assert_eq!(push::summarise_assistant(&blank), None);
    }
}
