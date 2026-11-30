//! Control/Admin HTTP boundary for omp settings, catalogue, jobs and MCP.
//! Configuration changes go through omp's writers, never through session files.

use super::{AppState, child_error, control, json_response, ok};
use crate::omp::admin::{
    self, AdminError, Cli, Scope, agents as definitions, config as settings, jobs as units,
    mcp as servers, plugins as installed, skills as discovered,
};
use axum::{
    Json,
    extract::{FromRequest, FromRequestParts, Query, Request, State},
    http::{StatusCode, request::Parts},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

impl IntoResponse for AdminError {
    fn into_response(self) -> Response {
        let status = match self.code {
            "invalid_input" => StatusCode::BAD_REQUEST,
            "project_scope_unsupported" => StatusCode::UNPROCESSABLE_ENTITY,
            "omp_timeout" => StatusCode::GATEWAY_TIMEOUT,
            "omp_unavailable" => StatusCode::SERVICE_UNAVAILABLE,
            _ => StatusCode::OK,
        };
        json_response(
            status,
            json!({"ok": false, "error": admin::display_error(&self.message), "code": self.code}),
        )
    }
}

pub(super) struct Params<T>(T);
pub(super) struct Body<T>(T);

impl<S: Send + Sync, T: DeserializeOwned> FromRequestParts<S> for Params<T> {
    type Rejection = AdminError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        Query::from_request_parts(parts, state)
            .await
            .map(|Query(query)| Self(query))
            .map_err(|error| AdminError::invalid(error.body_text()))
    }
}

impl<S: Send + Sync, T: DeserializeOwned> FromRequest<S> for Body<T> {
    type Rejection = AdminError;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        Json::from_request(request, state)
            .await
            .map(|Json(body)| Self(body))
            .map_err(|error| AdminError::invalid(error.body_text()))
    }
}

type Reply = admin::Result<Response>;

#[derive(Deserialize)]
pub(super) struct Project {
    cwd: Option<PathBuf>,
}

impl Project {
    async fn resolve(&self) -> admin::Result<Option<PathBuf>> {
        admin::validated_cwd(self.cwd.as_deref()).await
    }
}

#[derive(Deserialize)]
pub(super) struct Edit<T> {
    scope: Scope,
    cwd: Option<PathBuf>,
    #[serde(flatten)]
    change: T,
}

impl<T> Edit<T> {
    async fn resolve(&self) -> admin::Result<Option<PathBuf>> {
        let cwd = admin::validated_cwd(self.cwd.as_deref()).await?;
        if matches!(self.scope, Scope::Project) {
            admin::require_project(cwd.as_deref())?;
        }
        Ok(cwd)
    }
}

#[derive(Serialize)]
struct SettingsReply<'a> {
    ok: bool,
    settings: Vec<settings::Setting<'a>>,
}

pub(super) async fn config(
    State(state): State<Arc<AppState>>,
    Params(project): Params<Project>,
) -> Reply {
    let cwd = project.resolve().await?;
    let cli = Cli::new(&state.cfg.omp_bin);
    let snapshot = settings::snapshot(&cli, cwd.as_deref()).await?;
    Ok(Json(SettingsReply {
        ok: true,
        settings: snapshot.settings().collect(),
    })
    .into_response())
}

#[derive(Deserialize)]
pub(super) struct ConfigWrite {
    key: String,
    #[serde(default, deserialize_with = "present")]
    value: Option<Value>,
    reset: Option<bool>,
}

fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

impl ConfigWrite {
    fn change(self) -> admin::Result<settings::Change> {
        match (self.value, self.reset) {
            (Some(value), None) => Ok(settings::Change::Set(value)),
            (None, Some(true)) => Ok(settings::Change::Reset),
            _ => Err(AdminError::invalid("Supply either value or reset: true.")),
        }
    }
}

pub(super) async fn write_config(
    State(state): State<Arc<AppState>>,
    Body(edit): Body<Edit<ConfigWrite>>,
) -> Reply {
    let spec = settings::spec(&edit.change.key)?;
    let cwd = edit.resolve().await?;
    if matches!(edit.scope, Scope::Project) && !spec.project_scope {
        return Err(AdminError::unsupported_project());
    }
    let change = edit.change.change()?;
    let cli = Cli::new(&state.cfg.omp_bin);
    let _permit = spec.lock().await?;
    match edit.scope {
        Scope::Global => settings::apply_global(&cli, spec, change).await?,
        Scope::Project => {
            if let settings::Change::Set(value) = &change {
                spec.validate(value)?;
            }
            let cwd = admin::require_project(cwd.as_deref())?;
            let before = settings::snapshot(&cli, Some(cwd)).await?;
            let changes = settings::project_role_changes(&before, change);
            if let Err(error) = write_project_roles(&state, cwd, changes).await {
                return Ok(*error);
            }
        }
    }
    let snapshot = settings::snapshot(&cli, cwd.as_deref()).await?;
    let setting = snapshot
        .setting(spec)
        .ok_or_else(|| AdminError::invalid("This version of omp does not expose the setting."))?;
    Ok(ok(json!({"ok": true, "setting": setting})))
}

pub(super) async fn agents(
    State(state): State<Arc<AppState>>,
    Params(project): Params<Project>,
) -> Reply {
    let cwd = project.resolve().await?;
    let cli = Cli::new(&state.cfg.omp_bin);
    let snapshot = settings::snapshot(&cli, cwd.as_deref()).await?;
    let agent_dir = omp_agent_dir(&state)?;
    let binary = cli.binary()?;
    let definitions =
        definitions::definitions(&cli, &binary, &agent_dir, cwd.as_deref(), &snapshot).await?;
    Ok(ok(
        json!({"ok": true, "agents": definitions.agents(&snapshot), "roles": definitions::roles(&snapshot)}),
    ))
}

pub(super) async fn write_agent(
    State(state): State<Arc<AppState>>,
    Body(edit): Body<Edit<definitions::Change>>,
) -> Reply {
    let _cwd = edit.resolve().await?;
    if matches!(edit.scope, Scope::Project) {
        return Err(AdminError::unsupported_project());
    }
    edit.change.validate()?;
    let cli = Cli::new(&state.cfg.omp_bin);
    let fallback = if edit.change.needs_definition() {
        let snapshot = settings::snapshot(&cli, None).await?;
        let agent_dir = omp_agent_dir(&state)?;
        let binary = cli.binary()?;
        Some(definitions::definitions(&cli, &binary, &agent_dir, None, &snapshot).await?)
    } else {
        None
    };
    let model = fallback
        .as_ref()
        .and_then(|defs| defs.selector_for(&edit.change.name));
    definitions::apply(&cli, edit.change, model).await?;
    Ok(saved())
}

#[derive(Deserialize)]
pub(super) struct RoleWrite {
    role: String,
    model: Value,
}

pub(super) async fn write_role(
    State(state): State<Arc<AppState>>,
    Body(edit): Body<Edit<RoleWrite>>,
) -> Reply {
    let cwd = edit.resolve().await?;
    let model = match edit.change.model {
        Value::Null => None,
        Value::String(model) => Some(model),
        _ => return Err(AdminError::invalid("model must be a selector or null.")),
    };
    let changes = definitions::role_change(edit.change.role, model)?;
    match edit.scope {
        Scope::Global => {
            definitions::apply_global_role(&Cli::new(&state.cfg.omp_bin), changes).await?
        }
        Scope::Project => {
            let cwd = admin::require_project(cwd.as_deref())?;
            let _permit = settings::spec(settings::MODEL_ROLES)?.lock().await?;
            if let Err(error) = write_project_roles(&state, cwd, changes).await {
                return Ok(*error);
            }
        }
    }
    Ok(saved())
}

async fn write_project_roles(
    state: &AppState,
    cwd: &Path,
    changes: Map<String, Value>,
) -> Result<(), Box<Response>> {
    let cwd = utf8_cwd(cwd).map_err(|error| Box::new(error.into_response()))?;
    state
        .children
        .write_project_model_roles(cwd, changes)
        .await
        .map_err(|error| Box::new(child_error(&admin::display_error(&error))))
}

pub(super) async fn models(
    State(state): State<Arc<AppState>>,
    Params(project): Params<Project>,
) -> Reply {
    let cwd = project.resolve().await?;
    let cwd = utf8_cwd(cwd.as_deref().unwrap_or(&state.cfg.home))?;
    let models = match state
        .children
        .catalogue_rpc(cwd, "get_available_models")
        .await
    {
        Ok(mut data) => match data.get_mut("models").map(Value::take) {
            Some(Value::Array(models)) => models,
            _ => return Err(AdminError::response("get_available_models")),
        },
        Err(error) => return Ok(child_error(&admin::display_error(&error))),
    };
    Ok(ok(json!({"ok": true, "models": models})))
}

fn utf8_cwd(cwd: &Path) -> admin::Result<&str> {
    cwd.to_str()
        .ok_or_else(|| AdminError::invalid("omp requires a UTF-8 project directory."))
}

fn omp_agent_dir(state: &AppState) -> admin::Result<PathBuf> {
    crate::paths::omp_agent_dir(&state.cfg.home).map_err(AdminError::invalid)
}

fn saved() -> Response {
    ok(json!({"ok": true}))
}

pub(super) async fn plugins(
    State(state): State<Arc<AppState>>,
    Params(project): Params<Project>,
) -> Reply {
    let cwd = project.resolve().await?;
    let cwd = cwd.as_deref().unwrap_or(&state.cfg.home);
    let plugins = installed::list(&Cli::new(&state.cfg.omp_bin), cwd).await?;
    Ok(ok(json!({"ok": true, "plugins": plugins})))
}

#[derive(Deserialize)]
pub(super) struct PluginWrite {
    cwd: Option<PathBuf>,
    #[serde(flatten)]
    change: installed::Change,
}

pub(super) async fn write_plugin(
    State(state): State<Arc<AppState>>,
    Body(edit): Body<PluginWrite>,
) -> Reply {
    let cwd = admin::validated_cwd(edit.cwd.as_deref()).await?;
    installed::apply(
        &Cli::new(&state.cfg.omp_bin),
        &state.cfg.home,
        cwd.as_deref(),
        edit.change,
    )
    .await?;
    Ok(saved())
}

pub(super) async fn skills(
    State(state): State<Arc<AppState>>,
    Params(project): Params<Project>,
) -> Reply {
    let cwd = project.resolve().await?;
    let agent_dir = omp_agent_dir(&state)?;
    let skills = discovered::list(
        &Cli::new(&state.cfg.omp_bin),
        &state.cfg.home,
        &agent_dir,
        cwd.as_deref(),
    )
    .await?;
    Ok(ok(json!({"ok": true, "skills": skills})))
}

pub(super) async fn write_skill(
    State(state): State<Arc<AppState>>,
    Body(edit): Body<Edit<discovered::Change>>,
) -> Reply {
    let cwd = edit.resolve().await?;
    if matches!(edit.scope, Scope::Project) {
        return Err(AdminError::unsupported_project());
    }
    discovered::apply(
        &Cli::new(&state.cfg.omp_bin),
        cwd.as_deref().unwrap_or(&state.cfg.home),
        edit.change,
    )
    .await?;
    Ok(saved())
}

#[derive(Deserialize)]
pub(super) struct JobsQuery {
    cwd: Option<PathBuf>,
    all: Option<String>,
}

pub(super) async fn jobs(
    State(state): State<Arc<AppState>>,
    Params(query): Params<JobsQuery>,
) -> Reply {
    let all = match query.all.as_deref() {
        None | Some("0") => false,
        Some("1") => true,
        Some(_) => return Err(AdminError::invalid("all must be 0 or 1.")),
    };
    let cwd = admin::validated_cwd(query.cwd.as_deref()).await?;
    let jobs = units::list(
        &Cli::new(&state.cfg.omp_bin),
        cwd.as_deref().unwrap_or(&state.cfg.home),
        all,
    )
    .await?;
    Ok(ok(json!({"ok": true, "jobs": jobs})))
}

#[derive(Deserialize)]
pub(super) struct JobLogs {
    id: String,
    cwd: Option<PathBuf>,
    lines: Option<usize>,
}

pub(super) async fn job_logs(
    State(state): State<Arc<AppState>>,
    Params(query): Params<JobLogs>,
) -> Reply {
    let cwd = admin::validated_cwd(query.cwd.as_deref()).await?;
    let lines = units::logs(
        &Cli::new(&state.cfg.omp_bin),
        cwd.as_deref().unwrap_or(&state.cfg.home),
        &query.id,
        query.lines.unwrap_or(200),
    )
    .await?;
    Ok(ok(json!({"ok": true, "lines": lines})))
}

#[derive(Deserialize)]
pub(super) struct JobWrite {
    id: String,
    action: units::Action,
    cwd: Option<PathBuf>,
}

pub(super) async fn write_job(
    State(state): State<Arc<AppState>>,
    Body(edit): Body<JobWrite>,
) -> Reply {
    let cwd = admin::validated_cwd(edit.cwd.as_deref()).await?;
    units::act(
        &Cli::new(&state.cfg.omp_bin),
        cwd.as_deref().unwrap_or(&state.cfg.home),
        &edit.id,
        edit.action,
    )
    .await?;
    Ok(saved())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct McpQuery {
    session_path: String,
}

pub(super) async fn mcp(
    State(state): State<Arc<AppState>>,
    Params(query): Params<McpQuery>,
) -> Reply {
    let run = match control::run_slash_command(&state, &query.session_path, "/mcp list").await {
        Ok(run) => run,
        Err(response) => return Ok(*response),
    };
    if run.agent_invoked {
        return Err(AdminError::response("/mcp list"));
    }
    let servers = servers::list(&run.output)?;
    Ok(ok(json!({"ok": true, "servers": servers})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct McpWrite {
    session_path: String,
    action: servers::Action,
    name: Option<String>,
}

pub(super) async fn write_mcp(
    State(state): State<Arc<AppState>>,
    Body(edit): Body<McpWrite>,
) -> Reply {
    let command = edit.action.command(edit.name.as_deref())?;
    let run = match control::run_slash_command(&state, &edit.session_path, &command).await {
        Ok(run) => run,
        Err(response) => return Ok(*response),
    };
    if run.agent_invoked {
        return Err(AdminError::response("/mcp"));
    }
    let output = edit.action.output(run.output)?;
    Ok(ok(json!({"ok": true, "output": output})))
}
