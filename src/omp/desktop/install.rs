//! Installing the desktop link extension into omp's agent directory, and the
//! private-file helpers the link endpoint shares with it.
//!
//! The extension runs inside the user's real omp process. This module
//! deliberately does not inspect or modify session files, and never creates,
//! rotates or reads an omp credential.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use crate::types::Config;

/// The source is embedded in the daemon so setup/install is reproducible and
/// cannot accidentally pick up a different user's extension file.
pub const EXTENSION_SOURCE: &str = include_str!("../../../extensions/omp-pulse-control.ts");

/// A module the extension imports: its name and its embedded source.
type Module = (&'static str, &'static str);

macro_rules! modules {
    ($($name:literal),+ $(,)?) => {
        &[$((
            $name,
            include_str!(concat!("../../../extensions/", $name, ".ts")),
        )),+]
    };
}

/// The modules the daemon's own child extension imports too.
pub(crate) const SHARED_MODULES: &[Module] = modules![
    "pulse-queue",
    "pulse-model-speed",
    "pulse-models",
    "pulse-quiet-run",
    "pulse-library",
];

/// The rest of the desktop extension, by topic. Installed as written: only the
/// entrypoint's placeholders are filled in.
const CONTROL_MODULES: &[Module] = modules![
    "pulse-control-types",
    "pulse-control-request",
    "pulse-control-session",
    "pulse-control-stream",
    "pulse-control-feedback",
    "pulse-control-dialogs",
    "pulse-control-plan-review",
    "pulse-control-agents",
    "pulse-control-models",
    "pulse-control-commands",
    "pulse-control-prompt",
    "pulse-control-queue",
    "pulse-control-modes",
    "pulse-control-settings",
    "pulse-control-conversation",
    "pulse-control-dispatch",
];

/// Everything installed beside the entrypoint, which imports it directly or
/// through another module.
fn support_modules() -> impl Iterator<Item = &'static Module> {
    SHARED_MODULES.iter().chain(CONTROL_MODULES)
}

/// Marker used to establish ownership before replacing an existing extension.
/// Keep this distinctive: an unrelated extension must never be clobbered.
pub const MANAGED_MARKER: &str = "omp-pulse managed extension";

const EXTENSION_FILE_NAME: &str = "omp-pulse-control.ts";
/// Largest extension or helper file the installer will read back to compare.
const MAX_MANAGED_FILE_BYTES: u64 = 512 * 1024;

/// Install the embedded desktop link extension into omp's configured agent
/// directory. Existing files are replaced only when they carry our marker;
/// an unmarked file is treated as user-owned and causes an explicit error.
///
/// # Errors
///
/// A sentence naming the path that could not be created, read or replaced,
/// or the unrelated file the installer refused to overwrite.
pub fn install_extension(cfg: &Config) -> Result<PathBuf, String> {
    install_at(&crate::paths::omp_agent_dir(&cfg.home)?, &cfg.state_dir)
}

/// Bring the managed extension installed for this daemon up to this build;
/// called once at startup. Deploying a new daemon used to leave the desktop on
/// the old extension until someone ran `desktop-control install` by hand, so
/// every desktop feature added since (conversation controls, plan review)
/// showed as unsupported on the phone for weeks. Installing stays opt-in: a
/// missing file is not created, a user-owned file is never touched, and a
/// file installed for another daemon (another state directory) is left alone.
/// `Ok(Some)` names the file that was rewritten; omp loads it the next time it
/// starts.
///
/// # Errors
///
/// A sentence naming the file that could not be read or replaced.
pub fn refresh_extension(cfg: &Config) -> Result<Option<PathBuf>, String> {
    refresh_at(&crate::paths::omp_agent_dir(&cfg.home)?, &cfg.state_dir)
}

/// Inspect the configured omp agent directory and report whether the managed
/// desktop-link extension is installed and matches this daemon's embedded copy
/// (`Ok(detail)`), or why it does not (`Err(detail)`). Never writes to disk.
pub fn extension_status(cfg: &Config) -> Result<String, String> {
    let agent_dir = crate::paths::omp_agent_dir(&cfg.home)?;
    let extension_path = agent_dir.join("extensions").join(EXTENSION_FILE_NAME);
    if !extension_path.exists() {
        return Err(format!("not installed at {}", extension_path.display()));
    }
    let existing = read_file_bounded(&extension_path, MAX_MANAGED_FILE_BYTES)
        .map_err(|e| format!("cannot read {}: {e}", extension_path.display()))?;
    if !has_managed_marker(&existing) {
        return Err(format!(
            "{} is not managed by omp-pulse",
            extension_path.display()
        ));
    }
    if existing != rendered_source(&cfg.state_dir)?.0.as_bytes() {
        return Err(format!(
            "{} is out of date with this daemon build",
            extension_path.display()
        ));
    }
    Ok(format!(
        "installed and current at {}",
        extension_path.display()
    ))
}

/// The extension as installed for `state_dir`, and the hash naming the
/// content-addressed directory its support imports point at.
fn rendered_source(state_dir: &Path) -> Result<(String, String), String> {
    let state_literal = serde_json::to_string(&state_dir.to_string_lossy().into_owned())
        .map_err(|e| format!("cannot encode the daemon state directory: {e}"))?;
    let helpers = support_modules().flat_map(|(name, source)| [name.as_bytes(), source.as_bytes()]);
    let helper_hash = hex_digest(helpers);
    let mut source = replace_state_dir_placeholder(state_literal.as_str())?;
    for (name, _) in support_modules() {
        source = source.replace(
            &format!("\"./{name}.ts\""),
            &format!("\"../pulse-support/{helper_hash}/{name}.ts\""),
        );
    }
    // Of the text around the placeholder, helpers included through their path.
    let id = hex_digest([source.as_bytes()]);
    let source = source.replace(EXTENSION_ID_PLACEHOLDER, &id[..EXTENSION_ID_CHARS]);
    Ok((source, helper_hash))
}

const EXTENSION_ID_PLACEHOLDER: &str = "__OMP_PULSE_EXTENSION_ID__";
const EXTENSION_ID_CHARS: usize = 12;

/// The id a desktop omp reports when it runs the extension this daemon installs.
pub(super) fn extension_id(state_dir: &Path) -> Option<String> {
    let (source, _) = rendered_source(state_dir).ok()?;
    let (_, rest) = source.split_once("const EXTENSION_ID = \"")?;
    rest.get(..EXTENSION_ID_CHARS).map(str::to_owned)
}

fn hex_digest<'a>(parts: impl IntoIterator<Item = &'a [u8]>) -> String {
    use sha2::{Digest, Sha256};
    use std::fmt::Write as _;
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part);
    }
    let mut text = String::with_capacity(64);
    for byte in hash.finalize() {
        let _ = write!(text, "{byte:02x}");
    }
    text
}

fn install_at(agent_dir: &Path, state_dir: &Path) -> Result<PathBuf, String> {
    let extension_dir = agent_dir.join("extensions");
    fs::create_dir_all(&extension_dir).map_err(|e| {
        format!(
            "cannot create omp extension directory {}: {e}",
            extension_dir.display()
        )
    })?;
    let extension_path = extension_dir.join(EXTENSION_FILE_NAME);
    let (source, helper_hash) = rendered_source(state_dir)?;
    // Outside extensions/: OMP must not auto-load this support module as an
    // extension entrypoint. Content-addressed files are never overwritten.
    let helper_dir = agent_dir.join("pulse-support").join(&helper_hash);
    let source_bytes = source.as_bytes();
    let mut unchanged = false;

    if extension_path.exists() {
        let existing = read_file_bounded(&extension_path, MAX_MANAGED_FILE_BYTES).map_err(|e| {
            format!(
                "cannot inspect existing omp extension {}: {e}",
                extension_path.display()
            )
        })?;
        unchanged = existing == source_bytes;
        if !unchanged && !has_managed_marker(&existing) {
            return Err(format!(
                "refusing to replace unrelated omp extension {}; remove it manually or choose the configured agent directory",
                extension_path.display()
            ));
        }
    }

    let mut directory = fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory
        .create(&helper_dir)
        .map_err(|e| format!("cannot create extension support directory: {e}"))?;
    for (name, helper) in support_modules() {
        let helper_path = helper_dir.join(format!("{name}.ts"));
        if helper_path.exists() {
            let existing = read_file_bounded(&helper_path, MAX_MANAGED_FILE_BYTES)
                .map_err(|e| format!("cannot inspect helper {}: {e}", helper_path.display()))?;
            if existing != helper.as_bytes() {
                return Err(format!(
                    "refusing to replace unrelated helper {}",
                    helper_path.display()
                ));
            }
        } else {
            write_private_atomic(&helper_path, helper.as_bytes())
                .map_err(|e| format!("cannot install helper {}: {e}", helper_path.display()))?;
        }
    }
    if unchanged {
        return Ok(extension_path);
    }

    write_private_atomic(&extension_path, source_bytes).map_err(|e| {
        format!(
            "cannot install the omp-pulse extension {}: {e}",
            extension_path.display()
        )
    })?;
    Ok(extension_path)
}

fn refresh_at(agent_dir: &Path, state_dir: &Path) -> Result<Option<PathBuf>, String> {
    let extension_path = agent_dir.join("extensions").join(EXTENSION_FILE_NAME);
    if !extension_path.exists() {
        return Ok(None);
    }
    let existing = read_file_bounded(&extension_path, MAX_MANAGED_FILE_BYTES)
        .map_err(|e| format!("cannot read {}: {e}", extension_path.display()))?;
    // INVARIANT: only the daemon a file was installed for may refresh it. The
    // file names that daemon's state directory; an e2e harness daemon (same
    // home, throwaway state directory) rewriting it would point the user's
    // desktop omp at a daemon that is about to disappear.
    let owner = owner_line(state_dir)?;
    let installed_for_us = existing
        .windows(owner.len())
        .any(|window| window == owner.as_bytes());
    if !has_managed_marker(&existing)
        || !installed_for_us
        || existing == rendered_source(state_dir)?.0.as_bytes()
    {
        return Ok(None);
    }
    install_at(agent_dir, state_dir).map(Some)
}

/// The line of an installed extension that names the daemon it belongs to.
fn owner_line(state_dir: &Path) -> Result<String, String> {
    let literal = serde_json::to_string(&state_dir.to_string_lossy().into_owned())
        .map_err(|e| format!("cannot encode the daemon state directory: {e}"))?;
    Ok(format!("const EMBEDDED_STATE_DIR = {literal};"))
}

fn replace_state_dir_placeholder(state_literal: &str) -> Result<String, String> {
    const PLACEHOLDER: &str = "__OMP_PULSE_STATE_DIR_JSON__";
    let count = EXTENSION_SOURCE.matches(PLACEHOLDER).count();
    if count != 1 {
        return Err(format!(
            "embedded omp-pulse extension has {count} state directory placeholders; expected exactly one"
        ));
    }
    Ok(EXTENSION_SOURCE.replace(PLACEHOLDER, state_literal))
}

fn has_managed_marker(bytes: &[u8]) -> bool {
    bytes.split(|byte| *byte == b'\n').take(4).any(|line| {
        let Ok(line) = std::str::from_utf8(line) else {
            return false;
        };
        let Some(comment) = line.trim_start().strip_prefix("//") else {
            return false;
        };
        comment.trim_start().starts_with(MANAGED_MARKER)
    })
}

/// Write `bytes` to `path` through a same-directory temporary file that is
/// private (0600 on Unix) before it holds anything, then rename it into place.
pub(crate) fn write_private_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no parent"))?;
    let mut tmp = path.as_os_str().to_os_string();
    tmp.push(format!(".tmp-{}", std::process::id()));
    let tmp = PathBuf::from(tmp);

    let result = (|| {
        let mut file = OpenOptions::new().create_new(true).write(true).open(&tmp)?;
        set_private_file_mode(&file)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)?;
        sync_directory(parent)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

pub(crate) fn read_file_bounded(path: &Path, max_bytes: u64) -> io::Result<Vec<u8>> {
    let metadata = fs::metadata(path)?;
    if metadata.len() > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("file is larger than {max_bytes} bytes"),
        ));
    }
    let mut bytes = Vec::new();
    File::open(path)?
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if u64::try_from(bytes.len()).is_ok_and(|read| read > max_bytes) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("file grew beyond {max_bytes} bytes while reading"),
        ));
    }
    Ok(bytes)
}

fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        File::open(path)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

#[cfg(unix)]
fn set_private_file_mode(file: &File) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    file.set_permissions(fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn set_private_file_mode(_file: &File) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // A mismatch here would tell everyone that their omp needs a restart, always.
    #[test]
    fn an_installed_extension_reports_the_id_the_daemon_expects() {
        let agent_dir = crate::paths::testenv::scratch("extension-id");
        let state_dir = agent_dir.join("state");
        let installed = fs::read_to_string(install_at(&agent_dir, &state_dir).unwrap()).unwrap();
        let id = extension_id(&state_dir).unwrap();
        assert!(installed.contains(&format!("const EXTENSION_ID = \"{id}\";")));
        assert!(!installed.contains(EXTENSION_ID_PLACEHOLDER));
    }

    // omp drops an extension whose import does not resolve without a word on the
    // phone, so a module missing from the list above looks like a dead link.
    #[test]
    fn every_module_the_installed_extension_imports_is_installed_with_it() {
        let agent_dir = crate::paths::testenv::scratch("extension-modules");
        let entry = install_at(&agent_dir, &agent_dir.join("state")).unwrap();
        let mut pending = vec![entry];
        let mut loaded = std::collections::BTreeSet::new();
        while let Some(file) = pending.pop() {
            let source = fs::read_to_string(&file)
                .unwrap_or_else(|e| panic!("{} is not installed: {e}", file.display()));
            assert!(
                !source.contains("__OMP_PULSE_"),
                "{} has a placeholder nothing fills in",
                file.display()
            );
            for import in source.split(" from \"").skip(1) {
                let import = import.split('"').next().unwrap();
                if import.starts_with('.') {
                    let file = file.parent().unwrap().join(import);
                    if loaded.insert(file.file_name().unwrap().to_owned()) {
                        pending.push(file);
                    }
                }
            }
        }
        let embedded = support_modules()
            .map(|(name, _)| format!("{name}.ts").into())
            .collect();
        assert_eq!(loaded, embedded, "an embedded module is never imported");
        let _ = fs::remove_dir_all(&agent_dir);
    }

    #[test]
    fn refresh_updates_only_a_stale_managed_extension() {
        let agent_dir = crate::paths::testenv::scratch("extension-refresh");
        let state_dir = agent_dir.join("state");
        let extension = agent_dir.join("extensions").join(EXTENSION_FILE_NAME);

        // Not installed: refreshing must not opt the user in.
        assert_eq!(refresh_at(&agent_dir, &state_dir), Ok(None));
        assert!(!extension.exists());

        // A managed copy from an older build installed for this daemon is
        // rewritten to this one.
        fs::create_dir_all(agent_dir.join("extensions")).unwrap();
        let owner = owner_line(&state_dir).unwrap();
        let current = rendered_source(&state_dir).unwrap().0;
        assert!(
            current.contains(&owner),
            "the embedded extension must name its state directory on the line refresh looks for"
        );
        fs::write(
            &extension,
            format!("// {MANAGED_MARKER}\n// older build\n{owner}\n"),
        )
        .unwrap();
        assert_eq!(
            refresh_at(&agent_dir, &state_dir),
            Ok(Some(extension.clone()))
        );
        assert_eq!(fs::read_to_string(&extension).unwrap(), current);
        // Current: nothing to do.
        assert_eq!(refresh_at(&agent_dir, &state_dir), Ok(None));

        // Installed for another daemon (a test harness's state directory, or
        // the real daemon seen from a harness): never rewritten.
        let other = owner_line(&agent_dir.join("other-state")).unwrap();
        let foreign = format!("// {MANAGED_MARKER}\n{other}\n");
        fs::write(&extension, &foreign).unwrap();
        assert_eq!(refresh_at(&agent_dir, &state_dir), Ok(None));
        assert_eq!(fs::read_to_string(&extension).unwrap(), foreign);

        // A file the user wrote under the same name is never replaced.
        fs::write(&extension, format!("// my own extension\n{owner}\n")).unwrap();
        assert_eq!(refresh_at(&agent_dir, &state_dir), Ok(None));
        assert!(
            fs::read_to_string(&extension)
                .unwrap()
                .starts_with("// my own extension\n")
        );
        let _ = fs::remove_dir_all(&agent_dir);
    }
}
