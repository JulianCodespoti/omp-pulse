//! Allowlisted settings read through omp's effective and persisted layers.
//! Writes use omp's typed CLI parser and are serialised per setting.

use super::{
    AdminError, Result,
    runner::{self, Runner, Scratch},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    sync::OnceLock,
};
use tokio::sync::{Semaphore, SemaphorePermit};

pub(crate) const MODEL_ROLES: &str = "modelRoles";
pub(super) const AGENT_MODELS: &str = "task.agentModelOverrides";
pub(super) const DISABLED_AGENTS: &str = "task.disabledAgents";
pub(super) const DISABLED_EXTENSIONS: &str = "disabledExtensions";
pub(super) const IGNORED_SKILLS: &str = "skills.ignoredSkills";

const CATALOG_JSON: &str = include_str!("omp_settings_catalog.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogEntry {
    key: String,
    #[serde(rename = "type")]
    kind: String,
    label: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    tab: Option<String>,
    #[serde(default)]
    group: Option<String>,
    #[serde(rename = "enum", default)]
    options: Option<Vec<String>>,
    #[serde(default)]
    min: Option<f64>,
    #[serde(default)]
    max: Option<f64>,
    #[serde(default)]
    unit: Option<String>,
    #[serde(default)]
    integer: Option<bool>,
    #[serde(default)]
    project_scope: bool,
}

enum Kind {
    Boolean,
    Number {
        min: Option<f64>,
        max: Option<f64>,
        unit: Option<String>,
        integer: bool,
    },
    String,
    Enum(Vec<String>),
    Strings(Vec<String>),
    Record,
}

pub(crate) struct Spec {
    key: String,
    kind: Kind,
    label: String,
    description: String,
    tab: Option<String>,
    group: Option<String>,
    pub(crate) project_scope: bool,
    gate: Semaphore,
}

impl Spec {
    fn from_entry(entry: CatalogEntry) -> Option<Self> {
        let kind = match entry.kind.as_str() {
            "boolean" => Kind::Boolean,
            "number" => Kind::Number {
                min: entry.min,
                max: entry.max,
                unit: entry.unit,
                integer: entry.integer.unwrap_or(false),
            },
            "string" => Kind::String,
            "enum" => Kind::Enum(entry.options.unwrap_or_default()),
            "string[]" => Kind::Strings(entry.options.unwrap_or_default()),
            "record" => Kind::Record,
            _ => return None,
        };
        Some(Self {
            key: entry.key,
            kind,
            label: entry.label,
            description: entry.description,
            tab: entry.tab,
            group: entry.group,
            project_scope: entry.project_scope,
            gate: Semaphore::new(1),
        })
    }

    pub(crate) async fn lock(&self) -> Result<SemaphorePermit<'_>> {
        self.gate
            .acquire()
            .await
            .map_err(|_| AdminError::new("omp_unavailable", "omp administration is shutting down."))
    }

    pub(crate) fn validate(&self, value: &Value) -> Result<()> {
        let valid = match &self.kind {
            Kind::Boolean => value.is_boolean(),
            Kind::Number {
                min, max, integer, ..
            } => value.as_f64().is_some_and(|number| {
                number.is_finite()
                    && min.is_none_or(|min| number >= min)
                    && max.is_none_or(|max| number <= max)
                    && (!*integer || number.fract() == 0.0)
                    && (!matches!(self.key.as_str(), "session.warnCost" | "session.maxCost")
                        || number > 0.0)
                    && (!matches!(
                        self.key.as_str(),
                        "compaction.thresholdPercent" | "compaction.thresholdTokens"
                    ) || number != 0.0)
            }),
            Kind::String => value.as_str().is_some_and(valid_string),
            Kind::Enum(options) => value
                .as_str()
                .is_some_and(|s| options.iter().any(|opt| opt == s)),
            Kind::Strings(options) => value.as_array().is_some_and(|items| {
                items.len() <= 512
                    && (options.is_empty() || !items.is_empty())
                    && items.iter().enumerate().all(|(index, item)| {
                        item.as_str().is_some_and(|s| {
                            valid_string(s)
                                && (options.is_empty()
                                    || options.iter().any(|opt| opt == s)
                                        && !items[..index].contains(item))
                        })
                    })
            }),
            Kind::Record => value.as_object().is_some_and(|record| {
                record.len() <= 512
                    && record.iter().all(|(key, value)| {
                        !matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                            && valid_string(key)
                            && !key.trim().is_empty()
                            && valid_record_value(self.key.as_str(), value)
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

    fn schema<'a>(&'a self, fallback_description: &'a str) -> Schema<'a> {
        let (kind, options, min, max, unit) = match &self.kind {
            Kind::Boolean => ("boolean", None, None, None, None),
            Kind::Number { min, max, unit, .. } => ("number", None, *min, *max, unit.as_deref()),
            Kind::String => ("string", None, None, None, None),
            Kind::Enum(options) => ("enum", Some(options.as_slice()), None, None, None),
            Kind::Strings(options) => (
                "string[]",
                (!options.is_empty()).then_some(options.as_slice()),
                None,
                None,
                None,
            ),
            Kind::Record => ("record", None, None, None, None),
        };
        let description = if self.description.is_empty() {
            fallback_description
        } else {
            self.description.as_str()
        };
        Schema {
            kind,
            options,
            min,
            max,
            unit,
            label: self.label.as_str(),
            description,
            tab: self.tab.as_deref(),
            group: self.group.as_deref(),
            project_scope: self.project_scope,
        }
    }
}

fn valid_string(value: &str) -> bool {
    value.len() <= 1024 && !value.chars().any(char::is_control)
}

fn valid_record_value(setting_key: &str, value: &Value) -> bool {
    if value.as_str().is_some_and(valid_string) {
        return true;
    }
    if setting_key == MODEL_ROLES {
        return value.is_null();
    }
    if setting_key == AGENT_MODELS {
        return value.as_array().is_some_and(|values| {
            values.len() <= 64
                && values
                    .iter()
                    .all(|item| item.as_str().is_some_and(valid_string))
        });
    }
    // Generic non-role omp records (headers, model presets, tag maps, etc.)
    value.is_boolean()
        || value.as_f64().is_some_and(f64::is_finite)
        || value.is_null()
        || value.as_array().is_some_and(|values| {
            values.len() <= 64
                && values
                    .iter()
                    .all(|item| item.as_str().is_some_and(valid_string))
        })
}

struct Catalog {
    specs: Vec<Spec>,
    index: HashMap<String, usize>,
}

// Compiled allowlist of non-secret omp settings (derived from omp's own schema
// registry, with auth/credential/secret keys excluded). Keeping a single static
// OnceLock preserves the module's per-setting Semaphore gates and O(1) lookup.
static CATALOG: OnceLock<Catalog> = OnceLock::new();

fn catalog() -> &'static Catalog {
    CATALOG.get_or_init(|| {
        let entries: Vec<CatalogEntry> = serde_json::from_str(CATALOG_JSON).unwrap_or_default();
        let mut specs = Vec::with_capacity(entries.len());
        let mut index = HashMap::with_capacity(entries.len());
        for entry in entries {
            if let Some(spec) = Spec::from_entry(entry)
                && !index.contains_key(&spec.key)
            {
                index.insert(spec.key.clone(), specs.len());
                specs.push(spec);
            }
        }
        Catalog { specs, index }
    })
}

pub(crate) fn spec(key: &str) -> Result<&'static Spec> {
    let cat = catalog();
    cat.index
        .get(key)
        .and_then(|&idx| cat.specs.get(idx))
        .ok_or_else(|| AdminError::invalid("This setting is not editable in Pulse."))
}

#[cfg(test)]
pub(crate) fn catalog_len() -> usize {
    catalog().specs.len()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Schema<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(rename = "enum", skip_serializing_if = "Option::is_none")]
    options: Option<&'a [String]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unit: Option<&'a str>,
    label: &'a str,
    description: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    tab: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    group: Option<&'a str>,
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
    pub(crate) key: &'a str,
    value: &'a Value,
    source: Source,
    schema: Schema<'a>,
}

#[derive(Deserialize)]
struct CliSetting {
    #[serde(default)]
    value: Value,
    #[serde(default)]
    description: String,
    #[serde(default)]
    redacted: bool,
}

type Layer = BTreeMap<String, CliSetting>;

pub(crate) struct Snapshot {
    effective: Layer,
    global: Layer,
    project: Layer,
}

impl Snapshot {
    pub(crate) fn settings(&self) -> impl Iterator<Item = Setting<'_>> {
        catalog().specs.iter().filter_map(|spec| self.setting(spec))
    }

    pub(crate) fn setting<'a>(&'a self, spec: &'static Spec) -> Option<Setting<'a>> {
        let key = spec.key.as_str();
        let entry = self.effective.get(key)?;
        if entry.redacted {
            return None;
        }
        Some(Setting {
            key,
            value: &entry.value,
            source: self.source(key),
            schema: spec.schema(entry.description.as_str()),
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
        self.effective
            .get(key)
            .filter(|entry| !entry.redacted)
            .map(|entry| &entry.value)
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
    args.push(spec.key.as_str().into());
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
            if let Some(entries) = raw.get(&spec.key).and_then(|entry| entry.value.as_array()) {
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
