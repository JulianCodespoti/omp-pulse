//! Publish only approved instructions into the active omp profile, never the
//! evidence, history, proposals or a copy of any transcript. omp discovers these
//! files in the terminal and in Pulse and passes the same rules to subagents.

use super::{Author, Memory, Rule, Scope, WRITES, read};
use crate::omp::desktop::{read_file_bounded, write_private_atomic};
use crate::paths;
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, fs, io, path::Path, sync::PoisonError};

// One file per rule, so changing the trigger replaces the old instruction in a
// single rename, even when it goes from always-on to conditional or back.
fn contents(rule: &Rule) -> Option<String> {
    if !rule.applies() || rule.by != Author::You {
        return None;
    }
    let header = match rule.scope {
        Scope::Director => return None,
        Scope::All => "alwaysApply: true".to_owned(),
        Scope::Files => {
            let pattern = &rule.trigger;
            let scopes = [
                format!("tool:edit({pattern})"),
                format!("tool:write({pattern})"),
            ];
            format!(
                "condition: '.*'\nscope: {}\ninterruptMode: never",
                serde_json::json!(scopes)
            )
        }
        Scope::Text => {
            // A phrase, not a model-supplied regular expression or YAML.
            let literal = format!("(?i){}", regex::escape(&rule.trigger));
            format!(
                "condition: {}\nscope: text\ninterruptMode: never",
                serde_json::json!(literal)
            )
        }
    };
    let when = if rule.when.is_empty() {
        String::new()
    } else {
        format!(" Applies: {}", rule.when)
    };
    Some(format!(
        "{header}\n---\n[Pulse {}] {}{when}\n",
        rule.id, rule.text
    ))
}

// A second daemon sharing the profile must not take over these files. Also
// refuse to overwrite a file that someone has since edited by hand.
fn marker(owner: &Path, body: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(owner.as_os_str().as_encoded_bytes());
    hash.update([0]);
    hash.update(body.as_bytes());
    let digest: String = hash
        .finalize()
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("---\n# Managed by omp-pulse: {digest}\n")
}

fn reconcile_one(dir: &Path, owner: &Path, rule: &Rule, write: bool) -> io::Result<bool> {
    if !rule
        .id
        .strip_prefix('r')
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
    {
        return Err(io::Error::other("invalid rule id"));
    }
    let file = dir.join(format!("omp-pulse-{}.md", rule.id));
    let before = match fs::symlink_metadata(&file) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
        Ok(meta) if meta.is_file() => {
            let bytes = read_file_bounded(&file, 16_384)?;
            let old = String::from_utf8(bytes).map_err(io::Error::other)?;
            let body = old.splitn(3, '\n').nth(2).unwrap_or_default();
            if !old.starts_with(&marker(owner, body)) {
                return Err(io::Error::other("not our file or changed outside Pulse"));
            }
            Some(old)
        }
        Ok(_) => return Err(io::Error::other("not a regular file")),
    };
    let after = contents(rule).map(|body| marker(owner, &body) + &body);
    if before == after {
        return Ok(false);
    }
    if !write {
        return Err(io::Error::other("waiting to sync"));
    }
    if let Some(after) = after {
        fs::create_dir_all(dir)?;
        write_private_atomic(&file, after.as_bytes())?;
    } else {
        fs::remove_file(file)?;
    }
    Ok(true)
}

fn reconcile(dir: &Path, owner: &Path, memory: &Memory, write: bool) -> Result<bool, String> {
    let mut error = None;
    let mut changed = false;
    // A suggestion must not even take a file name, let alone change a file.
    // Check once per history, not once for every past dismissal on every sweep.
    let managed: BTreeSet<_> = memory
        .changes
        .iter()
        .filter(|v| {
            v.by == Author::You && v.state == super::State::Active && v.scope != Scope::Director
        })
        .map(|v| &v.id)
        .collect();
    for rule in memory.rules() {
        if !managed.contains(&rule.id) {
            continue;
        }
        match reconcile_one(dir, owner, rule, write) {
            Ok(wrote) => changed |= wrote,
            Err(e) => {
                error = Some(format!(
                    "Check rules/omp-pulse-{}.md: {e}. Other agents may have old rules.",
                    rule.id
                ))
            }
        }
    }
    error.map_or(Ok(changed), Err)
}

/// Always re-read under the writer lock. An expiry check that started just
/// before a removal must never reinstall yesterday's version after it.
///
/// # Errors
/// An unreadable history or an unsafe destination; retry on the next sweep.
pub fn sync(state: &Path, home: &Path, write: bool) -> Result<bool, String> {
    let _guard = WRITES.lock().unwrap_or_else(PoisonError::into_inner);
    if !super::file(state).try_exists().map_err(|e| e.to_string())? {
        return Ok(false);
    }
    let memory = read(state)?;
    let owner = paths::canonicalize_plain(state).map_err(|e| e.to_string())?;
    reconcile(
        &paths::omp_agent_dir(home)?.join("rules"),
        &owner,
        &memory,
        write,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::director_memory::{
        Change, Kind, Source, State, Wording, change, instructions, view,
    };

    #[test]
    fn only_approved_text_reaches_the_profile_and_forgetting_removes_it() {
        let owner = std::env::temp_dir().join(format!("pulse-publish-{}", std::process::id()));
        let _ = fs::remove_dir_all(&owner);
        let dir = owner.join("rules");
        let file = dir.join("omp-pulse-r1.md");
        let apply = |change| change_for_test(&owner, &dir, change);
        let proposal = Wording {
            scope: Some(Scope::All),
            text: Some("Name the branch".into()),
            when: Some("On deployment".into()),
            quote: Some("Private evidence".into()),
            why: Some("Private reason".into()),
            ..Wording::default()
        };
        let new = Change::New(State::Suggested, proposal, Source::default());
        change(&owner, Author::Director, None, new).unwrap();
        assert!(!reconcile(&dir, &owner, &read(&owner).unwrap(), true).unwrap());
        assert!(!dir.exists());
        assert_eq!(
            instructions(&read(&owner).unwrap())["rules"],
            serde_json::json!([])
        );
        let keep = |scope, trigger: &str| {
            Change::Keep(
                "r1".into(),
                Wording {
                    scope: Some(scope),
                    trigger: Some(trigger.into()),
                    ..Wording::default()
                },
            )
        };
        let approved = apply(keep(Scope::All, ""));
        let text = fs::read_to_string(&file).unwrap();
        assert!(
            text.contains(
                "alwaysApply: true\n---\n[Pulse r1] Name the branch Applies: On deployment"
            )
        );
        assert!(!text.contains("Private"));
        let memory = read(&owner).unwrap();
        let prompt = instructions(&memory).to_string();
        assert!(prompt.contains("Name the branch") && !prompt.contains("Private"));
        assert!(view(&memory)["sharedChars"].as_u64().unwrap() > 0);
        assert!(!reconcile(&dir, &owner, &memory, false).unwrap());
        assert!(reconcile(&dir, &owner.join("other"), &memory, true).is_err());
        apply(keep(Scope::Files, "*.rs"));
        let text = fs::read_to_string(&file).unwrap();
        assert!(text.contains("tool:edit(*.rs)") && text.contains("tool:write(*.rs)"));
        assert!(!text.contains("alwaysApply"));
        assert_eq!(view(&read(&owner).unwrap())["sharedChars"], 0);
        assert_eq!(
            instructions(&read(&owner).unwrap())["rules"],
            serde_json::json!([])
        );
        apply(keep(Scope::Text, "a.b+"));
        let text = fs::read_to_string(&file).unwrap();
        assert!(text.contains(r#"condition: "(?i)a\\.b\\+""#) && text.contains("scope: text"));
        apply(keep(Scope::Director, ""));
        assert!(!file.exists());
        apply(Change::Restore("r1".into(), approved.seq));
        assert!(file.exists());
        apply(Change::Remove("r1".into()));
        assert!(!file.exists());

        let mut fact = approved;
        fact.kind = Kind::Fact;
        fact.changed = 1;
        let mut old = Memory {
            changes: vec![fact],
        };
        assert!(reconcile(&dir, &owner, &old, true).unwrap());
        assert!(!old.changes[0].due(super::super::FACT_AGE_MS));
        old.changes[0].needs_check = old.changes[0].due(super::super::FACT_AGE_MS + 1);
        assert!(reconcile(&dir, &owner, &old, true).unwrap());
        assert!(!file.exists());
        old.changes[0].needs_check = false;
        assert!(reconcile(&dir, &owner, &old, true).unwrap());
        let edited = fs::read_to_string(&file).unwrap() + "A handwritten change";
        fs::write(&file, &edited).unwrap();
        assert!(reconcile(&dir, &owner, &old, true).is_err());
        let mut removed = old.changes[0].clone();
        removed.state = State::Removed;
        removed.seq += 1;
        old.changes.push(removed);
        assert!(reconcile(&dir, &owner, &old, true).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), edited);
        let _ = fs::remove_dir_all(&owner);
    }

    fn change_for_test(owner: &Path, dir: &Path, action: Change) -> Rule {
        let rule = change(owner, Author::You, None, action).unwrap();
        assert!(reconcile(dir, owner, &read(owner).unwrap(), true).unwrap());
        rule
    }
}
