//! What a chat has been about: each thing the user asked and what the agent
//! said at the end of that turn, without the work in between.
//!
//! Director used to read a chat through its last 40 transcript lines, with
//! every request cut to 240 characters. In a long autonomous run that is one
//! turn's tool calls: the goal, the corrections and the end of the last reply
//! were all missing, and its advice was wrong for that reason.

use super::resume::FoldCache;
use super::{iso_utc_ms, stable_revision, user_turn_text};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::borrow::Cow;
use std::path::Path;

/// Turns kept word for word (up to the limits below). Older ones keep their
/// openings, which is what says how the goal moved.
const FULL_TURNS: usize = 60;
const REQUEST_CHARS: usize = 8_000;
const REPLY_CHARS: usize = 14_000;
const OLD_REQUEST_CHARS: usize = 1_200;
const OLD_REPLY_CHARS: usize = 400;

/// One request and how the agent's work on it ended.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryTurn {
    /// When the user sent it (epoch ms).
    pub at: Option<i64>,
    pub request: String,
    /// The last thing the agent said in this turn; empty when it said nothing.
    pub reply: String,
    pub reply_at: Option<i64>,
    pub tool_calls: u32,
    pub tool_errors: u32,
}

#[derive(Debug, Clone, Default)]
struct Story {
    turns: Vec<StoryTurn>,
    /// For each turn, hashes of the ids of its entries: where a later request
    /// that goes back to an earlier point (an edited message) hangs on.
    entries: Vec<Vec<u64>>,
}

/// The fields that decide what a line is. The rest of the line is skipped, not
/// built: tool results are most of a file's bytes and none of its story.
#[derive(Deserialize)]
struct Head<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Cow<'a, str>,
    #[serde(borrow, default)]
    id: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    message: Option<MessageHead<'a>>,
}

#[derive(Deserialize)]
struct MessageHead<'a> {
    #[serde(borrow, default)]
    role: Option<Cow<'a, str>>,
    #[serde(default, rename = "isError")]
    is_error: Option<bool>,
}

impl Story {
    fn line(&mut self, line: &[u8]) {
        let Ok(head) = serde_json::from_slice::<Head>(line) else {
            return;
        };
        let id = head.id.as_deref().map(|id| stable_revision(id.as_bytes()));
        let role = head.message.as_ref().and_then(|m| m.role.as_deref());
        let failed = head.message.as_ref().and_then(|m| m.is_error) == Some(true);
        match (&*head.kind, role) {
            ("message", Some("user")) | ("custom_message", _) => {
                if let Ok(entry) = serde_json::from_slice::<Value>(line)
                    && let Some(request) = user_turn_text(&entry)
                {
                    self.request(&entry, &request);
                }
            }
            ("message", Some("assistant")) => {
                if let Ok(entry) = serde_json::from_slice::<Value>(line) {
                    self.reply(&entry);
                }
            }
            ("message", Some("toolResult")) if failed => {
                if let Some(turn) = self.turns.last_mut() {
                    turn.tool_errors += 1;
                }
            }
            _ => {}
        }
        if let (Some(id), Some(entries)) = (id, self.entries.last_mut()) {
            entries.push(id);
        }
    }

    fn request(&mut self, entry: &Value, text: &str) {
        // An edited message hangs on an earlier entry: what came after that
        // one is no longer part of the chat.
        if let Some(parent) = entry.get("parentId").and_then(Value::as_str) {
            let parent = stable_revision(parent.as_bytes());
            let onto = self.entries.iter().rposition(|ids| ids.contains(&parent));
            if let Some(at) = onto {
                self.turns.truncate(at + 1);
                self.entries.truncate(at + 1);
            }
        }
        self.entries.push(Vec::new());
        self.turns.push(StoryTurn {
            at: written(entry),
            request: clip(text.trim(), REQUEST_CHARS),
            ..StoryTurn::default()
        });
        if let Some(old) = self.turns.len().checked_sub(FULL_TURNS + 1)
            && old > 0
        {
            let old = &mut self.turns[old];
            old.request = clip(&old.request, OLD_REQUEST_CHARS);
            old.reply = clip(&old.reply, OLD_REPLY_CHARS);
        }
    }

    fn reply(&mut self, entry: &Value) {
        let Some(turn) = self.turns.last_mut() else {
            return;
        };
        let content = entry.pointer("/message/content");
        if let Some(parts) = content.and_then(Value::as_array) {
            let calls = parts
                .iter()
                .filter(|part| {
                    matches!(
                        part.get("type").and_then(Value::as_str),
                        Some("toolCall" | "tool_use")
                    )
                })
                .count();
            turn.tool_calls = turn
                .tool_calls
                .saturating_add(u32::try_from(calls).unwrap_or(u32::MAX));
        }
        if let Some(text) = super::concat_text_blocks(content)
            && !text.trim().is_empty()
        {
            turn.reply = clip(text.trim(), REPLY_CHARS);
            turn.reply_at = written(entry);
        }
    }
}

fn written(entry: &Value) -> Option<i64> {
    entry
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(iso_utc_ms)
        .map(|ms| ms as i64)
}

/// At most `max` characters: a third from the start and the rest from the
/// end, where a reply says what it concluded and what it needs.
fn clip(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_owned();
    }
    let head = max / 3;
    let start: String = text.chars().take(head).collect();
    let end: String = text.chars().skip(count - (max - head)).collect();
    format!("{start}\n[... {} characters cut ...]\n{end}", count - max)
}

/// The turns of a chat, oldest first. A missing file has none.
pub fn read_story(path: &Path) -> Vec<StoryTurn> {
    static FOLDS: FoldCache<Story> = FoldCache::new(8);
    FOLDS.with(path, |fold| {
        let Ok(tail) = fold.advance(path, |story, line, _| story.line(line)) else {
            return Vec::new();
        };
        let Some(tail) = tail else {
            return fold.state.turns.clone();
        };
        // Still being written, so it is not folded: read into a copy.
        let mut story = fold.state.clone();
        story.line(&tail);
        story.turns
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::jsonl::tests::scratch;

    fn user(id: &str, parent: &str, text: &str) -> String {
        serde_json::json!({"type":"message","id":id,"parentId":parent,"timestamp":"2026-12-16T01:00:00.000Z",
            "message":{"role":"user","content":[{"type":"text","text":text}]}})
        .to_string()
    }

    fn agent(id: &str, parent: &str, text: &str) -> String {
        serde_json::json!({"type":"message","id":id,"parentId":parent,"timestamp":"2026-12-16T01:02:00.000Z",
            "message":{"role":"assistant","content":[{"type":"text","text":text},{"type":"toolCall","name":"bash"}]}})
        .to_string()
    }

    #[test]
    fn a_turn_is_the_request_and_the_last_thing_said() {
        let failed = serde_json::json!({"type":"message","id":"r","parentId":"b",
            "message":{"role":"toolResult","isError":true,"content":[{"type":"text","text":"no"}]}});
        let path = scratch(
            "story-turns",
            &[
                user("a", "", "Make it 100x faster"),
                agent("b", "a", "Looking."),
                failed.to_string(),
                agent("c", "r", "It is 40x faster. Shall I go on?"),
                user("d", "c", "Prove it"),
            ]
            .join("\n"),
        );
        let story = read_story(&path);
        assert_eq!(story.len(), 2);
        assert_eq!(story[0].request, "Make it 100x faster");
        assert_eq!(story[0].reply, "It is 40x faster. Shall I go on?");
        assert_eq!((story[0].tool_calls, story[0].tool_errors), (2, 1));
        assert!(story[0].reply_at > story[0].at);
        // The last line has no newline yet and still counts.
        assert_eq!(
            (story[1].request.as_str(), story[1].reply.as_str()),
            ("Prove it", "")
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn an_edited_message_replaces_what_followed_the_first_one() {
        let path = scratch(
            "story-branch",
            &[
                user("a", "", "Start"),
                agent("b", "a", "Started."),
                user("c", "b", "Use JSON"),
                agent("d", "c", "Used JSON."),
                user("e", "b", "Find the best format"),
                agent("f", "e", "TOML."),
            ]
            .join("\n"),
        );
        let requests: Vec<_> = read_story(&path)
            .into_iter()
            .map(|turn| turn.request)
            .collect();
        assert_eq!(requests, ["Start", "Find the best format"]);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_long_reply_keeps_its_end() {
        let text = format!("{}What do you want next?", "word ".repeat(9_000));
        let path = scratch(
            "story-long",
            &[user("a", "", "Go"), agent("b", "a", &text)].join("\n"),
        );
        let reply = &read_story(&path)[0].reply;
        assert!(reply.chars().count() < REPLY_CHARS + 60);
        assert!(reply.ends_with("What do you want next?"));
        assert!(reply.contains("characters cut"));
        let _ = std::fs::remove_file(&path);
    }
}
