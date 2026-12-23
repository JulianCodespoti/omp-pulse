//! Admin-facing omp operations: run bounded CLI calls and expose only the
//! settings, definitions and operational state Pulse's controls need.

pub(crate) mod agents;
pub(crate) mod cache;
pub(crate) mod config;
mod frontmatter;
pub(crate) mod jobs;
pub(crate) mod mcp;
pub(crate) mod plugins;
mod runner;
#[cfg(unix)]
pub(crate) use runner::working;
pub(crate) mod skills;
pub(crate) mod usage;

use std::path::{Path, PathBuf};

use serde::Deserialize;

use runner::clean_text;
pub(crate) use runner::{Cli, kill_tree, omp_command};

/// Limit terminal diagnostics before passing them to the HTTP client.
pub(crate) fn display_error(text: &str) -> String {
    let mut text = clean_text(text);
    text.truncate(text.floor_char_boundary(4096));
    text
}

#[derive(Debug)]
pub(crate) struct AdminError {
    pub(crate) code: &'static str,
    pub(crate) message: String,
}

impl AdminError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_input", message)
    }

    fn unexpected(command: &str) -> Self {
        Self::new(
            "omp_response_invalid",
            format!("omp returned an unexpected response to {command}."),
        )
    }
    pub(crate) fn response(command: &str) -> Self {
        Self::unexpected(command)
    }

    fn io(context: &str, error: std::io::Error) -> Self {
        Self::new("omp_io_error", format!("{context}: {error}"))
    }

    pub(crate) fn unsupported_project() -> Self {
        Self::new(
            "project_scope_unsupported",
            "This version of omp only supports saving this setting globally.",
        )
    }
}

pub(crate) type Result<T, E = AdminError> = std::result::Result<T, E>;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Scope {
    Global,
    Project,
}

/// Resolve a phone-supplied directory without ever treating a bad path as HOME.
/// Preserve the distinction between an absent project and a real project at HOME.
pub(crate) async fn validated_cwd(input: Option<&Path>) -> Result<Option<PathBuf>> {
    let Some(input) = input else { return Ok(None) };
    if !input.is_absolute()
        || !tokio::fs::metadata(input)
            .await
            .is_ok_and(|meta| meta.is_dir())
    {
        return Err(AdminError::invalid(
            "cwd must be an absolute path to an existing directory.",
        ));
    }
    tokio::fs::canonicalize(input)
        .await
        .map(Some)
        .map_err(|_| AdminError::invalid("The project directory could not be resolved."))
}

pub(crate) fn require_project(cwd: Option<&Path>) -> Result<&Path> {
    cwd.ok_or_else(|| AdminError::invalid("cwd is required for project scope."))
}

/// Values used as individual omp CLI identifiers must not look like options.
fn validate_identifier(value: &str, label: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 512
        || value.starts_with('-')
        || value.chars().any(char::is_control)
        || value.trim() != value
    {
        return Err(AdminError::invalid(format!("Invalid {label}.")));
    }
    Ok(())
}

#[cfg(test)]
mod tests;
