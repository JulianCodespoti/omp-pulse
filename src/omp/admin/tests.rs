//! Fake CLI fixtures for the v19.1 administration wire shapes and write rules.

use super::{
    Result, agents, config, jobs, mcp, plugins,
    runner::{Runner, Scratch},
    skills, usage, validated_cwd,
};
use serde_json::{Map, Value, json};
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

struct Fake<F>(F);

impl<F> Runner for Fake<F>
where
    F: Fn(&Path, &[OsString]) -> Vec<u8> + Sync,
{
    async fn run(&self, cwd: &Path, args: Vec<OsString>) -> Result<Vec<u8>> {
        Ok(self.0(cwd, &args))
    }
}

fn strings(args: &[OsString]) -> Vec<&str> {
    args.iter()
        .map(|value| value.to_str().expect("UTF-8 CLI argument"))
        .collect()
}

fn bytes(value: Value) -> Vec<u8> {
    serde_json::to_vec(&value).expect("JSON fixture")
}

fn setting(value: Value) -> Value {
    json!({"value":value, "type":"record", "description":""})
}

#[tokio::test]
async fn config_reads_only_allowlisted_values_with_real_layer_sources() {
    let project = Scratch::new().await.expect("project");
    let runner = Fake(|cwd: &Path, args: &[OsString]| {
        assert_eq!(cwd, project.path());
        match strings(args).as_slice() {
            ["config", "list", "--json"] => bytes(json!({
                "compaction.enabled":{"value":false,"type":"boolean"},
                "session.maxCost":{"type":"number"},
                "prewalk.from":{"value":"@default","type":"string"},
                "auth.broker.token":{"type":"string","redacted":true}
            })),
            ["config", "list", "--json", "--scope", "global"] => {
                bytes(json!({"prewalk.from":{"value":"@default","type":"string"}}))
            }
            ["config", "list", "--json", "--scope", "project"] => {
                bytes(json!({"compaction.enabled":{"value":false,"type":"boolean"}}))
            }
            other => panic!("unrecognised config invocation {other:?}"),
        }
    });
    let snapshot = config::snapshot(&runner, Some(project.path()))
        .await
        .expect("settings");
    let rows = serde_json::to_value(snapshot.settings().collect::<Vec<_>>()).expect("wire");
    assert_eq!(rows[0]["key"], "compaction.enabled");
    assert_eq!(rows[0]["source"], "project");
    assert_eq!(rows[1]["value"], Value::Null);
    assert_eq!(rows[1]["source"], "default");
    assert_eq!(rows[1]["schema"]["unit"], "USD");
    assert_eq!(rows[2]["source"], "global");
    assert_eq!(rows[2]["schema"]["projectScope"], false);
    assert_eq!(rows.as_array().expect("rows").len(), 3);
    assert!(config::spec("auth.broker.token").is_err());
}

#[tokio::test]
async fn config_set_and_reset_use_native_json_and_keep_path_scoped_model_rules() {
    let runner = Fake(
        |_: &Path, args: &[OsString]| match strings(args).as_slice() {
            ["config", "list", "--json", "--scope", "global"] => bytes(json!({
                "enabledModels":{"value":[{"path":"/project","models":["@slow"]},"@default"]}
            })),
            ["config", "set", "--json", "enabledModels", encoded] => {
                let value: Value = serde_json::from_str(encoded).expect("encoded model selectors");
                assert_eq!(
                    value,
                    json!([{"path":"/project","models":["@slow"]},"@smol"])
                );
                bytes(json!({"key":"enabledModels","value":value}))
            }
            ["config", "set", "--json", "prewalk.into", encoded] => {
                assert_eq!(
                    serde_json::from_str::<String>(encoded).expect("quoted CLI string"),
                    "--flag-looking"
                );
                bytes(json!({"key":"prewalk.into","value":"--flag-looking"}))
            }
            [
                "config",
                "set",
                "--json",
                "compaction.thresholdTokens",
                "--",
                "-1",
            ] => bytes(json!({"key":"compaction.thresholdTokens","value":-1})),
            ["config", "reset", "--json", "session.maxCost"] => {
                bytes(json!({"key":"session.maxCost"}))
            }
            other => panic!("unrecognised config invocation {other:?}"),
        },
    );
    for (key, change) in [
        ("enabledModels", config::Change::Set(json!(["@smol"]))),
        ("prewalk.into", config::Change::Set(json!("--flag-looking"))),
        ("compaction.thresholdTokens", config::Change::Set(json!(-1))),
        ("session.maxCost", config::Change::Reset),
    ] {
        config::apply_global(&runner, config::spec(key).expect("allowlist"), change)
            .await
            .expect("config command");
    }
}

#[test]
fn setting_validation_preserves_native_types_and_numeric_constraints() {
    for (key, valid, invalid) in [
        ("compaction.thresholdTokens", json!(-1), json!(0)),
        ("compaction.thresholdPercent", json!(75), json!(101)),
        ("compaction.keepRecentTokens", json!(0), json!(0.5)),
        ("compaction.enabled", json!(true), json!("true")),
        (
            "compaction.methodOrder",
            json!(["remote", "soft"]),
            json!(["soft", "soft"]),
        ),
        ("session.maxCost", json!(0.01), json!(0)),
        ("tier.anthropic", json!("priority"), json!("flex")),
        (
            "modelRoles",
            json!({"slow":"provider/model"}),
            json!({"__proto__":"provider/model"}),
        ),
    ] {
        let spec = config::spec(key).expect("registered setting");
        assert!(spec.validate(&valid).is_ok(), "{key}");
        assert!(spec.validate(&invalid).is_err(), "{key}");
    }
}

#[tokio::test]
async fn full_catalog_exposes_categorized_omp_settings_while_blocking_secrets() {
    assert!(
        config::catalog_len() >= 500,
        "expected full omp settings catalog, got {}",
        config::catalog_len()
    );
    for secret in [
        "auth.broker.token",
        "auth.broker.url",
        "auth.encrypt",
        "live.apiKey",
        "mnemopi.embeddingApiKey",
        "mnemopi.llmApiKey",
        "hindsight.apiToken",
        "searxng.token",
        "searxng.basicPassword",
        "images.urls.credentials",
    ] {
        assert!(
            config::spec(secret).is_err(),
            "sensitive setting {secret} must never be allowlisted"
        );
    }

    let runner = Fake(
        |_: &Path, args: &[OsString]| match strings(args).as_slice() {
            ["config", "list", "--json"] => bytes(json!({
                "composer.tokenRate": {"value": true, "type": "boolean", "description": "Live tok/s"},
                "task.isolation.mode": {"value": "auto", "type": "enum", "description": "Isolation backend"},
                "edit.mode": {"value": "replace", "type": "enum", "redacted": true}
            })),
            ["config", "list", "--json", "--scope", "global"] => bytes(json!({
                "composer.tokenRate": {"value": true, "type": "boolean"}
            })),
            other => panic!("unrecognised config invocation {other:?}"),
        },
    );
    let snapshot = config::snapshot(&runner, None).await.expect("snapshot");
    let rows = serde_json::to_value(snapshot.settings().collect::<Vec<_>>()).expect("wire");
    let list = rows.as_array().expect("rows");
    // Runtime redacted entries are withheld even if the key is allowlisted.
    assert!(
        list.iter().all(|row| row["key"] != "edit.mode"),
        "redacted entries must never be surfaced"
    );
    let token_rate = list
        .iter()
        .find(|row| row["key"] == "composer.tokenRate")
        .expect("composer.tokenRate present");
    assert_eq!(token_rate["source"], "global");
    assert_eq!(token_rate["schema"]["tab"], "appearance");
    assert_eq!(token_rate["schema"]["group"], "Composer");
}

struct RoleConfig(Mutex<Map<String, Value>>);

impl Runner for RoleConfig {
    async fn run(&self, _: &Path, args: Vec<OsString>) -> Result<Vec<u8>> {
        match strings(&args).as_slice() {
            ["config", "list", "--json", "--scope", "global"] => {
                let previous = self.0.lock().expect("role store").clone();
                // Without the per-key permit, both callers can see this same record.
                tokio::task::yield_now().await;
                Ok(bytes(
                    json!({"modelRoles":setting(Value::Object(previous))}),
                ))
            }
            ["config", "set", "--json", "modelRoles", encoded] => {
                let next =
                    serde_json::from_str::<Map<String, Value>>(encoded).expect("roles argument");
                *self.0.lock().expect("role store") = next.clone();
                Ok(bytes(json!({"key":"modelRoles", "value":next})))
            }
            other => panic!("unrecognised role invocation {other:?}"),
        }
    }
}

#[tokio::test]
async fn concurrent_role_write_and_clear_merge_into_saved_layer() {
    let runner = RoleConfig(Mutex::new(Map::from_iter([
        ("default".into(), json!("provider/base")),
        ("smol".into(), json!("provider/old")),
    ])));
    let (first, second) = tokio::join!(
        agents::apply_global_role(
            &runner,
            agents::role_change("smol".into(), None).expect("clear")
        ),
        agents::apply_global_role(
            &runner,
            agents::role_change("slow".into(), Some("provider/large:high".into())).expect("set")
        ),
    );
    first.expect("first write");
    second.expect("second write");
    let roles = runner.0.lock().expect("role store");
    assert_eq!(
        json!(*roles),
        json!({"default":"provider/base", "slow":"provider/large:high"})
    );
}

#[tokio::test]
async fn project_role_replacement_diffs_only_the_project_layer() {
    let project = Scratch::new().await.expect("project");
    let runner = Fake(
        |_: &Path, args: &[OsString]| match strings(args).as_slice() {
            ["config", "list", "--json"] => bytes(
                json!({"modelRoles": setting(json!({"slow":"provider/local", "smol":"provider/base"}))}),
            ),
            ["config", "list", "--json", "--scope", "global"] => {
                bytes(json!({"modelRoles": setting(json!({"smol":"provider/base"}))}))
            }
            ["config", "list", "--json", "--scope", "project"] => bytes(
                json!({"modelRoles": setting(json!({"slow":"provider/local", "vision":null}))}),
            ),
            other => panic!("unrecognised project command {other:?}"),
        },
    );
    let snapshot = config::snapshot(&runner, Some(project.path()))
        .await
        .expect("snapshot");
    let cleared = config::project_role_changes(&snapshot, config::Change::Reset);
    assert_eq!(json!(cleared), json!({"slow":null}));
    let changes = config::project_role_changes(
        &snapshot,
        config::Change::Set(json!({"slow":"provider/local", "task":"provider/new"})),
    );
    assert_eq!(json!(changes), json!({"task":"provider/new"}));
}

fn write_definition(dir: &Path, file: &str, content: &str) {
    std::fs::create_dir_all(dir).expect("definition directory");
    std::fs::write(dir.join(file), content).expect("definition fixture");
}

#[tokio::test]
async fn agents_follow_project_user_plugin_bundle_precedence_and_note_override_sources() {
    let scratch = Scratch::new().await.expect("fixture root");
    let user = scratch.path().join("user");
    let repo = scratch.path().join("repo");
    let cwd = repo.join("src");
    let plugin = scratch.path().join("plugin");
    std::fs::create_dir_all(&cwd).expect("cwd");
    let bin = scratch.path().join("omp-fixture");
    std::fs::write(&bin, b"not an executable").expect("cache identity");
    write_definition(
        &user.join("agents"),
        "investigator.md",
        "---\nname: investigator\ndescription: user\n---\nuser prompt",
    );
    write_definition(
        &user.join("agents"),
        "scribe.md",
        "---\nname: scribe\ndescription: user\n---\n",
    );
    write_definition(
        &repo.join(".omp").join("agents"),
        "local.md",
        "<!-- leading comment -->\r\n---\r\nname: investigator\r\ndescription: >-\r\n  Project\r\n  investigator\r\nmodel: ['@smol', provider/spare]\r\nthinking-level: minimal\r\n---\r\nbody not exposed",
    );
    write_definition(
        &plugin.join("agents"),
        "additional.md",
        "---\nname: additional\ndescription: plugin\n---\n",
    );
    let unpacked = AtomicUsize::new(0);
    let runner = Fake(
        |_: &Path, args: &[OsString]| match strings(args).as_slice() {
            ["config", "list", "--json"] => bytes(json!({
                "modelRoles":setting(json!({"smol":"provider/fast","slow":"provider/project"})),
                "task.agentModelOverrides":setting(json!({"investigator":"provider/local:high","scribe":["provider/base:low","provider/backup:low"]})),
                "task.disabledAgents":setting(json!(["investigator"])),
            })),
            ["config", "list", "--json", "--scope", "global"] => bytes(json!({
                "modelRoles":setting(json!({"smol":"provider/fast"})),
                "task.agentModelOverrides":setting(json!({"scribe":["provider/base:low","provider/backup:low"]})),
                "task.disabledAgents":setting(json!(["scribe"])),
            })),
            ["config", "list", "--json", "--scope", "project"] => bytes(json!({
                "task.agentModelOverrides":setting(json!({"investigator":"provider/local:high"})),
                "task.disabledAgents":setting(json!(["investigator"])),
                "modelRoles":setting(json!({"slow":"provider/project"})),
            })),
            ["agents", "unpack", "--json", "--dir", dir] => {
                unpacked.fetch_add(1, Ordering::SeqCst);
                let dir = Path::new(dir);
                write_definition(
                    dir,
                    "bundle.md",
                    "---\nname: base\ndescription: bundle\nmodel: ['@default']\nthinkingLevel: auto\n---\n",
                );
                write_definition(
                    dir,
                    "shadow.md",
                    "---\nname: investigator\ndescription: bundled shadow\n---\n",
                );
                bytes(
                    json!({"targetDir":dir, "total":2, "written":[dir.join("bundle.md"),dir.join("shadow.md")], "skipped":[]}),
                )
            }
            ["plugin", "list", "--json"] => bytes(
                json!({"npm":[{"name":"fixture", "path":plugin, "enabled":true,"manifest":{}}], "marketplace":[]}),
            ),
            other => panic!("unrecognised agent invocation {other:?}"),
        },
    );
    let snapshot = config::snapshot(&runner, Some(&cwd))
        .await
        .expect("settings");
    let definitions = agents::definitions(&runner, &bin, &user, Some(&cwd), &snapshot)
        .await
        .expect("definitions");
    let rows = json!(definitions.agents(&snapshot));
    assert_eq!(rows[0]["source"], "plugin");
    assert_eq!(rows[1]["source"], "bundled");
    assert_eq!(rows[2]["description"], "Project investigator");
    assert_eq!(rows[2]["definitionModel"], "@smol, provider/spare");
    assert_eq!(rows[2]["definitionThinking"], "minimal");
    assert_eq!(rows[2]["source"], "project");
    assert_eq!(
        rows[2]["override"],
        json!({"model":"provider/local", "thinking":"high", "source":"project"})
    );
    assert_eq!(rows[2]["disabledSource"], "project");
    assert_eq!(rows[3]["disabled"], false);
    assert_eq!(rows[3]["disabledSource"], "project");
    assert_eq!(
        rows[3]["override"]["model"],
        "provider/base, provider/backup"
    );
    let roles = json!(agents::roles(&snapshot));
    assert_eq!(roles[1]["source"], "global");
    assert_eq!(roles[2]["source"], "project");
    assert_eq!(roles[2]["projectScope"], true);
    assert!(!rows.to_string().contains("body not exposed"));
    agents::definitions(&runner, &bin, &user, Some(&cwd), &snapshot)
        .await
        .expect("cached bundle");
    assert_eq!(unpacked.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn agent_effort_write_preserves_other_definitions_and_projects_disabled_state() {
    let runner = Fake(
        |_: &Path, args: &[OsString]| match strings(args).as_slice() {
            ["config", "list", "--json", "--scope", "global"] => bytes(json!({
                "task.agentModelOverrides":setting(json!({"other":"provider/other"})),
                "task.disabledAgents":setting(json!(["other"])),
            })),
            ["config", "set", "--json", key, encoded] => {
                let value: Value = serde_json::from_str(encoded).expect("native config value");
                match *key {
                    "task.agentModelOverrides" => assert_eq!(
                        value,
                        json!({"other":"provider/other", "investigator":["@smol:high","provider/spare:high"]})
                    ),
                    "task.disabledAgents" => assert_eq!(value, json!(["other", "investigator"])),
                    _ => panic!("unexpected key {key}"),
                }
                bytes(json!({"key":key,"value":value}))
            }
            other => panic!("unrecognised agent write {other:?}"),
        },
    );
    let change = serde_json::from_value(
        json!({"name":"investigator", "model":null, "thinking":"high", "disabled":true}),
    )
    .expect("change");
    agents::apply(&runner, change, Some("@smol, provider/spare"))
        .await
        .expect("saved agent");
}

#[tokio::test]
async fn npm_and_marketplace_plugins_and_feature_writes_use_native_shapes() {
    let cwd = Scratch::new().await.expect("cwd");
    let runner = Fake(|dir: &Path, args: &[OsString]| {
        assert_eq!(dir, cwd.path());
        match strings(args).as_slice() {
            ["plugin", "list", "--json"] => bytes(json!({
                "npm":[{"name":"@acme/kit", "path":dir, "version":"1.2.3", "enabled":true, "enabledFeatures":null,
                    "manifest":{"description":"Fixture", "features":{"beta":{"default":false},"tools":{"default":true}}}}],
                "marketplace":[{"id":"menu@market", "scope":"project", "entries":[{"version":"2.0.0", "enabled":false}]}]
            })),
            ["plugin", "enable", "menu@market", "--json", "--scope", "project"] => bytes(json!({"enabled":"menu@market"})),
            ["plugin", "features", "@acme/kit", "--set", "beta,tools", "--json"] =>
                b"Updated features for @acme/kit\n{\"plugin\":\"@acme/kit\",\"enabledFeatures\":[\"beta\",\"tools\"],\"availableFeatures\":[\"beta\",\"tools\"]}\n".to_vec(),
            other => panic!("unrecognised plugin command {other:?}"),
        }
    });
    let plugins = json!(plugins::list(&runner, cwd.path()).await.expect("plugins"));
    assert_eq!(
        plugins[0]["features"],
        json!([{"name":"beta","enabled":false},{"name":"tools","enabled":true}])
    );
    assert_eq!(
        plugins[1],
        json!({"name":"menu@market","version":"2.0.0","enabled":false,"scope":"project"})
    );
    for body in [
        json!({"name":"menu@market", "enabled":true, "scope":"project"}),
        json!({"name":"@acme/kit", "enabled":true, "feature":"beta", "scope":"user"}),
    ] {
        plugins::apply(
            &runner,
            cwd.path(),
            Some(cwd.path()),
            serde_json::from_value(body).expect("change"),
        )
        .await
        .expect("plugin write");
    }
}

#[tokio::test]
async fn jobs_unwrap_scopes_and_return_clean_bounded_native_logs() {
    let cwd = Scratch::new().await.expect("cwd");
    let cwd = cwd.path().to_str().expect("UTF-8 cwd");
    let runner = Fake(
        |_: &Path, args: &[OsString]| match strings(args).as_slice() {
            ["ps", "list", "--json", "--dir", dir, "--all"] => {
                assert_eq!(*dir, cwd);
                bytes(
                    json!({"daemon":{"pid":42}, "reports":[{"scope":{"kind":"project","dir":dir},"units":[
                        {"id":"fixture-1", "key":"web", "kind":"service", "state":"ready", "startedAt":123456, "command":"bun run dev"}
                    ]}]}),
                )
            }
            ["ps", "logs", "fixture-1", "--json", "-n", "2", "--dir", dir] => {
                assert_eq!(*dir, cwd);
                b"one\n\x1b[32mtwo\x1b[0m\nthree\n[web: ready]\n".to_vec()
            }
            ["ps", "restart", "fixture-1", "--json", "--dir", dir] => {
                assert_eq!(*dir, cwd);
                bytes(json!({"id":"fixture-1","key":"web","kind":"service","state":"ready"}))
            }
            other => panic!("unrecognised ps command {other:?}"),
        },
    );
    let jobs = json!(
        jobs::list(&runner, Path::new(cwd), true)
            .await
            .expect("board")
    );
    assert_eq!(
        jobs[0],
        json!({"id":"fixture-1","label":"web","kind":"service","state":"ready","startedAt":123456,"command":"bun run dev","scope":"project"})
    );
    assert_eq!(
        jobs::logs(&runner, Path::new(cwd), "fixture-1", 2)
            .await
            .expect("logs"),
        ["two", "three"]
    );
    jobs::act(&runner, Path::new(cwd), "fixture-1", jobs::Action::Restart)
        .await
        .expect("restart");
    assert!(
        jobs::act(&runner, Path::new(cwd), "--all", jobs::Action::Kill)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn skills_stay_visible_after_native_loader_filters_them_out() {
    let root = Scratch::new().await.expect("fixture");
    let agent = root.path().join("agent");
    write_definition(
        &agent.join("skills").join("masked"),
        "SKILL.md",
        "---\nname: masked\ndescription: Disabled skill\n---\n",
    );
    let runner = Fake(
        |_: &Path, args: &[OsString]| match strings(args).as_slice() {
            ["skill", "list", "--json"] => bytes(
                json!({"skills":[{"name":"loaded","description":"Active", "source":"native:user", "filePath":"/fixture/SKILL.md","hide":false}],"warnings":[]}),
            ),
            ["config", "list", "--json"] | ["config", "list", "--json", "--scope", "global"] => {
                bytes(json!({
                    "disabledExtensions":setting(json!(["skill:masked","skill:plugin/excluded","extension"]))
                }))
            }
            [
                "config",
                "set",
                "--json",
                "disabledExtensions",
                "[\"skill:plugin/excluded\",\"extension\"]",
            ] => bytes(json!({})),
            other => panic!("unrecognised skills command {other:?}"),
        },
    );
    let (skills, watched) = skills::list_watched(&runner, root.path(), &agent, None)
        .await
        .expect("skills");
    // The cache watches what omp reported: each skill's file and its root.
    let masked_file = agent.join("skills").join("masked").join("SKILL.md");
    assert!(watched.contains(&masked_file), "{watched:?}");
    assert!(watched.contains(&agent.join("skills")), "{watched:?}");
    assert!(
        watched.contains(&PathBuf::from("/fixture/SKILL.md")),
        "{watched:?}"
    );
    let skills = json!(skills);
    assert_eq!(
        skills[0],
        json!({"name":"loaded","description":"Active","source":"native:user","enabled":true})
    );
    assert_eq!(
        skills[1],
        json!({"name":"masked","description":"Disabled skill","source":"native:user","enabled":false,"removable":true})
    );
    assert_eq!(skills[2]["enabled"], false);

    let detail = skills::read(&runner, root.path(), &agent, None, "masked")
        .await
        .expect("read masked skill");
    let detail_json = json!(detail);
    assert_eq!(detail_json["name"], "masked");
    assert_eq!(detail_json["removable"], true);
    assert!(
        detail_json["content"]
            .as_str()
            .unwrap()
            .contains("Disabled skill")
    );

    // An external/non-managed skill cannot be deleted.
    assert!(
        skills::remove(&runner, root.path(), &agent, None, "loaded")
            .await
            .is_err()
    );
    // A user skill directory under agent/skills can be deleted cleanly.
    skills::remove(&runner, root.path(), &agent, None, "masked")
        .await
        .expect("remove user skill");
    assert!(!agent.join("skills").join("masked").exists());
}

#[test]
fn mcp_list_withholds_locations_and_actions_refuse_ambiguous_names() {
    let tools = mcp::list("\x1b[32mapi | http | enabled | https://example.test/private [user]\x1b[0m\ncache | stdio | disabled | bun | clean [project]\n").expect("MCP config");
    assert_eq!(
        json!(tools),
        json!([
            {"name":"api", "enabled":true, "status":"configured", "transport":"http", "scope":"user"},
            {"name":"cache", "enabled":false, "status":"disabled", "transport":"stdio", "scope":"project"}
        ])
    );
    assert!(
        mcp::list("No MCP servers configured.")
            .expect("empty list")
            .is_empty()
    );
    assert_eq!(
        mcp::list("Failed to list MCP servers: file not readable")
            .expect_err("native error")
            .code,
        "mcp_command_failed"
    );
    assert!(mcp::Action::Test.command(Some("api with spaces")).is_err());
    assert_eq!(
        mcp::Action::Reauth
            .command(Some("api with spaces"))
            .expect("reauth"),
        "/mcp reauth api with spaces"
    );
    assert!(
        mcp::Action::Disable
            .command(Some("api\n/mcp reload"))
            .is_err()
    );
    assert_eq!(
        mcp::Action::Test
            .output("Connection to \"api\" failed: unauthorised".into())
            .expect_err("native failure")
            .code,
        "mcp_command_failed"
    );
}

#[tokio::test]
async fn cwd_validation_never_treats_invalid_project_as_global() {
    let root = Scratch::new().await.expect("fixture");
    let file = root.path().join("file");
    std::fs::write(&file, "not a directory").expect("fixture file");
    assert_eq!(validated_cwd(None).await.expect("global"), None);
    assert_eq!(
        validated_cwd(Some(root.path())).await.expect("cwd"),
        Some(root.path().canonicalize().expect("canonical cwd"))
    );
    for bad in [Path::new("relative"), &file, &root.path().join("missing")] {
        assert_eq!(
            validated_cwd(Some(bad))
                .await
                .expect_err("invalid cwd")
                .code,
            "invalid_input"
        );
    }
}

#[tokio::test]
async fn a_plan_is_used_up_only_when_every_account_of_it_is() {
    let used = |shares: [f64; 2]| {
        Fake(move |_: &Path, _: &[OsString]| {
            let reports = shares.map(|share| {
                json!({"provider": "openai-codex", "limits": [
                    {"label": "Week", "window": {"label": "7 days", "resetsAt": 9},
                     "amount": {"usedFraction": share}},
                    {"label": "Bonus", "amount": {"usedFraction": 0.1}}]})
            });
            bytes(json!({"reports": reports}))
        })
    };
    let nearly = async |shares| {
        let plans = usage::plans(&used(shares), Path::new("/")).await.unwrap();
        usage::nearly_used(&plans, "openai-codex", |at| format!("<{at}>"))
    };
    assert_eq!(
        nearly([0.97, 0.99]).await.as_deref(),
        Some("ChatGPT has 3% left of 7 days, and it starts again at <9>.")
    );
    assert_eq!(nearly([0.2, 0.99]).await, None);
}

#[tokio::test]
async fn plan_limits_keep_what_a_meter_needs_and_nothing_else_about_the_account() {
    let runner = Fake(|_: &Path, args: &[OsString]| {
        assert_eq!(strings(args), ["usage", "--json"]);
        bytes(json!({"generatedAt": 1, "reports": [
            {"provider": "anthropic", "metadata": {"email": "me@example.test", "accountId": "secret"},
             "limits": [{"id": "5h", "label": "Claude 5 Hour", "scope": {},
                "window": {"id": "5h", "label": "5 Hour", "resetsAt": 1_798_005_600_000_u64},
                "amount": {"used": 6, "limit": 100, "usedFraction": 0.06, "unit": "percent"}}],
             "resetCredits": {"availableCount": 1, "credits": [
                {"status": "used", "expiresAt": "2026-01-01T00:00:00.000Z"},
                {"status": "available", "expiresAt": "2026-12-25T07:59:00.000Z"}]}},
            {"provider": "kiro", "limits": [
                {"label": "Bonus credits", "window": {"resetLabel": "expires", "resetsAt": 5},
                 "amount": {"used": 5, "limit": 20, "unit": "credits"}, "notes": ["Drawn on first"]},
                {"label": "Unknown", "amount": {"unit": "credits"}}]},
            {"provider": "openai-codex", "limits": [], "resetCredits": {"availableCount": 0}}
        ]}))
    });
    let plans = usage::plans(&runner, Path::new("/")).await.unwrap();
    let when = |at: u64| format!("<{at}>");
    assert_eq!(
        usage::told(&plans, when).unwrap(),
        "Claude 6% of 5 Hour; kiro 25% of Bonus credits"
    );
    assert_eq!(usage::nearly_used(&plans, "anthropic", when), None);
    assert_eq!(
        serde_json::to_value(plans).unwrap(),
        json!([
            {"provider": "anthropic", "account": "me@example.test", "notes": [],
             "limits": [{"label": "Claude 5 Hour", "window": "5 Hour", "percent": 6.0,
                "endsAt": 1_798_005_600_000.0, "expires": false, "notes": []}],
             "savedResets": {"count": 1, "expiresAt": "2026-12-25T07:59:00.000Z"}},
            {"provider": "kiro", "notes": [],
             "limits": [{"label": "Bonus credits", "percent": 25.0,
                "amount": {"used": 5.0, "limit": 20.0, "unit": "credits"},
                "endsAt": 5.0, "expires": true, "notes": ["Drawn on first"]}]}
        ])
    );
}
