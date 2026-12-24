//! Web-push notifications with a persisted device-scoped subscription store.
//!
//! VAPID keys are loaded from `~/.omp/omp-remote.vapid.json` (`{publicKey,
//! privateKey}`, base64url raw P-256 scalars — the same keypair the old
//! Bun daemon used, so existing browser subscriptions keep working). The
//! subscription store is a versioned JSON object containing one device-wide
//! list of subscriptions. Every persisted entry also carries a server-injected
//! binding (`deviceId` for a paired device or `ownerHash` for the current
//! desktop-owner credential). Legacy entries without a binding are discarded
//! during migration and are never eligible for private delivery.
//!
//! Signing and message encryption are implemented in-house — RFC 8292 VAPID
//! plus the RFC 8291/8188 `aes128gcm` content coding — because `web-push`
//! depended on `ece`, which pulls in `openssl` and cannot build for Windows
//! or musl. Everything here is pure-Rust crypto (`p256`, `hkdf`, `sha2`,
//! `aes-gcm`, `base64`, with `hmac` re-exported by `hkdf`) and the HTTP POST
//! goes through `ureq` (rustls), so `openssl-sys` stays out of the tree.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tracing::{debug, info, warn};

use crate::server::device_auth::DeviceRegistry;
use crate::types::SharedConfig;

mod alerts;
mod inbox;
mod policy;
pub mod progress;
pub mod show;
mod turns;
mod webpush;

use webpush::*;

pub use inbox::{
    AckError, AckState, BODY_MAX_BYTES, Delivery, INBOX_CAPACITY, Inbox, MAX_ID_LEN,
    MAX_SESSION_PATH_BYTES, Mode, Standing, Subscription, TITLE_MAX_BYTES, clip,
};

pub use policy::Run;

pub use alerts::{
    KIND_AGENT_END, KIND_CHILD_DIED, KIND_LINK_LOST, KIND_NEEDS_INPUT, KIND_PROMPT_FAILED,
    idle_time, session_title,
};
pub use turns::{strip_notify_markup, summarise_assistant};

/// What a Web Push is for: who is sent it, how urgent it is and how long a
/// push service holds it for a phone it cannot reach.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Purpose {
    /// Something to tell the user, still worth hearing the next morning. It
    /// used to expire after a minute, so a phone that was off or out of reach
    /// when a turn finished never heard about it.
    Alert,
    /// A silent change to a notification that a capable service worker may be
    /// showing; of no use to a phone that comes back later.
    State,
    /// A question that has been answered or read, taken back. An hour, because
    /// the phone sleeps in a pocket while its owner answers at the computer:
    /// after a minute it woke to a question nobody asks. No longer, because a
    /// push service may hold a handful of topics per phone, and an alert must
    /// not lose its place to one of these.
    Withdrawal,
}

impl Purpose {
    /// Seconds, as the `TTL` header wants them.
    fn ttl(self) -> &'static str {
        match self {
            Self::Alert => "86400",
            Self::State => "60",
            Self::Withdrawal => "3600",
        }
    }

    /// A question is what `high` is for (RFC 8030 §5.3): the agent does nothing
    /// until it is answered, and a sleeping Android phone holds a `normal`
    /// message until it next wakes. A finished turn can wait that long.
    fn urgency(self, kind: Option<&str>) -> &'static str {
        match self {
            Self::Alert if kind == Some(KIND_NEEDS_INPUT) => "high",
            Self::Alert => "normal",
            Self::State | Self::Withdrawal => "very-low",
        }
    }
}

/// How long a push that did not get through waits before each further try. The
/// first failure used to be the last, and a laptop that wakes up with a finished
/// turn has no network for some seconds.
const RETRIES: [Duration; 4] = [
    Duration::from_secs(5),
    Duration::from_secs(30),
    Duration::from_secs(120),
    Duration::from_secs(600),
];
/// A push service that asks for more patience than this is not asked again.
const LONGEST_RETRY: Duration = Duration::from_secs(3600);

/// One message, encrypted for one subscription and ready to POST.
struct Post {
    endpoint: String,
    authorization: String,
    body: Vec<u8>,
}

/// Why a message did not get through.
struct Failure {
    /// The provider's answer, if there was one.
    status: Option<u16>,
    reason: String,
    /// It may pass, and the provider asks for this much time.
    passes_after: Option<Duration>,
}

impl Post {
    /// The provider's status when it took the message.
    fn send(
        &self,
        agent: &ureq::Agent,
        purpose: Purpose,
        urgency: &str,
        topic: Option<&str>,
    ) -> Result<u16, Failure> {
        let mut request = agent
            .post(self.endpoint.as_str())
            .header("TTL", purpose.ttl())
            .header("Urgency", urgency)
            .header("Content-Encoding", "aes128gcm")
            .header("Content-Type", "application/octet-stream")
            .header("Authorization", self.authorization.as_str());
        if let Some(topic) = topic {
            request = request.header("Topic", topic);
        }
        let response = request
            .send(self.body.as_slice())
            .map_err(|error| Failure {
                status: None,
                reason: error.to_string(),
                passes_after: Some(Duration::ZERO),
            })?;
        let status = response.status();
        if status.is_success() {
            return Ok(status.as_u16());
        }
        let passes = status.as_u16() == 429 || status.is_server_error();
        // Given as a date, it is left to our own waits, which grow.
        let asked = response.headers().get("retry-after");
        let asked = asked.and_then(|asked| asked.to_str().ok()?.trim().parse().ok());
        Err(Failure {
            status: Some(status.as_u16()),
            passes_after: passes.then(|| Duration::from_secs(asked.unwrap_or(0))),
            // Because a status alone is not a reason: Apple turned away every
            // iPhone alert and the log said "403".
            reason: refusal_reason(response.into_body().into_reader())
                .unwrap_or_else(|| "not given".to_string()),
        })
    }
}

/// Current on-disk format. The previous versions had no authenticated
/// subscription owner, so they are treated as legacy and rewritten empty.
const PUSH_STORE_VERSION: u64 = 3;
/// Internal map key used while the store is in memory. It is never written
/// directly: [`persist`] serializes the versioned `{version, devices}` shape.
const DEVICE_SCOPE: &str = "__device__";
/// Server-owned metadata fields. They are stripped from browser JSON before
/// the current authenticated principal is injected.
const SUBSCRIPTION_DEVICE_ID: &str = "deviceId";
const SUBSCRIPTION_OWNER_HASH: &str = "ownerHash";
/// Capability marker the HTTP layer passes alongside a subscription: the
/// highest notification-inbox protocol the browser's service worker speaks.
const SUBSCRIPTION_INBOX_VERSION: &str = "inboxVersion";
/// The notification inbox beside the push store, in the same state directory.
const INBOX_FILE: &str = "notifications.json";
/// Stable client-facing marker for an endpoint conflict with another active
/// principal. The HTTP layer maps this to a conflict response.
pub const SUBSCRIPTION_OWNERSHIP_CONFLICT: &str =
    "subscription endpoint is bound to another active principal";

/// The HTTP layer constructs this only from its authenticated request context;
/// no client-supplied JSON participates in the binding.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PushPrincipal {
    Device(String),
    Owner,
}

/// Binding decoded from a persisted subscription.
enum StoredBinding<'a> {
    Device(&'a str),
    OwnerHash(&'a str),
}

/// Longest notification body worth showing. Android truncates a collapsed
/// notification to roughly this much anyway, and the point is to say whether
/// the reply needs you, not to reproduce it.
pub const NOTIFY_BODY_MAX: usize = 140;

fn owner_binding_from_hash(hash: &[u8; 32]) -> String {
    let mut out = String::with_capacity(hash.len() * 2);
    for byte in hash {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// VAPID signing keypair, both halves base64url (raw P-256).
struct VapidKeys {
    public_key: String,
    private_key: String,
}

/// Whether this browser may be sent a push for `purpose`. An alert always; one
/// that has nothing to tell only when its service worker knows what to do with
/// it, and only if the browser puts up with it.
///
/// Apple's does not. WebKit ends every subscription of a site at the third push
/// that shows no notification (`maxSilentPushCount`), for good and even while
/// the app is open, and nothing lowers the count. A phone that had read three
/// replies was never told anything again. A worker of version 2 therefore shows
/// a short silent note for each, which is worth it only to take back a question:
/// an iPhone that was off while it was asked and answered rang for it when it
/// came back. The rest goes when the app is opened
/// (`closeSettledNotifications` in web/src/platform/service-worker.ts).
fn takes(subscription: &Value, purpose: Purpose) -> bool {
    let endpoint = subscription["endpoint"].as_str().unwrap_or_default();
    // Apple asks senders to allow every subdomain of push.apple.com.
    let apple =
        origin_of_endpoint(endpoint).is_none_or(|origin| origin.ends_with(".push.apple.com"));
    let version = subscription[SUBSCRIPTION_INBOX_VERSION].as_u64();
    let least = match purpose {
        Purpose::Alert => return true,
        Purpose::State if apple => return false,
        Purpose::Withdrawal if apple => 2,
        Purpose::State | Purpose::Withdrawal => 1,
    };
    version.is_some_and(|version| version >= least)
}

/// Decode the server-owned subscription binding. A record must contain
/// exactly one binding field; browser JSON is untrusted and records with
/// neither (or both) are ineligible.
fn stored_binding(subscription: &Value) -> Option<StoredBinding<'_>> {
    let object = subscription.as_object()?;
    let device_id = object
        .get(SUBSCRIPTION_DEVICE_ID)
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty());
    let owner_hash = object
        .get(SUBSCRIPTION_OWNER_HASH)
        .and_then(Value::as_str)
        .filter(|hash| !hash.trim().is_empty());
    match (device_id, owner_hash) {
        (Some(id), None) => Some(StoredBinding::Device(id)),
        (None, Some(hash)) => Some(StoredBinding::OwnerHash(hash)),
        _ => None,
    }
}

/// Read the current `{version: 3, devices: [...]}` shape. Previous formats
/// had no authenticated identity and are intentionally discarded rather than
/// copied into the new store. A current record without a server binding is
/// discarded too, so a hand-edited or partially migrated file cannot bypass
/// the eligibility check.
fn parse_store(raw: &str) -> Result<(HashMap<String, Vec<Value>>, bool), String> {
    let value: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let Some(object) = value.as_object() else {
        return Err("push store must be a JSON object".to_string());
    };
    if object.get("version").and_then(Value::as_u64) != Some(PUSH_STORE_VERSION) {
        // Legacy `sessionPath -> [PushSubscription]` maps and the previous
        // device-scoped v2 list are unbound by definition. Rewriting them to
        // an empty v3 store is the clean migration and prevents old endpoints
        // from receiving private payloads after restart.
        return Ok((HashMap::new(), true));
    }
    let list = object
        .get("devices")
        .ok_or_else(|| "versioned push store missing devices".to_string())?
        .as_array()
        .ok_or_else(|| "versioned push store devices must be an array".to_string())?;
    let mut devices = Vec::with_capacity(list.len());
    let mut migrated = false;
    for subscription in list {
        let endpoint = subscription.get("endpoint").and_then(Value::as_str);
        if endpoint.is_none_or(|endpoint| endpoint.is_empty())
            || stored_binding(subscription).is_none()
        {
            migrated = true;
            continue;
        }
        // Endpoint ownership is unique. If a crash or manual edit left
        // duplicate entries, keep the last one, matching subscribe's
        // deliberate re-enrollment replacement semantics.
        if let Some(index) = devices.iter().position(|existing: &Value| {
            existing.get("endpoint").and_then(Value::as_str) == endpoint
        }) {
            devices.remove(index);
            migrated = true;
        }
        devices.push(subscription.clone());
    }
    let mut store = HashMap::new();
    if !devices.is_empty() {
        store.insert(DEVICE_SCOPE.to_string(), devices);
    }
    Ok((store, migrated))
}

fn serialise_store(store: &HashMap<String, Vec<Value>>) -> Value {
    json!({
        "version": PUSH_STORE_VERSION,
        "devices": store.get(DEVICE_SCOPE).map(Vec::as_slice).unwrap_or_default(),
    })
}

/// Held while a send is under way: see [`Push::send_in_turn`].
type Turn = Arc<tokio::sync::Mutex<()>>;

pub struct Push {
    vapid: VapidKeys,
    store: Mutex<HashMap<String, Vec<Value>>>,
    store_path: PathBuf,
    /// Live registry shared with HTTP authorization and stream revocation.
    /// Delivery consults it for every subscription rather than trusting a
    /// startup snapshot.
    devices: Arc<DeviceRegistry>,
    /// SHA-256 digest of the currently configured desktop-owner token,
    /// encoded as lowercase hex. Owner subscriptions bind to this value so a
    /// token rotation invalidates old owner destinations after restart.
    owner_binding: Option<String>,
    /// Reused across sends (clone is cheap; shares the connection pool).
    agent: ureq::Agent,
    /// The waits before each further try of a push that did not get through.
    retries: &'static [Duration],
    /// Sends under way, by subscription endpoint and topic.
    turns: Mutex<HashMap<(String, String), Turn>>,
    /// Every notification raised here lives in this inbox first; Web Push and
    /// the SSE streams only announce what it holds. See [`inbox`].
    inbox: Arc<Inbox>,
    /// What every chat's owner has reported, as far as alerts care.
    alerts: Mutex<alerts::Alerts>,
    /// How long nobody has touched this computer.
    idle: alerts::Idle,
    /// Held while that is being found out.
    asking: Arc<tokio::sync::Mutex<()>>,
}

impl Push {
    /// Compatibility view for `omp-pulse push-test`. There is one device
    /// scope now, not one row per session; returning the sentinel keeps the
    /// existing CLI's "send to all subscriptions" path working.
    pub fn subscribed_sessions(&self) -> Vec<String> {
        if self.has_device_subscription() {
            vec![DEVICE_SCOPE.to_string()]
        } else {
            Vec::new()
        }
    }

    /// Number of currently eligible subscriptions. The argument remains for
    /// source compatibility with the CLI, but subscriptions are device-scoped
    /// and therefore the count is identical for every session path.
    pub fn device_count(&self, _session_path: &str) -> usize {
        let guard = match self.store.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        guard
            .get(DEVICE_SCOPE)
            .map(|subscriptions| {
                subscriptions
                    .iter()
                    .filter(|subscription| self.subscription_eligible(subscription))
                    .count()
            })
            .unwrap_or(0)
    }

    /// Whether at least one currently eligible endpoint is registered.
    pub fn has_device_subscription(&self) -> bool {
        self.device_count("") > 0
    }

    /// Whether this authenticated principal owns an eligible endpoint. The
    /// HTTP status handler uses this instead of exposing another device's
    /// subscription state.
    pub fn has_subscription(&self, principal: &PushPrincipal) -> bool {
        let Ok(binding) = self.principal_binding(principal) else {
            return false;
        };
        let guard = match self.store.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        guard.get(DEVICE_SCOPE).is_some_and(|subscriptions| {
            subscriptions.iter().any(|subscription| {
                self.subscription_eligible(subscription)
                    && Self::binding_matches(subscription, &binding)
            })
        })
    }

    /// Resolve a request principal to the server-owned binding written to
    /// disk. Device ids are checked against the live registry here so callers
    /// cannot register a made-up or revoked identity.
    fn principal_binding(&self, principal: &PushPrincipal) -> Result<String, String> {
        match principal {
            PushPrincipal::Device(id) if !id.trim().is_empty() => {
                if self.devices.is_revoked(id) {
                    return Err("device is unknown or revoked".to_string());
                }
                Ok(id.clone())
            }
            PushPrincipal::Device(_) => Err("device identity is empty".to_string()),
            PushPrincipal::Owner => self
                .owner_binding
                .clone()
                .ok_or_else(|| "desktop owner credential is unavailable".to_string()),
        }
    }

    fn binding_matches(subscription: &Value, binding: &str) -> bool {
        match stored_binding(subscription) {
            Some(StoredBinding::Device(id)) | Some(StoredBinding::OwnerHash(id)) => id == binding,
            None => false,
        }
    }
    /// Delivery is fail-closed: only a live device identity or the exact
    /// owner-token digest captured at startup is eligible. Legacy/unbound,
    /// unknown and revoked records never reach encryption or the provider.
    fn subscription_eligible(&self, subscription: &Value) -> bool {
        match stored_binding(subscription) {
            Some(StoredBinding::Device(id)) => !self.devices.is_revoked(id),
            Some(StoredBinding::OwnerHash(hash)) => self.owner_binding.as_deref() == Some(hash),
            None => false,
        }
    }

    /// A persisted endpoint can be replaced only by its current owner or
    /// during a deliberate re-enrollment after the previous device identity
    /// has become revoked/unknown. Active-device conflicts are rejected.
    fn can_replace(
        devices: &DeviceRegistry,
        existing: &Value,
        principal: &PushPrincipal,
        binding: &str,
    ) -> bool {
        match (stored_binding(existing), principal) {
            (Some(StoredBinding::Device(existing_id)), PushPrincipal::Device(_)) => {
                existing_id == binding || devices.is_revoked(existing_id)
            }
            (Some(StoredBinding::Device(existing_id)), PushPrincipal::Owner) => {
                existing_id == binding || devices.is_revoked(existing_id)
            }
            (Some(StoredBinding::OwnerHash(_)), PushPrincipal::Owner) => true,
            // A phone must never take over an owner-bound endpoint, even when
            // the owner token has rotated and the old hash is now unknown.
            (Some(StoredBinding::OwnerHash(_)), PushPrincipal::Device(_)) => false,
            // Runtime-corrupt records are never eligible for delivery, but a
            // fresh authenticated request may safely replace one.
            (None, _) => true,
        }
    }

    /// Missing store file ⇒ empty map. Missing/invalid VAPID file ⇒ `Err`
    /// (without keys no notification can ever be signed). An unparseable
    /// store file is logged and treated as empty — the store is recoverable,
    /// unlike the keys. `idle` says how long nobody has touched the computer,
    /// if that can be told: [`idle_time`], outside tests.
    pub fn load(
        config: SharedConfig,
        devices: Arc<DeviceRegistry>,
        idle: impl Fn() -> Option<Duration> + Send + Sync + 'static,
    ) -> Result<Arc<Self>, String> {
        Self::load_with(config, devices, true, Box::new(idle))
    }

    /// [`load`](Self::load) for one-shot CLI commands (`push-test`, `setup`),
    /// which must not touch the running daemon's notification inbox.
    pub fn load_cli(
        config: SharedConfig,
        devices: Arc<DeviceRegistry>,
    ) -> Result<Arc<Self>, String> {
        Self::load_with(config, devices, false, Box::new(|| None))
    }

    fn load_with(
        config: SharedConfig,
        devices: Arc<DeviceRegistry>,
        persistent_inbox: bool,
        idle: alerts::Idle,
    ) -> Result<Arc<Self>, String> {
        let owner_binding = config.token_hash.as_ref().map(owner_binding_from_hash);
        // A missing key file is a FIRST RUN, not a fault: aborting startup here
        // meant a fresh state directory could not boot at all (hit immediately by
        // the isolated test daemon, and it would hit any new install). An
        // existing file is always reused as-is — phone subscriptions are bound to
        // the public key, so regenerating over one would silently break every
        // registered device.
        if !config.vapid_path.is_file() {
            let generated = generate_vapid_file()?;
            if let Some(parent) = config.vapid_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            fs::write(&config.vapid_path, generated).map_err(|e| {
                format!(
                    "cannot create vapid file {}: {e}",
                    config.vapid_path.display()
                )
            })?;
            tracing::info!(path = %config.vapid_path.display(),
                "generated a VAPID keypair (first run)");
        }
        let vapid_raw = fs::read_to_string(&config.vapid_path).map_err(|e| {
            format!(
                "cannot read vapid file {}: {e}",
                config.vapid_path.display()
            )
        })?;
        let vapid_json: Value = serde_json::from_str(&vapid_raw)
            .map_err(|e| format!("invalid vapid file {}: {e}", config.vapid_path.display()))?;
        let public_key = vapid_json
            .get("publicKey")
            .and_then(|v| v.as_str())
            .ok_or_else(|| {
                format!(
                    "vapid file {} missing publicKey",
                    config.vapid_path.display()
                )
            })?
            .to_string();
        let private_key = vapid_json
            .get("privateKey")
            .and_then(|v| v.as_str())
            .ok_or_else(|| {
                format!(
                    "vapid file {} missing privateKey",
                    config.vapid_path.display()
                )
            })?
            .to_string();

        let (store, migrated) = match fs::read_to_string(&config.push_store_path) {
            Ok(raw) => match parse_store(&raw) {
                Ok(parsed) => parsed,
                Err(e) => {
                    warn!(
                        path = %config.push_store_path.display(),
                        error = %e,
                        "push store unparseable, starting empty"
                    );
                    (HashMap::new(), false)
                }
            },
            Err(_) => (HashMap::new(), false), // missing store file = empty map
        };

        // Daemons keep the notification inbox on disk. One-shot CLI commands use
        // a volatile one, so they never write over (or race) the daemon's file.
        let inbox = if persistent_inbox {
            Inbox::open(config.push_store_path.with_file_name(INBOX_FILE))
        } else {
            Inbox::memory()
        };
        let push = Arc::new(Self {
            vapid: VapidKeys {
                public_key,
                private_key,
            },
            store: Mutex::new(store),
            store_path: config.push_store_path.clone(),
            devices,
            owner_binding,
            agent: provider_agent(),
            // Whoever runs a command is there to run it again.
            retries: if persistent_inbox { &RETRIES } else { &[] },
            turns: Mutex::default(),
            inbox,
            alerts: Mutex::default(),
            idle,
            asking: Arc::default(),
        });
        if migrated {
            let guard = push
                .store
                .lock()
                .map_err(|_| "push store lock poisoned during migration".to_string())?;
            if let Err(e) = push.persist(&guard) {
                warn!(
                    path = %push.store_path.display(),
                    error = %e,
                    "failed to persist migrated push store"
                );
            } else {
                info!(
                    path = %push.store_path.display(),
                    "migrated push subscriptions to authenticated bindings"
                );
            }
        }
        Ok(push)
    }

    /// The stored VAPID public key, served verbatim to the PWA so its
    /// `PushManager.subscribe` calls produce subscriptions we can sign for.
    pub fn vapid_public_key(&self) -> String {
        self.vapid.public_key.clone()
    }

    /// The notification inbox: the one place read/dismissed state, the
    /// snapshot and the streams come from.
    pub fn inbox(&self) -> &Arc<Inbox> {
        &self.inbox
    }

    /// Upsert a browser `PushSubscription` into the device-wide store,
    /// keyed by its endpoint. The binding is injected from the authenticated
    /// principal; any browser-supplied `deviceId`/`ownerHash` is discarded.
    /// A conflicting active device is rejected. A revoked/unknown previous
    /// device may be deliberately replaced for same-browser re-enrollment.
    pub fn subscribe(
        &self,
        subscription: &Value,
        principal: &PushPrincipal,
        inbox_version: Option<u64>,
    ) -> Result<(), String> {
        let binding = self.principal_binding(principal)?;
        let endpoint = subscription
            .get("endpoint")
            .and_then(Value::as_str)
            .filter(|endpoint| !endpoint.is_empty())
            .ok_or_else(|| "invalid subscription: missing endpoint".to_string())?;
        if subscription_keys(subscription).is_none() {
            return Err("invalid subscription keys".to_string());
        }

        let mut object = subscription
            .as_object()
            .cloned()
            .ok_or_else(|| "invalid subscription".to_string())?;
        object.remove(SUBSCRIPTION_DEVICE_ID);
        object.remove(SUBSCRIPTION_OWNER_HASH);
        // Capability metadata only: it selects which pushes a browser gets and
        // never grants anything. Re-sent on every subscribe, so a browser that
        // downgrades loses it.
        object.remove(SUBSCRIPTION_INBOX_VERSION);
        if let Some(version) = inbox_version {
            object.insert(SUBSCRIPTION_INBOX_VERSION.to_string(), json!(version));
        }
        match principal {
            PushPrincipal::Device(_) => {
                object.insert(
                    SUBSCRIPTION_DEVICE_ID.to_string(),
                    Value::String(binding.clone()),
                );
            }
            PushPrincipal::Owner => {
                object.insert(
                    SUBSCRIPTION_OWNER_HASH.to_string(),
                    Value::String(binding.clone()),
                );
            }
        }
        let bound = Value::Object(object);

        let mut store = self
            .store
            .lock()
            .map_err(|_| "push store lock poisoned".to_string())?;
        let subs = store.entry(DEVICE_SCOPE.to_string()).or_default();
        if let Some(index) = subs
            .iter()
            .position(|existing| existing.get("endpoint").and_then(Value::as_str) == Some(endpoint))
        {
            if !Self::can_replace(&self.devices, &subs[index], principal, &binding) {
                return Err(SUBSCRIPTION_OWNERSHIP_CONFLICT.to_string());
            }
            subs.remove(index);
        }
        subs.push(bound);
        self.persist(&store)
    }

    /// Remove an endpoint only when the authenticated principal owns it.
    /// The desktop owner may remove any endpoint as an explicitly privileged
    /// cleanup operation; device callers get an idempotent no-op for another
    /// device's endpoint rather than an ownership oracle.
    pub fn unsubscribe(&self, endpoint: &str, principal: &PushPrincipal) -> Result<(), String> {
        if endpoint.is_empty() {
            return Err("endpoint required".to_string());
        }
        let binding = self.principal_binding(principal)?;
        let owner = matches!(principal, PushPrincipal::Owner);
        let mut store = self
            .store
            .lock()
            .map_err(|_| "push store lock poisoned".to_string())?;
        let changed = if let Some(subs) = store.get_mut(DEVICE_SCOPE) {
            let before = subs.len();
            subs.retain(|subscription| {
                if subscription.get("endpoint").and_then(Value::as_str) != Some(endpoint) {
                    return true;
                }
                !owner && !Self::binding_matches(subscription, &binding)
            });
            before != subs.len()
        } else {
            false
        };
        if store
            .get(DEVICE_SCOPE)
            .is_some_and(|subscriptions| subscriptions.is_empty())
        {
            store.remove(DEVICE_SCOPE);
        }
        if changed {
            self.persist(&store)?;
        }
        Ok(())
    }

    /// Send `{title, body, sessionPath, kind, tag}` (AES-128-GCM) to every
    /// currently eligible bound subscription. `kind` is one of the
    /// [`KIND_*`](self) constants and the payload `tag` is
    /// `omp-<kind>-<hash(session_path)>`, so the service worker replaces only
    /// notifications of the same kind for the same session. Never errors:
    /// per-subscription failures are logged; 404/410 responses prune the dead
    /// subscription.
    ///
    /// INVARIANT: here and in `alerts`, a notification is recorded in the inbox
    /// (made durable) and only then sent, so a Web Push can never name one that
    /// a restart would forget. The record is also what the SSE streams carry:
    /// it comes before anything that depends on a Web Push subscription.
    pub async fn notify(&self, session_path: &str, title: &str, body: &str, kind: &str) {
        let payload = push_payload(title, body, session_path, kind, None);
        let recorded = self.inbox.record(payload.clone()).await;
        self.deliver_alert(&or_unrecorded(recorded, payload)).await;
    }

    /// Send an alert to every browser. Its record is marked as unsent until each
    /// has it or never will: the tries that were still to come used to end with
    /// the daemon, and the next one took the alert for told.
    async fn deliver_alert(&self, notification: &Value) {
        let session = notification["sessionPath"].as_str().unwrap_or_default();
        self.deliver(session, notification, Purpose::Alert).await;
        // Not worth a write per alert when all phones have the app.
        if self.has_device_subscription()
            && let Some(id) = notification["notificationId"].as_str()
            && let Err(error) = self.inbox.sent(id).await
        {
            warn!(error, "a restart may send an alert twice");
        }
    }

    /// Encrypt and POST `payload_value` to every eligible subscription. A
    /// state change goes only to those that may be sent one.
    async fn deliver(&self, session_path: &str, payload_value: &Value, purpose: Purpose) {
        let payload = match serde_json::to_vec(payload_value) {
            Ok(p) => p,
            Err(e) => {
                warn!(session_path, error = %e, "failed to serialize push payload");
                return;
            }
        };

        let subs: Vec<Value> = match self.store.lock() {
            Ok(guard) => guard.get(DEVICE_SCOPE).cloned().unwrap_or_default(),
            Err(_) => {
                warn!(session_path, "push store lock poisoned, skipping notify");
                return;
            }
        };
        if subs.is_empty() {
            return;
        }
        let vapid_key = match parse_vapid_signing_key(&self.vapid.private_key) {
            Ok(k) => k,
            Err(e) => {
                warn!(session_path, error = %e, "skipping push: bad VAPID private key");
                return;
            }
        };

        // Fan out concurrently across subscriptions so one slow or dead push
        // provider (20 s timeout) never stalls alerts to other devices.
        let mut jobs = Vec::with_capacity(subs.len());
        for sub in &subs {
            if !self.subscription_eligible(sub) {
                debug!(
                    session_path,
                    "skipping push for inactive subscription binding"
                );
                continue;
            }
            if !takes(sub, purpose) {
                continue;
            }
            // Browser `PushSubscription.toJSON()` yields {endpoint, keys:
            // {p256dh, auth}}; extra fields such as `expirationTime` are
            // ignored, exactly as the old serde `SubscriptionInfo` did.
            let (endpoint, p256dh, auth) = match subscription_keys(sub) {
                Some(v) => v,
                None => {
                    warn!(session_path, "skipping push: invalid subscription object");
                    continue;
                }
            };
            let Some(origin) = origin_of_endpoint(&endpoint) else {
                warn!(session_path, "skipping push: invalid subscription object");
                continue;
            };
            let authorization = match vapid_authorization(&vapid_key, &origin) {
                Ok(h) => h,
                Err(e) => {
                    warn!(session_path, error = %e, "skipping push: VAPID signing failed");
                    continue;
                }
            };
            let body = match encrypt_payload(&p256dh, &auth, &payload) {
                Ok(b) => b,
                Err(e) => {
                    warn!(session_path, error = %e, "skipping push: message build failed");
                    continue;
                }
            };
            let post = Post {
                endpoint,
                authorization,
                body,
            };
            jobs.push(self.send_until_through(session_path, payload_value, purpose, sub, post));
        }
        futures_util::future::join_all(jobs).await;
    }

    /// POST one message, and again after a while if the network or the push
    /// service was out.
    async fn send_until_through(
        &self,
        session_path: &str,
        payload: &Value,
        purpose: Purpose,
        sub: &Value,
        post: Post,
    ) {
        let post = Arc::new(post);
        let mut waits = self.retries.iter();
        loop {
            let sent = self.send_in_turn(session_path, payload, purpose, sub, &post);
            let Err(failure) = sent.await else { return };
            let Failure { status, reason, .. } = &failure;
            // Plain state is of no use to a phone by then.
            let asked = failure.passes_after.filter(|_| purpose != Purpose::State);
            let wait = asked
                .zip(waits.next())
                .map(|(asked, wait)| asked.max(*wait));
            let Some(wait) = wait.filter(|wait| *wait <= LONGEST_RETRY) else {
                crate::metrics::inc("push_failed");
                warn!(session_path, status, reason, "push did not get through");
                return;
            };
            crate::metrics::inc("push_retried");
            info!(session_path, status, reason, ?wait, "push is tried again");
            tokio::time::sleep(wait).await;
        }
    }

    /// POST one message, after any earlier one to the same subscription and
    /// topic, and by what is true once its turn comes. A push service keeps
    /// one message per topic for a phone that is off, so an older alert, or
    /// the withdrawal of one, arriving late would throw away the newer alert.
    async fn send_in_turn(
        &self,
        session_path: &str,
        payload: &Value,
        purpose: Purpose,
        sub: &Value,
        post: &Arc<Post>,
    ) -> Result<(), Failure> {
        let topic = topic(payload["tag"].as_str().unwrap_or_default());
        let turn = self.turn(&post.endpoint, &topic);
        let _turn = turn.lock().await;
        // An alert the inbox could not record has no id, and nothing to check.
        let standing = match payload["notificationId"].as_str() {
            Some(id) => self.inbox.standing(id),
            None => Standing {
                unread: true,
                latest: true,
            },
        };
        if purpose == Purpose::Alert && !(standing.unread && standing.latest) {
            debug!(session_path, "alert overtaken before it was sent");
            return Ok(());
        }
        // Revocation can happen while encryption is running or the turn is
        // awaited. Re-check immediately before the blocking provider call to
        // avoid sending after a registry change whenever the race is
        // observable.
        if !self.subscription_eligible(sub) {
            debug!(session_path, "subscription revoked before push send");
            return Ok(());
        }
        let agent = self.agent.clone();
        let message = Arc::clone(post);
        // Taking over the alert's topic also takes back an alert still waiting
        // for a phone that is off, unless a later one waits there by now.
        let topic = standing.latest.then_some(topic);
        let urgency = purpose.urgency(payload["kind"].as_str());
        let sent = crate::task::spawn_blocking(move || {
            message.send(&agent, purpose, urgency, topic.as_deref())
        })
        .await;
        match sent {
            Ok(Ok(status)) => {
                // Record the provider's status. "No error logged" is not
                // evidence of delivery, and after replacing the push crate
                // with an in-house RFC 8291 implementation the only way to
                // know the crypto is accepted is to see the provider's own
                // 201. Counters land in /api/status.
                crate::metrics::inc("push_sent");
                debug!(session_path, status, "push accepted by provider");
                Ok(())
            }
            // Not Found and Gone: the subscription is dead.
            Ok(Err(Failure {
                status: Some(404 | 410),
                ..
            })) => {
                // INVARIANT: never log push endpoints (capability URLs).
                info!("pruning dead push subscription");
                self.prune(&post.endpoint);
                Ok(())
            }
            Ok(Err(failure)) => Err(failure),
            Err(e) => Err(Failure {
                status: None,
                reason: e.to_string(),
                passes_after: None,
            }),
        }
    }

    /// The lock that keeps sends to `endpoint` under `topic` in order.
    fn turn(&self, endpoint: &str, topic: &str) -> Turn {
        let mut turns = self.turns.lock().unwrap_or_else(|p| p.into_inner());
        // Only sends under way are held elsewhere; the rest are history.
        turns.retain(|_, turn| Arc::strong_count(turn) > 1);
        Arc::clone(
            turns
                .entry((endpoint.to_string(), topic.to_string()))
                .or_default(),
        )
    }

    /// Tell capable service workers that notifications changed state, silently:
    /// each view goes out as `{type: "notification_state", ...Notification}`
    /// so the worker can close the matching notification. Legacy workers are
    /// never sent one, because they show every push they receive. One that a
    /// later alert has replaced is on no screen, and is left out.
    ///
    /// All at once: a push service that is out is tried again for minutes, and
    /// every other browser used to wait that long for the next one.
    pub async fn push_state(&self, views: &[Value]) {
        let on_screen = |view: &&Value| {
            let id = view["notificationId"].as_str();
            id.is_some_and(|id| self.inbox.standing(id).latest)
        };
        let views = views.iter().filter(on_screen);
        futures_util::future::join_all(views.map(|view| self.deliver_state(view))).await;
    }

    async fn deliver_state(&self, view: &Value) {
        // A question that has been read is not taken back when it is answered,
        // so this is all a sleeping phone hears of it.
        let purpose = if view["kind"] == KIND_NEEDS_INPUT {
            Purpose::Withdrawal
        } else {
            Purpose::State
        };
        let mut payload = view.clone();
        payload["type"] = json!("notification_state");
        self.deliver("notification_state", &payload, purpose).await;
    }

    fn prune(&self, endpoint: &str) {
        let mut store = match self.store.lock() {
            Ok(g) => g,
            Err(_) => {
                warn!("push store lock poisoned, cannot prune subscription");
                return;
            }
        };
        let changed = if let Some(subs) = store.get_mut(DEVICE_SCOPE) {
            let before = subs.len();
            subs.retain(|s| s.get("endpoint").and_then(|e| e.as_str()) != Some(endpoint));
            let after = subs.len();
            if subs.is_empty() {
                store.remove(DEVICE_SCOPE);
            }
            before != after
        } else {
            false
        };
        if changed && let Err(e) = self.persist(&store) {
            warn!(error = %e, "failed to persist push store after prune");
        }
    }
    /// Atomically write the versioned device store. Callers hold the store
    /// lock, so a fixed tmp name cannot collide.
    fn persist(&self, store: &HashMap<String, Vec<Value>>) -> Result<(), String> {
        let json = serde_json::to_string_pretty(&serialise_store(store))
            .map_err(|e| format!("cannot serialize push store: {e}"))?;
        write_atomic(&self.store_path, &json)
    }

    #[cfg(test)]
    /// Test helper: construct a Push with a temp dir and no VAPID file I/O
    /// beyond the temp dir. Used by unit tests that need a live broadcast
    /// without touching the real store.
    pub fn for_test() -> Arc<Self> {
        let dir = std::env::temp_dir().join(format!("omp-pulse-test-{}", rand::random::<u64>()));
        let _ = fs::create_dir_all(&dir);
        let vapid_path = dir.join("vapid.json");
        let push_store_path = dir.join("push.json");
        // Generate a valid VAPID keypair so notify doesn't fail on VAPID parse,
        // but tests that hit the SSE path don't need Web Push anyway.
        let vapid_json = generate_vapid_file().expect("vapid gen");
        let _ = fs::write(&vapid_path, vapid_json);
        let vapid_raw = fs::read_to_string(&vapid_path).unwrap();
        let vapid_json: Value = serde_json::from_str(&vapid_raw).unwrap();
        let public_key = vapid_json["publicKey"].as_str().unwrap().to_string();
        let private_key = vapid_json["privateKey"].as_str().unwrap().to_string();
        Arc::new(Self {
            vapid: VapidKeys {
                public_key,
                private_key,
            },
            store: Mutex::new(HashMap::new()),
            store_path: push_store_path,
            devices: Arc::new(
                DeviceRegistry::open(&dir.join("devices")).expect("test device registry"),
            ),
            owner_binding: Some("test-owner".to_string()),
            agent: provider_agent(),
            retries: &[],
            turns: Mutex::default(),
            inbox: Inbox::open(dir.join(INBOX_FILE)),
            alerts: Mutex::default(),
            idle: Box::new(|| None),
            asking: Arc::default(),
        })
    }
}

/// What to send for a notification: the record the inbox made of it, or the
/// bare `payload` when it could not be saved. Then no stream event and no inbox
/// id exists, and the Web Push alert goes out in its plain pre-inbox shape,
/// because a missed buzz is worse than an alert that cannot be marked read.
fn or_unrecorded(recorded: Result<Value, String>, payload: Value) -> Value {
    recorded.unwrap_or_else(|e| {
        crate::metrics::inc("notify_unrecorded");
        warn!(error = %e, "notification not recorded; sending an unrecorded push");
        payload
    })
}

/// The HTTP client for push providers. Bounded, so a dead push service cannot
/// pin a blocking thread forever; a refusal comes back as a response rather
/// than an error, because only its body says what was wrong.
fn provider_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(10)))
        .timeout_global(Some(Duration::from_secs(20)))
        .http_status_as_error(false)
        .build()
        .new_agent()
}

/// Write `contents` to `path` atomically: a tmp file in the same directory,
/// fsync, then rename over the real path, so a crash leaves the old file or
/// the new one and never a torn one. Callers serialise writers to one path.
fn write_atomic(path: &Path, contents: &str) -> Result<(), String> {
    let tmp_path = tmp_path_for(path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    // Owner-only: the state files hold push endpoints and session paths.
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut f = options
        .open(&tmp_path)
        .map_err(|e| format!("cannot create {}: {e}", tmp_path.display()))?;
    f.write_all(contents.as_bytes())
        .map_err(|e| format!("cannot write {}: {e}", tmp_path.display()))?;
    f.sync_all()
        .map_err(|e| format!("cannot sync {}: {e}", tmp_path.display()))?;
    fs::rename(&tmp_path, path).map_err(|e| {
        format!(
            "cannot rename {} -> {}: {e}",
            tmp_path.display(),
            path.display()
        )
    })
}
/// `<store>.tmp` alongside the store, guaranteeing same-filesystem rename.
fn tmp_path_for(store_path: &Path) -> PathBuf {
    let mut os = store_path.as_os_str().to_os_string();
    os.push(".tmp");
    PathBuf::from(os)
}

#[cfg(test)]
mod tests;
