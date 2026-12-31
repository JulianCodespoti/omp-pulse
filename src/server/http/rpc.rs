//! Phone-callable omp RPCs: command/ownership gates, live settings and run
//! controls, and file/managed-child branch and fork.

use super::*;
use crate::{
    omp::child::{ChildManager, PhoneControl},
    sessions::jsonl,
};
use axum::{Json, extract::State, http::StatusCode, response::Response};
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc};

/// Longest entry label the Timeline may set; omp's own `/tree` labels are
/// a word or two, and a row has room for little more.
const TREE_LABEL_MAX: usize = 64;

/// The phone's RPC surface. Native command strings are verified verbatim
/// against `packages/coding-agent/src/modes/rpc/rpc-types.ts`; phone controls
/// and live prompt metadata below are served by the managed owner extensions.
/// Commands that exist in rpc-types.ts but
/// are NOT listed here are deliberate exclusions (see the report): they are
/// handshake-only (`negotiate_protocol`), have dedicated HTTP endpoints
/// (`prompt`/`steer`/`follow_up`/`abort`/`abort_and_prompt`/`new_session`/
/// `bash`, and `export_html` behind `/api/export`, which picks the output
/// path itself: a phone-chosen path would be an arbitrary file write on the
/// omp host), are manager-only binding operations (`switch_session`: open and
/// pool retargeting own destination admission and registry rekeying), belong
/// to the desktop's host bridge (`set_host_tools`/
/// `set_host_uri_schemes`), are side-effecting beyond a phone's remit
/// (`handoff`, `cycle_thinking_level`, `login`, `get_login_providers`), or
/// have no useful phone form: `cycle_model` walks the `--models`/
/// `enabledModels` scope, which daemon children never get (no `--models`)
/// and get_state does not report, so without one it steps through EVERY
/// available model; the picker covers it. `host_tool_cancel` is not a stdin
/// command at all: it is an OUTPUT frame (`RpcHostToolCancelRequest` in
/// rpc-types.ts) emitted BY the RPC server to the host when a pending
/// host-tool call should be aborted; there is no client→server
/// `host_tool_cancel` to allowlist.
const ALLOWED_RPC_COMMANDS: &[&str] = &[
    // Read-only session state.
    "get_state",
    "get_queue_recovery",
    "acknowledge_queue_recovery",
    "get_available_models",
    // Native picker reads the live model, role assignments and context.
    "get_model_picker",
    "get_prompt_config",
    "get_session_controls",
    "get_model_mention_choices",
    // Subagent follow-up over the desktop link.
    "get_desktop_agent_follow_up",
    "desktop_agent_follow_up",
    // Native set_model also accepts a quick `role` and its thinkingLevel.
    "set_model",
    // Pulse exposes the owner's model speed control; native set_model has no speed field.
    "set_model_speed",
    "set_thinking_level",
    "set_fast_mode",
    // `/slow`: flex tier (OpenAI/Google) or low priority (Claude
    // subscriptions). get_state's `slowModeSupported` gates the switch.
    "set_slow_mode",
    "get_available_commands",
    "get_session_stats",
    "get_session_lease",
    "predict_word",
    "predict_word_feedback",
    "get_subagents",
    "get_messages",
    "get_messages_page",
    "get_branch_messages",
    "get_last_assistant_text",
    // The live model's selectable thinking levels, `off` included; the
    // session settings picker offers only these.
    "get_available_thinking_levels",
    // Subagent event subscription. The client already sends this at boot
    // (index.html:8055) and was silently rejected before this was allowlisted.
    "set_subagent_subscription",
    // Cancels a USER-run shell command (`/api/bash`, i.e. `!cmd`) only: omp's
    // `abort_bash` takes no params and aborts its BashRunner, which never runs
    // the agent's bash tool. An agent tool call stops with the turn
    // (`/api/abort`); there is no per-tool-call cancel over RPC.
    "abort_bash",
    // `branch` creates a NEW session and never writes the source, so it is
    // served from the file (`branch_rpc`) and bypasses the ownership gate.
    "branch",
    // Mutating commands below; the ownership gate in MUTATING_RPC_COMMANDS
    // applies, so a session the desktop omp hosts refuses these with the
    // stable session_owned_by_terminal shape instead of a silent second
    // writer.
    // `/fork`: omp's whole-session fork. A child the daemon writes runs the
    // real RPC (`fork_rpc`); any other session is copied from its file, so
    // the gate's refusal becomes the copy instead of an error.
    "fork",
    "set_session_name",
    "compact",
    "clear_context",
    "abort_branch_summary",
    "set_todos",
    "set_auto_compaction",
    "set_auto_retry",
    "set_steering_mode",
    "set_follow_up_mode",
    "set_interrupt_mode",
    // Session-only cache warming override (`off`/`streaming`/`idle`); omp
    // never writes config.yml for it.
    "set_cache_warming",
    // omp's pending-message queue (steering / follow-up chips). Both act on
    // the first matching entry; neither re-sends anything.
    "remove_queued_message",
    "promote_queued_message",
    // Native Continue has no visible user prompt. Interrupt-and-deliver
    // runs input the owner already queued; neither is a read or a replay.
    "resume",
    "abort_and_deliver_queue",
    // Affect only one running subagent, never the parent turn.
    "steer_subagent",
    "cancel_subagent",
    // Cancels omp's auto-retry backoff (the phone's "Retrying in 8s · Cancel").
    // Ends the pending retry only; the turn then fails with the provider error.
    "abort_retry",
    // Goal mode (`op`: get/create/resume/pause/drop). Mutating even for
    // `get`: the goal lives in the writer's process, so a session the desktop
    // owns gets the typed refusal instead of a second writer.
    "goal",
    // Side questions (`/btw`): one ephemeral answer over the session's
    // context, never added to the transcript. omp runs them beside the main
    // turn (they neither wait for nor block a running prompt), and this route
    // has no turn gate, so one may be asked mid-turn. `btw`/`btw_cancel`
    // write omp's BTW history sidecar, hence the ownership gate below;
    // `get_btw_history` only reads it.
    "btw",
    "btw_cancel",
    "get_btw_history",
    // Phone controls the daemon serves through its child extension across
    // omp versions rather than forwarding as native RPC (`phone_control_rpc`).
    // Mutating: plan mode, a tree move and a label all write the journal.
    "plan_mode",
    "set_cost_caps",
    "tree_goto",
    "tree_label",
];

/// RPC commands that MUTATE session state (rename, navigate, compact,
/// todos, mode toggles). These go through the per-write ownership gate; the
/// read-only commands stay available for a session a terminal owns, so the
/// phone can still inspect it.
const MUTATING_RPC_COMMANDS: &[&str] = &[
    "set_model",
    "set_model_speed",
    "set_thinking_level",
    "set_fast_mode",
    "set_slow_mode",
    "set_session_name",
    "fork",
    "compact",
    "clear_context",
    "abort_branch_summary",
    "set_todos",
    "set_auto_compaction",
    "set_auto_retry",
    "set_steering_mode",
    "set_follow_up_mode",
    "set_interrupt_mode",
    "set_cache_warming",
    "remove_queued_message",
    "promote_queued_message",
    "resume",
    "abort_and_deliver_queue",
    "steer_subagent",
    "cancel_subagent",
    "desktop_agent_follow_up",
    "abort_retry",
    "goal",
    "btw",
    "btw_cancel",
    "plan_mode",
    "set_cost_caps",
    "tree_goto",
    "tree_label",
];

/// RPC commands about the row a person touched, wherever its conversation went:
/// its name, and copying it.
const ROW_RPC_COMMANDS: &[&str] = &["set_session_name", "fork", "branch", "get_branch_messages"];

/// The session file a command is for. Nothing falls into either meaning of "the
/// chat" by default: a new command has to be placed here first.
async fn chat_for(children: &ChildManager, cmd: &str, peek: bool, asked: &str) -> Option<Chat> {
    Some(match cmd {
        _ if ROW_RPC_COMMANDS.contains(&cmd) => Chat::row(asked),
        // The header of the chat somebody has open.
        "get_state" if peek => Chat::row(asked),
        _ if MUTATING_RPC_COMMANDS.contains(&cmd) => Chat::act(children, asked).await,
        "acknowledge_queue_recovery" | "abort_bash" | "set_subagent_subscription" => {
            Chat::look(children, asked).await
        }
        _ if cmd.starts_with("get_") || cmd.starts_with("predict_word") => {
            Chat::look(children, asked).await
        }
        _ => return None,
    })
}

/// RPC commands that read a catalogue rather than session state, and can
/// therefore be answered by a session-less child (see `catalogue_rpc`). Adding
/// to this list is a claim that the answer does not depend on WHICH session
/// asks; verify that before extending it.
const CATALOGUE_RPC_COMMANDS: &[&str] = &["get_available_commands", "get_available_models"];

fn model_picker_unavailable() -> Response {
    ok(json!({
        "ok": false,
        "code": "unsupported_rpc",
        "error": "The runtime that owns this conversation does not expose a model picker.",
    }))
}

fn rpc_ownership_refusal(command: &str, path: WritePath) -> Option<Response> {
    if !MUTATING_RPC_COMMANDS.contains(&command) {
        return None;
    }
    match path {
        // A side question is not a setting: the shared refusal's "change
        // this setting there" would send the reader looking for one.
        WritePath::Desktop(_) if command.starts_with("btw") => Some(refusal_body(
            "this conversation is open in omp on the desktop — ask side questions there",
        )),
        // Moving or labelling turns is not a setting either, and the phone
        // still has the fork that works without the writer.
        WritePath::Desktop(_) if command.starts_with("tree_") => Some(refusal_body(
            "this conversation is open in omp on the desktop — do this there, or rewind into a new chat from here",
        )),
        WritePath::Desktop(_) if matches!(command, "resume" | "abort_and_deliver_queue") => {
            Some(refusal_body(
                "this conversation is open in omp on the desktop — control the response there",
            ))
        }
        path => ownership_refusal(path),
    }
}

/// Capability required on a linked desktop owner to execute an `/api/rpc`
/// command directly inside that owner. Single source of truth used by both
/// routing and the parity guardrail test.
fn desktop_rpc_capability(cmd: &str) -> Option<&'static str> {
    match cmd {
        "get_available_commands" => Some("commands"),
        "resume" => Some("resume"),
        "abort_and_deliver_queue" => Some("abort_and_deliver_queue"),
        "set_todos" => Some("set_todos"),
        "abort_bash" => Some("abort_bash"),
        "tree_label" => Some("tree_label"),
        "tree_goto" => Some("tree_goto"),
        "btw" | "btw_cancel" | "get_btw_history" => Some("btw"),
        "goal" => Some("goal"),
        "plan_mode" => Some("plan_mode"),
        "set_steering_mode" | "set_follow_up_mode" | "set_interrupt_mode" | "set_auto_retry"
        | "set_fast_mode" | "set_slow_mode" => Some("session_settings"),
        "abort_retry" => Some("abort_retry"),
        "abort_branch_summary" => Some("abort_branch_summary"),
        "clear_context" => Some("clear_context"),
        "get_model_picker" => Some("model_picker"),
        "steer_subagent" | "cancel_subagent" => Some("agents"),
        "get_session_stats"
        | "get_available_thinking_levels"
        | "get_last_assistant_text"
        | "get_messages"
        | "get_messages_page"
        | "get_subagents"
        | "set_subagent_subscription" => Some("session_queries"),
        _ => None,
    }
}

/// The `/api/rpc` commands served by the child extension rather than omp.
fn phone_control_for(command: &str) -> Option<PhoneControl> {
    match command {
        "get_prompt_config" => Some(PhoneControl::PromptConfig),
        "get_model_mention_choices" => Some(PhoneControl::ModelMentionChoices),
        "get_session_controls" => Some(PhoneControl::SessionControls),
        "set_cost_caps" => Some(PhoneControl::CostCaps),
        "plan_mode" => Some(PhoneControl::Plan),
        "tree_goto" => Some(PhoneControl::TreeMove),
        "tree_label" => Some(PhoneControl::Label),
        _ => None,
    }
}

fn tree_move_payload(params: &Value) -> Result<Value, &'static str> {
    let entry_id = params
        .get("entryId")
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .ok_or("entryId required")?;
    let summarize = match params.get("summarize") {
        None => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err("summarize must be true or false"),
    };
    let mut payload = json!({ "entryId": entry_id, "summarize": summarize });
    if let Some(instructions) = params.get("customInstructions") {
        let Some(instructions) = instructions.as_str() else {
            return Err("customInstructions must be a string");
        };
        payload["customInstructions"] = json!(instructions);
    }
    Ok(payload)
}

/// Each field is either a positive USD threshold or null (no threshold).
fn valid_cost_caps(params: &Value) -> bool {
    fn threshold(value: Option<&Value>) -> Option<Option<f64>> {
        match value? {
            Value::Null => Some(None),
            number => number.as_f64().filter(|amount| *amount > 0.0).map(Some),
        }
    }
    match (
        threshold(params.get("warnCost")),
        threshold(params.get("maxCost")),
    ) {
        (Some(Some(warn)), Some(Some(max))) => warn <= max,
        (Some(_), Some(_)) => true,
        _ => false,
    }
}

/// Run a phone control after owner routing and ownership admission. Metadata
/// reads take no payload; mutation arguments are validated before dispatch.
async fn phone_control_rpc(
    state: &Arc<AppState>,
    chat: &Chat,
    control: PhoneControl,
    params: &Value,
) -> Response {
    let entry_id = params
        .get("entryId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let payload = match control {
        PhoneControl::PromptConfig
        | PhoneControl::ModelMentionChoices
        | PhoneControl::SessionControls => json!({}),
        // The daemon's own: no request names it.
        PhoneControl::JobReport => return err("unknown command"),
        PhoneControl::CostCaps => {
            // The request is validated before selecting either owner.
            json!({ "warnCost": params["warnCost"], "maxCost": params["maxCost"] })
        }
        PhoneControl::ModelSpeed => params.clone(),
        PhoneControl::Plan => match params.get("enabled").and_then(Value::as_bool) {
            Some(enabled) => json!({ "enabled": enabled }),
            None => return err_status(StatusCode::BAD_REQUEST, "enabled must be true or false"),
        },
        PhoneControl::TreeMove => match tree_move_payload(params) {
            Ok(payload) => payload,
            Err(message) => return err_status(StatusCode::BAD_REQUEST, message),
        },
        PhoneControl::Label => {
            let label = match params.get("label") {
                None | Some(Value::Null) => Value::Null,
                Some(Value::String(label)) if label.chars().count() <= TREE_LABEL_MAX => {
                    json!(label.trim())
                }
                Some(_) => {
                    return err_status(
                        StatusCode::BAD_REQUEST,
                        "label must be a short string or null",
                    );
                }
            };
            match entry_id {
                Some(id) => json!({ "entryId": id, "label": label }),
                None => return err_status(StatusCode::BAD_REQUEST, "entryId required"),
            }
        }
    };
    match state.children.phone_control(chat, control, payload).await {
        Ok(data) => ok(json!({ "ok": true, "data": data })),
        Err(e) if owned_by_terminal(&e) => {
            ok(json!({ "ok": false, "error": e, "code": "session_owned_by_terminal" }))
        }
        Err(e) => child_error(&e),
    }
}

async fn desktop_agent_follow_up_rpc(
    state: &Arc<AppState>,
    session: &str,
    command: &str,
    params: &Value,
) -> Response {
    let authority = session_authority(state, session);
    let binding_matches = params["daemonInstanceId"].as_str()
        == Some(authority.daemon_instance_id.as_str())
        && params["bindingEpoch"].as_u64() == Some(authority.binding_epoch);
    if !binding_matches
        || authority.owner.kind != "bridge"
        || authority.confidence != crate::authority::session_state::Confidence::Confirmed
        || authority.connection != crate::authority::session_state::Connection::Connected
    {
        return err_status(
            StatusCode::CONFLICT,
            "the desktop session binding changed; reopen this agent",
        );
    }
    let Some(agent_id) = params["agentId"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
    else {
        return err_status(StatusCode::BAD_REQUEST, "agentId required");
    };
    let Some(created_at) = params["expectedCreatedAt"]
        .as_f64()
        .filter(|at| at.is_finite() && *at >= 0.0)
    else {
        return err_status(StatusCode::BAD_REQUEST, "expectedCreatedAt required");
    };
    let Some(connection_id) = params["expectedConnectionId"]
        .as_str()
        .filter(|id| !id.is_empty())
    else {
        return err_status(StatusCode::BAD_REQUEST, "expectedConnectionId required");
    };
    let text = if command == "desktop_agent_follow_up" {
        match params["text"]
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty() && text.len() <= 64 * 1024)
        {
            Some(text) => Some(text),
            None => {
                return err_status(
                    StatusCode::BAD_REQUEST,
                    "follow-up text required (at most 64 KiB)",
                );
            }
        }
    } else {
        None
    };
    let available =
        crate::omp::desktop::agent_follow_up(session, agent_id, created_at, connection_id);
    let Some(text) = text else {
        return ok(match available {
            Ok(()) => json!({"ok":true, "data":{"available":true}}),
            Err(reason) => json!({"ok":true, "data":{"available":false, "reason":reason}}),
        });
    };
    if let Err(reason) = available {
        return err_status(StatusCode::CONFLICT, &reason);
    }
    match crate::omp::desktop::agent_command(session, "chat", agent_id, Some(text)).await {
        Ok(_) => ok(json!({"ok":true, "data":{"delivery":"handoff"}})),
        Err(error) => err_status(StatusCode::CONFLICT, &error),
    }
}

pub(super) async fn rpc(State(state): State<Arc<AppState>>, body: Option<Json<Value>>) -> Response {
    let body = body_value(body);
    let operation = body
        .get("command")
        .and_then(Value::as_str)
        .filter(|command| ALLOWED_RPC_COMMANDS.contains(command))
        .map(str::to_owned);
    let mut response = run_rpc(state, body).await;
    if let Some(operation) = operation {
        response.extensions_mut().insert(Operation(operation));
    }
    response
}

async fn run_rpc(state: Arc<AppState>, body: Value) -> Response {
    let Some(raw) = session_path_from_body(&body) else {
        return err("invalid session path");
    };
    let Some(path) = resolve_session_path(&state, raw) else {
        return err("invalid session path");
    };
    let cmd = body.get("command").and_then(|v| v.as_str()).unwrap_or("");
    if cmd.is_empty() {
        return err("invalid command");
    }
    if !ALLOWED_RPC_COMMANDS.contains(&cmd) {
        return err("command not allowed");
    }
    let params = match body.get("params") {
        Some(Value::Object(_)) => body["params"].clone(),
        _ => json!({}),
    };
    let Ok(asked) = session_str(&path) else {
        return err("invalid session path");
    };
    // `peek`: a passive read (the chat header polls this on every open and
    // every 30 s). It must never boot a ~400 MB child plus its MCP servers
    // just to show a model name: that is what made merely browsing
    // conversations from the phone cost a child each. A live child or owner
    // still answers with full state; otherwise the file answers.
    let peek = cmd == "get_state" && body.get("peek").and_then(Value::as_bool) == Some(true);
    let Some(chat) = chat_for(&state.children, cmd, peek, &asked).await else {
        return err("command not allowed");
    };
    let (session, path) = (chat.file().to_string(), PathBuf::from(chat.file()));
    if crate::omp::desktop::live_pid(&session).is_some() {
        state.children.lead_to_desktop(&chat);
    }
    if cmd == "set_cost_caps" && !valid_cost_caps(&params) {
        return err_status(
            StatusCode::BAD_REQUEST,
            "Enter positive spending caps in USD, with Warn at no higher than Stop at, or leave a field blank.",
        );
    }
    if cmd == "compact" && (params.get("mode").is_some() || params.get("shake").is_some()) {
        return err_status(
            StatusCode::BAD_REQUEST,
            "Use the slash command to select a compaction style.",
        );
    }
    if matches!(
        cmd,
        "get_session_controls" | "set_cost_caps" | "set_auto_compaction" | "set_cache_warming"
    ) {
        match write_path(&state, &session).await {
            WritePath::Desktop(pid) => {
                if !crate::omp::desktop::owners(&session)
                    .iter()
                    .any(|owner| owner.pid == pid && owner.has("session_controls"))
                {
                    return extension_outdated_body();
                }
                return match crate::omp::desktop::call(&session, pid, cmd, params).await {
                    Ok(response) => ok(response),
                    Err(error) => err(&error),
                };
            }
            WritePath::Refused(reason) => return refusal_body(&reason),
            WritePath::Child => {}
        }
    }
    // The journal is per session and needs no live owner: it exists for the
    // moment after one withdrew a message, so ownership gates must not apply.
    if matches!(cmd, "get_queue_recovery" | "acknowledge_queue_recovery") {
        let state_dir = state.cfg.state_dir.clone();
        let working = state.children.working_file(&chat);
        let acknowledge = cmd == "acknowledge_queue_recovery";
        return match crate::task::spawn_blocking(move || {
            if acknowledge {
                let id = params.get("recoveryId").and_then(Value::as_str);
                let id = id.unwrap_or("");
                queue_recovery::acknowledge(&state_dir, &asked, &working, id)
            } else {
                let known = params.get("knownRecoveryId").and_then(Value::as_str);
                queue_recovery::replay(&state_dir, &asked, &working, known)
            }
        })
        .await
        {
            Ok(Ok(data)) => ok(json!({ "ok": true, "data": data })),
            Ok(Err(error)) => err(&error),
            Err(_) => err("withdrawn draft recovery failed"),
        };
    }
    if matches!(cmd, "predict_word" | "predict_word_feedback") {
        // Autocomplete must NEVER boot a cold 280 MiB omp child just because the
        // user typed into an idle or desktop-owned chat. Only query an already-live child.
        if !state.children.has_agent(&chat) {
            return ok(json!({ "ok": true, "data": { "suggestion": Value::Null } }));
        }
    }
    if matches!(
        cmd,
        "get_desktop_agent_follow_up" | "desktop_agent_follow_up"
    ) {
        return desktop_agent_follow_up_rpc(&state, &session, cmd, &params).await;
    }
    if MUTATING_RPC_COMMANDS.contains(&cmd)
        && session_authority(&state, &session).owner.kind == "ambiguous"
    {
        return err_status(
            StatusCode::CONFLICT,
            "conflicting live session owners; no command was dispatched",
        );
    }
    if cmd == "set_model_speed" {
        return match write_path(&state, &session).await {
            WritePath::Desktop(pid) => {
                match crate::omp::desktop::call(&session, pid, cmd, params).await {
                    Ok(response) => ok(response),
                    Err(error) => err(&error),
                }
            }
            WritePath::Refused(reason) => refusal_body(&reason),
            WritePath::Child => {
                phone_control_rpc(&state, &chat, PhoneControl::ModelSpeed, &params).await
            }
        };
    }
    if matches!(cmd, "get_prompt_config" | "get_model_mention_choices")
        && session_authority(&state, &session).owner.kind == "ambiguous"
    {
        return err_status(
            StatusCode::CONFLICT,
            "conflicting live session owners; configuration is unavailable",
        );
    }
    // Rewind is served from the session FILE for every session (src/sessions/branch.rs):
    // it never writes the source, so it needs no writer, and the desktop
    // owning the file (the usual case) no longer refuses it. Both halves use
    // the file so their entry ids always agree.
    if cmd == "get_branch_messages" || cmd == "branch" {
        return branch_rpc(&state, path, cmd, &params).await;
    }
    if cmd == "fork" {
        return fork_rpc(&state, path, &session, &params).await;
    }
    // Discovery reflects extensions loaded in the linked TUI, not ones a
    // session-less child happened to load. Never pick one of several owners.
    // Run controls, side questions, goals, plan mode, settings, tree ops and
    // live queries belong to that same writer.
    if cmd == "tree_goto"
        && let Err(message) = tree_move_payload(&params)
    {
        return err_status(StatusCode::BAD_REQUEST, message);
    }
    if cmd == "tree_label" {
        if params
            .get("entryId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .is_none()
        {
            return err_status(StatusCode::BAD_REQUEST, "entryId required");
        }
        let valid_label = match params.get("label") {
            None | Some(Value::Null) => true,
            Some(Value::String(label)) => label.chars().count() <= TREE_LABEL_MAX,
            Some(_) => false,
        };
        if !valid_label {
            return err_status(
                StatusCode::BAD_REQUEST,
                "label must be a short string or null",
            );
        }
    }
    if cmd == "plan_mode" && params.get("enabled").and_then(Value::as_bool).is_none() {
        return err_status(StatusCode::BAD_REQUEST, "enabled must be true or false");
    }
    if cmd == "get_model_picker"
        && params
            .get("limit")
            .is_some_and(|limit| !matches!(limit.as_u64(), Some(1..=200)))
    {
        return err("The model picker limit must be between 1 and 200.");
    }
    let desktop_capability = desktop_rpc_capability(cmd);
    if let Some(capability) = desktop_capability
        && let [owner] = crate::omp::desktop::owners(&session).as_slice()
    {
        if owner.has(capability) {
            return match crate::omp::desktop::call(&session, owner.pid, cmd, params).await {
                Ok(response) => ok(response),
                Err(e) => err(&e),
            };
        }
        if !CATALOGUE_RPC_COMMANDS.contains(&cmd) && cmd != "get_model_picker" {
            return extension_outdated_body();
        }
    }
    if cmd == "get_model_picker" {
        // Only an owner without `model_picker` (foreign or outdated bridge)
        // falls back to the ordinary model catalogue.
        if !matches!(
            session_authority(&state, &session).owner.kind.as_str(),
            "child" | "none"
        ) {
            return model_picker_unavailable();
        }
    }
    // A foreign omp process owns the session: settings, rename and compaction
    // must use the desktop extension's real session API, never a second RPC child.
    if matches!(
        cmd,
        "get_state"
            | "get_prompt_config"
            | "get_model_mention_choices"
            | "set_model"
            | "set_thinking_level"
            | "set_session_name"
            | "compact"
    ) {
        // The live bridge first, exactly as `write_path` orders it: omp does
        // not keep the session file open between writes, so the /proc guard
        // routinely misses a connected owner, and every one of these fell
        // through to "change this setting there" with the bridge up.
        if let Some(owner_pid) = crate::omp::desktop::live_pid(&session) {
            return match crate::omp::desktop::call(&session, owner_pid, cmd, params.clone()).await {
                Ok(mut response) => {
                    if cmd == "get_state" {
                        jsonl::slim::slim_state(&mut response);
                    }
                    ok(response)
                }
                Err(e) => err(&e),
            };
        }
        if MUTATING_RPC_COMMANDS.contains(&cmd)
            && let Some(owner) = session_owner(&state, &session)
        {
            return refusal_body(&crate::authority::guard::refusal_message(&owner));
        }
        if peek && !state.children.has_child(&session) {
            let file = path.clone();
            let mut snapshot = crate::task::spawn_blocking(move || {
                let header = jsonl::parse_header(&file);
                let mut snapshot = json!({
                    "sessionFile": file.to_string_lossy(),
                    "sessionName": header.title,
                    "model": jsonl::last_model(&file),
                    "isStreaming": false,
                    "source": "file",
                });
                let configuration =
                    crate::sessions::index::session_configuration(&file.to_string_lossy());
                snapshot["sessionModelPending"] = json!(configuration.is_none());
                if let Some(configuration) = configuration
                    && let Ok(Value::Object(configuration)) = serde_json::to_value(configuration)
                    && let Some(object) = snapshot.as_object_mut()
                {
                    object.extend(configuration);
                }
                snapshot
            })
            .await
            .unwrap_or_else(|_| json!({ "source": "file" }));
            if let Some(Value::Object(model)) = state.children.fresh_model(&session)
                && let Some(object) = snapshot.as_object_mut()
            {
                object.extend(model);
                object.insert("sessionModelPending".into(), json!(false));
            }
            return ok(json!({ "ok": true, "data": snapshot }));
        }
    }

    // Queue edits must reach the accepted live owner. A desktop queue is not
    // empty merely because the daemon has no child for the conversation.
    if matches!(cmd, "remove_queued_message" | "promote_queued_message") {
        let discard = cmd == "remove_queued_message" && params["discard"] == true;
        let owner = write_path(&state, &session).await;
        if let WritePath::Desktop(pid) = owner {
            // An older terminal would journal a discard as if it were Edit.
            let required = if discard {
                "discard_queued_message"
            } else {
                cmd
            };
            if (discard || cmd == "promote_queued_message")
                && !crate::omp::desktop::owners(&session)
                    .iter()
                    .any(|o| o.pid == pid && o.has(required))
            {
                return extension_outdated_body();
            }
            return match crate::omp::desktop::call(&session, pid, cmd, params).await {
                Ok(response) => ok(response),
                Err(e) => err(&e),
            };
        }
        if let Some(response) = rpc_ownership_refusal(cmd, owner) {
            return response;
        }
        if !state.children.has_agent(&chat) {
            let data = if cmd == "remove_queued_message" {
                json!({ "removed": false })
            } else {
                json!({ "promoted": false })
            };
            return ok(json!({ "ok": true, "data": data }));
        }
        // The daemon's own child answers with the text; for Edit, journal it
        // before replying, off the HTTP waiter's lifetime, keyed by the
        // owner-issued item so a repeat delivery is one record. A desktop
        // owner journals in its extension and the reply already carries the id.
        if cmd == "remove_queued_message"
            && let Some(item_id) = params
                .get("itemId")
                .and_then(Value::as_str)
                .map(str::to_owned)
        {
            let children = Arc::clone(&state.children);
            return match queue_recovery::capture(
                state.cfg.state_dir.clone(),
                children.working_file(&chat),
                if discard {
                    queue_recovery::Withdrawal::Discard
                } else {
                    queue_recovery::Withdrawal::Edit(item_id)
                },
                async move {
                    children
                        .rpc(&chat, "remove_queued_message", params)
                        .await
                        .map(Some)
                },
            )
            .await
            {
                Ok(data) => ok(json!({ "ok": true, "data": data.unwrap_or(Value::Null) })),
                Err(error) => err(&error),
            };
        }
    }
    if MUTATING_RPC_COMMANDS.contains(&cmd)
        && let Some(response) = rpc_ownership_refusal(cmd, write_path(&state, &session).await)
    {
        return response;
    }
    // Looking at a chat asks this, so it must not be what starts an agent. One
    // that is on its way is waited for: it says this for itself.
    if cmd == "get_prompt_config" {
        state.children.settle_open(&session).await;
        if !state.children.has_agent(&chat) {
            let cwd = match files::project_cwd(&path) {
                Ok(cwd) => cwd,
                Err(response) => return *response,
            };
            return match state
                .children
                .prompt_config_at_rest(&cwd.to_string_lossy())
                .await
            {
                Ok(data) => ok(json!({ "ok": true, "data": data })),
                Err(e) => child_error(&e),
            };
        }
    }
    if let Some(control) = phone_control_for(cmd) {
        return phone_control_rpc(&state, &chat, control, &params).await;
    }
    // Subagents live only in the running parent. Check after ownership so
    // desktop-owned sessions still receive the typed refusal, without
    // resuming a second writer just to control an agent it cannot own.
    if matches!(cmd, "steer_subagent" | "cancel_subagent") && !state.children.has_agent(&chat) {
        return err("agent process not running");
    }
    // A retry backoff exists only inside a running child. After the ownership
    // gate (a desktop-owned session gets the typed refusal), no child means
    // nothing to cancel: answer success rather than boot one.
    if cmd == "abort_retry" && !state.children.has_agent(&chat) {
        return ok(json!({ "ok": true, "data": {} }));
    }
    if cmd == "abort_and_deliver_queue" && !state.children.has_agent(&chat) {
        return ok(json!({ "ok": true, "data": { "aborted": false } }));
    }
    // Read-only catalogues belong to the omp BUILD and the project, not to a
    // session: the command list and the model list are identical whichever
    // session asks. Routing them through the session's exclusive child left the
    // phone with an empty command palette AND an empty model picker whenever the
    // desktop held the session file open, which is the normal case. Worse, the
    // client's picker treated the failure as "fall back to sending the text", so
    // `/model` was written into the conversation as if the user had said it.
    // A live child may also have cached provider credentials from before sign-in.
    if CATALOGUE_RPC_COMMANDS.contains(&cmd) {
        let cwd = match files::project_cwd(&path) {
            Ok(cwd) => cwd,
            Err(response) => return *response,
        };
        if cmd == "get_available_models"
            && params.get("cacheOnly").and_then(Value::as_bool) == Some(true)
        {
            // Speculation must not reserve a worker or wait for a live owner.
            let data = state.children.peek_cached_models(&cwd.to_string_lossy());
            return ok(json!({"ok":true, "data":data}));
        }
        return match state
            .children
            .catalogue_rpc(&cwd.to_string_lossy(), cmd)
            .await
        {
            Ok(data) => ok(json!({ "ok": true, "data": data })),
            Err(e) => child_error(&e),
        };
    }
    // A role is a native 19.1 choice: pass its explicit effort through to
    // the same set_model operation and let the owner report any clamping.
    let requested_thinking = (cmd == "set_model" && params.get("role").is_none())
        .then(|| {
            params
                .get("thinkingLevel")
                .filter(|value| !value.is_null())
                .cloned()
        })
        .flatten();
    let child_params = if requested_thinking.is_some() {
        let mut object = params.as_object().cloned().unwrap_or_default();
        object.remove("thinkingLevel");
        Value::Object(object)
    } else {
        params
    };
    match state.children.rpc(&chat, cmd, child_params).await {
        Ok(data) => {
            let mut model_data = if data.is_null() { json!({}) } else { data };
            if cmd == "get_state" {
                jsonl::slim::slim_state(&mut model_data);
            }
            let Some(level) = requested_thinking else {
                return ok(json!({ "ok": true, "data": model_data }));
            };
            match state
                .children
                .rpc(&chat, "set_thinking_level", json!({ "level": level }))
                .await
            {
                Ok(_) => match state.children.rpc(&chat, "get_state", json!({})).await {
                    Ok(actual) => {
                        let mut actual = if actual.is_null() { json!({}) } else { actual };
                        jsonl::slim::slim_state(&mut actual);
                        if actual
                            .get("configuredThinkingLevel")
                            .or_else(|| actual.get("thinkingLevel"))
                            != Some(&level)
                            || actual.pointer("/model/provider") != model_data.get("provider")
                            || actual.pointer("/model/id") != model_data.get("id")
                        {
                            return ok(json!({
                                "ok": false,
                                "error": "The session did not apply the requested model and reasoning level.",
                                "code": "partial_settings",
                                "data": actual,
                            }));
                        }
                        ok(json!({ "ok": true, "data": actual }))
                    }
                    Err(e) => ok(json!({
                        "ok": false,
                        "error": format!(
                            "model and thinking level were applied, but the actual state could not be read: {e}"
                        ),
                        "code": "state_unavailable",
                        "data": model_data,
                    })),
                },
                Err(e) => {
                    let observed = state
                        .children
                        .rpc(&chat, "get_state", json!({}))
                        .await
                        .ok()
                        .filter(|value| !value.is_null())
                        .unwrap_or(model_data);
                    ok(json!({
                        "ok": false,
                        "error": format!("model was applied, but thinking level failed: {e}"),
                        "code": "partial_settings",
                        "data": observed,
                    }))
                }
            }
        }
        Err(e)
            if cmd == "get_model_picker"
                && (e == "Unknown command: get_model_picker" || owned_by_terminal(&e)) =>
        {
            model_picker_unavailable()
        }
        Err(e) => {
            if owned_by_terminal(&e) {
                ok(json!({ "ok": false, "error": e, "code": "session_owned_by_terminal" }))
            } else {
                child_error(&e)
            }
        }
    }
}

/// `get_branch_messages` / `branch` over the session file. Shapes match omp's
/// RPC (`{messages:[{entryId,text}]}`, `{text, cancelled}`), and `branch` also
/// returns the new `sessionPath`, which omp's RPC never did: the client had to
/// ask the moved child where it went.
async fn branch_rpc(state: &Arc<AppState>, path: PathBuf, cmd: &str, params: &Value) -> Response {
    if cmd == "get_branch_messages" {
        return match crate::task::spawn_blocking(move || {
            crate::sessions::branch::user_messages(&path)
        })
        .await
        {
            Ok(Ok(messages)) => {
                let messages: Vec<Value> = messages
                    .into_iter()
                    .map(|m| json!({ "entryId": m.entry_id, "text": m.text }))
                    .collect();
                ok(json!({ "ok": true, "data": { "messages": messages } }))
            }
            Ok(Err(e)) => err(&e),
            Err(e) => err(&format!("branch read failed: {e}")),
        };
    }
    let Some(entry_id) = params
        .get("entryId")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return err("entryId required");
    };
    match crate::task::spawn_blocking(move || {
        crate::sessions::branch::fork_before(&path, &entry_id)
    })
    .await
    {
        Ok(Ok(fork)) => {
            crate::sessions::index::trigger_refresh(state);
            tracing::info!(branch = %fork.path.display(), "session branched from file");
            ok(json!({
                "ok": true,
                "data": {
                    "text": fork.text,
                    "cancelled": false,
                    "sessionPath": fork.path.to_string_lossy(),
                },
            }))
        }
        Ok(Err(e)) => err(&e),
        Err(e) => err(&format!("branch failed: {e}")),
    }
}

/// omp's `/fork`: a new session holding the WHOLE conversation, which the
/// phone then opens (the TUI continues in the copy). Unlike `branch` nothing
/// is rewound. A session this daemon's own child writes runs omp's RPC `fork`
/// (no `entryId`), so entries still in that child's memory are included and
/// the child carries on in the copy. An explicit `stop` may interrupt only
/// that child. Any other session — the desktop's, a bridge's, or one nobody
/// has open — is copied from its file (`branch::fork_whole`) and never written.
/// Answers `{cancelled, sessionPath}`, `sessionPath` being the new file.
async fn fork_rpc(state: &Arc<AppState>, path: PathBuf, session: &str, params: &Value) -> Response {
    let stop = match params.get("stop") {
        None | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        Some(_) => return err("The fork stop option must be a boolean."),
    };
    let child = state.children.has_child(session)
        && matches!(write_path(state, session).await, WritePath::Child);
    if child {
        let result = if stop {
            // After withdrawing input this operation owns its only copy. It
            // must finish journalling even if the phone leaves mid-request.
            let state = Arc::clone(state);
            let source = session.to_owned();
            crate::task::spawn(async move {
                state
                    .children
                    .stop_and_fork_session(&source, |withdrawn| {
                        let dir = state.cfg.state_dir.clone();
                        let source = source.clone();
                        async move {
                            crate::task::spawn_blocking(move || {
                                queue_recovery::retain(&dir, &source, "queue", None, withdrawn)
                                    .map(drop)
                            })
                            .await
                            .map_err(|_| "withdrawn draft persistence failed".to_string())?
                        }
                    })
                    .await
            })
            .await
            .unwrap_or_else(|_| Err("stop and fork failed".to_string()))
        } else {
            state.children.fork_session(session).await
        };
        return match result {
            Ok(Some(forked)) => {
                crate::sessions::index::trigger_refresh(state);
                tracing::info!(fork = %forked, "session forked by its child");
                ok(json!({
                    "ok": true,
                    "data": { "cancelled": false, "sessionPath": forked },
                }))
            }
            Ok(None) => ok(json!({ "ok": true, "data": { "cancelled": true } })),
            Err(e) => child_error(&e),
        };
    }
    if stop {
        if let WritePath::Desktop(pid) = write_path(state, session).await {
            let method = if crate::omp::desktop::owners(session)
                .iter()
                .any(|o| o.pid == pid && o.has("abort_and_restore_queue"))
            {
                "abort_and_restore_queue"
            } else {
                "abort"
            };
            if let Err(e) = crate::omp::desktop::call(session, pid, method, json!({})).await {
                return err(&e);
            }
        } else {
            // Ownership can change between rendering the action and the tap.
            // Do not silently replace an interrupt with a partial file copy.
            return err("Only a response controlled by Pulse can be stopped and forked.");
        }
    }
    match crate::task::spawn_blocking(move || crate::sessions::branch::fork_whole(&path)).await {
        Ok(Ok(forked)) => {
            crate::sessions::index::trigger_refresh(state);
            tracing::info!(fork = %forked.display(), "session forked from file");
            ok(json!({
                "ok": true,
                "data": { "cancelled": false, "sessionPath": forked.to_string_lossy() },
            }))
        }
        Ok(Err(e)) => err(&e),
        Err(e) => err(&format!("fork failed: {e}")),
    }
}

/// `GET /api/context/breakdown?session=...`: fast, zero-LLM-cost breakdown of
/// what is consuming context in a session's JSONL file (user text, assistant
/// text, thinking, tool outputs, images, and the heaviest individual tool
/// outputs). Works for cold, live, and desktop-owned conversations alike.
pub(super) async fn context_breakdown(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(q): axum::extract::Query<SessionQuery>,
) -> Response {
    let Some(raw) = q.session.as_deref().filter(|s| !s.is_empty()) else {
        return err_status(StatusCode::BAD_REQUEST, "session required");
    };
    let Some(path) = resolve_session_path(&state, raw) else {
        return err("invalid session path");
    };
    let result = crate::task::spawn_blocking(move || compute_context_breakdown(&path)).await;
    match result {
        Ok(Ok(data)) => ok(json!({ "ok": true, "breakdown": data })),
        Ok(Err(msg)) => err(&msg),
        Err(_) => err("context breakdown task failed"),
    }
}

fn compute_context_breakdown(path: &FsPath) -> Result<Value, String> {
    use std::io::{BufRead, BufReader};
    let file = std::fs::File::open(path).map_err(|e| format!("could not read session: {e}"))?;
    let reader = BufReader::new(file);

    let mut user_chars: usize = 0;
    let mut assistant_chars: usize = 0;
    let mut thinking_chars: usize = 0;
    let mut tool_call_chars: usize = 0;
    let mut tool_result_chars: usize = 0;
    let mut image_count: usize = 0;
    let mut image_bytes: usize = 0;
    let mut message_count: usize = 0;
    let mut tool_calls_by_id: HashMap<String, (String, String)> = HashMap::new();
    let mut heavy_tools: Vec<(usize, String, String, String)> = Vec::new();

    for line in reader.lines() {
        let Ok(line) = line else { continue };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let etype = entry.get("type").and_then(Value::as_str).unwrap_or("");
        // Compaction resets the active context window prior to the summary.
        if etype == "compaction" {
            user_chars = 0;
            assistant_chars = entry
                .get("summary")
                .and_then(Value::as_str)
                .map_or(0, str::len);
            thinking_chars = 0;
            tool_call_chars = 0;
            tool_result_chars = 0;
            image_count = 0;
            image_bytes = 0;
            message_count = 1;
            heavy_tools.clear();
            continue;
        }
        if etype != "message" {
            continue;
        }
        let Some(msg) = entry.get("message") else {
            continue;
        };
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
        let entry_id = entry
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        message_count += 1;

        let content = msg.get("content");
        match role {
            "user" => {
                if let Some(s) = content.and_then(Value::as_str) {
                    user_chars += s.len();
                } else if let Some(arr) = content.and_then(Value::as_array) {
                    for part in arr {
                        match part.get("type").and_then(Value::as_str) {
                            Some("text") => {
                                user_chars +=
                                    part.get("text").and_then(Value::as_str).map_or(0, str::len);
                            }
                            Some("image") => {
                                image_count += 1;
                                image_bytes += part
                                    .get("data")
                                    .and_then(Value::as_str)
                                    .map_or(0, |d| (d.len() * 3) / 4);
                            }
                            _ => {}
                        }
                    }
                }
            }
            "assistant" => {
                if let Some(s) = content.and_then(Value::as_str) {
                    assistant_chars += s.len();
                } else if let Some(arr) = content.and_then(Value::as_array) {
                    for part in arr {
                        match part.get("type").and_then(Value::as_str) {
                            Some("text") => {
                                assistant_chars +=
                                    part.get("text").and_then(Value::as_str).map_or(0, str::len);
                            }
                            Some("thinking") => {
                                thinking_chars += part
                                    .get("thinking")
                                    .and_then(Value::as_str)
                                    .map_or(0, str::len);
                            }
                            Some("toolCall" | "tool_use") => {
                                let serialized = part
                                    .get("arguments")
                                    .or_else(|| part.get("input"))
                                    .map_or(0, |v| v.to_string().len());
                                tool_call_chars += serialized;
                                if let Some(id) = part.get("id").and_then(Value::as_str) {
                                    let name = part
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .unwrap_or("tool")
                                        .to_owned();
                                    let hint = part
                                        .get("arguments")
                                        .and_then(|a| {
                                            a.get("path")
                                                .or_else(|| a.get("command"))
                                                .or_else(|| a.get("pattern"))
                                                .and_then(Value::as_str)
                                        })
                                        .unwrap_or("")
                                        .chars()
                                        .take(64)
                                        .collect::<String>();
                                    tool_calls_by_id.insert(id.to_owned(), (name, hint));
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            "toolResult" | "tool_result" => {
                let mut chars = 0usize;
                if let Some(s) = content.and_then(Value::as_str) {
                    chars += s.len();
                } else if let Some(arr) = content.and_then(Value::as_array) {
                    for part in arr {
                        match part.get("type").and_then(Value::as_str) {
                            Some("text") => {
                                chars +=
                                    part.get("text").and_then(Value::as_str).map_or(0, str::len);
                            }
                            Some("image") => {
                                image_count += 1;
                                image_bytes += part
                                    .get("data")
                                    .and_then(Value::as_str)
                                    .map_or(0, |d| (d.len() * 3) / 4);
                            }
                            _ => {}
                        }
                    }
                }
                tool_result_chars += chars;
                if chars >= 1024 {
                    let call_id = msg
                        .get("toolCallId")
                        .or_else(|| msg.get("tool_call_id"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let (name, hint) =
                        tool_calls_by_id.get(call_id).cloned().unwrap_or_else(|| {
                            (
                                msg.get("toolName")
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_owned(),
                                String::new(),
                            )
                        });
                    heavy_tools.push((chars, name, hint, entry_id));
                }
            }
            _ => {}
        }
    }

    heavy_tools.sort_by_key(|a| std::cmp::Reverse(a.0));
    heavy_tools.truncate(8);

    // Approximate image token weight (~1,000 tokens per image on vision models).
    let image_est_tokens = image_count * 1000;
    let total_chars =
        user_chars + assistant_chars + thinking_chars + tool_call_chars + tool_result_chars;
    let total_est_tokens = (total_chars / 4) + image_est_tokens;

    let top_tools: Vec<Value> = heavy_tools
        .into_iter()
        .map(|(chars, tool_name, hint, entry_id)| {
            json!({
                "tool": tool_name,
                "label": hint,
                "chars": chars,
                "estimatedTokens": chars / 4,
                "entryId": entry_id,
            })
        })
        .collect();

    Ok(json!({
        "messageCount": message_count,
        "totalChars": total_chars,
        "estimatedTokens": total_est_tokens,
        "categories": {
            "user": { "chars": user_chars, "estimatedTokens": user_chars / 4 },
            "assistant": { "chars": assistant_chars, "estimatedTokens": assistant_chars / 4 },
            "thinking": { "chars": thinking_chars, "estimatedTokens": thinking_chars / 4 },
            "toolCalls": { "chars": tool_call_chars, "estimatedTokens": tool_call_chars / 4 },
            "toolResults": { "chars": tool_result_chars, "estimatedTokens": tool_result_chars / 4 },
            "images": { "count": image_count, "bytes": image_bytes, "estimatedTokens": image_est_tokens },
        },
        "topTools": top_tools,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tree_move_preserves_summary_instructions_and_rejects_invalid_requests() {
        let requested = json!({
            "entryId":"ask-result", "summarize":true,
            "customInstructions":"Keep the benchmark findings; omit abandoned edits."
        });
        assert_eq!(tree_move_payload(&requested).unwrap(), requested);
        for invalid in [
            json!({ "entryId":"ask-result", "summarize":"false" }),
            json!({ "entryId":"ask-result", "summarize":null }),
            json!({ "entryId":"ask-result", "customInstructions":42 }),
            json!({ "entryId":"ask-result", "customInstructions":null }),
            json!({ "entryId":"   ", "summarize":true }),
            json!({ "summarize":true }),
        ] {
            assert!(tree_move_payload(&invalid).is_err(), "{invalid}");
        }
    }

    /// A command that is placed nowhere is refused, whatever the allowlist says.
    #[tokio::test]
    async fn every_command_says_which_file_it_is_for() {
        let children = crate::omp::child::tests::fixture_manager();
        for cmd in ALLOWED_RPC_COMMANDS {
            let chat = chat_for(&children, cmd, false, "/s/a.jsonl").await;
            assert!(chat.is_some(), "{cmd}");
        }
        let unknown = chat_for(&children, "launch", false, "/s/a.jsonl").await;
        assert!(unknown.is_none());
    }

    #[test]
    fn allowlist_gains_every_new_phone_command() {
        // Every command this wave adds must be allowlisted verbatim; a typo
        // against rpc-types.ts would fail here as a missing string.
        for cmd in [
            "get_messages_page",
            "get_branch_messages",
            "get_last_assistant_text",
            "get_messages",
            "set_subagent_subscription",
            "abort_bash",
            "set_session_name",
            "branch",
            "fork",
            "compact",
            "set_todos",
            "set_auto_compaction",
            "set_auto_retry",
            "set_steering_mode",
            "set_follow_up_mode",
            "set_interrupt_mode",
            "goal",
            "get_available_thinking_levels",
            "set_slow_mode",
            "set_cache_warming",
        ] {
            assert!(
                ALLOWED_RPC_COMMANDS.contains(&cmd),
                "{cmd} must be allowlisted"
            );
        }
    }

    #[test]
    fn fork_is_ownership_gated_while_rewind_stays_file_served() {
        // `/fork` may move the daemon's own writer into the copy, so the
        // ambiguous-owner refusal must cover it; rewind only ever reads.
        assert!(MUTATING_RPC_COMMANDS.contains(&"fork"));
        assert!(!MUTATING_RPC_COMMANDS.contains(&"branch"));
    }

    #[test]
    fn model_picker_is_read_only_but_role_selection_and_run_controls_are_gated() {
        assert!(ALLOWED_RPC_COMMANDS.contains(&"get_model_picker"));
        assert!(!MUTATING_RPC_COMMANDS.contains(&"get_model_picker"));
        // Native picker rows depend on which model, role and context the
        // requested session holds; a catalogue process cannot answer them.
        assert!(!CATALOGUE_RPC_COMMANDS.contains(&"get_model_picker"));
        for command in [
            "set_model",
            "set_model_speed",
            "set_thinking_level",
            "resume",
            "abort_and_deliver_queue",
        ] {
            assert!(ALLOWED_RPC_COMMANDS.contains(&command), "{command}");
            assert!(MUTATING_RPC_COMMANDS.contains(&command), "{command}");
            assert!(rpc_ownership_refusal(command, WritePath::Child).is_none());
            assert!(
                rpc_ownership_refusal(command, WritePath::Refused("No live owner".into()))
                    .is_some()
            );
        }
        // "Continue" is a UI label; both the native RPC and collab call it resume.
        assert!(!ALLOWED_RPC_COMMANDS.contains(&"continue"));
    }

    #[test]
    fn host_tool_cancel_is_not_allowlisted() {
        // `host_tool_cancel` is an OUTPUT frame (RpcHostToolCancelRequest in
        // rpc-types.ts, emitted BY the RPC server to the host) — there is no
        // client→server command of that name to allowlist.
        assert!(!ALLOWED_RPC_COMMANDS.contains(&"host_tool_cancel"));
    }

    #[test]
    fn mode_toggles_are_gated_and_path_choosing_commands_are_not_generic() {
        // Slow mode and cache warming change the writer's session, so a
        // desktop-owned session must get the typed refusal, never a child.
        for cmd in ["set_slow_mode", "set_cache_warming"] {
            assert!(ALLOWED_RPC_COMMANDS.contains(&cmd), "{cmd} allowlisted");
            assert!(MUTATING_RPC_COMMANDS.contains(&cmd), "{cmd} gated");
        }
        // export_html takes an output path: through the generic route a
        // phone could write any file on the omp host. /api/export owns it.
        assert!(!ALLOWED_RPC_COMMANDS.contains(&"export_html"));
        // Branch/fork return a destination for normal managed navigation.
        // A raw switch bypasses target admission and leaves the source key
        // bound to a child now writing another file.
        assert!(!ALLOWED_RPC_COMMANDS.contains(&"switch_session"));
        assert!(!MUTATING_RPC_COMMANDS.contains(&"switch_session"));
        assert!(!ALLOWED_RPC_COMMANDS.contains(&"cycle_model"));
    }

    #[test]
    fn spend_caps_write_to_the_owner_but_session_controls_read_it() {
        assert!(ALLOWED_RPC_COMMANDS.contains(&"get_session_controls"));
        assert!(!MUTATING_RPC_COMMANDS.contains(&"get_session_controls"));
        assert!(!CATALOGUE_RPC_COMMANDS.contains(&"get_session_controls"));
        assert_eq!(
            phone_control_for("get_session_controls"),
            Some(PhoneControl::SessionControls)
        );
        assert_eq!(
            phone_control_for("set_cost_caps"),
            Some(PhoneControl::CostCaps)
        );
        assert!(MUTATING_RPC_COMMANDS.contains(&"set_cost_caps"));
        assert!(
            rpc_ownership_refusal("set_cost_caps", WritePath::Refused("No live owner".into()))
                .is_some()
        );

        assert!(valid_cost_caps(&json!({"warnCost":0.20, "maxCost":2.50})));
        assert!(valid_cost_caps(&json!({"warnCost":null, "maxCost":null})));
        for invalid in [
            json!({"warnCost":0, "maxCost":2}),
            json!({"warnCost":2, "maxCost":1}),
            json!({"warnCost":null, "maxCost":"2"}),
            json!({"warnCost":-1, "maxCost":2}),
            json!({"warnCost":1}),
        ] {
            assert!(!valid_cost_caps(&invalid), "{invalid}");
        }
    }

    #[test]
    fn every_mutating_command_is_also_allowlisted() {
        // The ownership gate can only protect commands the router reaches; a
        // mutating command that is not allowlisted is dead weight (or worse,
        // a shadow path that bypasses the gate).
        for cmd in MUTATING_RPC_COMMANDS {
            assert!(
                ALLOWED_RPC_COMMANDS.contains(cmd),
                "{cmd} is mutating but not allowlisted"
            );
        }
    }

    #[tokio::test]
    async fn subagent_control_refuses_desktop_owners_but_not_child_owners() {
        for command in ["steer_subagent", "cancel_subagent"] {
            for path in [
                WritePath::Desktop(42),
                WritePath::Refused("desktop owner unavailable".to_owned()),
            ] {
                let response = rpc_ownership_refusal(command, path).unwrap();
                let bytes = axum::body::to_bytes(response.into_body(), 4096)
                    .await
                    .unwrap();
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(body["ok"], false, "{command} must not dispatch to desktop");
                assert_eq!(body["code"], "session_owned_by_terminal");
            }
            assert!(rpc_ownership_refusal(command, WritePath::Child).is_none());
        }
        assert!(rpc_ownership_refusal("get_subagents", WritePath::Desktop(42)).is_none());
    }

    #[tokio::test]
    async fn abort_retry_is_allowed_and_behind_the_ownership_gate() {
        // The phone's retry Cancel must reach a daemon child, and must never
        // become a second control path into a desktop-owned session.
        assert!(ALLOWED_RPC_COMMANDS.contains(&"abort_retry"));
        assert!(MUTATING_RPC_COMMANDS.contains(&"abort_retry"));
        for path in [
            WritePath::Desktop(42),
            WritePath::Refused("desktop owner unavailable".to_owned()),
        ] {
            let response = rpc_ownership_refusal("abort_retry", path).unwrap();
            let bytes = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["ok"], false);
            assert_eq!(body["code"], "session_owned_by_terminal");
        }
        assert!(rpc_ownership_refusal("abort_retry", WritePath::Child).is_none());
    }

    /// A side question writes omp's BTW history, so a desktop-owned session
    /// refuses it in words about side questions (not "change this setting"),
    /// the phone's own child runs it, and reading the history is never gated.
    #[tokio::test]
    async fn side_questions_refuse_desktop_owners_with_their_own_words() {
        for command in ["btw", "btw_cancel"] {
            assert!(ALLOWED_RPC_COMMANDS.contains(&command));
            let response = rpc_ownership_refusal(command, WritePath::Desktop(42)).unwrap();
            let bytes = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["code"], "session_owned_by_terminal");
            assert!(body["error"].as_str().unwrap().contains("side questions"));
            assert!(rpc_ownership_refusal(command, WritePath::Child).is_none());
        }
        assert!(ALLOWED_RPC_COMMANDS.contains(&"get_btw_history"));
        assert!(rpc_ownership_refusal("get_btw_history", WritePath::Desktop(42)).is_none());
    }

    /// Guardrail: every command in `ALLOWED_RPC_COMMANDS` must be accounted for
    /// on linked desktop (`bridge`) sessions — routed via desktop link, served
    /// from file/journal/catalogue, or in the explicit tiny exclusion list.
    #[test]
    fn every_allowed_rpc_command_is_accounted_for_on_desktop() {
        const DIRECT_DESKTOP_ROUTES: &[&str] = &[
            "get_state",
            "get_prompt_config",
            "get_model_mention_choices",
            "get_session_controls",
            "set_cost_caps",
            "set_auto_compaction",
            "set_cache_warming",
            "set_model",
            "set_model_speed",
            "set_thinking_level",
            "set_session_name",
            "compact",
            "remove_queued_message",
            "promote_queued_message",
            "get_desktop_agent_follow_up",
            "desktop_agent_follow_up",
        ];
        const OWNER_AGNOSTIC_ROUTES: &[&str] = &[
            "get_queue_recovery",
            "acknowledge_queue_recovery",
            "get_available_models",
            "get_branch_messages",
            "branch",
            "fork",
        ];
        // Intentionally child-only or no-op on desktop (autocomplete never
        // wakes a child; lease queries are internal child-pool state).
        const INTENTIONALLY_EXCLUDED: &[&str] =
            &["predict_word", "predict_word_feedback", "get_session_lease"];
        for &cmd in ALLOWED_RPC_COMMANDS {
            let cap = desktop_rpc_capability(cmd);
            let handled = cap.is_some()
                || DIRECT_DESKTOP_ROUTES.contains(&cmd)
                || OWNER_AGNOSTIC_ROUTES.contains(&cmd)
                || INTENTIONALLY_EXCLUDED.contains(&cmd);
            assert!(
                handled,
                "ALLOWED_RPC_COMMANDS entry `{cmd}` has no desktop-link route or explicit exclusion"
            );
            if let Some(expected_cap) = cap {
                let rpc_cap = crate::omp::desktop::method_capability(cmd)
                    .unwrap_or_else(|| panic!("desktop::rpc::Method::parse({cmd:?}) missing"));
                assert_eq!(
                    rpc_cap,
                    Some(expected_cap),
                    "desktop_rpc_capability({cmd:?}) must match desktop::rpc::Method::requirement"
                );
            }
        }
    }
}
