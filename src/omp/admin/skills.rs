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

const MAX_SKILL_BYTES: usize = 256 * 1024;

#[derive(Deserialize)]
struct CliList {
    skills: Vec<LoadedSkill>,
}

#[derive(Deserialize)]
struct LoadedSkill {
    name: String,
    description: String,
    source: String,
    #[serde(rename = "filePath")]
    file_path: Option<PathBuf>,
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
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    removable: bool,
}

#[derive(Serialize)]
pub(crate) struct SkillDetail {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    source: String,
    enabled: bool,
    removable: bool,
    content: String,
    truncated: bool,
}

struct DiscoveredSkill {
    skill: Skill,
    file_path: Option<PathBuf>,
    removable_dir: Option<PathBuf>,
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

async fn managed_roots(agent_dir: &Path, cwd: Option<&Path>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let user_root = agent_dir.join("skills");
    if let Ok(canonical) = tokio::fs::canonicalize(&user_root).await {
        roots.push(canonical);
    }
    if let Some(cwd) = cwd {
        for project in cwd.ancestors() {
            let project_root = project.join(".omp").join("skills");
            if let Ok(canonical) = tokio::fs::canonicalize(&project_root).await {
                roots.push(canonical);
            }
        }
    }
    roots
}

/// A skill directory is removable only when its SKILL.md sits directly inside a
/// child folder of `<agent_dir>/skills` or `<project>/.omp/skills`.
async fn removable_skill_dir(file_path: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    if file_path.file_name().and_then(|n| n.to_str()) != Some("SKILL.md") {
        return None;
    }
    let dir = file_path.parent()?;
    let canonical_dir = tokio::fs::canonicalize(dir).await.ok()?;
    let parent = canonical_dir.parent()?;
    roots
        .iter()
        .any(|root| root == parent)
        .then_some(canonical_dir)
}

async fn discover_all(
    runner: &impl Runner,
    home: &Path,
    agent_dir: &Path,
    cwd: Option<&Path>,
) -> Result<BTreeMap<String, DiscoveredSkill>> {
    let context = cwd.unwrap_or(home);
    let (loaded, snapshot, roots) = tokio::try_join!(
        loaded(runner, context),
        config::snapshot(runner, cwd),
        async { Ok::<_, AdminError>(managed_roots(agent_dir, cwd).await) }
    )?;
    let mut rows = BTreeMap::new();
    for skill in loaded {
        let removable_dir = match skill.file_path.as_deref() {
            Some(path) => removable_skill_dir(path, &roots).await,
            None => None,
        };
        let removable = removable_dir.is_some();
        rows.insert(
            skill.name.clone(),
            DiscoveredSkill {
                skill: Skill {
                    name: skill.name,
                    description: description(Some(skill.description)),
                    source: skill.source,
                    enabled: true,
                    removable,
                },
                file_path: skill.file_path,
                removable_dir,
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
                &roots,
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
            &roots,
        )
        .await?;
    }
    for root in strings(snapshot.effective("skills.customDirectories")) {
        let expanded = resolve_root(root, home, context);
        discover(
            &mut rows,
            &expanded,
            "custom:user",
            Discovery::Custom,
            &roots,
        )
        .await?;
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
    Ok(rows)
}

/// The skill list, plus the files it was built from: each discovered skill's
/// own file and the root directory holding it. omp finds skills in roots
/// Pulse cannot predict (`~/.codex/skills`, `~/.claude/skills`, plugin dirs),
/// so the admin cache watches what omp reported instead of guessing.
pub(crate) async fn list_watched(
    runner: &impl Runner,
    home: &Path,
    agent_dir: &Path,
    cwd: Option<&Path>,
) -> Result<(Vec<Skill>, Vec<PathBuf>)> {
    let rows = discover_all(runner, home, agent_dir, cwd).await?;
    let mut watched = Vec::new();
    let mut skills = Vec::with_capacity(rows.len());
    for entry in rows.into_values() {
        if let Some(file) = entry.file_path {
            // <root>/<skill>/SKILL.md: the root's mtime moves when a skill is
            // added or removed, the file's when it is edited.
            if let Some(root) = file.parent().and_then(Path::parent) {
                watched.push(root.to_path_buf());
            }
            watched.push(file);
        }
        skills.push(entry.skill);
    }
    Ok((skills, watched))
}

pub(crate) async fn read(
    runner: &impl Runner,
    home: &Path,
    agent_dir: &Path,
    cwd: Option<&Path>,
    name: &str,
) -> Result<SkillDetail> {
    validate_identifier(name, "skill name")?;
    let mut rows = discover_all(runner, home, agent_dir, cwd).await?;
    let entry = rows
        .remove(name)
        .ok_or_else(|| AdminError::invalid("Skill not found."))?;
    let path = entry
        .file_path
        .ok_or_else(|| AdminError::invalid("This skill’s source file isn’t available to read."))?;
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|error| AdminError::io("Could not read this skill", error))?;
    let truncated = bytes.len() > MAX_SKILL_BYTES;
    let slice = if truncated {
        &bytes[..MAX_SKILL_BYTES]
    } else {
        &bytes
    };
    let content = String::from_utf8_lossy(slice).into_owned();
    Ok(SkillDetail {
        name: entry.skill.name,
        description: entry.skill.description,
        source: entry.skill.source,
        enabled: entry.skill.enabled,
        removable: entry.skill.removable,
        content,
        truncated,
    })
}

pub(crate) async fn remove(
    runner: &impl Runner,
    home: &Path,
    agent_dir: &Path,
    cwd: Option<&Path>,
    name: &str,
) -> Result<()> {
    validate_identifier(name, "skill name")?;
    let mut rows = discover_all(runner, home, agent_dir, cwd).await?;
    let entry = rows
        .remove(name)
        .ok_or_else(|| AdminError::invalid("Skill not found."))?;
    let dir = entry.removable_dir.ok_or_else(|| {
        AdminError::invalid("Only user and project skills can be deleted from Pulse.")
    })?;
    tokio::fs::remove_dir_all(&dir)
        .await
        .map_err(|error| AdminError::io("Could not delete this skill", error))?;
    // Clean up any saved disable/ignore entry for the deleted skill.
    let disabled = format!("skill:{name}");
    let _ = config::modify_global(runner, DISABLED_EXTENSIONS, |value| {
        let mut items = config::list_items(value);
        let len = items.len();
        items.retain(|item| item != &disabled);
        Ok((items.len() != len).then_some(Value::Array(items)))
    })
    .await;
    if is_literal_name(name) {
        let _ = config::modify_global(runner, IGNORED_SKILLS, |value| {
            let mut items = config::list_items(value);
            let len = items.len();
            items.retain(|item| item != name);
            Ok((items.len() != len).then_some(Value::Array(items)))
        })
        .await;
    }
    Ok(())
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

fn add_exclusion(rows: &mut BTreeMap<String, DiscoveredSkill>, name: &str) {
    if !name.is_empty() {
        rows.entry(name.to_owned())
            .or_insert_with(|| DiscoveredSkill {
                skill: Skill {
                    name: name.to_owned(),
                    description: None,
                    source: "omp settings".to_owned(),
                    enabled: false,
                    removable: false,
                },
                file_path: None,
                removable_dir: None,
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
    rows: &mut BTreeMap<String, DiscoveredSkill>,
    root: &Path,
    source: &str,
    mode: Discovery,
    roots: &[PathBuf],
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
            if !rows.contains_key(name) {
                let removable_dir = removable_skill_dir(&skill, roots).await;
                let removable = removable_dir.is_some();
                rows.insert(
                    name.to_owned(),
                    DiscoveredSkill {
                        skill: Skill {
                            name: name.to_owned(),
                            description: desc,
                            source: source.to_owned(),
                            enabled: false,
                            removable,
                        },
                        file_path: Some(skill),
                        removable_dir,
                    },
                );
            }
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
