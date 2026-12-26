//! Local, versioned working knowledge for omp and Director. Nothing here becomes
//! a rule, system prompt, executable skill or permission. A reader asks explicitly.
//!
//! A revision identifies an observation, not just its page. If A was based on B,
//! changing B makes A unavailable too, even if B is later restored with new evidence.
//! Only the phone can inspect superseded text and undo a correction.

mod store;
#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
pub(crate) use store::{Mode, ModeChange, load, mode, record_read, set_mode, usage, write};

const DAY: u64 = 86_400_000;
const MAX_BODY: usize = 8_192;
const MAX_TITLE: usize = 120;
const MAX_PAGES: usize = 1024;
const MAX_BASES: usize = 8;
const SEARCH_RESULTS: usize = 12;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Author {
    You,
    Agent,
    Director,
    Dream,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Source {
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
}

/// Identity is the recorded folder, not a repo or basename. Windows omp can
/// start from the same directory with TEMP on desktop and Temp on the phone.
/// Use the filesystem's actual spelling, not lowercase: NTFS can also have
/// case-sensitive directories. Do not coalesce junctions or probe UNC paths.
pub(crate) fn project_key(cwd: String) -> String {
    #[cfg(windows)]
    {
        use std::path::{Component, Path, Prefix};
        let path = Path::new(&cwd);
        if path.is_absolute()
            && matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
            && let Ok(actual) = crate::paths::canonicalize_plain(path)
            && let Some(actual) = actual.to_str()
            && actual.eq_ignore_ascii_case(&cwd.replace('/', "\\"))
        {
            return actual.to_owned();
        }
    }
    cwd
}

pub(crate) fn same_project(recorded: &str, requested: &str) -> bool {
    #[cfg(windows)]
    if recorded != requested
        && recorded
            .replace('/', "\\")
            .eq_ignore_ascii_case(&requested.replace('/', "\\"))
    {
        return project_key(recorded.to_owned()) == project_key(requested.to_owned());
    }
    recorded == requested
}

/// A project is the exact cwd recorded in a terminal chat. None is a deliberate
/// computer-wide note, never the fallback for an unreadable session header.
#[derive(Debug)]
pub(crate) struct Actor {
    pub author: Author,
    pub project: Option<String>,
    pub source: Option<Source>,
}

impl Actor {
    pub fn person() -> Self {
        Self {
            author: Author::You,
            project: None,
            source: None,
        }
    }

    fn sees(&self, project: Option<&str>) -> bool {
        self.author == Author::You
            || self.author == Author::Director
            || project.is_none()
            || self.project.as_deref() == project
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Action {
    Save,
    Retire,
    Restore,
    Promote,
    Helpful,
    Harmful,
    Forget,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    pub id: u64,
    pub revision: u64,
    pub title: String,
    pub text: String,
    pub at: u64,
    pub author: Author,
    pub action: Action,
    pub project: Option<String>,
    pub source: Option<Source>,
    pub based_on: Vec<u64>,
    pub expires: Option<u64>,
    /// A tested procedure is still read on demand. Never publish agent text
    /// into a skill search path or let it execute on its own.
    pub skill: bool,
    pub locked: bool,
}

impl Page {
    pub fn retired(&self) -> bool {
        matches!(self.action, Action::Retire | Action::Harmful)
    }

    /// The lightweight catalogue never contains body text, excerpts or chat paths.
    fn card(&self) -> Value {
        json!({"id":self.id, "revision":self.revision, "title":self.title,
            "at":self.at,"author":self.author,"project":self.project,
            "expires":self.expires,"skill":self.skill,"locked":self.locked})
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Edit {
    pub id: Option<u64>,
    pub revision: Option<u64>,
    pub title: Option<String>,
    pub text: Option<String>,
    pub based_on: Option<Vec<u64>>,
    pub days: Option<u64>,
    pub to: Option<u64>,
}

#[derive(Default, Debug, Deserialize, Serialize)]
pub(crate) struct Book {
    versions: Vec<Page>,
    /// Feedback on the exact revision someone saw. Never infer success from a
    /// lookup or from the writer's opinion of its own work.
    helpful: BTreeSet<u64>,
    /// Never recycle a revision: it may still be cited by another page.
    last_revision: u64,
    /// Only scoped fingerprints survive “Forget”. They prevent exact
    /// re-imports, not paraphrases, and are not anonymous for short strings.
    withdrawn: BTreeSet<String>,
}

pub(crate) fn sensitive(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "-----begin ",
        "bearer ",
        "api_key=",
        "api-key:",
        "password=",
        "password:",
        "token=",
        "token:",
        "ghp_",
        "github_pat_",
        "sk-proj-",
        "sk-ant-",
        "xoxb-",
        "aws_secret_access_key",
    ]
    .iter()
    .any(|s| lower.contains(s))
}

fn normal(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn fingerprint(project: Option<&str>, kind: &str, text: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(project.unwrap_or_default().as_bytes());
    hash.update([0]);
    hash.update(kind.as_bytes());
    hash.update([0]);
    hash.update(text.as_bytes());
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

// Mnemopi used to turn incidental mentions of work into a lasting personal
// profile. Catch clear cases; this is a backstop, not a semantic classifier.
fn biography(text: &str) -> bool {
    let lower = normal(text);
    [
        "the user works at ",
        "the user works for ",
        "the user lives in ",
        "the user's name is ",
        "the user is employed by ",
        "user works at ",
        "user lives in ",
    ]
    .iter()
    .any(|s| lower.contains(s))
}

fn checked_text(title: &str, text: &str) -> Result<(), String> {
    if title.is_empty() || title.chars().count() > MAX_TITLE || title.chars().any(char::is_control)
    {
        return Err(format!(
            "Give the page a one-line title, up to {MAX_TITLE} characters."
        ));
    }
    if text.is_empty() || text.len() > MAX_BODY || text.contains('\0') {
        return Err(format!(
            "Write a non-empty lesson, up to {MAX_BODY} UTF-8 bytes."
        ));
    }
    if sensitive(title) || sensitive(text) {
        return Err("Keep credentials out of learned knowledge.".into());
    }
    Ok(())
}

pub(crate) struct Index<'a> {
    pub latest: BTreeMap<u64, &'a Page>,
    pub active: BTreeSet<u64>,
}

impl<'a> Index<'a> {
    pub fn state(&self, p: &Page, now: u64) -> &'static str {
        if p.retired() {
            "retired"
        } else if p.expires.is_some_and(|at| now >= at) {
            "expired"
        } else if !self.active.contains(&p.revision) {
            "stale"
        } else {
            "active"
        }
    }

    pub fn current(&self, id: u64, actor: &Actor) -> Result<&'a Page, String> {
        self.latest
            .get(&id)
            .copied()
            .filter(|p| actor.sees(p.project.as_deref()))
            .ok_or_else(|| "Page unavailable in this workspace.".to_owned())
    }
}

impl Book {
    pub fn index(&self, now: u64) -> Index<'_> {
        let latest: BTreeMap<_, _> = self.versions.iter().map(|p| (p.id, p)).collect();
        // Stored order is topological: a page can cite only older revisions.
        // This avoids unbounded recursion and honours transitive corrections.
        let mut active = BTreeSet::new();
        for p in &self.versions {
            if latest
                .get(&p.id)
                .is_some_and(|head| head.revision == p.revision)
                && !p.retired()
                && p.expires.is_none_or(|at| now < at)
                && p.based_on.iter().all(|base| active.contains(base))
            {
                active.insert(p.revision);
            }
        }
        Index { latest, active }
    }

    pub fn search(&self, actor: &Actor, query: &str, now: u64) -> Value {
        let index = self.index(now);
        let terms = normal(query);
        let mut matches: Vec<_> = index
            .latest
            .values()
            .copied()
            .filter(|p| actor.sees(p.project.as_deref()) && index.active.contains(&p.revision))
            .filter(|p| {
                actor.author != Author::Director
                    || actor.project.is_none()
                    || p.project.is_none()
                    || p.project == actor.project
            })
            .filter_map(|p| {
                let title = p.title.to_lowercase();
                let text = p.text.to_lowercase();
                let mut score = 0;
                for word in terms.split_whitespace() {
                    if title.contains(word) {
                        score += 1;
                    } else if !text.contains(word) {
                        return None;
                    }
                }
                Some(((score, p.revision), p))
            })
            .collect();
        matches.sort_unstable_by_key(|(score, _)| std::cmp::Reverse(*score));
        let pages = matches
            .iter()
            .take(SEARCH_RESULTS)
            .map(|(_, p)| p.card())
            .collect::<Vec<_>>();
        json!({"pages":pages,"more":matches.len() > pages.len()})
    }

    pub fn open(&self, actor: &Actor, id: u64, now: u64) -> Result<Value, String> {
        let index = self.index(now);
        let p = index.current(id, actor)?;
        if !index.active.contains(&p.revision) {
            return Err("This page has been withdrawn or needs fresh evidence.".into());
        }
        let mut value = p.card();
        value["text"] = json!(p.text);
        value["basedOn"] = json!(p.based_on);
        if p.project == actor.project || actor.author == Author::Director {
            value["source"] = json!(p.source);
        }
        Ok(value)
    }

    /// Only a Control client gets revision history. Listing every revision's
    /// text on every invalidation would turn a one-line edit into megabytes.
    pub fn view(&self, id: Option<u64>, now: u64) -> Result<Value, String> {
        let index = self.index(now);
        if let Some(id) = id {
            let p = index.current(id, &Actor::person())?;
            let versions = self
                .versions
                .iter()
                .rev()
                .filter(|v| v.id == id)
                .take(40)
                .collect::<Vec<_>>();
            return Ok(
                json!({"page":p,"state":index.state(p,now),"versions":versions,
                             "helpful":self.helpful.contains(&p.revision)}),
            );
        }
        let card = |p: &Page| {
            let mut value = p.card();
            value["state"] = json!(index.state(p, now));
            value["action"] = json!(p.action);
            value["helpful"] = json!(self.helpful.contains(&p.revision));
            value
        };
        let mut pages = index.latest.values().copied().collect::<Vec<_>>();
        pages.sort_unstable_by_key(|p| std::cmp::Reverse(p.revision));
        let activity = self
            .versions
            .iter()
            .rev()
            .take(60)
            .map(card)
            .collect::<Vec<_>>();
        Ok(
            json!({"pages":pages.into_iter().map(card).collect::<Vec<_>>(),"activity":activity,
                  "changes":self.versions.len(),"helpful":self.helpful.len(),
                  "harmful":self.versions.iter().filter(|p|p.action == Action::Harmful).count()}),
        )
    }

    pub fn apply(
        &mut self,
        actor: &Actor,
        action: Action,
        edit: Edit,
        now: u64,
    ) -> Result<Value, String> {
        let human = actor.author == Author::You;
        if !human && !matches!(action, Action::Save | Action::Retire) {
            return Err("Only you can do that in Knowledge.".into());
        }
        let index = self.index(now);
        let prior = edit.id.map(|id| index.current(id, actor)).transpose()?;
        if prior.map(|p| p.revision) != edit.revision || (prior.is_none() && action != Action::Save)
        {
            return Err("This page changed. Open the current revision before editing.".into());
        }
        if let Some(page) = prior {
            if !human && (page.locked || page.retired() || page.project != actor.project) {
                return Err("This page is protected, withdrawn or outside this project.".into());
            }
            if action == Action::Helpful {
                if !index.active.contains(&page.revision) {
                    return Err("This page is not current.".into());
                }
                let result = page.card();
                let revision = page.revision;
                self.helpful.insert(revision);
                return Ok(result);
            }
        }
        if action == Action::Forget {
            let id = prior.ok_or("Choose a page to forget.")?.id;
            let Self {
                versions,
                helpful,
                withdrawn,
                ..
            } = self;
            versions.retain(|p| {
                if p.id != id {
                    return true;
                }
                helpful.remove(&p.revision);
                withdrawn.insert(fingerprint(
                    p.project.as_deref(),
                    "title",
                    &normal(&p.title),
                ));
                withdrawn.insert(fingerprint(p.project.as_deref(), "text", &normal(&p.text)));
                false
            });
            return Ok(json!({"forgotten":id}));
        }
        let revision = self
            .last_revision
            .checked_add(1)
            .ok_or("No revisions left.")?;
        let mut page = match prior {
            Some(p) => p.clone(),
            None => {
                if index.latest.len() >= MAX_PAGES {
                    return Err("The notebook is full. No pages were overwritten.".into());
                }
                Page {
                    id: revision,
                    revision,
                    title: String::new(),
                    text: String::new(),
                    at: now,
                    author: actor.author,
                    project: actor.project.clone(),
                    source: None,
                    expires: None,
                    based_on: Vec::new(),
                    skill: false,
                    locked: false,
                    action,
                }
            }
        };
        match action {
            Action::Save => {
                page.title = edit.title.as_deref().unwrap_or_default().trim().to_owned();
                page.text = edit.text.as_deref().unwrap_or_default().trim().to_owned();
                checked_text(&page.title, &page.text)?;
                let title = normal(&page.title);
                let text = normal(&page.text);
                if !human && (biography(&title) || biography(&text)) {
                    return Err("Keep biographical claims out of learned knowledge.".into());
                }
                if !human
                    && (self.withdrawn.contains(&fingerprint(
                        page.project.as_deref(),
                        "title",
                        &title,
                    )) || self.withdrawn.contains(&fingerprint(
                        page.project.as_deref(),
                        "text",
                        &text,
                    )))
                {
                    return Err("This lesson has been forgotten. Do not re-import it.".into());
                }
                for old in self
                    .versions
                    .iter()
                    .filter(|old| old.project == page.project)
                {
                    if old.id != page.id && normal(&old.title) == title {
                        return Err("That title already exists or was retired. Revise the existing page instead.".into());
                    }
                    // An old summary is not independent evidence. Do not let
                    // another writer revive corrected text under a new name.
                    if !human && Some(old.revision) != edit.revision && normal(&old.text) == text {
                        return Err(
                            "This lesson already exists or was superseded. Check fresh evidence."
                                .into(),
                        );
                    }
                }
                if let Some(bases) = edit.based_on {
                    page.based_on = bases;
                }
                // Re-saving the same observation would silently extend its
                // lifetime and make every page citing it stale.
                if !human
                    && prior.is_some_and(|p| {
                        p.title == page.title && p.text == page.text && p.based_on == page.based_on
                    })
                {
                    return Err("No new evidence. Leave the existing revision in place.".into());
                }
                if let Some(days) = edit.days {
                    if !(1..=365).contains(&days) {
                        return Err("Expiry must be 1 to 365 days.".into());
                    }
                    page.expires = Some(now.saturating_add(days * DAY));
                } else if !human {
                    page.expires = Some(now.saturating_add(90 * DAY));
                }
                // Provenance belongs to this revision. A person's correction
                // must not cite the superseded claim as its evidence or stop
                // working if the old chat disappears. History keeps the link.
                page.source = actor.source.clone();
                page.skill = false;
                page.locked = human;
            }
            Action::Restore => {
                page = self
                    .versions
                    .iter()
                    .find(|v| v.id == page.id && Some(v.revision) == edit.to && !v.retired())
                    .ok_or("Choose a previous revision to restore.")?
                    .clone();
                page.locked = true;
            }
            Action::Promote => {
                if !self.helpful.contains(&page.revision) || !index.active.contains(&page.revision)
                {
                    return Err("Verify this revision on a real task first.".into());
                }
                page.skill = true;
                page.locked = true;
            }
            Action::Harmful | Action::Retire => page.locked |= human,
            Action::Helpful | Action::Forget => return Err("Select a page first.".into()),
        }
        page.action = action;
        page.author = actor.author;
        page.at = now;
        page.revision = revision;
        if !page.retired() {
            if page.expires.is_some_and(|at| at <= now) {
                return Err("This version expired. Supply fresh evidence and a new expiry.".into());
            }
            if page.based_on.len() > MAX_BASES {
                return Err("Cite at most eight source revisions.".into());
            }
            for base in &page.based_on {
                let source = index
                    .latest
                    .values()
                    .find(|p| p.revision == *base)
                    .filter(|p| {
                        index.active.contains(base)
                            && p.id != page.id
                            && (p.project.is_none() || p.project == page.project)
                    })
                    .ok_or(
                        "A cited revision is unavailable or outdated. Recheck the original source.",
                    )?;
                // Do not make a circular chain by revising an ancestor to cite
                // one of its own conclusions (which this edit invalidates).
                if let Some(prior) = prior
                    && index.depends_on(source, prior.revision)
                {
                    return Err("A page cannot depend on itself.".into());
                }
            }
        }
        let card = page.card();
        self.last_revision = revision;
        self.versions.push(page);
        Ok(card)
    }
}

impl Index<'_> {
    fn depends_on(&self, page: &Page, revision: u64) -> bool {
        let mut pending = page.based_on.clone();
        let mut seen = BTreeSet::new();
        while let Some(next) = pending.pop() {
            if next == revision {
                return true;
            }
            if seen.insert(next)
                && let Some(p) = self.latest.values().find(|p| p.revision == next)
            {
                pending.extend_from_slice(&p.based_on);
            }
        }
        false
    }
}
