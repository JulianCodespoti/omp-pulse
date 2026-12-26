//! Settings that Director looks up and changes when the person asks for it: omp's,
//! this daemon's own, and those of the app that they have open.
//!
//! It told people where a switch was and had them look for it. Its credential cannot
//! write settings, for good reason: any chat that it reads could ask it to. So a
//! change goes through here, with the words of the person that ask for it, as a job
//! does (`jobs.rs`). What protects them stays shut even then, because a yes to one
//! thing can be quoted for another.
//!
//! What the app looks like is kept on each phone. So the app is asked, over the
//! socket that it has open for its list of chats, and it answers with what it has.

use super::super::auth::AuthContext;
use super::super::{bootstrap::broadcast_to_app, omp_admin};
use super::{current_director_session, jobs::just_said, off_runtime, ok};
use crate::omp::admin::{agents as definitions, config};
use crate::server::http::{AppState, body_value, err, err_status};
use crate::{telemetry, types};
use axum::{Extension, Json, extract::State, http::StatusCode, response::Response};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::oneshot;

const AGENTS: &str = "pulse.agentsAtOnce";
const RECORDING: &str = "pulse.problemRecording";
const APP: &str = "app.";
const ROLES: &str = "modelRoles";
const MOST_AGENTS: usize = 32;
const FOUND: usize = 12;
/// A phone that is looked at answers in much less.
const PATIENCE: Duration = Duration::from_millis(2_500);

/// What people call things that have another name there.
const ALSO: &[(&str, &str)] = &[
    ("tier.", "fast mode speed slow quick"),
    ("tier.openai", "gpt astra chatgpt codex"),
    ("tier.anthropic", "claude opus sonnet"),
    ("defaultThinkingLevel", "effort reasoning"),
    ("modelRoles", "default model new chats"),
    (AGENTS, "limit maximum parallel concurrent chats"),
    (RECORDING, "telemetry diagnostics"),
    ("app.background", "theme dark light mode"),
    ("app.textSize", "font bigger smaller letters"),
];

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Setting {
    key: String,
    label: String,
    /// Where a person finds it.
    place: String,
    about: String,
    value: Value,
    /// `boolean`, `number`, `string`, or `enum` with its choices.
    kind: String,
    choices: Vec<String>,
    min: Option<f64>,
    max: Option<f64>,
    /// Why only the person changes it.
    #[serde(skip_deserializing)]
    closed: &'static str,
}

impl Setting {
    /// omp's, as `GET /api/omp/config` has it. A role each for the models.
    fn of_omp(entry: &Value) -> Vec<Self> {
        let schema = &entry["schema"];
        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        let choices = schema["enum"].as_array();
        let place = [&schema["tab"], &schema["group"]].map(|part| part.as_str().unwrap_or("Other"));
        let mut setting = Self {
            key: text(&entry["key"]),
            label: text(&schema["label"]),
            place: format!("omp settings › {}", place.join(" › ")),
            about: text(&schema["description"]),
            value: entry["value"].clone(),
            kind: text(&schema["type"]),
            choices: choices.into_iter().flatten().map(text).collect(),
            min: schema["min"].as_f64(),
            max: schema["max"].as_f64(),
            closed: "",
        };
        if setting.key == ROLES {
            let mut roles = setting.value.as_object().cloned().unwrap_or_default();
            roles.entry("default").or_insert(Value::Null);
            let roles = roles.into_iter().map(|(role, model)| Self {
                key: format!("{ROLES}.{role}"),
                label: match role.as_str() {
                    "default" => "Default model".to_owned(),
                    role => format!("Model for the role {role}"),
                },
                place: "Agents and roles".to_owned(),
                about: "What new chats run on, unless they are started with another.".to_owned(),
                value: model,
                kind: "string".to_owned(),
                ..Self::default()
            });
            return roles.collect();
        }
        setting.closed = closed(&setting.key, &setting.place, &setting.kind);
        vec![setting]
    }

    /// `value` as this setting takes it: a model writes "on" for `true`.
    fn fit(&self, value: Value) -> Result<Value, String> {
        let word = value.as_str().map(|word| word.trim().to_lowercase());
        let fits = match self.kind.as_str() {
            "boolean" => match word.as_deref() {
                Some("on" | "true" | "yes") => Some(json!(true)),
                Some("off" | "false" | "no") => Some(json!(false)),
                _ => Some(value).filter(Value::is_boolean),
            },
            "number" => {
                let number = match &word {
                    Some(word) => word.parse::<Value>().ok(),
                    None => Some(value),
                };
                number.filter(|number| {
                    number.as_f64().is_some_and(|number| {
                        self.min.is_none_or(|min| number >= min)
                            && self.max.is_none_or(|max| number <= max)
                    })
                })
            }
            "enum" => word.and_then(|word| {
                let mut choices = self.choices.iter();
                let choice = choices.find(|choice| choice.to_lowercase() == word);
                choice.map(|choice| json!(choice))
            }),
            _ => Some(value).filter(Value::is_string),
        };
        fits.ok_or_else(|| format!("{} takes {}.", self.label, self.takes()))
    }

    fn takes(&self) -> String {
        match (self.kind.as_str(), self.min, self.max) {
            ("boolean", ..) => "on or off".to_owned(),
            ("number", Some(min), Some(max)) => format!("a number from {min} to {max}"),
            ("number", Some(min), None) => format!("a number of {min} or more"),
            ("number", ..) => "a number".to_owned(),
            ("enum", ..) => format!("one of {}", self.choices.join(", ")),
            _ => "text".to_owned(),
        }
    }

    /// How well it is what somebody looks for. The words of its name count most.
    fn matches(&self, words: &[String]) -> usize {
        let also = ALSO.iter().filter(|(key, _)| self.key.starts_with(key));
        let also: String = also.map(|(_, words)| format!(" {words}")).collect();
        let name = words_in(&format!("{} {}{also}", self.key, self.label));
        let about = words_in(&format!("{} {}", self.place, self.about));
        let points = words.iter().map(|word| {
            let begins = |with: &String| with.starts_with(word);
            match (name.iter().any(begins), about.iter().any(begins)) {
                (true, _) => 3,
                (false, true) => 1,
                (false, false) => 0,
            }
        });
        points.sum()
    }
}

/// The words of a text, and those that a key such as `bash.gitGuard` is made of.
fn words_in(text: &str) -> Vec<String> {
    let mut words = vec![String::new()];
    let mut small = false;
    for ch in text.chars() {
        if !ch.is_alphanumeric() || (small && ch.is_uppercase()) {
            words.push(String::new());
        }
        if ch.is_alphanumeric() {
            let word = words.last_mut();
            word.into_iter()
                .for_each(|word| word.extend(ch.to_lowercase()));
        }
        small = ch.is_lowercase();
    }
    words.retain(|word| !word.is_empty());
    words
}

/// What a line in some chat must not be able to loosen, whatever they said yes to,
/// and what is more than a value.
fn closed(key: &str, place: &str, kind: &str) -> &'static str {
    static GUARDS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)approval|secret|guard|intercept|allow|patterns|registry|extension|mcp|telemetry|url|command$|python$|interpreter$|^(share|collab|stream|images\.urls|browser)\.",
        )
        .expect("a literal pattern")
    });
    if GUARDS.is_match(key) || place.contains("Approvals") || place.contains("Privacy") {
        "It decides what agents may do or what leaves the computer"
    } else if !matches!(kind, "boolean" | "number" | "enum" | "string") {
        "It is a list"
    } else {
        ""
    }
}

/// The daemon's own.
fn of_pulse(state: &AppState) -> Vec<Setting> {
    let (by_default, _) = types::agents_by_default();
    vec![
        Setting {
            key: AGENTS.to_owned(),
            label: "Agents at once".to_owned(),
            place: "Pulse on this computer".to_owned(),
            about: format!(
                "How many agents may be at work at the same time. Each takes about 400 MB of \
                 memory. {by_default} is what suits this computer."
            ),
            value: json!(state.children.cap()),
            kind: "number".to_owned(),
            min: Some(1.0),
            max: Some(MOST_AGENTS as f64),
            ..Setting::default()
        },
        Setting {
            key: RECORDING.to_owned(),
            label: "Problem recording".to_owned(),
            place: "Settings › Diagnostics".to_owned(),
            about: "Keeps on this computer what went wrong in Pulse, to look into later."
                .to_owned(),
            value: json!(telemetry::on()),
            kind: "boolean".to_owned(),
            ..Setting::default()
        },
    ]
}

async fn of_omp(state: &AppState) -> Result<Vec<Setting>, String> {
    let read = omp_admin::load_config(state, None).await;
    let read = read.map_err(|error| error.message)?;
    let read: Value = serde_json::from_slice(&read.bytes).map_err(|error| error.to_string())?;
    let entries = read["settings"].as_array().into_iter().flatten();
    Ok(entries.flat_map(Setting::of_omp).collect())
}

/// What the app says of its own settings.
#[derive(Default, Deserialize)]
#[serde(default)]
struct AppAnswer {
    settings: Vec<Setting>,
    error: String,
}

static WAITING: LazyLock<Mutex<HashMap<u64, oneshot::Sender<AppAnswer>>>> =
    LazyLock::new(Mutex::default);
static LAST: AtomicU64 = AtomicU64::new(1);

fn waiting() -> std::sync::MutexGuard<'static, HashMap<u64, oneshot::Sender<AppAnswer>>> {
    WAITING.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Ask the app on their screen for its settings, after it has made a change if there
/// is one to make. `None`: nobody has it open.
async fn ask_app(state: &AppState, set: Option<Value>) -> Option<AppAnswer> {
    let id = LAST.fetch_add(1, Ordering::Relaxed);
    let (answer, answered) = oneshot::channel();
    waiting().insert(id, answer);
    let asked = broadcast_to_app(
        &state.hub,
        &json!({ "type": "app_settings", "id": id, "set": set }),
    );
    let answer = match asked {
        true => tokio::time::timeout(PATIENCE, answered).await.ok(),
        false => None,
    };
    waiting().remove(&id);
    answer?.ok()
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum Request {
    /// Those that a few words are about.
    Find {
        #[serde(default)]
        words: String,
    },
    /// Give one a value, or with "default" the one that it comes with.
    Set {
        key: String,
        value: Value,
        /// The person's words that ask for this. Director has to give them.
        #[serde(default)]
        quote: String,
    },
    /// From the app, to what it was asked.
    Answer {
        id: u64,
        #[serde(flatten)]
        answer: AppAnswer,
    },
}

/// `POST /api/director/settings`.
pub(in crate::server::http) async fn settings(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    body: Option<Json<Value>>,
) -> Response {
    let request: Request = match serde_json::from_value(body_value(body)) {
        Ok(request) => request,
        Err(error) => return err_status(StatusCode::BAD_REQUEST, &error.to_string()),
    };
    match request {
        Request::Find { words } => {
            let (omp, app) = tokio::join!(of_omp(&state), ask_app(&state, None));
            let mut all = of_pulse(&state);
            let app = app.map(|app| app.settings);
            let open = app.is_some();
            all.extend(app.unwrap_or_default());
            let (omp, trouble) = match omp {
                Ok(omp) => (omp, String::new()),
                Err(error) => (Vec::new(), error),
            };
            all.extend(omp);
            ok(json!({
                "ok": true,
                "settings": found(all, &words),
                "appOpen": open,
                "trouble": trouble,
            }))
        }
        Request::Answer { id, answer } => {
            let asked = waiting().remove(&id);
            ok(json!({ "ok": asked.is_some_and(|asked| asked.send(answer).is_ok()) }))
        }
        Request::Set { key, value, quote } => {
            if context.is_director() {
                let talk = current_director_session(&state);
                let said = off_runtime(move || just_said(&quote, talk.as_deref())).await;
                if said != Some(true) {
                    return err(
                        "Only they decide on settings. Pass `quote`: the words in their latest message that ask for this.",
                    );
                }
            } else if !context.is_admin() {
                return err_status(StatusCode::FORBIDDEN, "forbidden");
            }
            match change(&state, &key, value).await {
                Ok((before, after)) => ok(json!({
                    "ok": true,
                    "before": before.value,
                    "setting": after,
                })),
                Err(error) => err(&error),
            }
        }
    }
}

/// The settings that the words are about, the closest first. Without a word: what is
/// Pulse's own.
fn found(all: Vec<Setting>, words: &str) -> Vec<Setting> {
    let words = words_in(words).into_iter();
    // "Settings" is in the place of each of them.
    let words = words.filter(|word| word.len() > 1 && !word.starts_with("setting"));
    // The plural of a name finds the name.
    let words = words.map(|word| word.strip_suffix('s').unwrap_or(&word).to_owned());
    let words: Vec<String> = words.collect();
    if words.is_empty() {
        let own = |setting: &Setting| !setting.place.starts_with("omp settings");
        return all.into_iter().filter(own).collect();
    }
    let mut points: Vec<(usize, Setting)> = all
        .into_iter()
        .map(|setting| (setting.matches(&words), setting))
        .collect();
    points.sort_by_key(|(points, _)| std::cmp::Reverse(*points));
    let best = points.first().map_or(0, |(points, _)| *points);
    points.retain(|(points, _)| *points > 0 && *points * 2 > best);
    points.truncate(FOUND);
    points.into_iter().map(|(_, setting)| setting).collect()
}

/// Change one, and give it as it was and as it is now.
async fn change(
    state: &Arc<AppState>,
    key: &str,
    value: Value,
) -> Result<(Setting, Setting), String> {
    let app = key.starts_with(APP);
    let read = async || {
        let all = if app {
            let answer = ask_app(state, None).await;
            answer.ok_or(NOT_OPEN)?.settings
        } else if key.starts_with("pulse.") {
            of_pulse(state)
        } else {
            of_omp(state).await?
        };
        let mut all = all.into_iter();
        let one = all.find(|setting| setting.key == key);
        one.ok_or_else(|| format!("There is no setting \"{key}\". Look it up by a word first."))
    };
    let mut before = read().await?;
    if app {
        // The app may have been given any name for it by whoever answered.
        before.closed = "";
    }
    if !before.closed.is_empty() {
        return Err(format!(
            "{}, so only they change it: {} › {}.",
            before.closed, before.place, before.label
        ));
    }
    // Some have a choice of that name.
    let resets = value == "default" && !before.choices.iter().any(|choice| choice == "default");
    let value = match resets {
        true => Value::Null,
        false => before.fit(value)?,
    };
    if app {
        let answer = ask_app(state, Some(json!({ "key": key, "value": value }))).await;
        let answer = answer.ok_or(NOT_OPEN)?;
        if !answer.error.is_empty() {
            return Err(answer.error);
        }
    } else if key == AGENTS {
        set_agents(state, value.as_f64().map(|limit| limit as usize)).await?;
    } else if key == RECORDING {
        let on = value.as_bool().unwrap_or(false);
        let saved = off_runtime(move || telemetry::set_enabled(on)).await;
        saved.unwrap_or_else(|| Err("It could not be saved.".to_owned()))?;
    } else if let Some(role) = key
        .strip_prefix(ROLES)
        .and_then(|role| role.strip_prefix('.'))
    {
        let model = value.as_str().map(str::to_owned);
        let changes: Map<String, Value> =
            definitions::role_change(role.to_owned(), model).map_err(|error| error.message)?;
        let saved = omp_admin::save_role(state, changes).await;
        saved.map_err(|error| error.message)?;
    } else {
        let spec = config::spec(key).map_err(|error| error.message)?;
        let change = match resets {
            true => config::Change::Reset,
            false => config::Change::Set(value),
        };
        let saved = omp_admin::save_config(state, spec, change, None).await;
        saved.map_err(|error| error.message)?;
    }
    let after = read().await?;
    Ok((before, after))
}

const NOT_OPEN: &str =
    "What the app looks like is kept on their phone, and no Pulse app is open on their screen now.";

/// The limit counts from now on, and after a restart: the file has it as well.
async fn set_agents(state: &Arc<AppState>, limit: Option<usize>) -> Result<(), String> {
    let (by_default, by_environment) = types::agents_by_default();
    if by_environment {
        return Err("OMP_PULSE_MAX_CHILDREN sets the number of agents on this computer.".into());
    }
    // What suits the computer is no choice of theirs, and may be another number tomorrow.
    let limit = limit.filter(|limit| *limit != by_default);
    let file = state.cfg.paths.config_file.clone();
    let saved = off_runtime(move || {
        let text = match std::fs::read_to_string(&file) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                types::default_config_toml().to_owned()
            }
            Err(error) => return Err(format!("cannot read {}: {error}", file.display())),
        };
        let text = types::with_agents(&text, limit)?;
        let folder = file.parent().map_or(Ok(()), std::fs::create_dir_all);
        folder
            .and_then(|()| std::fs::write(&file, text))
            .map_err(|error| format!("cannot write {}: {error}", file.display()))
    });
    saved
        .await
        .unwrap_or_else(|| Err("It was not saved.".to_owned()))?;
    state.children.set_cap(limit.unwrap_or(by_default));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn omp(key: &str, kind: &str, value: Value, choices: &[&str]) -> Vec<Setting> {
        Setting::of_omp(&json!({
            "key": key, "value": value,
            "schema": {
                "type": kind, "enum": choices, "label": key, "description": "About it",
                "tab": "providers", "group": "Service Tiers", "min": 1, "max": 9,
            },
        }))
    }

    #[test]
    fn one_is_found_by_what_people_call_it() {
        let all = || {
            let mut all = omp("tier.openai", "enum", json!("none"), &["none", "priority"]);
            all.extend(omp("tier.google", "enum", json!("none"), &["none"]));
            all.extend(omp("modelRoles", "record", json!({"smol": "a/b"}), &[]));
            all.extend(omp("bash.gitGuard", "boolean", json!(true), &[]));
            all
        };
        let keys = |words: &str| -> Vec<String> {
            let found = found(all(), words);
            found.into_iter().map(|setting| setting.key).collect()
        };
        assert_eq!(keys("fast mode for Astra")[0], "tier.openai");
        assert_eq!(keys("default model")[0], "modelRoles.default");
        assert_eq!(keys("zebra crossing"), [""; 0]);
        assert!(!keys("").contains(&"tier.openai".to_owned()));
    }

    #[test]
    fn a_value_is_taken_as_the_setting_has_it() {
        let tier = &omp("tier.openai", "enum", json!("none"), &["none", "priority"])[0];
        assert_eq!(tier.fit(json!("Priority")), Ok(json!("priority")));
        let refused = tier.fit(json!("fast")).unwrap_err();
        assert!(refused.contains("one of none, priority"), "{refused}");
        let switch = &omp("a", "boolean", json!(true), &[])[0];
        assert_eq!(switch.fit(json!("off")), Ok(json!(false)));
        let number = &omp("a", "number", json!(3), &[])[0];
        assert_eq!(number.fit(json!("4")), Ok(json!(4)));
        assert!(number.fit(json!(10)).unwrap_err().contains("from 1 to 9"));
    }

    #[test]
    fn what_protects_them_is_theirs_alone() {
        for key in [
            "tools.approvalMode",
            "secrets.enabled",
            "bash.gitGuard",
            "bashInterceptor.enabled",
            "share.store",
            "collab.autoStart",
            "telemetry.otlpExportEnabled",
            "browser.relayUrl",
            "images.urls.command",
            "python.interpreter",
        ] {
            let setting = &omp(key, "string", json!(""), &[])[0];
            assert!(!setting.closed.is_empty(), "{key}");
        }
        assert!(
            !omp("enabledModels", "string[]", json!([]), &[])[0]
                .closed
                .is_empty()
        );
        for key in ["tier.openai", "defaultThinkingLevel", "compaction.enabled"] {
            assert_eq!(omp(key, "boolean", json!(true), &[])[0].closed, "", "{key}");
        }
    }
}
