//! Read npm/link and marketplace plugin state, and delegate toggles to omp.

use super::{
    AdminError, Result, require_project,
    runner::{self, Runner},
    validate_identifier,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};
use tokio::sync::Semaphore;

// The CLI read-merges its lockfiles and feature lists. Two toggles must not
// start from the same old copy, even when they name different plugins.
static PLUGIN_WRITES: Semaphore = Semaphore::const_new(1);

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Scope {
    User,
    Project,
}

impl Scope {
    fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Project => "project",
        }
    }
}

#[derive(Deserialize)]
pub(super) struct Inventory {
    npm: Vec<Npm>,
    marketplace: Vec<Marketplace>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Npm {
    name: String,
    version: Option<String>,
    path: PathBuf,
    manifest: Manifest,
    enabled_features: Option<Vec<String>>,
    enabled: bool,
}

#[derive(Deserialize)]
struct Manifest {
    description: Option<String>,
    #[serde(default)]
    features: BTreeMap<String, FeatureDefault>,
}

#[derive(Deserialize)]
struct FeatureDefault {
    #[serde(default)]
    default: bool,
}

#[derive(Deserialize)]
struct Marketplace {
    id: String,
    scope: Scope,
    entries: Vec<InstalledVersion>,
}

#[derive(Deserialize)]
struct InstalledVersion {
    version: Option<String>,
    enabled: Option<bool>,
}

#[derive(Serialize)]
pub(crate) struct Plugin {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    enabled: bool,
    scope: Scope,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    features: Vec<Feature>,
}

#[derive(Serialize)]
struct Feature {
    name: String,
    enabled: bool,
}

impl Inventory {
    pub(super) fn npm_agent_dirs(&self) -> impl Iterator<Item = PathBuf> + '_ {
        self.npm
            .iter()
            .filter(|plugin| plugin.enabled && plugin.path.is_absolute())
            .map(|plugin| plugin.path.join("agents"))
    }

    fn plugins(self) -> Vec<Plugin> {
        let npm = self.npm.into_iter().map(|plugin| Plugin {
            name: plugin.name,
            version: plugin.version,
            description: plugin.manifest.description,
            enabled: plugin.enabled,
            scope: Scope::User,
            features: plugin
                .manifest
                .features
                .into_iter()
                .map(|(name, feature)| {
                    let enabled = plugin
                        .enabled_features
                        .as_ref()
                        .map_or(feature.default, |list| list.contains(&name));
                    Feature { name, enabled }
                })
                .collect(),
        });
        let marketplace = self.marketplace.into_iter().filter_map(|plugin| {
            let installed = plugin.entries.into_iter().next()?;
            Some(Plugin {
                name: plugin.id,
                version: installed.version,
                description: None,
                enabled: installed.enabled != Some(false),
                scope: plugin.scope,
                features: Vec::new(),
            })
        });
        npm.chain(marketplace).collect()
    }
}

pub(super) async fn inventory(runner: &impl Runner, cwd: &Path) -> Result<Inventory> {
    runner::json(
        runner,
        cwd,
        runner::args(["plugin", "list", "--json"]),
        "plugin list",
    )
    .await
}

pub(crate) async fn list(runner: &impl Runner, cwd: &Path) -> Result<Vec<Plugin>> {
    Ok(inventory(runner, cwd).await?.plugins())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Change {
    pub(crate) name: String,
    pub(crate) enabled: bool,
    pub(crate) scope: Scope,
    pub(crate) feature: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeatureReply {
    plugin: String,
    enabled_features: Option<Vec<String>>,
}

pub(crate) async fn apply(
    runner: &impl Runner,
    home: &Path,
    cwd: Option<&Path>,
    change: Change,
) -> Result<()> {
    validate_identifier(&change.name, "plugin name")?;
    if !change
        .name
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"@/-_.".contains(&byte))
        || change
            .name
            .split('/')
            .any(|part| matches!(part, "" | "." | ".."))
    {
        return Err(AdminError::invalid("Invalid plugin name."));
    }
    let cwd = match change.scope {
        Scope::User => cwd.unwrap_or(home),
        Scope::Project => require_project(cwd)?,
    };
    let _permit = PLUGIN_WRITES
        .acquire()
        .await
        .map_err(|_| AdminError::new("omp_unavailable", "omp administration is shutting down."))?;
    if let Some(feature) = &change.feature {
        return apply_feature(runner, cwd, &change, feature).await;
    }
    if change.scope == Scope::Project {
        // Native CLI ignores --scope for npm/link packages. Confirm this is a
        // marketplace install in this project before asking it to mutate.
        let list = inventory(runner, cwd).await?;
        if !list.marketplace.iter().any(|plugin| {
            plugin.id == change.name && plugin.scope == Scope::Project && !plugin.entries.is_empty()
        }) {
            return Err(AdminError::invalid(
                "This plugin is not installed in the project.",
            ));
        }
    }
    let verb = if change.enabled { "enable" } else { "disable" };
    let reply_key = if change.enabled {
        "enabled"
    } else {
        "disabled"
    };
    let args = runner::args([
        "plugin",
        verb,
        &change.name,
        "--json",
        "--scope",
        change.scope.as_str(),
    ]);
    let reply: BTreeMap<String, String> = runner::json(runner, cwd, args, "plugin toggle").await?;
    if reply.get(reply_key) != Some(&change.name) {
        return Err(AdminError::unexpected("plugin toggle"));
    }
    Ok(())
}

async fn apply_feature(
    runner: &impl Runner,
    cwd: &Path,
    change: &Change,
    feature: &str,
) -> Result<()> {
    if change.scope != Scope::User {
        return Err(AdminError::new(
            "plugin_feature_scope_unsupported",
            "omp only changes features for user npm or linked plugins.",
        ));
    }
    validate_identifier(feature, "plugin feature")?;
    if feature.contains(',') {
        return Err(AdminError::invalid(
            "Only one plugin feature can be changed at a time.",
        ));
    }
    let list = inventory(runner, cwd).await?;
    let plugin = list
        .npm
        .iter()
        .find(|plugin| plugin.name == change.name && plugin.manifest.features.contains_key(feature))
        .ok_or_else(|| {
            AdminError::invalid("This optional feature is not installed for the plugin.")
        })?;
    let mut action = (
        if change.enabled {
            "--enable"
        } else {
            "--disable"
        },
        feature.to_owned(),
    );
    if plugin.enabled_features.is_none() {
        // v19.1 treats null as defaults when loading, but as an empty set
        // in `plugin features --enable/--disable`. Preserve other defaults.
        let features = plugin
            .manifest
            .features
            .iter()
            .filter(|(name, definition)| {
                if name.as_str() == feature {
                    change.enabled
                } else {
                    definition.default
                }
            })
            .map(|(name, _)| name.as_str())
            .collect::<Vec<_>>();
        if !features.is_empty() {
            action = ("--set", features.join(","));
        }
    }
    // v19.1 prints a human 'Updated features' line even with --json, then
    // the JSON feature document. Parse the documented document, not that line.
    let args = runner::args([
        "plugin",
        "features",
        &change.name,
        action.0,
        &action.1,
        "--json",
    ]);
    let stdout = runner.run(cwd, args).await?;
    let text = String::from_utf8_lossy(&stdout);
    let Some((_, body)) = text.split_once('\n') else {
        return Err(AdminError::unexpected("plugin features"));
    };
    let reply: FeatureReply =
        serde_json::from_str(body).map_err(|_| AdminError::unexpected("plugin features"))?;
    let enabled = reply
        .enabled_features
        .as_ref()
        .is_some_and(|list| list.iter().any(|name| name == feature));
    if reply.plugin != change.name || enabled != change.enabled {
        return Err(AdminError::unexpected("plugin features"));
    }
    Ok(())
}
