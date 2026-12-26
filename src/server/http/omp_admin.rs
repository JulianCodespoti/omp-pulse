//! Control/Admin HTTP boundary for omp settings, catalogue, jobs and MCP.
//! Configuration changes go through omp's writers, never through session files.

use super::{AppState, bootstrap, child_error, control, json_response, ok};
use crate::omp::admin::{
    self, AdminError, Cli, Scope, agents as definitions,
    cache::{self, CachedPayload, ResourceKind},
    config as settings, jobs as units, mcp as servers, plugins as installed, skills as discovered,
    usage as quotas,
};
use axum::{
    Json,
    extract::{FromRequest, FromRequestParts, Query, Request, State},
    http::{HeaderMap, StatusCode, request::Parts},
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

pub(super) async fn load_config(
    state: &AppState,
    cwd: Option<&Path>,
) -> admin::Result<CachedPayload> {
    cache::get_or_load(
        &state.cfg.state_dir,
        ResourceKind::Config,
        &state.cfg.omp_bin,
        &state.cfg.home,
        cwd,
        || async {
            let cli = Cli::new(&state.cfg.omp_bin);
            let snapshot = settings::snapshot(&cli, cwd).await?;
            let reply = SettingsReply {
                ok: true,
                settings: snapshot.settings().collect(),
            };
            cache::encode_json(&reply, "config list")
        },
    )
    .await
}

async fn load_agents(state: &AppState, cwd: Option<&Path>) -> admin::Result<CachedPayload> {
    cache::get_or_load(
        &state.cfg.state_dir,
        ResourceKind::Agents,
        &state.cfg.omp_bin,
        &state.cfg.home,
        cwd,
        || async {
            let cli = Cli::new(&state.cfg.omp_bin);
            let snapshot = settings::snapshot(&cli, cwd).await?;
            let agent_dir = omp_agent_dir(state)?;
            let binary = cli.binary()?;
            let defs = definitions::definitions(&cli, &binary, &agent_dir, cwd, &snapshot).await?;
            let reply = json!({
                "ok": true,
                "agents": defs.agents(&snapshot),
                "roles": definitions::roles(&snapshot),
            });
            cache::encode_json(&reply, "agents list")
        },
    )
    .await
}

async fn load_plugins(state: &AppState, cwd: Option<&Path>) -> admin::Result<CachedPayload> {
    cache::get_or_load(
        &state.cfg.state_dir,
        ResourceKind::Plugins,
        &state.cfg.omp_bin,
        &state.cfg.home,
        cwd,
        || async {
            let effective = cwd.unwrap_or(&state.cfg.home);
            let plugins = installed::list(&Cli::new(&state.cfg.omp_bin), effective).await?;
            let reply = json!({"ok": true, "plugins": plugins});
            cache::encode_json(&reply, "plugin list")
        },
    )
    .await
}

async fn load_skills(state: &AppState, cwd: Option<&Path>) -> admin::Result<CachedPayload> {
    cache::get_or_load_watched(
        &state.cfg.state_dir,
        ResourceKind::Skills,
        &state.cfg.omp_bin,
        &state.cfg.home,
        cwd,
        || async {
            let agent_dir = omp_agent_dir(state)?;
            let (skills, watched) = discovered::list_watched(
                &Cli::new(&state.cfg.omp_bin),
                &state.cfg.home,
                &agent_dir,
                cwd,
            )
            .await?;
            let reply = json!({"ok": true, "skills": skills});
            Ok((cache::encode_json(&reply, "skill list")?, watched))
        },
    )
    .await
}

/// Warm one global admin cache slot if not already fresh; returns the ETag of
/// a newly loaded payload so callers can decide whether to broadcast an
/// invalidation nudge (bootstrap.rs, `announce_if_changed`).
pub(super) async fn warm_global(state: &AppState, kind: ResourceKind) -> Option<Arc<str>> {
    if cache::peek(
        &state.cfg.state_dir,
        kind,
        &state.cfg.omp_bin,
        &state.cfg.home,
        None,
    )
    .is_some()
    {
        return None;
    }
    let result = match kind {
        ResourceKind::Config => load_config(state, None).await,
        ResourceKind::Agents => load_agents(state, None).await,
        ResourceKind::Skills => load_skills(state, None).await,
        ResourceKind::Plugins => load_plugins(state, None).await,
        ResourceKind::Providers | ResourceKind::Models => return None,
    };
    result.ok().map(|payload| payload.etag)
}

pub(super) async fn config(
    State(state): State<Arc<AppState>>,
    Params(project): Params<Project>,
    headers: HeaderMap,
) -> Reply {
    let cwd = project.resolve().await?;
    let payload = load_config(&state, cwd.as_deref()).await?;
    Ok(bootstrap::cached_json_response(&headers, payload))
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
    if matches!(edit.scope, Scope::Global) {
        let setting = save_config(&state, spec, change, cwd.as_deref()).await?;
        return Ok(ok(json!({"ok": true, "setting": setting})));
    }
    let _permit = spec.lock().await?;
    if let settings::Change::Set(value) = &change {
        spec.validate(value)?;
    }
    let project = admin::require_project(cwd.as_deref())?;
    let before = settings::snapshot(&Cli::new(&state.cfg.omp_bin), Some(project)).await?;
    let changes = settings::project_role_changes(&before, change);
    if let Err(error) = write_project_roles(&state, project, changes).await {
        return Ok(*error);
    }
    let setting = saved_config(&state, spec, Some(project)).await?;
    Ok(ok(json!({"ok": true, "setting": setting})))
}

/// Change a setting for all of omp, and say how it stands after that in `cwd`.
pub(super) async fn save_config(
    state: &AppState,
    spec: &'static settings::Spec,
    change: settings::Change,
    cwd: Option<&Path>,
) -> admin::Result<Value> {
    let _permit = spec.lock().await?;
    settings::apply_global(&Cli::new(&state.cfg.omp_bin), spec, change).await?;
    saved_config(state, spec, cwd).await
}

async fn saved_config(
    state: &AppState,
    spec: &'static settings::Spec,
    cwd: Option<&Path>,
) -> admin::Result<Value> {
    let snapshot = settings::snapshot(&Cli::new(&state.cfg.omp_bin), cwd).await?;
    let setting = snapshot
        .setting(spec)
        .ok_or_else(|| AdminError::invalid("This version of omp does not expose the setting."))?;
    let key = setting.key;
    cache::invalidate(ResourceKind::Config);
    let mut scopes = vec![ResourceKind::Config.ws_scope()];
    if matches!(
        key,
        "modelRoles" | "task.agentModelOverrides" | "task.disabledAgents"
    ) {
        cache::invalidate(ResourceKind::Agents);
        scopes.push(ResourceKind::Agents.ws_scope());
    }
    if key == "enabledModels" || key.starts_with("providers.") || key.starts_with("tier.") {
        state.children.invalidate_models();
        scopes.push(ResourceKind::Models.ws_scope());
    }
    bootstrap::broadcast_invalidate(&state.hub, &scopes);
    serde_json::to_value(setting).map_err(|_| AdminError::response("config list"))
}

pub(super) async fn agents(
    State(state): State<Arc<AppState>>,
    Params(project): Params<Project>,
    headers: HeaderMap,
) -> Reply {
    let cwd = project.resolve().await?;
    let payload = load_agents(&state, cwd.as_deref()).await?;
    Ok(bootstrap::cached_json_response(&headers, payload))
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
    cache::invalidate(ResourceKind::Agents);
    cache::invalidate(ResourceKind::Config);
    bootstrap::broadcast_invalidate(
        &state.hub,
        &[
            ResourceKind::Agents.ws_scope(),
            ResourceKind::Config.ws_scope(),
        ],
    );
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
        Scope::Global => save_role(&state, changes).await?,
        Scope::Project => {
            let cwd = admin::require_project(cwd.as_deref())?;
            let _permit = settings::spec(settings::MODEL_ROLES)?.lock().await?;
            if let Err(error) = write_project_roles(&state, cwd, changes).await {
                return Ok(*error);
            }
            roles_changed(&state);
        }
    }
    Ok(saved())
}

/// Give a role another model for all of omp.
pub(super) async fn save_role(state: &AppState, changes: Map<String, Value>) -> admin::Result<()> {
    definitions::apply_global_role(&Cli::new(&state.cfg.omp_bin), changes).await?;
    roles_changed(state);
    Ok(())
}

fn roles_changed(state: &AppState) {
    cache::invalidate(ResourceKind::Agents);
    cache::invalidate(ResourceKind::Config);
    bootstrap::broadcast_invalidate(
        &state.hub,
        &[
            ResourceKind::Agents.ws_scope(),
            ResourceKind::Config.ws_scope(),
        ],
    );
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
    headers: HeaderMap,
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
    Ok(bootstrap::etag_json_response(
        &headers,
        &json!({"ok": true, "models": models}),
    ))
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
    headers: HeaderMap,
) -> Reply {
    let cwd = project.resolve().await?;
    let payload = load_plugins(&state, cwd.as_deref()).await?;
    Ok(bootstrap::cached_json_response(&headers, payload))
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
    cache::invalidate(ResourceKind::Plugins);
    cache::invalidate(ResourceKind::Agents);
    cache::invalidate(ResourceKind::Skills);
    bootstrap::broadcast_invalidate(
        &state.hub,
        &[
            ResourceKind::Plugins.ws_scope(),
            ResourceKind::Agents.ws_scope(),
            ResourceKind::Skills.ws_scope(),
        ],
    );
    Ok(saved())
}

pub(super) async fn skills(
    State(state): State<Arc<AppState>>,
    Params(project): Params<Project>,
    headers: HeaderMap,
) -> Reply {
    let cwd = project.resolve().await?;
    let payload = load_skills(&state, cwd.as_deref()).await?;
    Ok(bootstrap::cached_json_response(&headers, payload))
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
    cache::invalidate(ResourceKind::Skills);
    bootstrap::broadcast_invalidate(&state.hub, &[ResourceKind::Skills.ws_scope()]);
    Ok(saved())
}

#[derive(Deserialize)]
pub(super) struct SkillQuery {
    name: String,
    cwd: Option<PathBuf>,
}

pub(super) async fn skill_content(
    State(state): State<Arc<AppState>>,
    Params(query): Params<SkillQuery>,
) -> Reply {
    let cwd = admin::validated_cwd(query.cwd.as_deref()).await?;
    let agent_dir = omp_agent_dir(&state)?;
    let skill = discovered::read(
        &Cli::new(&state.cfg.omp_bin),
        &state.cfg.home,
        &agent_dir,
        cwd.as_deref(),
        &query.name,
    )
    .await?;
    Ok(ok(json!({"ok": true, "skill": skill})))
}

#[derive(Deserialize)]
pub(super) struct SkillDelete {
    name: String,
    cwd: Option<PathBuf>,
}

pub(super) async fn delete_skill(
    State(state): State<Arc<AppState>>,
    Body(edit): Body<SkillDelete>,
) -> Reply {
    let cwd = admin::validated_cwd(edit.cwd.as_deref()).await?;
    let agent_dir = omp_agent_dir(&state)?;
    discovered::remove(
        &Cli::new(&state.cfg.omp_bin),
        &state.cfg.home,
        &agent_dir,
        cwd.as_deref(),
        &edit.name,
    )
    .await?;
    cache::invalidate(ResourceKind::Skills);
    bootstrap::broadcast_invalidate(&state.hub, &[ResourceKind::Skills.ws_scope()]);
    Ok(saved())
}

#[derive(Deserialize)]
pub(super) struct JobsQuery {
    cwd: Option<PathBuf>,
    all: Option<String>,
}

/// `GET /api/omp/usage`: the plan limits of every signed-in account.
pub(super) async fn usage(State(state): State<Arc<AppState>>) -> Reply {
    let plans = quotas::plans(&Cli::new(&state.cfg.omp_bin), &state.cfg.home).await?;
    Ok(ok(json!({"ok": true, "plans": plans})))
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
