//! Interpret omp v19.1's headless MCP command protocol without inventing live
//! connection state or exposing the configured server command/URL.

use super::{AdminError, Result, clean_text, validate_identifier};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize)]
pub(crate) struct Server {
    name: String,
    enabled: bool,
    status: &'static str,
    transport: String,
    scope: &'static str,
}

pub(crate) fn list(output: &str) -> Result<Vec<Server>> {
    let output = clean_text(output);
    let output = output.trim();
    if output == "No MCP servers configured." {
        return Ok(Vec::new());
    }
    if output.starts_with("Failed to list MCP servers:") {
        return Err(command_error(output));
    }
    if output.is_empty() {
        return Err(AdminError::unexpected("/mcp list"));
    }
    output.lines().map(parse_row).collect()
}

fn parse_row(line: &str) -> Result<Server> {
    // helpers/mcp.ts: name | transport | enabled | location [scope].
    // The location is arbitrary text and must never be sent to the phone.
    let (line, scope) = if let Some(line) = line.strip_suffix(" [user]") {
        (line, "user")
    } else if let Some(line) = line.strip_suffix(" [project]") {
        (line, "project")
    } else {
        return Err(AdminError::unexpected("/mcp list"));
    };
    let mut parts = line.splitn(4, " | ");
    let (Some(name), Some(transport), Some(state), Some(_)) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(AdminError::unexpected("/mcp list"));
    };
    let (enabled, status) = match state {
        "enabled" => (true, "configured"),
        "disabled" => (false, "disabled"),
        _ => return Err(AdminError::unexpected("/mcp list")),
    };
    if name.is_empty() || transport.is_empty() {
        return Err(AdminError::unexpected("/mcp list"));
    }
    Ok(Server {
        name: name.to_owned(),
        enabled,
        status,
        transport: transport.to_owned(),
        scope,
    })
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Action {
    Enable,
    Disable,
    Test,
    Reload,
    Reauth,
}

impl Action {
    pub(crate) fn command(self, name: Option<&str>) -> Result<String> {
        let verb = match self {
            Self::Enable => "enable",
            Self::Disable => "disable",
            Self::Test => "test",
            Self::Reload => "reload",
            Self::Reauth => "reauth",
        };
        if matches!(self, Self::Reload) {
            if name.is_some() {
                return Err(AdminError::invalid("Reload applies to every MCP server."));
            }
            return Ok("/mcp reload".to_owned());
        }
        let name = name.ok_or_else(|| AdminError::invalid("An MCP server name is required."))?;
        validate_identifier(name, "MCP server name")?;
        // Only reauth consumes the entire rest of the command. Sending a
        // spaced name to test/enable/disable would act on a different server.
        if !matches!(self, Self::Reauth) && name.chars().any(char::is_whitespace) {
            return Err(AdminError::invalid(
                "omp does not support spaces in server names for this action.",
            ));
        }
        Ok(format!("/mcp {verb} {name}"))
    }

    pub(crate) fn output(self, output: String) -> Result<String> {
        let text = output.trim();
        if text.starts_with("Usage:") || text.starts_with("Failed to ") {
            return Err(command_error(text));
        }
        if text.starts_with("Connection to ") && text.contains(" failed:")
            || text.starts_with("Server \"") && text.contains(" not found")
        {
            return Err(command_error(text));
        }
        // RPC queues reauthorization in the background; it may acknowledge
        // before printing the browser link. An empty acknowledgement is valid.
        if text.is_empty() && !matches!(self, Self::Reauth) {
            return Err(AdminError::unexpected("/mcp"));
        }
        Ok(output)
    }
}

fn command_error(text: &str) -> AdminError {
    let text = clean_text(text);
    AdminError::new(
        "mcp_command_failed",
        &text[..text.floor_char_boundary(4096)],
    )
}
