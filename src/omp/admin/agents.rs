//! Discover omp's agent metadata and project/user model assignments. Agent
//! edits update only omp's saved override and disabled-agent settings.

use super::{
    AdminError, Result,
    config::{self, AGENT_MODELS, DISABLED_AGENTS, MODEL_ROLES, Snapshot, Source},
    frontmatter, plugins,
    runner::{self, Runner, Scratch},
    validate_identifier,
};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeSet, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::SystemTime,
};
use tokio::sync::Semaphore;

const EFFORTS: &[&str] = &[
    "off", "minimal", "low", "medium", "high", "xhigh", "max", "auto", "inherit",
];
const BUILTIN_ROLES: &[(&str, &str)] = &[
    ("default", "Default"),
    ("smol", "Fast"),
    ("slow", "Thinking"),
    ("vision", "Vision"),
    ("plan", "Architect"),
    ("commit", "Commit"),
    ("tiny", "Tiny"),
    ("memory", "Memory"),
    ("task", "Subtask"),
    ("advisor", "Advisor"),
    ("widget", "Job widgets"),
    ("image", "Image generation"),
    ("web", "Web search"),
    ("speech", "Speech"),
    ("dictation", "Dictation"),
    ("judge", "Judge"),
];

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
enum Origin {
    Bundled,
    User,
    Project,
    Plugin,
}

#[derive(Clone)]
struct Definition {
    name: String,
    description: String,
    model: Option<String>,
    thinking: Option<String>,
    origin: Origin,
}

#[derive(Deserialize)]
struct Frontmatter {
    name: String,
    description: String,
    model: Option<Value>,
    #[serde(rename = "thinkingLevel")]
    thinking_level: Option<String>,
    #[serde(rename = "thinking-level")]
    legacy_thinking_level: Option<String>,
    thinking: Option<String>,
}

impl Frontmatter {
    fn definition(self, origin: Origin) -> Option<Definition> {
        if self.name.is_empty()
            || self.description.is_empty()
            || matches!(
                self.name.trim().to_ascii_lowercase().as_str(),
                "main" | "sub"
            )
        {
            return None;
        }
        let model = self.model.as_ref().and_then(selector_list);
        let thinking = self
            .thinking_level
            .or(self.legacy_thinking_level)
            .or(self.thinking)
            .and_then(|level| canonical_effort(&level).map(str::to_owned));
        Some(Definition {
            name: self.name,
            description: self.description,
            model,
            thinking,
            origin,
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Agent {
    name: String,
    description: String,
    source: Origin,
    #[serde(skip_serializing_if = "Option::is_none")]
    definition_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    definition_thinking: Option<String>,
    #[serde(rename = "override", skip_serializing_if = "Option::is_none")]
    model_override: Option<Override>,
    disabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    disabled_source: Option<Source>,
    project_scope: bool,
}

#[derive(Serialize)]
struct Override {
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking: Option<&'static str>,
    source: Source,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Role<'a> {
    role: &'a str,
    label: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<&'a str>,
    source: Source,
    project_scope: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Unpacked {
    total: usize,
    written: Vec<PathBuf>,
    skipped: Vec<PathBuf>,
}

struct Bundle {
    binary: PathBuf,
    modified: SystemTime,
    definitions: Arc<[Definition]>,
}

#[derive(Default)]
struct BundleCache {
    cached: Mutex<Option<Bundle>>,
}

static BUNDLE_CACHE: BundleCache = BundleCache {
    cached: Mutex::new(None),
};
static UNPACK_GATE: Semaphore = Semaphore::const_new(1);

impl BundleCache {
    async fn get(&self, runner: &impl Runner, binary: &Path) -> Result<Arc<[Definition]>> {
        let binary = tokio::fs::canonicalize(binary)
            .await
            .map_err(|error| AdminError::io("Could not resolve omp's executable", error))?;
        let _permit = UNPACK_GATE.acquire().await.map_err(|_| {
            AdminError::new("omp_unavailable", "omp administration is shutting down.")
        })?;
        let modified = tokio::fs::metadata(&binary)
            .await
            .and_then(|meta| meta.modified())
            .map_err(|error| AdminError::io("Could not identify omp's executable", error))?;
        if let Some(bundle) = self
            .cached
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .filter(|bundle| bundle.binary == binary && bundle.modified == modified)
        {
            return Ok(Arc::clone(&bundle.definitions));
        }
        let definitions = unpack(runner).await?;
        *self
            .cached
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Bundle {
            binary,
            modified,
            definitions: Arc::clone(&definitions),
        });
        Ok(definitions)
    }
}

async fn unpack(runner: &impl Runner) -> Result<Arc<[Definition]>> {
    let scratch = Scratch::new().await?;
    let target = scratch.path().join("agents");
    let mut args = runner::args(["agents", "unpack", "--json", "--dir"]);
    args.push(target.as_os_str().into());
    let unpacked: Unpacked = runner::json(runner, scratch.path(), args, "agents unpack").await?;
    if unpacked.total != unpacked.written.len()
        || !unpacked.skipped.is_empty()
        || unpacked.total > 512
    {
        return Err(AdminError::unexpected("agents unpack"));
    }
    let mut definitions = Vec::with_capacity(unpacked.total);
    for path in unpacked.written {
        if path.parent() != Some(target.as_path()) || path.extension().is_none_or(|ext| ext != "md")
        {
            return Err(AdminError::unexpected("agents unpack"));
        }
        let definition = frontmatter::read::<Frontmatter>(&path)
            .await
            .and_then(|header| header.definition(Origin::Bundled))
            .ok_or_else(|| AdminError::unexpected("agents unpack"))?;
        definitions.push(definition);
    }
    Ok(definitions.into())
}

async fn directory(dir: &Path, origin: Origin) -> Result<Vec<Definition>> {
    let mut entries = match tokio::fs::read_dir(dir).await {
        Ok(entries) => entries,
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            return Ok(Vec::new());
        }
        Err(error) => {
            return Err(AdminError::io(
                "Could not read an agent definitions directory",
                error,
            ));
        }
    };
    let mut paths = Vec::new();
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|error| AdminError::io("Could not read an agent definition", error))?
    {
        let path = entry.path();
        if path.extension().is_some_and(|ext| ext == "md") {
            paths.push(path);
        }
    }
    paths.sort_unstable();
    let mut definitions = Vec::new();
    for path in paths {
        if let Some(definition) = frontmatter::read::<Frontmatter>(&path)
            .await
            .and_then(|meta| meta.definition(origin))
        {
            definitions.push(definition);
        }
    }
    Ok(definitions)
}

async fn project_agents(cwd: Option<&Path>) -> Result<Vec<Definition>> {
    if let Some(cwd) = cwd {
        for folder in cwd.ancestors() {
            let path = folder.join(".omp").join("agents");
            if tokio::fs::metadata(&path)
                .await
                .is_ok_and(|meta| meta.is_dir())
            {
                return directory(&path, Origin::Project).await;
            }
        }
    }
    Ok(Vec::new())
}

pub(crate) struct Definitions {
    project: Vec<Definition>,
    user: Vec<Definition>,
    plugin: Vec<Definition>,
    bundle: Arc<[Definition]>,
}

pub(crate) async fn definitions(
    runner: &impl Runner,
    binary: &Path,
    agent_dir: &Path,
    cwd: Option<&Path>,
    snapshot: &Snapshot,
) -> Result<Definitions> {
    let user = agent_dir.join("agents");
    let (project, user, bundle) = tokio::try_join!(
        project_agents(cwd),
        directory(&user, Origin::User),
        BUNDLE_CACHE.get(runner, binary)
    )?;
    let mut plugin = Vec::new();
    if !snapshot
        .effective("disabledProviders")
        .and_then(Value::as_array)
        .is_some_and(|providers| providers.iter().any(|provider| provider == "omp-plugins"))
    {
        let scratch = Scratch::new().await?;
        let inventory = plugins::inventory(runner, cwd.unwrap_or(scratch.path())).await?;
        for path in inventory.npm_agent_dirs() {
            plugin.extend(directory(&path, Origin::Plugin).await?);
        }
    }
    Ok(Definitions {
        project,
        user,
        plugin,
        bundle,
    })
}

impl Definitions {
    fn by_precedence(&self) -> impl Iterator<Item = &Definition> {
        self.project
            .iter()
            .chain(&self.user)
            .chain(&self.plugin)
            .chain(self.bundle.iter())
    }

    pub(crate) fn selector_for(&self, name: &str) -> Option<&str> {
        self.by_precedence()
            .find(|definition| definition.name == name)?
            .model
            .as_deref()
    }

    pub(crate) fn agents(&self, snapshot: &Snapshot) -> Vec<Agent> {
        let mut seen = HashSet::new();
        let mut agents: Vec<_> = self
            .by_precedence()
            .filter(|def| seen.insert(def.name.as_str()))
            .map(|definition| {
                let (disabled, disabled_source) = disabled_agent(snapshot, &definition.name);
                Agent {
                    name: definition.name.clone(),
                    description: definition.description.clone(),
                    source: definition.origin,
                    definition_model: definition.model.clone(),
                    definition_thinking: definition.thinking.clone(),
                    model_override: agent_override(snapshot, &definition.name),
                    disabled,
                    disabled_source,
                    project_scope: false,
                }
            })
            .collect();
        agents.sort_unstable_by(|a, b| a.name.cmp(&b.name));
        agents
    }
}

fn disabled_agent(snapshot: &Snapshot, name: &str) -> (bool, Option<Source>) {
    let member = |value: Option<&Value>| {
        value
            .and_then(Value::as_array)
            .is_some_and(|list| list.iter().any(|item| item == name))
    };
    let disabled = member(snapshot.effective(DISABLED_AGENTS));
    let project = snapshot.project(DISABLED_AGENTS);
    let source = snapshot.source(DISABLED_AGENTS);
    // An enabled project row can still be explicitly overriding an inherited
    // disabled entry; do not label it as a schema default.
    let overrides_disabled =
        project.is_some_and(Value::is_array) && member(snapshot.global(DISABLED_AGENTS));
    (
        disabled,
        (source != Source::Default && (disabled || overrides_disabled)).then_some(source),
    )
}

fn agent_override(snapshot: &Snapshot, name: &str) -> Option<Override> {
    let model = selector_list(snapshot.effective(AGENT_MODELS)?.get(name)?)?;
    let source = if snapshot
        .project(AGENT_MODELS)
        .and_then(|record| record.get(name))
        .is_some()
    {
        Source::Project
    } else if snapshot
        .global(AGENT_MODELS)
        .and_then(|record| record.get(name))
        .is_some()
    {
        Source::Global
    } else {
        Source::Default
    };
    let mut patterns = model.split(',').map(str::trim).map(split_effort);
    let (_, first_level) = patterns.next()?;
    let thinking = first_level.filter(|level| patterns.all(|(_, next)| next == Some(*level)));
    let model = if thinking.is_some() {
        model
            .split(',')
            .map(str::trim)
            .map(|selector| split_effort(selector).0)
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        model
    };
    Some(Override {
        model,
        thinking,
        source,
    })
}

pub(crate) fn roles(snapshot: &Snapshot) -> Vec<Role<'_>> {
    let tags = snapshot.effective("modelTags").and_then(Value::as_object);
    let mut custom = BTreeSet::new();
    if let Some(effective) = snapshot.effective(MODEL_ROLES).and_then(Value::as_object) {
        custom.extend(effective.keys().map(String::as_str));
    }
    if let Some(tags) = tags {
        custom.extend(tags.keys().map(String::as_str));
    }
    if let Some(order) = snapshot.effective("cycleOrder").and_then(Value::as_array) {
        custom.extend(order.iter().filter_map(Value::as_str));
    }
    BUILTIN_ROLES
        .iter()
        .copied()
        .chain(
            custom
                .into_iter()
                .filter(|id| !BUILTIN_ROLES.iter().any(|(role, _)| role == id))
                .map(|id| (id, id)),
        )
        .map(|(role, label)| {
            let project = role_value(snapshot.project(MODEL_ROLES), role);
            let global = role_value(snapshot.global(MODEL_ROLES), role);
            let source = if project.is_some() {
                Source::Project
            } else if global.is_some() {
                Source::Global
            } else {
                Source::Default
            };
            let label = tags
                .and_then(|tags| tags.get(role))
                .and_then(|tag| tag.get("name"))
                .and_then(Value::as_str)
                .filter(|label| !label.is_empty())
                .unwrap_or(label);
            Role {
                role,
                label,
                model: role_value(snapshot.effective(MODEL_ROLES), role),
                source,
                project_scope: true,
            }
        })
        .collect()
}

fn role_value<'a>(layer: Option<&'a Value>, role: &str) -> Option<&'a str> {
    layer?
        .get(role)?
        .as_str()
        .map(str::trim)
        .filter(|model| !model.is_empty())
}

fn selector_list(value: &Value) -> Option<String> {
    let patterns = if let Some(selector) = value.as_str() {
        selector
            .split(',')
            .map(str::trim)
            .filter(|selector| !selector.is_empty())
            .collect::<Vec<_>>()
    } else {
        value
            .as_array()?
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|selector| !selector.is_empty())
            .collect()
    };
    (!patterns.is_empty()).then(|| patterns.join(", "))
}

fn canonical_effort(level: &str) -> Option<&'static str> {
    EFFORTS
        .iter()
        .copied()
        .find(|effort| level.trim().eq_ignore_ascii_case(effort))
}

fn split_effort(selector: &str) -> (&str, Option<&'static str>) {
    if let Some((model, suffix)) = selector.rsplit_once(':')
        && let Some(effort) = canonical_effort(suffix)
    {
        return (model, Some(effort));
    }
    (selector, None)
}

#[derive(Default)]
enum Edit<T> {
    #[default]
    Keep,
    Clear,
    Set(T),
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Edit<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(match Option::deserialize(deserializer)? {
            Some(value) => Self::Set(value),
            None => Self::Clear,
        })
    }
}

#[derive(Deserialize)]
pub(crate) struct Change {
    pub(crate) name: String,
    #[serde(default)]
    model: Edit<String>,
    #[serde(default)]
    thinking: Edit<String>,
    disabled: Option<bool>,
}

impl Change {
    pub(crate) fn validate(&self) -> Result<()> {
        validate_record_key(&self.name, "agent name")?;
        if let Edit::Set(model) = &self.model {
            validate_identifier(model, "model selector")?;
        }
        if let Edit::Set(thinking) = &self.thinking
            && canonical_effort(thinking).is_none()
        {
            return Err(AdminError::invalid("Unknown reasoning effort."));
        }
        if matches!(self.model, Edit::Keep)
            && matches!(self.thinking, Edit::Keep)
            && self.disabled.is_none()
        {
            return Err(AdminError::invalid("No agent changes were supplied."));
        }
        Ok(())
    }

    pub(crate) fn needs_definition(&self) -> bool {
        !matches!(self.model, Edit::Set(_)) && matches!(self.thinking, Edit::Set(_))
    }
}

fn validate_record_key(key: &str, label: &str) -> Result<()> {
    validate_identifier(key, label)?;
    if matches!(key, "__proto__" | "constructor" | "prototype") {
        return Err(AdminError::invalid(format!("Invalid {label}.")));
    }
    Ok(())
}

pub(crate) async fn apply(
    runner: &impl Runner,
    change: Change,
    definition: Option<&str>,
) -> Result<()> {
    change.validate()?;
    if !matches!(change.model, Edit::Keep) || !matches!(change.thinking, Edit::Keep) {
        config::modify_global(runner, AGENT_MODELS, |value| {
            let mut values = config::record(value);
            let old = values.get(&change.name);
            let next = updated_override(&change, old, definition);
            if old == next.as_ref() {
                return Ok(None);
            }
            if let Some(next) = next {
                values.insert(change.name.clone(), next);
            } else {
                values.remove(&change.name);
            }
            Ok(Some(Value::Object(values)))
        })
        .await?;
    }
    if let Some(disabled) = change.disabled {
        config::modify_global(runner, DISABLED_AGENTS, |value| {
            let mut list = config::list_items(value);
            let present = list.iter().any(|entry| entry == &change.name);
            if present == disabled {
                return Ok(None);
            }
            if disabled {
                list.push(Value::String(change.name));
            } else {
                list.retain(|entry| entry != &change.name);
            }
            Ok(Some(Value::Array(list)))
        })
        .await?;
    }
    Ok(())
}

fn updated_override(
    change: &Change,
    old: Option<&Value>,
    definition: Option<&str>,
) -> Option<Value> {
    if matches!(change.model, Edit::Clear) && !matches!(change.thinking, Edit::Set(_)) {
        return None;
    }
    let old = old.and_then(selector_list);
    let raw = match &change.model {
        Edit::Keep => old.as_deref(),
        Edit::Clear => None,
        Edit::Set(model) => Some(model.as_str()),
    };
    let raw = raw.or_else(|| {
        matches!(change.thinking, Edit::Set(_)).then(|| definition.unwrap_or("@default"))
    })?;
    let prior_effort = old
        .as_deref()
        .and_then(|value| split_effort(value.split(',').next()?.trim()).1);
    let selectors: Vec<_> = raw
        .split(',')
        .map(str::trim)
        .filter(|selector| !selector.is_empty())
        .map(|selector| {
            let (base, level) = split_effort(selector);
            let level = match &change.thinking {
                Edit::Clear => None,
                Edit::Keep => level.or(prior_effort),
                Edit::Set(level) => canonical_effort(level),
            };
            level.map_or_else(|| base.to_owned(), |level| format!("{base}:{level}"))
        })
        .collect();
    match selectors.as_slice() {
        [] => None,
        [only] => Some(Value::String(only.clone())),
        _ => Some(Value::Array(
            selectors.into_iter().map(Value::String).collect(),
        )),
    }
}

pub(crate) fn role_change(role: String, model: Option<String>) -> Result<Map<String, Value>> {
    validate_record_key(&role, "model role")?;
    if let Some(model) = model.as_deref() {
        validate_identifier(model, "model selector")?;
    }
    Ok(Map::from_iter([(
        role,
        model.map_or(Value::Null, Value::String),
    )]))
}

pub(crate) async fn apply_global_role(
    runner: &impl Runner,
    changes: Map<String, Value>,
) -> Result<()> {
    config::modify_global(runner, MODEL_ROLES, |value| {
        let mut roles = config::record(value);
        let mut changed = false;
        for (role, model) in changes {
            if model.is_null() {
                changed |= roles.remove(&role).is_some();
            } else if roles.get(&role) != Some(&model) {
                roles.insert(role, model);
                changed = true;
            }
        }
        Ok(changed.then_some(Value::Object(roles)))
    })
    .await
}
