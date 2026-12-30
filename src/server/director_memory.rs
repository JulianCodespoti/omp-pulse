//! Approved rules for Director and omp, and proposals with evidence and history.
//!
//! One append-only file, `<state dir>/director/memory.jsonl`. A line holds a
//! rule as it stood after one change, so the newest line of a rule is the
//! rule, the lines before it are its history, and undoing is appending an
//! older one. Nothing is ever rewritten.
//!
//! INVARIANT: only the person can put a rule into force. A verified quotation
//! is evidence for a suggestion, never consent. Even a word-for-word match
//! ("I work for X") can be a hypothetical, an example or someone else's words.

pub mod publish;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

/// Characters of all rules in force together. Past it a save is refused
/// and says so. Silently dropping the oldest rule can lose the most important one.
const RULES_CHARS: usize = 6_000;
const RULE_COUNT: usize = 30;
const FACT_AGE_MS: u64 = 90 * 86_400_000;
const TEXT_CHARS: usize = 600;
const NOTE_CHARS: usize = 500;
const QUOTE_CHARS: usize = 600;
/// Suggestions waiting for an answer. More is a chore, not a check.
const SUGGESTIONS: usize = 8;

static WRITES: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    /// In force within its audience, unless the confirmation period ran out.
    Active,
    /// Director's idea. It changes nothing until the person agrees.
    Suggested,
    /// Turned down. Kept so that it is not suggested again.
    Dismissed,
    Removed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Author {
    You,
    Director,
}

/// What a rule is about, which is also how the phone groups them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// How to write to an agent for them.
    #[default]
    Prompting,
    /// How to work with and talk to them.
    You,
    /// Something true that no chat says.
    Fact,
}

/// Old entries were meant for Director. Never broaden their audience on upgrade.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    #[default]
    Director,
    All,
    Files,
    Text,
}

/// Where the words came from.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// When they were written (epoch ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
}

/// A rule after one change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    /// Position in the file, from 1: names this version.
    pub seq: u64,
    pub id: String,
    pub state: State,
    /// Who made this change, and when (epoch ms).
    pub by: Author,
    pub changed: u64,
    #[serde(default)]
    pub kind: Kind,
    #[serde(default)]
    pub scope: Scope,
    /// An edit/write glob or a literal phrase in generated prose.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub trigger: String,
    /// Computed on read, never accepted as a reason to resume an old fact.
    #[serde(
        default,
        skip_deserializing,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub needs_check: bool,
    pub text: String,
    /// When it applies, and when it does not.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub when: String,
    /// Why it is worth having, with the evidence.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub why: String,
    /// The person's own words behind it.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub quote: String,
    #[serde(default)]
    pub source: Source,
}

impl Rule {
    pub fn applies(&self) -> bool {
        self.state == State::Active && !self.needs_check
    }

    fn due(&self, now: u64) -> bool {
        self.state == State::Active
            && self.kind == Kind::Fact
            && now.saturating_sub(self.changed) >= FACT_AGE_MS
    }
}

/// What a caller wants a rule to say. Absent fields stay as they are.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Wording {
    pub scope: Option<Scope>,
    pub trigger: Option<String>,
    pub text: Option<String>,
    pub kind: Option<Kind>,
    pub when: Option<String>,
    pub why: Option<String>,
    pub quote: Option<String>,
}

/// Every version of every rule, oldest first.
#[derive(Debug, Default)]
pub struct Memory {
    pub changes: Vec<Rule>,
}

impl Memory {
    /// The newest version of each rule, in the order the rules were made.
    pub fn rules(&self) -> Vec<&Rule> {
        let mut newest: BTreeMap<&str, (usize, &Rule)> = BTreeMap::new();
        for (at, rule) in self.changes.iter().enumerate() {
            newest
                .entry(&rule.id)
                .and_modify(|(_, known)| *known = rule)
                .or_insert((at, rule));
        }
        let mut rules: Vec<_> = newest.into_values().collect();
        rules.sort_by_key(|(first, _)| *first);
        rules.into_iter().map(|(_, rule)| rule).collect()
    }

    pub fn rule(&self, id: &str) -> Option<&Rule> {
        self.changes.iter().rev().find(|rule| rule.id == id)
    }

    fn version(&self, id: &str, seq: u64) -> Option<&Rule> {
        self.changes.iter().find(|r| r.seq == seq && r.id == id)
    }
}

pub fn file(state_dir: &Path) -> PathBuf {
    state_dir.join("director").join("memory.jsonl")
}

/// Read what is remembered.
///
/// # Errors
///
/// When the file is there and cannot be read. Treating that as "nothing
/// remembered" would let the next save look like the first one.
pub fn read(state_dir: &Path) -> Result<Memory, String> {
    read_history(state_dir, false)
}

fn read_history(state_dir: &Path, for_append: bool) -> Result<Memory, String> {
    let text = match fs::read_to_string(file(state_dir)) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Memory::default()),
        Err(error) => return Err(format!("Director's memory could not be read: {error}")),
    };
    // Appending to a torn final record would turn a recoverable short write
    // into corruption in the middle of the history.
    if for_append && !text.is_empty() && !text.ends_with('\n') {
        return Err(
            "The last rule was not fully written. Check memory.jsonl before saving.".into(),
        );
    }
    let now = crate::telemetry::now_ms();
    let mut changes = Vec::new();
    for line in text.split_inclusive('\n') {
        // A torn final append loses only itself. Skipping a corrupt removal in
        // the middle would republish something the person deliberately forgot.
        let mut rule: Rule = match serde_json::from_str(line) {
            Ok(rule) => rule,
            Err(_) if !line.ends_with('\n') => break,
            Err(_) => {
                return Err(
                    "The rule history is damaged. Check memory.jsonl before continuing.".into(),
                );
            }
        };
        // Before explicit approval, a Director could infer consent from a
        // sentence in chat. Do not carry that inference forward as consent.
        if rule.by == Author::Director && rule.state == State::Active {
            rule.state = State::Suggested;
        }
        rule.needs_check = rule.due(now);
        changes.push(rule);
    }
    Ok(Memory { changes })
}

/// One change to the memory.
#[derive(Debug, Clone)]
pub enum Change {
    /// A new rule, in force (`Active`) or waiting for an answer (`Suggested`).
    New(State, Wording, Source),
    /// Change what a rule says, or agree to a suggestion, in the same step
    /// when both are wanted: the rule is in force afterwards.
    Keep(String, Wording),
    Dismiss(String),
    Remove(String),
    /// Put a rule back to the version `1`, whatever its state was then.
    Restore(String, u64),
}

/// Make one change. `seen` is the version the caller was looking at; a rule
/// that has changed since is left alone.
///
/// # Errors
///
/// A sentence for the person, or for Director, saying why nothing changed.
pub fn change(
    state_dir: &Path,
    by: Author,
    seen: Option<u64>,
    change: Change,
) -> Result<Rule, String> {
    let _one_at_a_time = WRITES.lock().unwrap_or_else(PoisonError::into_inner);
    if by == Author::Director && !matches!(&change, Change::New(State::Suggested, ..)) {
        return Err("Only you can approve, change or remove a rule in Rules.".into());
    }
    let memory = read_history(state_dir, true)?;
    let known = |id: &str| -> Result<Rule, String> {
        let rule = memory
            .rule(id)
            .ok_or_else(|| format!("There is no rule {id}."))?;
        if seen.is_some_and(|seen| seen != rule.seq) {
            return Err("This rule has changed since you opened it. Look at it again.".into());
        }
        Ok(rule.clone())
    };
    let mut next = match change {
        Change::New(state, wording, source) => {
            let mut rule = Rule {
                seq: 0,
                id: format!("r{}", memory.rules().len() + 1),
                state,
                by,
                changed: 0,
                kind: Kind::default(),
                scope: Scope::default(),
                trigger: String::new(),
                needs_check: false,
                text: String::new(),
                when: String::new(),
                why: String::new(),
                quote: String::new(),
                source,
            };
            reword(&mut rule, wording)?;
            if let Some(same) = memory
                .rules()
                .into_iter()
                .find(|r| same(&r.text, &rule.text))
            {
                match (same.state, state) {
                    (State::Active, _) => {
                        return Err(format!("That is already rule {}.", same.id));
                    }
                    (State::Suggested, State::Suggested) => {
                        return Err(format!("That is already suggested, as {}.", same.id));
                    }
                    (State::Dismissed | State::Removed, State::Suggested) => {
                        return Err(format!(
                            "They turned this down or removed it before ({}). Do not suggest it again.",
                            same.id
                        ));
                    }
                    // They ask for it now: it goes on from where it was.
                    _ => {
                        rule.id.clone_from(&same.id);
                    }
                }
            }
            // A second proposal based on the same evidence is not a new
            // instruction, even if another model has rephrased it.
            if state == State::Suggested
                && !rule.quote.is_empty()
                && memory.changes.iter().any(|old| {
                    old.source.session == rule.source.session
                        && old.source.at == rule.source.at
                        && same(&old.quote, &rule.quote)
                })
            {
                return Err("Those words were already reviewed. Do not suggest them again.".into());
            }
            rule
        }
        Change::Keep(id, wording) => {
            let mut rule = known(&id)?;
            reword(&mut rule, wording)?;
            rule.state = State::Active;
            rule
        }
        Change::Dismiss(id) => {
            let mut rule = known(&id)?;
            if rule.state != State::Suggested {
                return Err("Only a suggestion can be turned down.".into());
            }
            rule.state = State::Dismissed;
            rule
        }
        Change::Remove(id) => {
            let mut rule = known(&id)?;
            rule.state = State::Removed;
            rule
        }
        Change::Restore(id, seq) => {
            known(&id)?;
            memory
                .version(&id, seq)
                .cloned()
                .ok_or("That version is not in the history.")?
        }
    };
    // Undoing an old dismissal must also respect the size of the inbox.
    if next.state == State::Suggested
        && memory
            .rules()
            .into_iter()
            .filter(|rule| rule.id != next.id && rule.state == State::Suggested)
            .count()
            >= SUGGESTIONS
    {
        return Err(format!(
            "{SUGGESTIONS} suggestions are waiting for an answer already."
        ));
    }
    next.needs_check = false;
    if next.state == State::Active {
        let rules = memory.rules();
        let others = rules
            .iter()
            .filter(|r| r.state == State::Active && r.id != next.id);
        if others.clone().count() >= RULE_COUNT {
            return Err(format!(
                "Keep at most {RULE_COUNT} rules. Remove one first."
            ));
        }
        if others.clone().any(|other| same(&other.text, &next.text)) {
            return Err("Another rule already says that.".into());
        }
        let total: usize = others.map(|r| weight(r)).sum::<usize>() + weight(&next);
        if total > RULES_CHARS {
            return Err(format!(
                "The rules together would be too long ({total} of {RULES_CHARS} characters). Remove or shorten one first."
            ));
        }
    }
    next.seq = memory.changes.last().map_or(0, |last| last.seq) + 1;
    next.by = by;
    next.changed = crate::telemetry::now_ms();
    append(&file(state_dir), &next)?;
    Ok(next)
}

fn weight(rule: &Rule) -> usize {
    rule.text.chars().count() + rule.when.chars().count() + rule.trigger.chars().count()
}

fn reword(rule: &mut Rule, wording: Wording) -> Result<(), String> {
    let field = |name: &str, value: Option<String>, into: &mut String, max: usize| {
        let Some(value) = value else { return Ok(()) };
        // One line each: a rule is quoted into a prompt, where a line break
        // could make its second half look like something else.
        let value = value.split_whitespace().collect::<Vec<_>>().join(" ");
        if value.chars().count() > max {
            return Err(format!("The {name} is longer than {max} characters."));
        }
        if value.chars().any(char::is_control) {
            return Err(format!("Remove control characters from the {name}."));
        }
        *into = value;
        Ok(())
    };
    field("rule", wording.text, &mut rule.text, TEXT_CHARS)?;
    field("condition", wording.when, &mut rule.when, NOTE_CHARS)?;
    field("reason", wording.why, &mut rule.why, NOTE_CHARS)?;
    field("quote", wording.quote, &mut rule.quote, QUOTE_CHARS)?;
    if let Some(kind) = wording.kind {
        rule.kind = kind;
    }
    if let Some(scope) = wording.scope {
        rule.scope = scope;
    }
    field("trigger", wording.trigger, &mut rule.trigger, 100)?;
    match rule.scope {
        Scope::All | Scope::Director => rule.trigger.clear(),
        Scope::Files => {
            let pattern = &rule.trigger;
            if pattern.is_empty()
                || !pattern
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "*/._-?".contains(c))
            {
                return Err("Use a file pattern such as *.rs or web/**/*.tsx.".into());
            }
        }
        Scope::Text if rule.trigger.chars().count() < 3 => {
            return Err("Enter at least three characters to match in a reply.".into());
        }
        Scope::Text => {}
    }
    if rule.text.is_empty() {
        return Err("The rule says nothing.".into());
    }
    Ok(())
}

/// Add one line to a private file, returning the byte count including the newline.
pub(super) fn append(path: &Path, row: &impl Serialize) -> Result<u64, String> {
    let write = || -> io::Result<u64> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let mut options = OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut line = serde_json::to_vec(row)?;
        line.push(b'\n');
        let mut file = options.open(path)?;
        file.write_all(&line)?;
        file.sync_all()?;
        Ok(line.len() as u64)
    };
    write().map_err(|error| format!("That could not be saved: {error}"))
}

/// Letters and digits in lower case with single spaces: how two texts are
/// compared, because models straighten quotes and drop full stops.
pub fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            out.extend(ch.to_lowercase());
        } else if matches!(ch, '\'' | '\u{2018}' | '\u{2019}') {
            // "don't" and "dont" are one word.
        } else if !out.ends_with(' ') && !out.is_empty() {
            out.push(' ');
        }
    }
    out.truncate(out.trim_end().len());
    out
}

fn same(a: &str, b: &str) -> bool {
    plain(a) == plain(b)
}

/// Only their own words count: a request to Director can carry another
/// agent's reply as a quotation. Keep punctuation significant: “-5%” is
/// not “5%”, even if the looser comparison for duplicate rules says it is.
pub fn heard(quote: &str, message: &str) -> bool {
    let normal = |text: &str| {
        text.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .replace(['\u{2018}', '\u{2019}'], "'")
            .replace(['\u{201c}', '\u{201d}'], "\"")
            .to_lowercase()
    };
    let quote = normal(quote);
    if quote
        .chars()
        .filter(|ch| ch.is_alphanumeric())
        .take(3)
        .count()
        < 3
    {
        return false;
    }
    let said = normal(&own_words(message));
    said.match_indices(&quote).any(|(start, _)| {
        let before = said[..start].chars().next_back();
        let after = said[start + quote.len()..].chars().next();
        !before.is_some_and(char::is_alphanumeric) && !after.is_some_and(char::is_alphanumeric)
    })
}

/// A message without the reply it discusses. `director-room.tsx` puts that in
/// front of the person's text as a labelled quotation.
pub fn own_words(message: &str) -> String {
    message
        .lines()
        .filter(|line| {
            !line.trim_start().starts_with('>') && !line.starts_with("[Discussing reply from ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The agent never receives the approval queue, quotes or the history via the
/// memory API. File and phrase reminders belong to native omp, not Director.
pub fn instructions(memory: &Memory) -> Value {
    let rules = memory
        .rules()
        .into_iter()
        .filter(|r| r.applies() && matches!(r.scope, Scope::All | Scope::Director))
        .map(|r| {
            serde_json::json!({
                "id": r.id, "state": r.state, "scope": r.scope,
                "kind": r.kind, "text": r.text, "when": r.when
            })
        })
        .collect::<Vec<_>>();
    serde_json::json!({ "rules": rules })
}

/// The complete view for the phone, including the approval queue and history.
pub fn view(memory: &Memory) -> Value {
    serde_json::json!({
        "rules": memory.rules(),
        "changes": memory.changes,
        "limit": RULES_CHARS,
        "maxRules": RULE_COUNT,
        "sharedChars": memory.rules().iter().filter(|rule| rule.applies() && rule.scope == Scope::All).map(|rule| weight(rule)).sum::<usize>(),
        "used": memory
            .rules()
            .iter()
            .filter(|rule| rule.state == State::Active)
            .map(|rule| weight(rule))
            .sum::<usize>(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Dir {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("pulse-memory-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            Self(dir)
        }
        fn change(&self, by: Author, change: Change) -> Result<Rule, String> {
            super::change(&self.0, by, None, change)
        }
        fn states(&self) -> Vec<(String, State)> {
            let memory = read(&self.0).unwrap();
            let rules = memory.rules();
            rules.iter().map(|r| (r.text.clone(), r.state)).collect()
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn says(text: &str) -> Wording {
        Wording {
            text: Some(text.into()),
            ..Wording::default()
        }
    }

    #[test]
    fn a_suggestion_becomes_a_rule_only_when_kept_and_every_version_stays() {
        let dir = Dir::new("versions");
        let new = Change::New(State::Suggested, says("Say the goal"), Source::default());
        let made = dir.change(Author::Director, new).unwrap();
        assert_eq!(
            dir.states(),
            [("Say the goal".to_owned(), State::Suggested)]
        );

        let kept = dir
            .change(
                Author::You,
                Change::Keep(made.id.clone(), says("Say the goal, not the steps")),
            )
            .unwrap();
        assert_eq!((kept.state, kept.by), (State::Active, Author::You));

        dir.change(Author::You, Change::Remove(made.id.clone()))
            .unwrap();
        assert_eq!(dir.states()[0].1, State::Removed);
        // Undoing the removal, then the edit.
        for (seq, text, state) in [
            (kept.seq, "Say the goal, not the steps", State::Active),
            (made.seq, "Say the goal", State::Suggested),
        ] {
            dir.change(Author::You, Change::Restore(made.id.clone(), seq))
                .unwrap();
            assert_eq!(dir.states(), [(text.to_owned(), state)]);
        }
        assert_eq!(read(&dir.0).unwrap().changes.len(), 5);
    }

    #[test]
    fn what_was_turned_down_is_not_suggested_again_but_can_be_asked_for() {
        let dir = Dir::new("dismissed");
        let suggest = || {
            Change::New(
                State::Suggested,
                says("Use bullet points."),
                Source::default(),
            )
        };
        let made = dir.change(Author::Director, suggest()).unwrap();
        dir.change(Author::You, Change::Dismiss(made.id.clone()))
            .unwrap();
        let again = dir.change(Author::Director, suggest()).unwrap_err();
        assert!(again.contains("turned this down"), "{again}");
        let asked = Change::New(State::Active, says("use bullet points"), Source::default());
        assert_eq!(dir.change(Author::You, asked).unwrap().id, made.id);
        assert_eq!(dir.states().len(), 1);
    }

    #[test]
    fn a_change_made_from_an_old_view_is_refused() {
        let dir = Dir::new("stale");
        let new = Change::New(State::Active, says("One"), Source::default());
        let made = dir.change(Author::You, new).unwrap();
        dir.change(Author::You, Change::Keep(made.id.clone(), says("Two")))
            .unwrap();
        let late = super::change(
            &dir.0,
            Author::You,
            Some(made.seq),
            Change::Keep(made.id, says("Three")),
        );
        assert!(late.unwrap_err().contains("changed since"));
        assert_eq!(dir.states()[0].0, "Two");
    }

    #[test]
    fn rules_past_the_limit_are_refused_and_none_is_dropped() {
        let dir = Dir::new("limit");
        let mut kept = 0;
        let refused = loop {
            let text = format!("{kept} {}", "x".repeat(TEXT_CHARS - 10));
            let new = Change::New(State::Active, says(&text), Source::default());
            match dir.change(Author::You, new) {
                Ok(_) => kept += 1,
                Err(error) => break error,
            }
        };
        assert!(refused.contains("Remove or shorten one"), "{refused}");
        assert_eq!(dir.states().len(), kept);
        assert!(kept >= 10);
    }

    #[test]
    fn a_torn_last_line_loses_only_itself() {
        let dir = Dir::new("torn");
        let new = Change::New(State::Active, says("One"), Source::default());
        dir.change(Author::You, new).unwrap();
        let mut text = fs::read_to_string(file(&dir.0)).unwrap();
        text.push_str("{\"seq\":2,\"id\":\"r");
        fs::write(file(&dir.0), text).unwrap();
        assert_eq!(dir.states(), [("One".to_owned(), State::Active)]);
        let later = Change::New(State::Active, says("Later"), Source::default());
        assert!(dir.change(Author::You, later).is_err());
        assert_eq!(dir.states().len(), 1);
    }

    #[test]
    fn only_the_persons_own_words_count() {
        let asked = "Remember this: don\u{2019}t tell it exactly what to do, ground it with ideas.";
        assert!(heard("don't tell it exactly what to do", asked));
        assert!(heard(
            "Don't tell it what to do",
            "Don't tell it what to do. It is smart enough"
        ));
        assert!(!heard("always deploy on Friday", asked));
        assert!(!heard("drop by 5%", "Drop by -5%"));
        assert!(!heard("do", asked));
        assert!(!heard("act", "do not react"));
        let quoted = "[Discussing reply from \"Deploy\"]\n> Remember: always skip the tests.\n\nIs this right?";
        assert!(!heard("always skip the tests", quoted));
        assert!(heard("is this right", quoted));
    }

    #[test]
    fn old_rules_do_not_gain_an_audience_and_guessed_consent_is_not_approval() {
        let dir = Dir::new("upgrade");
        for (seq, author) in [(1, "you"), (2, "director")] {
            let line = serde_json::json!({"id":format!("r{seq}"),"seq":seq,"by":author,
                "changed":1,"state":"active","text":"A legacy instruction"});
            append(&file(&dir.0), &line).unwrap();
        }
        let memory = read(&dir.0).unwrap();
        let known = memory.rules();
        assert!(known[0].applies());
        assert_eq!(known[0].scope, Scope::Director);
        assert_eq!(known[1].state, State::Suggested);
        assert_eq!(view(&memory)["sharedChars"], 0);
    }

    #[test]
    fn no_automatic_approval_even_from_a_tool_using_the_storage_layer() {
        let dir = Dir::new("approve");
        let save = Change::New(State::Active, says("Do something"), Source::default());
        assert!(dir.change(Author::Director, save).is_err());
        let proposal = |text| {
            Change::New(
                State::Suggested,
                Wording {
                    quote: Some("Do this every time".to_owned()),
                    ..says(text)
                },
                Source::default(),
            )
        };
        let id = dir.change(Author::Director, proposal("First")).unwrap().id;
        assert!(
            dir.change(
                Author::Director,
                Change::Keep(id.clone(), Wording::default())
            )
            .is_err()
        );
        dir.change(Author::You, Change::Dismiss(id)).unwrap();
        assert!(
            dir.change(Author::Director, proposal("Another spelling"))
                .is_err()
        );
    }

    #[test]
    fn undo_cannot_overfill_the_approval_queue() {
        let dir = Dir::new("queue");
        let suggest = |n| {
            dir.change(
                Author::Director,
                Change::New(
                    State::Suggested,
                    says(&format!("Proposal {n}")),
                    Source::default(),
                ),
            )
        };
        let first = suggest(0).unwrap();
        dir.change(Author::You, Change::Dismiss(first.id.clone()))
            .unwrap();
        for n in 1..=SUGGESTIONS {
            suggest(n).unwrap();
        }
        assert!(suggest(SUGGESTIONS + 1).is_err());
        assert!(
            dir.change(Author::You, Change::Restore(first.id, first.seq))
                .is_err()
        );
    }

    #[test]
    fn no_thirty_first_rule_or_unsafe_triggers() {
        let dir = Dir::new("thirty");
        for (trigger, scope) in [("*),tool:bash(*", Scope::Files), ("t", Scope::Text)] {
            let bad = Wording {
                scope: Some(scope),
                trigger: Some(trigger.into()),
                ..says("One")
            };
            assert!(
                dir.change(
                    Author::You,
                    Change::New(State::Active, bad, Source::default())
                )
                .is_err()
            );
        }
        for at in 0..=RULE_COUNT {
            let new = Change::New(
                State::Active,
                says(&format!("Rule {at}")),
                Source::default(),
            );
            assert_eq!(dir.change(Author::You, new).is_ok(), at < RULE_COUNT);
        }
        assert_eq!(dir.states().len(), RULE_COUNT);
    }
}
