//! Read-only command and model catalogues cached per project. Runtime command
//! updates and omp's settings/plugin files invalidate cached commands.
//!
//! INVARIANT: looking at a chat starts no agent. What the last agent of a
//! project said about it answers for the chats that have none; only a project
//! nothing is known of is asked, once. Every opened chat used to start an agent
//! to learn which words have a colour: 116 of the 157 agents of two days.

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

/// How long a model list without omp's speed report is reused before speed
/// discovery is tried again. Not caching it at all made a persistent report
/// failure cost one fresh omp child (~280MB, ~1 s CPU) per catalogue read:
/// the throwaway test daemon spawned one every 2-3 s while the home screen and
/// pickers opened, and the live daemon four for one project in three minutes.
const SPEEDLESS_RETRY_MS: u64 = 2 * 60 * 1000;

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

/// The extension command that says which words have a colour.
const PROMPT_CONFIG: &str = "pulse-prompt-config";

/// The commands, and with them the words that have a colour (`magicKeywords`):
/// both are the project's, and one agent says both.
fn command_key(cwd: &str) -> String {
    format!("get_available_commands\u{0}keywords-v3\u{0}{cwd}")
}

fn model_key(cwd: &str) -> String {
    format!("get_available_models\u{0}speeds-v2\u{0}{cwd}")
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

fn fetching(key: &str) -> Arc<tokio::sync::Mutex<()>> {
    Arc::clone(
        lock_poisoned(&CATALOGUE_INFLIGHT)
            .entry(key.to_string())
            .or_default(),
    )
}

fn catalogue_file(dir: &Path, key: &str) -> std::path::PathBuf {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(key.as_bytes());
    let name: String = digest[..16].iter().map(|b| format!("{b:02x}")).collect();
    dir.join(format!("{name}.json"))
}

enum CatalogueAnswer {
    Complete(Value),
    ModelsWithoutSpeedReport(Value),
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

    fn accept(&self, revision: u64, answer: CatalogueAnswer) -> Value {
        match answer {
            CatalogueAnswer::Complete(data) => {
                self.store(revision, &data, now_ms());
                data
            }
            // Keep model selection usable and retry feature discovery soon,
            // not on every read: stored as if fetched long enough ago that it
            // expires after SPEEDLESS_RETRY_MS.
            CatalogueAnswer::ModelsWithoutSpeedReport(data) => {
                let backdated = now_ms().saturating_sub(CATALOGUE_TTL_MS - SPEEDLESS_RETRY_MS);
                self.store(revision, &data, backdated);
                data
            }
        }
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

fn model_identity(model: &Value) -> Option<(&str, &str)> {
    Some((model.get("provider")?.as_str()?, model.get("id")?.as_str()?))
}

fn merge_model_speeds(data: &mut Value, speeds: &Value) {
    let (Some(models), Some(speeds)) = (
        data.get_mut("models").and_then(Value::as_array_mut),
        speeds.get("models").and_then(Value::as_array),
    ) else {
        return;
    };
    let by_identity: HashMap<_, _> = speeds
        .iter()
        .filter_map(|model| {
            let choices = model.get("speedChoices")?;
            choices
                .is_array()
                .then_some((model_identity(model)?, choices))
        })
        .collect();
    for model in models {
        if let Some(choices) = model_identity(model).and_then(|key| by_identity.get(&key)) {
            model["speedChoices"] = (*choices).clone();
        }
    }
}

impl ChildManager {
    pub(super) fn model_inputs(&self) -> u64 {
        let mut fingerprint = DefaultHasher::new();
        crate::omp::admin::cache::hash_auth_db(
            crate::paths::omp_agent_db(&self.config.home).as_deref(),
            &mut fingerprint,
        );
        // Settings (enabledModels, providers.*, tier.*) and explicit Pulse writes
        // also change which models are exposed, not only the auth SQLite DB.
        if let Ok(agent) = crate::paths::omp_agent_dir(&self.config.home) {
            for name in ["settings.json", "config.yml", "config.yaml", "models.json"] {
                let path = agent.join(name);
                path.hash(&mut fingerprint);
                std::fs::metadata(&path)
                    .ok()
                    .map(|metadata| (metadata.len(), metadata.modified().ok()))
                    .hash(&mut fingerprint);
            }
        }
        crate::omp::admin::cache::write_generation(crate::omp::admin::cache::ResourceKind::Models)
            .hash(&mut fingerprint);
        // Persisted tier capabilities must not survive switching omp builds.
        self.config.omp_bin.hash(&mut fingerprint);
        std::fs::metadata(&self.config.omp_bin)
            .ok()
            .map(|metadata| (metadata.len(), metadata.modified().ok()))
            .hash(&mut fingerprint);
        fingerprint.finish()
    }

    fn command_inputs(&self, cwd: &str) -> u64 {
        let agent = crate::paths::omp_agent_dir(&self.config.home).ok();
        command_inputs(
            &self.config.omp_bin,
            agent.as_deref(),
            Path::new(cwd),
            self.config.sessions_root.parent(),
        )
    }

    /// An agent for `cwd` starts and will say which commands there are. Whoever
    /// wants them meanwhile waits for that, unless somebody is asking already.
    pub(super) fn reserve_commands(&self, cwd: &str) -> Option<tokio::sync::OwnedMutexGuard<()>> {
        fetching(&command_key(cwd)).try_lock_owned().ok()
    }

    /// Ask an agent that has not opened a chat yet (`binding` is empty), or the
    /// one of the chat `binding`.
    pub(super) async fn learn_commands(
        &self,
        child: &Arc<Child>,
        cwd: &str,
        binding: &str,
        _fetching: tokio::sync::OwnedMutexGuard<()>,
    ) {
        let command = "get_available_commands";
        let cache = Catalogue {
            dir: &self.catalogue_dir(),
            key: &command_key(cwd),
            inputs: Some(self.command_inputs(cwd)),
        };
        if cache.lookup(true, now_ms()).is_some() {
            return;
        }
        let revision = cache.revision();
        let answer = async {
            let data = if binding.is_empty() {
                self.rpc_on(child, command, Value::Null, RPC_TIMEOUT).await
            } else {
                self.rpc_on_bound(child, binding, command, Value::Null, RPC_TIMEOUT)
                    .await
            }?;
            self.augment_catalogue(child, binding, command, data).await
        };
        match answer.await {
            Ok(answer) => drop(cache.accept(revision, answer)),
            Err(error) => debug!(cwd, %error, "an agent did not say its commands"),
        }
    }

    /// The agent of `session` announced its commands, as each does when it
    /// starts, and what was known of the project is dropped. Have it say them
    /// now: once it has ended, whoever looks at a chat there would need another
    /// one started, only to ask.
    pub async fn relearn_commands(&self, session: &str) {
        // It announces them while it opens the chat, before it is on a route.
        self.settle_open(session).await;
        let Some(child) = self.child(session) else {
            return;
        };
        if !child.speaks_for(&child.cwd) {
            return;
        }
        let asking = fetching(&command_key(&child.cwd)).lock_owned().await;
        self.learn_commands(&child, &child.cwd, session, asking)
            .await;
    }

    /// Non-spawning lookup of a fresh cached model catalogue for `cwd` (RAM or
    /// disk). Used by `/api/bootstrap` so initial hydration never boots a child.
    pub fn peek_cached_models(&self, cwd: &str) -> Option<Value> {
        let key = model_key(cwd);
        let dir = self.catalogue_dir();
        let cache = Catalogue {
            dir: &dir,
            key: &key,
            inputs: Some(self.model_inputs()),
        };
        cache.lookup(true, now_ms())
    }

    /// Drop every cached model catalogue entry in RAM and bump revisions so
    /// in-flight pre-change RPCs cannot repopulate stale lists.
    pub fn invalidate_models(&self) {
        crate::omp::admin::cache::invalidate(crate::omp::admin::cache::ResourceKind::Models);
        let mut cache = lock_poisoned(&CATALOGUE);
        for (key, slot) in cache.iter_mut() {
            if key.starts_with("get_available_models\u{0}") {
                slot.revision = slot.revision.saturating_add(1);
                slot.cached = None;
            }
        }
    }

    /// Read-only catalogues are queried without a bound session. Routing those
    /// queries through the session's exclusive child left the phone with an
    /// empty command palette and model picker when the desktop owned the file.
    /// The answer is cached per cwd and command, in memory and on disk.
    ///
    /// On a miss, reuse a live child in this project (even mid-turn), unless
    /// its model list could predate an external login. Commands that nobody can
    /// be asked for are those last heard, as long as their inputs match; an
    /// expired model catalogue is not used. Only then boot a short-lived child,
    /// if admitted.
    ///
    /// Returns the response's `data` object as-is; callers pick the field they
    /// need. Only pass commands whose answer is independent of WHICH session
    /// asks (see `CATALOGUE_RPC_COMMANDS`).
    pub async fn catalogue_rpc(&self, cwd: &str, command: &str) -> Result<Value, String> {
        let commands = command == "get_available_commands";
        let models = command == "get_available_models";
        let key = if commands {
            command_key(cwd)
        } else if models {
            model_key(cwd)
        } else {
            format!("{command}\u{0}v1\u{0}{cwd}")
        };
        let dir = self.catalogue_dir();
        let inputs = || match commands {
            true => Some(self.command_inputs(cwd)),
            false => models.then(|| self.model_inputs()),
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
        let _fetching = fetching(&key).lock_owned().await;
        cache.inputs = inputs();
        if let Some(hit) = cache.lookup(true, now_ms()) {
            metrics::inc("catalogue_cache_hit");
            return Ok(hit);
        }
        let revision = cache.revision();
        // omp's model RPC does not reload the credential pool before listing
        // models. Do not let a running session overwrite a post-login cache.
        if let Some(child) = self.live_child(|c| {
            c.speaks_for(cwd) && (!models || c.model_inputs_at_spawn == cache.inputs)
        }) {
            let binding = lock_poisoned(&child.session).clone();
            if models {
                self.refresh_models(&child, &binding, json!({})).await;
            }
            if let Ok(data) = self
                .rpc_on_bound(&child, &binding, command, Value::Null, RPC_TIMEOUT)
                .await
            {
                let answer = self
                    .augment_catalogue(&child, &binding, command, data)
                    .await?;
                metrics::inc("catalogue_from_live_child");
                return Ok(cache.accept(revision, answer));
            }
        }
        // What the last agent here said holds until something it was made from
        // changes (`inputs`), however long ago that was. The next agent that
        // starts in this project says it again.
        if commands && let Some(known) = cache.lookup(false, now_ms()) {
            metrics::inc("catalogue_stale_hit");
            return Ok(known);
        }
        let fetched = match self.try_reserve(None).await {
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
                    self.augment_catalogue(&child, "", command, data).await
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
        match fetched {
            Some(Ok(answer)) => {
                metrics::inc("catalogue_fetched");
                Ok(cache.accept(revision, answer))
            }
            Some(Err(error)) => Err(error),
            None => Err(self.busy_error()),
        }
    }

    /// The words that have a colour in the chats of `cwd`, for one that has no
    /// agent to say it (`PhoneControl::PromptConfig` asks one that has).
    pub async fn prompt_config_at_rest(&self, cwd: &str) -> Result<Value, String> {
        let mut known = self.catalogue_rpc(cwd, "get_available_commands").await?;
        match known.get_mut("magicKeywords").map(Value::take) {
            Some(keywords @ Value::Array(_)) => Ok(json!({ "magicKeywords": keywords })),
            _ => Err("The prompt configuration of this project is not known.".to_string()),
        }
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
        let reserved = self
            .try_reserve(None)
            .await
            .ok_or_else(|| self.busy_error())?;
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

    /// Add read-only metadata omitted by the native RPCs.
    async fn augment_catalogue(
        &self,
        child: &Arc<Child>,
        binding: &str,
        command: &str,
        mut data: Value,
    ) -> Result<CatalogueAnswer, String> {
        if data.is_null() {
            data = json!({});
        }
        if command == "get_available_models" {
            if data
                .get("models")
                .and_then(Value::as_array)
                .is_some_and(|models| !models.is_empty())
            {
                match self
                    .extension_call(
                        child,
                        binding,
                        "pulse-model-speed-catalogue",
                        json!({}),
                        RPC_TIMEOUT,
                    )
                    .await
                {
                    Ok(speeds) => merge_model_speeds(&mut data, &speeds),
                    Err(error) => {
                        debug!(%error, "model catalogue has no confirmed speed choices");
                        return Ok(CatalogueAnswer::ModelsWithoutSpeedReport(data));
                    }
                }
            }
            return Ok(CatalogueAnswer::Complete(data));
        }
        // Native command discovery omits prompt templates. The owner must
        // advertise the exact metadata command before we can use it.
        if command != "get_available_commands"
            || !extension::catalogue_has_command(&data, "pulse-command-templates")
        {
            return Ok(CatalogueAnswer::Complete(data));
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
        // The commands are of use without it, so its failure is not theirs.
        if extension::catalogue_has_command(&data, PROMPT_CONFIG) {
            match self
                .extension_call(child, binding, PROMPT_CONFIG, json!({}), RPC_TIMEOUT)
                .await
            {
                Ok(mut config) => data["magicKeywords"] = config["magicKeywords"].take(),
                Err(error) => debug!(%error, "an agent did not say its magic keywords"),
            }
        }
        Ok(CatalogueAnswer::Complete(data))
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
    async fn expired_models_are_refused_and_expired_commands_are_kept() {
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
            child_recent_secs: 0,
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
            previews: Default::default(),
        };
        // As in rpc's routing fixtures: no startup materialisation, ticker or
        // OMP runtime. The sole foreign-project child is a disposable cat.
        let manager = ChildManager {
            chosen_cap: AtomicUsize::new(0),
            config: Arc::new(config),
            tx: tokio::sync::broadcast::channel(8).0,
            children: Arc::new(Mutex::new(HashMap::new())),
            opening: Arc::new(Mutex::new(HashMap::new())),
            occupied: Arc::new(AtomicUsize::new(1)),
            physical: Arc::new(registered::Registry::new()),
            admission: Mutex::new(()),
            retarget_lock: AsyncMutex::new(()),
            fresh: Mutex::new(Vec::new()),
            spare: Mutex::default(),
            held: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(0),
            next_source_id: AtomicU64::new(1),
            shutting_down: AtomicBool::new(false),
            handing_over: AtomicBool::new(false),
            viewers: std::sync::OnceLock::new(),
            work_children: Arc::new(Mutex::new(Vec::new())),
            extra_work: Arc::new(AtomicUsize::new(0)),
            busy_wake: Arc::new(Notify::new()),
            busy_rx: tokio::sync::watch::channel(BusyState::default()).1,
            child_added: Notify::new(),
            director_token: Mutex::default(),
            director_loopback: std::sync::OnceLock::new(),
        };
        let child = super::super::tests::stand_in_child();
        child.streaming.store(true, Ordering::SeqCst);
        lock_poisoned(&manager.children).insert("/synthetic/other-session".to_string(), child);
        let cwd = root.join("target").to_string_lossy().into_owned();
        let key = model_key(&cwd);
        for stale in [false, true] {
            if stale {
                Catalogue {
                    dir: &manager.catalogue_dir(),
                    key: &key,
                    inputs: Some(manager.model_inputs()),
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
        let mut stale_child = super::super::tests::stand_in_child();
        {
            let child = Arc::get_mut(&mut stale_child).unwrap();
            child.cwd = cwd.clone();
            child.model_inputs_at_spawn = Some(manager.model_inputs() ^ 1);
            child.streaming.store(true, Ordering::SeqCst);
        }
        lock_poisoned(&manager.children).clear();
        lock_poisoned(&manager.children).insert("/synthetic/same-project".into(), stale_child);
        let result = tokio::time::timeout(
            Duration::from_millis(250),
            manager.catalogue_rpc(&cwd, "get_available_models"),
        )
        .await
        .expect("must not query a stale live child");
        assert_eq!(result.unwrap_err(), manager.busy_error());
        lock_poisoned(&CATALOGUE).remove(&key);

        // Commands nobody can be asked for are those last heard, however old:
        // with a free place, looking at a chat after half an hour started an
        // agent to hear the same again. (Its start would fail here.)
        lock_poisoned(&manager.children).clear();
        manager.occupied.store(0, Ordering::SeqCst);
        let key = command_key(&cwd);
        Catalogue {
            dir: &manager.catalogue_dir(),
            key: &key,
            inputs: Some(manager.command_inputs(&cwd)),
        }
        .store(
            0,
            &json!({"commands": [], "magicKeywords": [{"id": "ultrathink"}]}),
            now_ms().saturating_sub(10 * CATALOGUE_TTL_MS),
        );
        assert_eq!(
            manager.prompt_config_at_rest(&cwd).await.unwrap(),
            json!({"magicKeywords": [{"id": "ultrathink"}]})
        );
        lock_poisoned(&CATALOGUE).remove(&key);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn speed_catalogue_enriches_only_exact_available_models() {
        let mut data = json!({"models": [
            {"provider": "relay", "id": "shared", "name": "Relay"},
            {"provider": "other", "id": "shared"},
            {"provider": "relay", "id": "broken"}
        ]});
        merge_model_speeds(
            &mut data,
            &json!({"models": [
                {"provider": "relay", "id": "shared", "speedChoices": ["std", "slow"]},
                {"provider": "relay", "id": "absent", "speedChoices": ["std", "fast"]},
                {"provider": "relay", "id": "broken", "speedChoices": "fast"}
            ]}),
        );
        assert_eq!(
            data,
            json!({"models": [
                {"provider": "relay", "id": "shared", "name": "Relay", "speedChoices": ["std", "slow"]},
                {"provider": "other", "id": "shared"},
                {"provider": "relay", "id": "broken"}
            ]})
        );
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
    fn a_model_list_without_its_speed_report_is_reused_briefly() {
        let dir = crate::paths::testenv::scratch("catalogue-speedless");
        std::fs::create_dir_all(&dir).unwrap();
        let cache = Catalogue {
            dir: &dir,
            key: "get_available_models\u{0}speedless",
            inputs: Some(7),
        };
        let data = json!({"models": [{"id": "m"}]});
        let now = now_ms();
        let answer = cache.accept(
            cache.revision(),
            CatalogueAnswer::ModelsWithoutSpeedReport(data.clone()),
        );
        assert_eq!(answer, data);
        assert_eq!(
            cache.lookup(true, now + 1_000),
            Some(data),
            "reused, not one child per read"
        );
        assert_eq!(
            cache.lookup(true, now + SPEEDLESS_RETRY_MS + 1_000),
            None,
            "speed discovery is retried after the short window"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn model_catalogue_rejects_pre_login_answers_after_a_wal_commit_or_checkpoint() {
        let dir = crate::paths::testenv::scratch("catalogue-model-auth");
        let db = dir.join("agent.db");
        let wal = dir.join("agent.db-wal");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&db, "before login").unwrap();
        std::fs::write(&wal, "").unwrap();
        let fingerprint = || {
            let mut hasher = DefaultHasher::new();
            crate::omp::admin::cache::hash_auth_db(Some(&db), &mut hasher);
            Some(hasher.finish())
        };
        let before = fingerprint();
        let populated = "get_available_models\u{0}populated";
        let empty = "get_available_models\u{0}empty";
        let cache = |key: &'static str, inputs| Catalogue {
            dir: &dir,
            key,
            inputs,
        };
        for (key, data) in [
            (populated, json!({"models": [{"id": "existing"}]})),
            (empty, json!({"models": []})),
        ] {
            cache(key, before).store(0, &data, 1_000);
            assert_eq!(cache(key, before).lookup(true, 1_001), Some(data));
        }

        // The login commits while an existing omp connection holds the WAL
        // open. The DB file itself has not changed.
        std::fs::write(&wal, "credential commit").unwrap();
        let after = fingerprint();
        for key in [populated, empty] {
            assert_eq!(cache(key, after).lookup(true, 1_002), None);
            lock_poisoned(&CATALOGUE).remove(key);
            assert_eq!(cache(key, after).lookup(false, 1_002), None);
        }

        // A subsequent checkpoint must not restore the pre-login answers.
        std::fs::write(&db, "after a credential commit").unwrap();
        std::fs::remove_file(&wal).unwrap();
        let checkpointed = fingerprint();
        for key in [populated, empty] {
            assert_eq!(cache(key, checkpointed).lookup(true, 1_003), None);
            let refreshed = json!({"models": [{"id": "claude"}]});
            cache(key, checkpointed).store(0, &refreshed, 1_004);
            lock_poisoned(&CATALOGUE).remove(key);
            assert_eq!(
                cache(key, checkpointed).lookup(true, 1_005),
                Some(refreshed)
            );
            lock_poisoned(&CATALOGUE).remove(key);
        }
        std::fs::remove_dir_all(dir).unwrap();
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
