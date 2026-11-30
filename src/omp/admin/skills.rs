//! Use omp's live discovery for enabled skills; retain disabled authored skills
//! and explicit exclusions so turning a skill off never removes its control.

use super::{
    AdminError, Result,
    config::{self, DISABLED_EXTENSIONS, IGNORED_SKILLS, Snapshot},
    frontmatter,
    runner::{self, Runner},
    validate_identifier,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
struct CliList {
    skills: Vec<LoadedSkill>,
}

#[derive(Deserialize)]
struct LoadedSkill {
    name: String,
    description: String,
    source: String,
}

#[derive(Deserialize)]
struct Frontmatter {
    name: Option<String>,
    description: Option<String>,
    enabled: Option<bool>,
}

#[derive(Serialize)]
pub(crate) struct Skill {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    source: String,
    enabled: bool,
}

async fn loaded(runner: &impl Runner, cwd: &Path) -> Result<Vec<LoadedSkill>> {
    let list: CliList = runner::json(
        runner,
        cwd,
        runner::args(["skill", "list", "--json"]),
        "skill list",
    )
    .await?;
    Ok(list.skills)
}

pub(crate) async fn list(
    runner: &impl Runner,
    home: &Path,
    agent_dir: &Path,
    cwd: Option<&Path>,
) -> Result<Vec<Skill>> {
    let context = cwd.unwrap_or(home);
    let (loaded, snapshot) =
        tokio::try_join!(loaded(runner, context), config::snapshot(runner, cwd))?;
    let mut rows = BTreeMap::new();
    for skill in loaded {
        rows.insert(
            skill.name.clone(),
            Skill {
                name: skill.name,
                description: description(Some(skill.description)),
                source: skill.source,
                enabled: true,
            },
        );
    }
    if let Some(cwd) = cwd
        && toggle(&snapshot, "skills.enablePiProject")
    {
        for project in cwd.ancestors() {
            discover(
                &mut rows,
                &project.join(".omp").join("skills"),
                "native:project",
                Discovery::Native,
            )
            .await?;
        }
    }
    if toggle(&snapshot, "skills.enablePiUser") {
        discover(
            &mut rows,
            &agent_dir.join("skills"),
            "native:user",
            Discovery::Native,
        )
        .await?;
    }
    for root in strings(snapshot.effective("skills.customDirectories")) {
        let expanded = resolve_root(root, home, context);
        discover(&mut rows, &expanded, "custom:user", Discovery::Custom).await?;
    }
    // The CLI cannot describe excluded plugin, Skillshare or managed entries.
    // Their saved name still identifies a real exclusion the phone can remove.
    for name in
        strings(snapshot.effective(DISABLED_EXTENSIONS)).filter_map(|id| id.strip_prefix("skill:"))
    {
        add_exclusion(&mut rows, name);
    }
    for name in
        strings(snapshot.effective(IGNORED_SKILLS)).filter(|pattern| is_literal_name(pattern))
    {
        add_exclusion(&mut rows, name);
    }
    Ok(rows.into_values().collect())
}

fn strings(value: Option<&Value>) -> impl Iterator<Item = &str> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

fn toggle(snapshot: &Snapshot, key: &str) -> bool {
    snapshot
        .effective(key)
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

fn add_exclusion(rows: &mut BTreeMap<String, Skill>, name: &str) {
    if !name.is_empty() {
        rows.entry(name.to_owned()).or_insert_with(|| Skill {
            name: name.to_owned(),
            description: None,
            source: "omp settings".to_owned(),
            enabled: false,
        });
    }
}

fn is_literal_name(pattern: &str) -> bool {
    !pattern.contains(['*', '?', '[', ']', '{', '}', '\\'])
}

fn description(text: Option<String>) -> Option<String> {
    text.filter(|desc| !desc.trim().is_empty())
}

fn resolve_root(root: &str, home: &Path, cwd: &Path) -> PathBuf {
    if root == "~" {
        return home.to_path_buf();
    }
    if let Some(path) = root.strip_prefix("~/").or_else(|| root.strip_prefix("~\\")) {
        return home.join(path);
    }
    cwd.join(root)
}

#[derive(Clone, Copy)]
enum Discovery {
    Native,
    Custom,
}

async fn discover(
    rows: &mut BTreeMap<String, Skill>,
    root: &Path,
    source: &str,
    mode: Discovery,
) -> Result<()> {
    let mut entries = match tokio::fs::read_dir(root).await {
        Ok(entries) => entries,
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            return Ok(());
        }
        Err(error) => return Err(AdminError::io("Could not read a skill directory", error)),
    };
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|error| AdminError::io("Could not read a skill definition", error))?
    {
        let name = entry.file_name();
        let Some(directory) = name.to_str().filter(|name| !name.starts_with('.')) else {
            continue;
        };
        let skill = entry.path().join("SKILL.md");
        if let Some(header) = frontmatter::read::<Frontmatter>(&skill).await {
            let desc = description(header.description);
            if header.enabled == Some(false) || matches!(mode, Discovery::Custom) && desc.is_none()
            {
                continue;
            }
            let name = header
                .name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .unwrap_or(directory);
            if name.contains(['/', '\\']) {
                continue;
            }
            rows.entry(name.to_owned()).or_insert_with(|| Skill {
                name: name.to_owned(),
                description: desc,
                source: source.to_owned(),
                enabled: false,
            });
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub(crate) struct Change {
    name: String,
    enabled: bool,
}

pub(crate) async fn apply(runner: &impl Runner, cwd: &Path, change: Change) -> Result<()> {
    validate_identifier(&change.name, "skill name")?;
    if change.enabled {
        let snapshot = config::snapshot(runner, Some(cwd)).await?;
        if !toggle(&snapshot, "skills.enabled") {
            return Err(AdminError::new(
                "skills_disabled",
                "Enable skills in omp settings first.",
            ));
        }
        // Remove only an exact exclusion. Changing an ignored glob or include
        // allowlist here would change other skills the phone didn't select.
        if is_literal_name(&change.name) {
            config::modify_global(runner, IGNORED_SKILLS, |value| {
                let mut items = config::list_items(value);
                let len = items.len();
                items.retain(|item| item != &change.name);
                Ok((items.len() != len).then_some(Value::Array(items)))
            })
            .await?;
        }
    }
    let disabled = format!("skill:{}", change.name);
    config::modify_global(runner, DISABLED_EXTENSIONS, |value| {
        let mut items = config::list_items(value);
        let exists = items.iter().any(|item| item == &disabled);
        if exists != change.enabled {
            return Ok(None);
        }
        if change.enabled {
            items.retain(|item| item != &disabled);
        } else {
            items.push(Value::String(disabled));
        }
        Ok(Some(Value::Array(items)))
    })
    .await?;
    if change.enabled
        && !loaded(runner, cwd)
            .await?
            .iter()
            .any(|skill| skill.name == change.name)
    {
        return Err(AdminError::new(
            "skill_not_loaded",
            "omp still does not load this skill. Check its source and the ignored or included skills settings.",
        ));
    }
    Ok(())
}
