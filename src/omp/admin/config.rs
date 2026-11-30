//! Allowlisted settings read through omp's effective and persisted layers.
//! Writes use omp's typed CLI parser and are serialised per setting.

use super::{
    AdminError, Result,
    runner::{self, Runner, Scratch},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{collections::BTreeMap, path::Path};
use tokio::sync::{Semaphore, SemaphorePermit};

pub(crate) const MODEL_ROLES: &str = "modelRoles";
pub(super) const AGENT_MODELS: &str = "task.agentModelOverrides";
pub(super) const DISABLED_AGENTS: &str = "task.disabledAgents";
pub(super) const DISABLED_EXTENSIONS: &str = "disabledExtensions";
pub(super) const IGNORED_SKILLS: &str = "skills.ignoredSkills";

const THINKING: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max"];
const CONFIGURED_THINKING: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max", "auto"];
const COMPACTION: &[&str] = &["remote", "snapcompact", "handoff", "shake", "soft"];
const OPENAI_TIER: &[&str] = &[
    "none",
    "auto",
    "default",
    "flex",
    "scale",
    "priority",
    "ultrafast",
];
const INHERITED_TIER: &[&str] = &[
    "inherit",
    "none",
    "auto",
    "default",
    "flex",
    "scale",
    "priority",
    "ultrafast",
];

#[derive(Clone, Copy)]
enum Kind {
    Boolean,
    Number {
        min: f64,
        max: Option<f64>,
        unit: &'static str,
        integer: bool,
    },
    String,
    Enum(&'static [&'static str]),
    Strings(&'static [&'static str]),
    Record,
}

const fn integer(min: f64, max: Option<f64>, unit: &'static str) -> Kind {
    Kind::Number {
        min,
        max,
        unit,
        integer: true,
    }
}

const COST: Kind = Kind::Number {
    min: 0.0,
    max: None,
    unit: "USD",
    integer: false,
};

pub(crate) struct Spec {
    key: &'static str,
    kind: Kind,
    label: &'static str,
    description: &'static str,
    pub(crate) project_scope: bool,
    gate: Semaphore,
}

impl Spec {
    const fn new(
        key: &'static str,
        kind: Kind,
        label: &'static str,
        description: &'static str,
    ) -> Self {
        Self {
            key,
            kind,
            label,
            description,
            project_scope: false,
            gate: Semaphore::const_new(1),
        }
    }

    const fn project(mut self) -> Self {
        self.project_scope = true;
        self
    }

    pub(crate) async fn lock(&self) -> Result<SemaphorePermit<'_>> {
        self.gate
            .acquire()
            .await
            .map_err(|_| AdminError::new("omp_unavailable", "omp administration is shutting down."))
    }

    pub(crate) fn validate(&self, value: &Value) -> Result<()> {
        let valid = match self.kind {
            Kind::Boolean => value.is_boolean(),
            Kind::Number {
                min, max, integer, ..
            } => value.as_f64().is_some_and(|number| {
                number >= min
                    && max.is_none_or(|max| number <= max)
                    && (!integer || number.fract() == 0.0)
                    && (!matches!(self.key, "session.warnCost" | "session.maxCost") || number > 0.0)
                    && (!matches!(
                        self.key,
                        "compaction.thresholdPercent" | "compaction.thresholdTokens"
                    ) || number != 0.0)
            }),
            Kind::String => value.as_str().is_some_and(valid_string),
            Kind::Enum(options) => value.as_str().is_some_and(|s| options.contains(&s)),
            Kind::Strings(options) => value.as_array().is_some_and(|items| {
                items.len() <= 512
                    && (options.is_empty() || !items.is_empty())
                    && items.iter().enumerate().all(|(index, item)| {
                        item.as_str().is_some_and(|s| {
                            valid_string(s)
                                && (options.is_empty()
                                    || options.contains(&s) && !items[..index].contains(item))
                        })
                    })
            }),
            Kind::Record => value.as_object().is_some_and(|record| {
                record.len() <= 512
                    && record.iter().all(|(key, value)| {
                        !matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                            && valid_string(key)
                            && !key.trim().is_empty()
                            && (value.as_str().is_some_and(valid_string)
                                || (self.key == MODEL_ROLES && value.is_null())
                                || (self.key == AGENT_MODELS
                                    && value.as_array().is_some_and(|values| {
                                        values.len() <= 64
                                            && values
                                                .iter()
                                                .all(|item| item.as_str().is_some_and(valid_string))
                                    })))
                    })
            }),
        };
        if valid {
            Ok(())
        } else {
            Err(AdminError::invalid(format!(
                "Invalid value for {}.",
                self.key
            )))
        }
    }

    fn schema(&self) -> Schema {
        let (kind, options, min, max, unit) = match self.kind {
            Kind::Boolean => ("boolean", None, None, None, None),
            Kind::Number { min, max, unit, .. } => ("number", None, Some(min), max, Some(unit)),
            Kind::String => ("string", None, None, None, None),
            Kind::Enum(options) => ("enum", Some(options), None, None, None),
            Kind::Strings(options) => (
                "string[]",
                (!options.is_empty()).then_some(options),
                None,
                None,
                None,
            ),
            Kind::Record => ("record", None, None, None, None),
        };
        Schema {
            kind,
            options,
            min,
            max,
            unit,
            label: self.label,
            description: self.description,
            project_scope: self.project_scope,
        }
    }
}

fn valid_string(value: &str) -> bool {
    value.len() <= 1024 && !value.chars().any(char::is_control)
}

// omp v19.1.0 config/all-settings.ts loads these from session/settings.ts,
// session/context-settings.ts, config/model-settings.ts, advisor/settings.ts,
// edit/settings.ts, task/settings.ts and extensibility/settings.ts.
// An array, not `&[Spec]`: each spec owns a write gate (`Semaphore`), and a
// static may not borrow a temporary with interior mutability.
static SETTINGS: [Spec; 36] = [
    Spec::new(
        "compaction.enabled",
        Kind::Boolean,
        "Automatic compaction",
        "Compact context when it reaches the configured threshold.",
    ),
    Spec::new(
        "compaction.midTurnEnabled",
        Kind::Boolean,
        "Mid-turn compaction",
        "Allow compaction at safe tool-loop boundaries during a turn.",
    ),
    Spec::new(
        "compaction.thresholdPercent",
        integer(-1.0, Some(100.0), "%"),
        "Context threshold",
        "Percentage of the context window; -1 uses the reserve-based threshold.",
    ),
    Spec::new(
        "compaction.thresholdTokens",
        integer(-1.0, None, "tokens"),
        "Token threshold",
        "Fixed context threshold; -1 uses the percentage or reserve instead.",
    ),
    Spec::new(
        "compaction.methodOrder",
        Kind::Strings(COMPACTION),
        "Compaction method order",
        "Try these methods in order when compacting automatically.",
    ),
    Spec::new(
        "compaction.keepRecentTokens",
        integer(0.0, None, "tokens"),
        "Keep recent tokens",
        "How much recent context to retain verbatim in a summary compaction.",
    ),
    Spec::new(
        "compaction.autoContinue",
        Kind::Boolean,
        "Continue after compaction",
        "Resume work automatically after compacting.",
    ),
    Spec::new(
        "session.warnCost",
        COST,
        "Spending warning",
        "Warn when a conversation and its subagents reach this cost in USD.",
    ),
    Spec::new(
        "session.maxCost",
        COST,
        "Spending cap",
        "Block new model requests after a conversation and its subagents reach this cost in USD.",
    ),
    Spec::new(
        "advisor.enabled",
        Kind::Boolean,
        "Advisor",
        "Use the advisor model to review turns and provide feedback.",
    ),
    Spec::new(
        "prewalk.enabled",
        Kind::Boolean,
        "Prewalk",
        "Plan with the active model, then switch models at the first eligible edit.",
    ),
    Spec::new(
        "prewalk.from",
        Kind::String,
        "Prewalk planning model",
        "Model or role used when restarting prewalk.",
    ),
    Spec::new(
        "prewalk.into",
        Kind::String,
        "Prewalk target",
        "Model or role used to implement the plan after the handoff.",
    ),
    Spec::new(
        "prewalk.auto",
        Kind::Enum(&["off", "suggest", "on"]),
        "Automatic prewalk",
        "Have the judge model decide when to recommend or arm prewalk.",
    ),
    Spec::new(
        "prewalk.autoTarget",
        Kind::String,
        "Automatic prewalk target",
        "Model or role used by automatic prewalk handoffs.",
    ),
    Spec::new(
        "defaultThinkingLevel",
        Kind::Enum(CONFIGURED_THINKING),
        "Default thinking level",
        "Reasoning effort for models that support it.",
    ),
    Spec::new(
        "enabledModels",
        Kind::Strings(&[]),
        "Enabled models",
        "Model selector patterns available to pick; an empty list leaves them unrestricted.",
    ),
    Spec::new(
        "retry.maxRetries",
        integer(0.0, None, "attempts"),
        "Maximum retries",
        "How many times to retry a failed model request.",
    ),
    Spec::new(
        "retry.maxDelayMs",
        integer(0.0, None, "ms"),
        "Maximum retry delay",
        "Fail instead of waiting longer than this; zero disables the ceiling.",
    ),
    Spec::new(
        "edit.mode",
        Kind::Enum(&[
            "replace",
            "patch",
            "hashline",
            "apply_patch",
            "sloppy",
            "magic",
            "none",
        ]),
        "Edit mode",
        "Edit tool variant offered to the model.",
    ),
    Spec::new(
        "providers.cacheWarming",
        Kind::Enum(&["off", "streaming", "idle"]),
        "Cache warming",
        "When to refresh the provider's prompt cache before it expires.",
    ),
    Spec::new(
        "providers.cacheWarmingStrategy",
        Kind::Enum(&["auto", "keepalive", "compact"]),
        "Cache warming strategy",
        "Whether to keep refreshing or compact before the cache expires.",
    ),
    Spec::new(
        "tier.openai",
        Kind::Enum(OPENAI_TIER),
        "OpenAI service tier",
        "Processing tier for eligible OpenAI-family requests.",
    ),
    Spec::new(
        "tier.anthropic",
        Kind::Enum(&["none", "priority"]),
        "Anthropic service tier",
        "Processing tier for eligible Claude requests.",
    ),
    Spec::new(
        "tier.google",
        Kind::Enum(&["none", "flex", "priority"]),
        "Google service tier",
        "Processing tier for eligible Gemini requests.",
    ),
    Spec::new(
        "tier.subagent",
        Kind::Enum(INHERITED_TIER),
        "Subagent service tier",
        "Tier for spawned subagents; inherit follows the current session.",
    ),
    Spec::new(
        "tier.advisor",
        Kind::Enum(INHERITED_TIER),
        "Advisor service tier",
        "Tier for the advisor; inherit follows the current session.",
    ),
    Spec::new(
        "skills.enabled",
        Kind::Boolean,
        "Skills",
        "Allow omp to discover and load skills.",
    ),
    Spec::new(
        IGNORED_SKILLS,
        Kind::Strings(&[]),
        "Ignored skills",
        "Skill name patterns that omp must not load.",
    ),
    Spec::new(
        "skills.includeSkills",
        Kind::Strings(&[]),
        "Included skills",
        "Only load skill names matching these patterns when this list is not empty.",
    ),
    Spec::new(
        DISABLED_EXTENSIONS,
        Kind::Strings(&[]),
        "Disabled extensions",
        "Extension identifiers, including skill:<name>, that should remain disabled.",
    ),
    Spec::new(
        "task.enableEffort",
        Kind::Boolean,
        "Per-task effort",
        "Allow callers to request a reasoning effort for each subagent spawn.",
    ),
    Spec::new(
        "task.maxEffort",
        Kind::Enum(THINKING),
        "Maximum task effort",
        "Maximum reasoning effort available to task spawns.",
    ),
    Spec::new(
        MODEL_ROLES,
        Kind::Record,
        "Model roles",
        "Assignments from omp model roles to model selectors.",
    )
    .project(),
    Spec::new(
        AGENT_MODELS,
        Kind::Record,
        "Agent model overrides",
        "Overrides from agent names to model selectors, optionally with an effort suffix.",
    ),
    Spec::new(
        DISABLED_AGENTS,
        Kind::Strings(&[]),
        "Disabled agents",
        "Agent names that should not be available for delegation.",
    ),
];

pub(crate) fn spec(key: &str) -> Result<&'static Spec> {
    SETTINGS
        .iter()
        .find(|spec| spec.key == key)
        .ok_or_else(|| AdminError::invalid("This setting is not editable in Pulse."))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Schema {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(rename = "enum", skip_serializing_if = "Option::is_none")]
    options: Option<&'static [&'static str]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unit: Option<&'static str>,
    label: &'static str,
    description: &'static str,
    project_scope: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Source {
    Default,
    Global,
    Project,
}

#[derive(Serialize)]
pub(crate) struct Setting<'a> {
    key: &'static str,
    value: &'a Value,
    source: Source,
    schema: Schema,
}

#[derive(Deserialize)]
struct CliSetting {
    #[serde(default)]
    value: Value,
}

type Layer = BTreeMap<String, CliSetting>;

pub(crate) struct Snapshot {
    effective: Layer,
    global: Layer,
    project: Layer,
}

impl Snapshot {
    pub(crate) fn settings(&self) -> impl Iterator<Item = Setting<'_>> {
        SETTINGS.iter().filter_map(|spec| self.setting(spec))
    }

    pub(crate) fn setting(&self, spec: &Spec) -> Option<Setting<'_>> {
        let key = spec.key;
        Some(Setting {
            key,
            value: self.effective(key)?,
            source: self.source(key),
            schema: spec.schema(),
        })
    }

    pub(super) fn source(&self, key: &str) -> Source {
        if self.project(key).is_some_and(|value| !value.is_null()) {
            Source::Project
        } else if self.global(key).is_some_and(|value| !value.is_null()) {
            Source::Global
        } else {
            Source::Default
        }
    }

    pub(super) fn effective(&self, key: &str) -> Option<&Value> {
        self.effective.get(key).map(|entry| &entry.value)
    }

    pub(super) fn global(&self, key: &str) -> Option<&Value> {
        self.global.get(key).map(|entry| &entry.value)
    }

    pub(super) fn project(&self, key: &str) -> Option<&Value> {
        self.project.get(key).map(|entry| &entry.value)
    }
}

async fn list(runner: &impl Runner, cwd: &Path, scope: Option<&str>) -> Result<Layer> {
    let mut args = runner::args(["config", "list", "--json"]);
    if let Some(scope) = scope {
        args.extend(runner::args(["--scope", scope]));
    }
    runner::json(runner, cwd, args, "config list").await
}

pub(crate) async fn snapshot(runner: &impl Runner, cwd: Option<&Path>) -> Result<Snapshot> {
    if let Some(cwd) = cwd {
        let (effective, global, project) = tokio::try_join!(
            list(runner, cwd, None),
            list(runner, cwd, Some("global")),
            list(runner, cwd, Some("project"))
        )?;
        Ok(Snapshot {
            effective,
            global,
            project,
        })
    } else {
        // HOME itself may have a project config. A neutral cwd asks the active
        // profile for global settings, not whichever project Pulse runs in.
        let scratch = Scratch::new().await?;
        let (effective, global) = tokio::try_join!(
            list(runner, scratch.path(), None),
            list(runner, scratch.path(), Some("global"))
        )?;
        Ok(Snapshot {
            effective,
            global,
            project: Layer::new(),
        })
    }
}

pub(crate) enum Change {
    Set(Value),
    Reset,
}

#[derive(Deserialize)]
struct CliWrite {
    key: String,
    #[serde(default)]
    value: Value,
}

async fn apply(runner: &impl Runner, cwd: &Path, spec: &Spec, change: Change) -> Result<()> {
    let mut args = runner::args(["config", "--json"]);
    let (operation, expected) = match &change {
        Change::Set(value) => ("set", Some(value)),
        Change::Reset => ("reset", None),
    };
    args.insert(1, operation.into());
    // JSON quoting works even for empty strings and values that look like
    // CLI flags. omp's parser explicitly accepts JSON literals for strings.
    args.push(spec.key.into());
    if let Some(value) = expected {
        let encoded = value.to_string();
        if encoded.len() > 24 * 1024 {
            return Err(AdminError::invalid("This setting value is too large."));
        }
        if encoded.starts_with('-') {
            // The CLI uses strict node:util flag parsing. The -1 compaction
            // defaults are values, not short options.
            args.push("--".into());
        }
        args.push(encoded.into());
    }
    let response: CliWrite = runner::json(runner, cwd, args, "config write").await?;
    if response.key != spec.key {
        return Err(AdminError::unexpected("config write"));
    }
    if let Some(expected) = expected
        && &response.value != expected
        && !(response.value.is_number()
            && expected.is_number()
            && response.value.as_f64() == expected.as_f64())
    {
        return Err(AdminError::new(
            "omp_config_conflict",
            "The setting changed on the computer while omp was saving it.",
        ));
    }
    Ok(())
}

/// Hold the setting's permit while applying a validated global edit. A string
/// list editor must not delete enabledModels' separately scoped rules.
/// The caller keeps the permit through any readback that forms its response.
pub(crate) async fn apply_global(
    runner: &impl Runner,
    spec: &Spec,
    mut change: Change,
) -> Result<()> {
    let scratch = Scratch::new().await?;
    if let Change::Set(value) = &mut change {
        spec.validate(value)?;
        if spec.key == "enabledModels"
            && let Some(next) = value.as_array_mut()
        {
            let raw = list(runner, scratch.path(), Some("global")).await?;
            if let Some(entries) = raw.get(spec.key).and_then(|entry| entry.value.as_array()) {
                // Keep path rules first: omp applies the first matching path.
                next.splice(
                    ..0,
                    entries.iter().filter(|entry| entry.is_object()).cloned(),
                );
            }
        }
    }
    apply(runner, scratch.path(), spec, change).await
}

pub(super) async fn modify_global(
    runner: &impl Runner,
    key: &str,
    modify: impl FnOnce(Option<Value>) -> Result<Option<Value>> + Send,
) -> Result<()> {
    let spec = spec(key)?;
    let _permit = spec.lock().await?;
    let scratch = Scratch::new().await?;
    let mut raw = list(runner, scratch.path(), Some("global")).await?;
    if let Some(next) = modify(raw.remove(key).map(|entry| entry.value))? {
        spec.validate(&next)?;
        apply(runner, scratch.path(), spec, Change::Set(next)).await?;
    }
    Ok(())
}

/// The v19.1 native project writer can only set/clear individual model roles.
/// Diff the requested record against the project layer, not inherited globals.
pub(crate) fn project_role_changes(snapshot: &Snapshot, change: Change) -> Map<String, Value> {
    let mut requested = match change {
        Change::Set(Value::Object(roles)) => roles,
        Change::Set(_) | Change::Reset => Map::new(),
    };
    if let Some(current) = snapshot.project(MODEL_ROLES).and_then(Value::as_object) {
        for (role, model) in current {
            if !model.is_null() && !requested.contains_key(role) {
                requested.insert(role.clone(), Value::Null);
            }
        }
        requested.retain(|role, next| current.get(role) != Some(next));
    }
    requested
}

pub(super) fn record(value: Option<Value>) -> Map<String, Value> {
    match value {
        Some(Value::Object(record)) => record,
        _ => Map::new(),
    }
}

pub(super) fn list_items(value: Option<Value>) -> Vec<Value> {
    match value {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}
