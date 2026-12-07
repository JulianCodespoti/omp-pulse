//! Read-only command and model catalogues cached per project. Runtime command
//! updates and omp's settings/plugin files invalidate cached commands.

use super::*;
use crate::metrics;

use serde_json::{Value, json};
use std::collections::{HashMap, hash_map::DefaultHasher};
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use tracing::debug;

/// How long a fetched command catalogue stays usable. It changes only when the
/// omp build or the project's own command files change, so a cache keeps the
/// palette instant without keeping a ~270MB child alive to answer it. 30
/// minutes, not 5: each miss boots a full omp child (~1 s CPU), and the palette
/// is fetched on every chat open, so 5 minutes spawned one on most opens.
const CATALOGUE_TTL_MS: u64 = 30 * 60 * 1000;

/// Process-wide because a catalogue does not belong to any one session.
/// Each command update invalidates the in-memory and persisted answer for
/// just that cwd, without doing filesystem I/O on the child stdout path.
#[derive(Default)]
struct CatalogueSlot {
    revision: u64,
    cached: Option<CachedCatalogue>,
}

struct CachedCatalogue {
    fetched_at: u64,
    inputs: Option<u64>,
    data: Value,
}

static CATALOGUE: std::sync::LazyLock<Mutex<HashMap<String, CatalogueSlot>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

fn command_key(cwd: &str) -> String {
    format!("get_available_commands\u{0}templates-v2\u{0}{cwd}")
}

pub(super) fn invalidate_commands(cwd: &str) {
    let mut cache = lock_poisoned(&CATALOGUE);
    let slot = cache.entry(command_key(cwd)).or_default();
    slot.revision = slot.revision.saturating_add(1);
    slot.cached = None;
}

/// One in-flight fetch per catalogue key: concurrent misses (several phones,
/// the palette and model picker opening together) queued a child EACH.
static CATALOGUE_INFLIGHT: std::sync::LazyLock<
    Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
> = std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

fn catalogue_file(dir: &Path, key: &str) -> std::path::PathBuf {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(key.as_bytes());
    let name: String = digest[..16].iter().map(|b| format!("{b:02x}")).collect();
    dir.join(format!("{name}.json"))
}

struct Catalogue<'a> {
    dir: &'a Path,
    key: &'a str,
    inputs: Option<u64>,
}

impl Catalogue<'_> {
    fn revision(&self) -> u64 {
        lock_poisoned(&CATALOGUE)
            .get(self.key)
            .map_or(0, |slot| slot.revision)
    }

    /// A full pool can take older commands, but never ones known to predate a
    /// configuration change or omp's own command-update frame.
    fn lookup(&self, fresh_only: bool, now: u64) -> Option<Value> {
        let fresh = |fetched: u64| !fresh_only || now.saturating_sub(fetched) < CATALOGUE_TTL_MS;
        if let Some(slot) = lock_poisoned(&CATALOGUE).get(self.key) {
            if let Some(cached) = slot.cached.as_ref()
                && cached.inputs == self.inputs
                && fresh(cached.fetched_at)
            {
                return Some(cached.data.clone());
            }
            if slot.revision != 0 {
                return None;
            }
        }
        let bytes = std::fs::read(catalogue_file(self.dir, self.key)).ok()?;
        let mut stored: Value = serde_json::from_slice(&bytes).ok()?;
        // The file name is a hash prefix: the stored key is the real identity.
        if stored.get("key").and_then(Value::as_str) != Some(self.key)
            || stored.get("inputs").and_then(Value::as_u64) != self.inputs
        {
            return None;
        }
        let fetched_at = stored.get("fetchedAt").and_then(Value::as_u64)?;
        let data = stored.get_mut("data")?.take();
        let mut cache = lock_poisoned(&CATALOGUE);
        let slot = cache.entry(self.key.to_owned()).or_default();
        if slot.revision != 0 {
            return None;
        }
        if slot
            .cached
            .as_ref()
            .is_none_or(|cached| cached.fetched_at < fetched_at)
        {
            slot.cached = Some(CachedCatalogue {
                fetched_at,
                inputs: self.inputs,
                data: data.clone(),
            });
        }
        fresh(fetched_at).then_some(data)
    }

    /// An update can arrive while a catalogue RPC is in flight. Its reply
    /// must not repopulate the cache that the newer metadata just invalidated.
    fn store(&self, observed_revision: u64, data: &Value, fetched_at: u64) {
        {
            let mut cache = lock_poisoned(&CATALOGUE);
            let slot = cache.entry(self.key.to_owned()).or_default();
            if slot.revision != observed_revision {
                return;
            }
            slot.cached = Some(CachedCatalogue {
                fetched_at,
                inputs: self.inputs,
                data: data.clone(),
            });
        }
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Stored<'a> {
            key: &'a str,
            fetched_at: u64,
            inputs: Option<u64>,
            data: &'a Value,
        }
        let path = catalogue_file(self.dir, self.key);
        let tmp = path.with_extension("json.tmp");
        let written = std::fs::create_dir_all(self.dir)
            .and_then(|()| {
                let bytes = serde_json::to_vec(&Stored {
                    key: self.key,
                    fetched_at,
                    inputs: self.inputs,
                    data,
                })?;
                std::fs::write(&tmp, bytes)
            })
            .and_then(|()| std::fs::rename(&tmp, &path));
        if let Err(e) = written {
            debug!(path = %path.display(), error = %e, "catalogue cache not persisted");
        }
    }
}

/// Cold projects may have no child to emit an update. Observe omp's config
/// and install manifests too, including the binary backing a persisted cache.
/// Do not recurse through node_modules on every palette open.
fn command_inputs(bin: &Path, agent: Option<&Path>, cwd: &Path, data_root: Option<&Path>) -> u64 {
    let mut fingerprint = DefaultHasher::new();
    let mut add = |path: &Path| {
        path.hash(&mut fingerprint);
        std::fs::metadata(path)
            .ok()
            .map(|metadata| (metadata.len(), metadata.modified().ok()))
            .hash(&mut fingerprint);
    };
    add(bin);
    let agent_plugins = agent
        .and_then(Path::parent)
        .map(|root| root.join("plugins"));
    let data_plugins = data_root.map(|root| root.join("plugins"));
    for plugins in agent_plugins.iter().chain(
        data_plugins
            .iter()
            .filter(|p| Some(*p) != agent_plugins.as_ref()),
    ) {
        stamp_plugin_inputs(plugins, &mut add);
    }
    if let Some(agent) = agent {
        stamp_command_config(agent, &mut add);
    }
    for ancestor in cwd.ancestors().take(16) {
        let local = ancestor.join(".omp");
        if local.is_dir() {
            stamp_command_config(&local, &mut add);
            add(&local.join("plugin-overrides.json"));
            stamp_plugin_inputs(&local.join("plugins"), &mut add);
        }
        if ancestor.join(".git").exists() {
            break;
        }
    }
    fingerprint.finish()
}

fn stamp_plugin_inputs(plugins: &Path, add: &mut impl FnMut(&Path)) {
    for name in [
        "package.json",
        "omp-plugins.lock.json",
        "bun.lock",
        "installed_plugins.json",
    ] {
        add(&plugins.join(name));
    }
}

fn stamp_command_config(root: &Path, add: &mut impl FnMut(&Path)) {
    for name in [
        "config.yml",
        "config.yaml",
        "settings.json",
        "extensions",
        "skills",
        "prompts",
    ] {
        add(&root.join(name));
    }
}

fn merge_prompt_templates(data: &mut Value, templates: Value) {
    let Some(commands) = data.get_mut("commands").and_then(Value::as_array_mut) else {
        return;
    };
    let mut names = std::collections::HashSet::new();
    for command in commands.iter() {
        if let Some(name) = command.get("name").and_then(Value::as_str) {
            names.insert(name.to_string());
        }
        if let Some(aliases) = command.get("aliases").and_then(Value::as_array) {
            names.extend(aliases.iter().filter_map(Value::as_str).map(str::to_string));
        }
    }
    if let Some(templates) = templates.get("templates").and_then(Value::as_array) {
        for template in templates {
            if let Some(name) = template.get("name").and_then(Value::as_str)
                && !name.is_empty()
                && names.insert(name.to_string())
            {
                commands.push(template.clone());
            }
        }
    }
}

impl ChildManager {
    /// Read-only catalogues belong to the omp BUILD and to the project's own
    /// files, not to a session: a child answers `get_available_commands` and
    /// `get_available_models` with NO session bound at all (measured: 130
    /// commands in about a second). Routing those queries through the session's
    /// exclusive child left the phone with an empty command palette and an empty
    /// model picker in the NORMAL case, because the desktop holds the session
    /// file open and the ownership guard refuses. The answer is cached per cwd
    /// and command, in memory and on disk.
    ///
    /// Order on a miss: a live child already in this project (any session,
    /// even mid-turn: the query is read-only), else a short-lived,
    /// never-registered child in the cwd if the pool has room. A full pool
    /// never boots one: it answers from this project's cached catalogue of any
    /// age, then refuses. Another project's models and commands are not evidence
    /// of availability here.
    ///
    /// Returns the response's `data` object as-is; callers pick the field they
    /// need. Only pass commands whose answer is independent of WHICH session
    /// asks (see `CATALOGUE_RPC_COMMANDS`).
    pub async fn catalogue_rpc(&self, cwd: &str, command: &str) -> Result<Value, String> {
        let commands = command == "get_available_commands";
        let key = if commands {
            command_key(cwd)
        } else {
            format!("{command}\u{0}v1\u{0}{cwd}")
        };
        let dir = self.catalogue_dir();
        let inputs = || {
            commands.then(|| {
                let agent = crate::paths::omp_agent_dir(&self.config.home).ok();
                command_inputs(
                    &self.config.omp_bin,
                    agent.as_deref(),
                    Path::new(cwd),
                    self.config.sessions_root.parent(),
                )
            })
        };
        let mut cache = Catalogue {
            dir: &dir,
            key: &key,
            inputs: inputs(),
        };
        if let Some(hit) = cache.lookup(true, now_ms()) {
            metrics::inc("catalogue_cache_hit");
            return Ok(hit);
        }
        let gate = Arc::clone(
            lock_poisoned(&CATALOGUE_INFLIGHT)
                .entry(key.clone())
                .or_default(),
        );
        let _fetching = gate.lock().await;
        cache.inputs = inputs();
        if let Some(hit) = cache.lookup(true, now_ms()) {
            metrics::inc("catalogue_cache_hit");
            return Ok(hit);
        }
        let revision = cache.revision();
        let normalize = |data: Value| match data {
            Value::Null => Value::Object(serde_json::Map::new()),
            other => other,
        };
        if let Some(child) = self.live_child(|c| c.cwd == cwd) {
            let binding = lock_poisoned(&child.session).clone();
            if let Ok(data) = self
                .rpc_on_bound(&child, &binding, command, Value::Null, RPC_TIMEOUT)
                .await
            {
                let data = self
                    .augment_command_catalogue(&child, &binding, command, normalize(data))
                    .await?;
                cache.store(revision, &data, now_ms());
                metrics::inc("catalogue_from_live_child");
                return Ok(data);
            }
        }
        let fetched = match self.try_reserve().await {
            Some(reserved) => {
                let (child, scope) = self.spawn_ephemeral(cwd, reserved)?;
                let outcome = async {
                    self.rpc_on(
                        &child,
                        "negotiate_protocol",
                        json!({ "protocolVersion": 2 }),
                        NEGOTIATE_TIMEOUT,
                    )
                    .await?;
                    let data = self
                        .rpc_on(&child, command, Value::Null, RPC_TIMEOUT)
                        .await?;
                    self.augment_command_catalogue(&child, "", command, data)
                        .await
                }
                .await;
                // This child exists for exactly one question: it is never
                // registered, so nothing can route to it, and it dies here
                // whether the query worked or not.
                // Cancellation also closes this scope. The monitor owns the
                // admission charge until it observes the process reaped.
                drop(scope);
                Some(outcome)
            }
            None => None,
        };
        let failure = match fetched {
            Some(Ok(data)) => {
                let data = normalize(data);
                cache.store(revision, &data, now_ms());
                metrics::inc("catalogue_fetched");
                return Ok(data);
            }
            Some(Err(e)) => e,
            None => self.busy_error(),
        };
        // A historical model list is not confirmed availability: project model
        // configuration and credentials can change while the pool is full.
        if command == "get_available_models" {
            return Err(failure);
        }
        cache.inputs = inputs();
        if let Some(stale) = cache.lookup(false, now_ms()) {
            metrics::inc("catalogue_stale_hit");
            return Ok(stale);
        }
        Err(failure)
    }

    /// Persist roles through omp's own per-project writer. This child cannot
    /// be routed to from a session or reused as a catalogue answer.
    pub(crate) async fn write_project_model_roles(
        &self,
        cwd: &str,
        roles: serde_json::Map<String, Value>,
    ) -> Result<(), String> {
        if roles.is_empty() {
            return Ok(());
        }
        let reserved = self.try_reserve().await.ok_or_else(|| self.busy_error())?;
        let (child, scope) = self.spawn_project_role_writer(cwd, reserved)?;
        let result = async {
            self.rpc_on(
                &child,
                "negotiate_protocol",
                json!({ "protocolVersion": 2 }),
                NEGOTIATE_TIMEOUT,
            )
            .await?;
            self.extension_call(
                &child,
                "",
                "pulse-project-model-roles",
                json!({ "roles": roles }),
                RPC_TIMEOUT,
            )
            .await?;
            Ok(())
        }
        .await;
        drop(scope);
        result
    }

    /// Native command discovery omits prompt templates. Only call a metadata
    /// command whose exact name was advertised by this owner.
    async fn augment_command_catalogue(
        &self,
        child: &Arc<Child>,
        binding: &str,
        command: &str,
        mut data: Value,
    ) -> Result<Value, String> {
        if command != "get_available_commands"
            || !extension::catalogue_has_command(&data, "pulse-command-templates")
        {
            return Ok(data);
        }
        let templates = self
            .extension_call(
                child,
                binding,
                "pulse-command-templates",
                json!({}),
                RPC_TIMEOUT,
            )
            .await?;
        merge_prompt_templates(&mut data, templates);
        Ok(data)
    }

    /// Where catalogues persist across restarts.
    fn catalogue_dir(&self) -> std::path::PathBuf {
        self.config.state_dir.join("catalogues")
    }

    /// A live, registered child matching `pick`, preferring an idle one so a
    /// query does not queue behind a running turn's own RPCs.
    fn live_child(&self, pick: impl Fn(&Child) -> bool) -> Option<Arc<Child>> {
        let map = lock_poisoned(&self.children);
        let now = now_ms();
        let mut found: Option<&Arc<Child>> = None;
        for c in map.values() {
            if !c.alive.load(Ordering::SeqCst) || !pick(c.as_ref()) {
                continue;
            }
            if !child_busy(c, now) {
                return Some(Arc::clone(c));
            }
            found.get_or_insert(c);
        }
        found.cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn model_lookup_refuses_other_projects_and_expired_target_models_when_full() {
        let root = std::env::temp_dir().join(format!(
            "pulse-model-project-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let config = crate::types::Config {
            host: "127.0.0.1".into(),
            port: 0,
            sessions_root: root.join("sessions"),
            omp_bin: root.join("must-not-spawn"),
            public_dir: None,
            token_hash: None,
            max_children: 1,
            push_store_path: root.join("push.json"),
            vapid_path: root.join("vapid.json"),
            state_dir: root.join("state"),
            home: root.clone(),
            watch_interval_ms: 250,
            ws_queue_cap: 4,
            ws_queue_bytes: 1 << 20,
            child_idle_secs: 900,
            child_unwatched_secs: 300,
            child_rss_mb: 0,
            child_lean_js: false,
            prewarm_on_attach: false,
            owner_cache_ms: 3000,
            ws_deflate_min: 4096,
            paths: Arc::new(crate::paths::Paths::default()),
            asr_python: None,
            asr_model_dir: None,
            asr_threads: 1,
            terminal: crate::types::TerminalPreference::Auto,
            saved_images: Default::default(),
        };
        // As in rpc's routing fixtures: no startup materialisation, ticker or
        // OMP runtime. The sole foreign-project child is a disposable cat.
        let manager = ChildManager {
            config: Arc::new(config),
            tx: tokio::sync::broadcast::channel(8).0,
            children: Arc::new(Mutex::new(HashMap::new())),
            opening: Arc::new(Mutex::new(HashMap::new())),
            occupied: Arc::new(AtomicUsize::new(1)),
            physical: Arc::new(registered::Registry::new()),
            admission: Mutex::new(()),
            retarget_lock: AsyncMutex::new(()),
            next_id: AtomicU64::new(0),
            next_source_id: AtomicU64::new(1),
            shutting_down: AtomicBool::new(false),
            viewers: std::sync::OnceLock::new(),
            work_children: Arc::new(Mutex::new(Vec::new())),
            extra_work: Arc::new(AtomicUsize::new(0)),
            busy_wake: Arc::new(Notify::new()),
            busy_rx: tokio::sync::watch::channel(BusyState::default()).1,
            child_added: Notify::new(),
        };
        let child = super::super::tests::stand_in_child();
        child.streaming.store(true, Ordering::SeqCst);
        lock_poisoned(&manager.children).insert("/synthetic/other-session".to_string(), child);
        let cwd = root.join("target").to_string_lossy().into_owned();
        let key = format!("get_available_models\u{0}v1\u{0}{cwd}");
        for stale in [false, true] {
            if stale {
                Catalogue {
                    dir: &manager.catalogue_dir(),
                    key: &key,
                    inputs: None,
                }
                .store(
                    0,
                    &json!({"models":[{"provider":"old","id":"removed"}]}),
                    now_ms().saturating_sub(CATALOGUE_TTL_MS),
                );
            }
            let result = tokio::time::timeout(
                Duration::from_millis(250),
                manager.catalogue_rpc(&cwd, "get_available_models"),
            )
            .await
            .expect("must refuse without querying another project");
            assert!(result.is_err());
        }
        lock_poisoned(&CATALOGUE).remove(&key);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn template_catalogue_keeps_native_commands_aliases_and_first_template() {
        let mut data = json!({"commands": [{"name": "native", "aliases": ["alias"]}]});
        merge_prompt_templates(
            &mut data,
            json!({"templates": [
                {"name": "native", "source": "prompt"},
                {"name": "alias", "source": "prompt"},
                {"name": "review", "description": "first", "input": {"hint": "arguments"}, "source": "prompt"},
                {"name": "review", "description": "shadowed", "source": "prompt"}
            ]}),
        );
        assert_eq!(data["commands"].as_array().unwrap().len(), 2);
        assert_eq!(data["commands"][0]["name"], "native");
        assert_eq!(data["commands"][1]["description"], "first");
        assert_eq!(data["commands"][1]["input"]["hint"], "arguments");
    }

    #[test]
    fn catalogue_survives_a_restart_and_serves_stale_only_when_asked() {
        let dir = std::env::temp_dir().join(format!(
            "omp-pulse-catalogue-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let key = command_key(&dir.to_string_lossy());
        let fetched = 1_000_000u64;
        let cache = Catalogue {
            dir: &dir,
            key: &key,
            inputs: Some(1),
        };
        cache.store(0, &json!({"commands": [{"name": "plan"}]}), fetched);
        // A restart empties memory; the disk copy answers.
        lock_poisoned(&CATALOGUE).remove(&key);
        assert_eq!(
            cache.lookup(true, fetched + 1_000),
            Some(json!({"commands": [{"name": "plan"}]}))
        );
        // Past the TTL it is stale: refused as fresh, served when the pool is
        // full and stale beats nothing.
        let later = fetched + CATALOGUE_TTL_MS;
        assert_eq!(cache.lookup(true, later), None);
        lock_poisoned(&CATALOGUE).remove(&key);
        assert_eq!(cache.lookup(true, later), None);
        assert_eq!(
            cache.lookup(false, later),
            Some(json!({"commands": [{"name": "plan"}]}))
        );
        // Another key never reads this file.
        assert_eq!(
            Catalogue {
                key: "other\u{0}/nowhere",
                ..cache
            }
            .lookup(false, later),
            None
        );
        lock_poisoned(&CATALOGUE).remove(&key);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn command_updates_invalidate_memory_disk_and_pre_reload_fetches_for_one_project() {
        let dir = crate::paths::testenv::scratch("catalogue-command-update");
        let project = command_key(&dir.join("project").to_string_lossy());
        let other = command_key(&dir.join("other").to_string_lossy());
        let cache = Catalogue {
            dir: &dir,
            key: &project,
            inputs: Some(1),
        };
        let unrelated = Catalogue {
            key: &other,
            ..cache
        };
        let former = json!({"commands":[{"name":"old"}]});
        let current = json!({"commands":[{"name":"new"}]});
        let revision = cache.revision();
        cache.store(revision, &former, 1_000);
        unrelated.store(0, &former, 1_000);

        invalidate_commands(&dir.join("project").to_string_lossy());
        assert_eq!(cache.lookup(true, 1_001), None);
        assert_eq!(
            cache.lookup(false, 1_001),
            None,
            "disk must not restore revoked commands"
        );
        cache.store(revision, &former, 1_002);
        assert_eq!(
            cache.lookup(true, 1_002),
            None,
            "an in-flight old reply cannot repopulate it"
        );
        assert_eq!(unrelated.lookup(true, 1_002), Some(former));
        cache.store(cache.revision(), &current, 1_003);
        assert_eq!(cache.lookup(true, 1_004), Some(current));
        lock_poisoned(&CATALOGUE).remove(&project);
        lock_poisoned(&CATALOGUE).remove(&other);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn command_catalogue_rejects_persisted_commands_after_a_plugin_change() {
        let dir = crate::paths::testenv::scratch("catalogue-plugin-change");
        let cwd = dir.join("project");
        let config = cwd.join(".omp");
        let agent = dir.join("agent");
        std::fs::create_dir_all(&config).unwrap();
        let plugin_config = config.join("plugin-overrides.json");
        std::fs::write(&plugin_config, "{}").unwrap();
        let bin = dir.join("omp");
        let key = command_key(&cwd.to_string_lossy());
        let fingerprint = || command_inputs(&bin, Some(&agent), &cwd, None);
        let mut cache = Catalogue {
            dir: &dir,
            key: &key,
            inputs: Some(fingerprint()),
        };
        cache.store(0, &json!({"commands":[{"name":"old"}]}), 1_000);
        assert!(cache.lookup(true, 1_001).is_some());

        std::fs::write(&plugin_config, "{\"plugin\":{\"enabled\":false}}").unwrap();
        cache.inputs = Some(fingerprint());
        assert!(cache.lookup(true, 1_002).is_none());
        lock_poisoned(&CATALOGUE).remove(&key);
        assert!(
            cache.lookup(false, 1_002).is_none(),
            "stale plugin disk cache after restart"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
