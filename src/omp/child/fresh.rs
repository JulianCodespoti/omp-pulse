//! New chats: named here, shown at once, and opened by an agent when somebody
//! writes in them.
//!
//! WHY the daemon names them: a new chat used to be whatever file omp said it
//! was on after a boot, so the phone waited for that boot (0.9 to 10.6 s from
//! the tap on Send, measured on the owner's phone), and with every agent busy
//! there was no chat to hold the message for.
//!
//! The difference between a chat that has no file yet and one that is gone
//! matters: told to open a file that is not there, omp starts an empty session
//! under that name, and a chat that was deleted or moved seemed to have lost
//! everything.

use super::*;
use crate::sessions::{branch, jsonl};
use serde::{Deserialize, Serialize};
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};

/// More than all the phones of one person hold at once. A name costs nothing
/// until it is used.
const MAX_FRESH: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartModel {
    pub provider: String,
    pub id: String,
}

/// What the first turn of a new chat runs on, where that is not omp's default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StartWith {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<StartModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    /// Only with a model: speeds differ from one to the next.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FreshChat {
    file: String,
    cwd: String,
    /// The folder that the phone chose, where `cwd` is a worktree made from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chosen: Option<String>,
    #[serde(default)]
    start: StartWith,
    /// omp refused `start`. Only somebody who sends something tries it again.
    #[serde(skip)]
    refused: bool,
}

fn list_file(state_dir: &Path) -> PathBuf {
    state_dir.join("new-chats.json")
}

/// The names given out before a restart: a phone in a pocket still has one, and
/// writes to it.
pub(super) fn load(state_dir: &Path) -> Vec<FreshChat> {
    let mut chats: Vec<FreshChat> = std::fs::read(list_file(state_dir))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    // A daemon from before this list opens such a chat and leaves it here. After
    // an update its next message would have been put back on its first model.
    chats.retain(|chat| !has_begun(&chat.file));
    chats
}

/// Whether something was said in it. What omp notes as it opens a file is short.
fn has_begun(file: &str) -> bool {
    let mut start = Vec::new();
    std::fs::File::open(file)
        .and_then(|file| file.take(256 * 1024).read_to_end(&mut start))
        .is_ok()
        && String::from_utf8_lossy(&start).contains(r#""type":"message""#)
}

fn save(state_dir: &Path, chats: &[FreshChat]) {
    let path = list_file(state_dir);
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    // Not synced to the disk: a name lost with the power is asked for again.
    let saved = serde_json::to_vec(chats)
        .map_err(std::io::Error::other)
        .and_then(|bytes| std::fs::write(&tmp, bytes))
        .and_then(|()| std::fs::rename(&tmp, &path));
    if let Err(error) = saved {
        let _ = std::fs::remove_file(&tmp);
        warn!(%error, "could not keep the names of new chats");
    }
}

impl ChildManager {
    /// Name a new chat in `cwd`. `chosen` is the folder that the phone chose, if
    /// `cwd` was made from it.
    pub fn name_chat(&self, cwd: &str, chosen: Option<&str>, start: StartWith) -> String {
        self.add_fresh(FreshChat {
            file: self.new_file(&self.session_dir(cwd)),
            cwd: cwd.to_string(),
            chosen: chosen.map(str::to_string),
            start,
            refused: false,
        })
    }

    /// Name a new conversation of the Director. It has its file at once: the one
    /// before it is over, also if nobody says anything in this one.
    pub fn name_director(&self) -> String {
        self.name_hidden(&jsonl::director_session_dir(&self.config.sessions_root))
    }

    /// Name the conversation of one run of a job that Director repeats.
    pub fn name_job_run(&self) -> String {
        self.name_hidden(&jsonl::job_runs_dir(&self.config.sessions_root))
    }

    fn name_hidden(&self, folder: &Path) -> String {
        let cwd = self.config.home.to_string_lossy().into_owned();
        let file = self.add_fresh(FreshChat {
            file: self.new_file(folder),
            cwd,
            chosen: None,
            start: StartWith::default(),
            refused: false,
        });
        if let Err(error) = self.write_fresh(&file) {
            warn!(%error, "a new Director conversation has no file yet");
        }
        file
    }

    /// Let a phone keep the name `held` that it was given and has not used, for a
    /// chat in the folder `chosen`. What it should start with may have changed.
    pub fn keep_name(&self, held: &str, chosen: &str, start: &StartWith) -> bool {
        if self.has_child(held) {
            return false;
        }
        let mut fresh = lock_poisoned(&self.fresh);
        let Some(at) = fresh.iter().position(|chat| {
            chat.file == held && chat.chosen.as_ref().unwrap_or(&chat.cwd) == chosen
        }) else {
            return false;
        };
        // Again the newest, so that others do not push it out.
        let mut chat = fresh.remove(at);
        chat.start = start.clone();
        chat.refused = false;
        fresh.push(chat);
        save(&self.config.state_dir, &fresh);
        true
    }

    fn add_fresh(&self, chat: FreshChat) -> String {
        let mut fresh = lock_poisoned(&self.fresh);
        let file = chat.file.clone();
        if fresh.len() >= MAX_FRESH {
            fresh.remove(0);
        }
        fresh.push(chat);
        save(&self.config.state_dir, &fresh);
        file
    }

    fn new_file(&self, folder: &Path) -> String {
        // The name is the real one, and a folder that is not there has none.
        // Where it cannot be made, `write_fresh` says so.
        let _ = std::fs::create_dir_all(folder);
        let (timestamp, id) = branch::new_identity();
        let file = folder.join(branch::file_name(&timestamp, &id));
        follow::canonical(&file.to_string_lossy())
    }

    /// Chats that the daemon before this one named. It went on doing so after
    /// this one had read the list.
    #[cfg(unix)]
    pub(super) fn take_fresh(&self, named: Vec<(String, String)>) {
        let mut fresh = lock_poisoned(&self.fresh);
        *fresh = load(&self.config.state_dir);
        for (file, cwd) in named {
            if !fresh.iter().any(|chat| chat.file == file) {
                fresh.push(FreshChat {
                    file,
                    cwd,
                    chosen: None,
                    start: StartWith::default(),
                    refused: false,
                });
            }
        }
    }

    #[cfg(unix)]
    pub(super) fn fresh_names(&self) -> Vec<(String, String)> {
        lock_poisoned(&self.fresh)
            .iter()
            .map(|chat| (chat.file.clone(), chat.cwd.clone()))
            .collect()
    }

    fn fresh<T>(&self, session: &str, read: impl FnOnce(&FreshChat) -> T) -> Option<T> {
        lock_poisoned(&self.fresh)
            .iter()
            .find(|chat| chat.file == session)
            .map(read)
    }

    /// The chat has an agent that writes it, or is gone.
    pub(super) fn forget_fresh(&self, session: &str) {
        let mut fresh = lock_poisoned(&self.fresh);
        let before = fresh.len();
        fresh.retain(|chat| chat.file != session);
        if fresh.len() != before {
            save(&self.config.state_dir, &fresh);
        }
    }

    /// The folder of a chat that no agent has opened yet.
    pub(super) fn fresh_cwd(&self, session: &str) -> Option<String> {
        self.fresh(session, |chat| chat.cwd.clone())
    }

    /// Whether a chat was named here and no agent has opened it yet.
    pub fn is_fresh(&self, session: &str) -> bool {
        self.fresh(session, |_| ()).is_some()
    }

    fn starts_with(&self, session: &str) -> Option<StartWith> {
        self.fresh(session, |chat| chat.start.clone())
    }

    /// The model and the effort that a new chat will start with, for a phone that
    /// shows it before an agent can say. Fields as in omp's `get_state`.
    pub fn fresh_model(&self, session: &str) -> Option<Value> {
        let start = self.starts_with(session)?;
        let mut state = json!({});
        if let Some(model) = &start.model {
            state["model"] = json!(model);
        }
        if let Some(level) = &start.thinking_level {
            state["configuredThinkingLevel"] = json!(level);
        }
        Some(state)
    }

    /// Somebody chose something else in the chat itself, before an agent opened it.
    /// It takes the place of what the chat was to start with: an agent sets that
    /// first, and would go on refusing what was refused. Returns what to go back to
    /// if there is no agent to tell, as the phone then says that nothing changed.
    pub(super) fn choose(
        &self,
        session: &str,
        command: &str,
        params: &Value,
    ) -> Option<[StartWith; 2]> {
        let text = |key: &str| params[key].as_str().map(str::to_string);
        let mut fresh = lock_poisoned(&self.fresh);
        let chat = fresh.iter_mut().find(|chat| chat.file == session)?;
        let before = chat.start.clone();
        let start = &mut chat.start;
        match command {
            "set_model" => {
                let (provider, id) = (text("provider")?, text("modelId")?);
                start.model = Some(StartModel { provider, id });
                start.speed = None;
                start.thinking_level = text("thinkingLevel").or(start.thinking_level.take());
            }
            "set_thinking_level" => start.thinking_level = text("level"),
            "pulse-set-model-speed" => start.speed = None,
            _ => return None,
        }
        chat.refused = false;
        let after = chat.start.clone();
        save(&self.config.state_dir, &fresh);
        Some([before, after])
    }

    pub(super) fn take_back(&self, session: &str, choice: Option<[StartWith; 2]>) {
        let Some([before, after]) = choice else {
            return;
        };
        let mut fresh = lock_poisoned(&self.fresh);
        // Unless they have chosen again since.
        if let Some(chat) = fresh
            .iter_mut()
            .find(|chat| chat.file == session && chat.start == after)
        {
            chat.start = before;
            save(&self.config.state_dir, &fresh);
        }
    }

    /// Give a new chat its file, under the name and the id that the phone knows.
    /// omp would make the file as well, but with an id of its own.
    ///
    /// Done as soon as anything uses the chat, not when it has an agent: its first
    /// message can wait an hour for one, and a chat without a file is in no list and
    /// has no folder to show.
    pub fn write_fresh(&self, session: &str) -> Result<(), String> {
        let path = Path::new(session);
        let Some(cwd) = self.fresh_cwd(session) else {
            return Ok(());
        };
        if path.exists() {
            return Ok(());
        }
        let made = branch::made_at(path)
            .ok_or_else(|| "this chat has no name that omp knows".to_string())?;
        let id = jsonl::session_id(path);
        let header =
            json!({"type": "session", "version": 3, "id": id, "timestamp": made, "cwd": cwd});
        // INVARIANT: never over a file that is there. Its writer would lose it.
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .and_then(|mut file| {
                file.write_all(format!("{header}\n").as_bytes())
                    // Without its header the chat would go on in the home folder.
                    .inspect_err(|_| drop(std::fs::remove_file(path)))
            })
            .map_err(|error| format!("cannot create the chat: {error}"))
    }

    /// Whether the chat has yet to be told what it starts with.
    pub(super) fn owes_start(&self, chat: &Chat) -> bool {
        self.fresh(chat.file(), |fresh| !fresh.refused || chat.may_copy())
            .unwrap_or(false)
    }

    /// Set what the phone chose for a new chat, before anything is sent to it.
    /// The caller holds the chat's opening, so no message gets ahead of this.
    pub(super) async fn begin(&self, chat: &Chat, ready: &Ready) -> Result<(), String> {
        let Some(start) = self.starts_with(chat.file()) else {
            return Ok(());
        };
        match self.apply_start(ready, &start).await {
            Ok(()) => {
                self.forget_fresh(chat.file());
                Ok(())
            }
            Err(error) => {
                if let Some(fresh) = lock_poisoned(&self.fresh)
                    .iter_mut()
                    .find(|fresh| fresh.file == chat.file())
                {
                    fresh.refused = true;
                }
                // The message says what is wrong. The chat can still be read,
                // renamed and deleted.
                if chat.may_copy() { Err(error) } else { Ok(()) }
            }
        }
    }

    async fn apply_start(
        &self,
        Ready { child, session }: &Ready,
        start: &StartWith,
    ) -> Result<(), String> {
        if let Some(StartModel { provider, id }) = &start.model {
            let params = json!({"provider": provider, "modelId": id});
            self.set_model(child, session, params).await?;
        }
        if let Some(level) = &start.thinking_level {
            self.rpc_on_bound(
                child,
                session,
                "set_thinking_level",
                json!({"level": level}),
                rpc_timeout("set_thinking_level"),
            )
            .await?;
        }
        // omp takes the nearest level that the model has, and the chat shows which.
        if let Some(model) = &start.model {
            let state = self
                .rpc_on_bound(child, session, "get_state", Value::Null, GET_STATE_TIMEOUT)
                .await?;
            if state["model"]["provider"] != json!(model.provider)
                || state["model"]["id"] != json!(model.id)
            {
                return Err("The session did not apply the requested model.".to_string());
            }
        }
        if let (Some(model), Some(speed)) = (&start.model, &start.speed) {
            let params = json!({"provider": model.provider, "modelId": model.id, "speed": speed});
            let reply = self
                .extension_call(
                    child,
                    session,
                    "pulse-set-model-speed",
                    params,
                    EXTENSION_TIMEOUT,
                )
                .await?;
            let set = &reply["modelSpeed"];
            if set["provider"] != json!(model.provider)
                || set["modelId"] != json!(model.id)
                || set["configured"] != json!(speed)
            {
                return Err("The agent did not confirm the requested speed option.".to_string());
            }
        }
        Ok(())
    }
}

/// The effort a person set, or omp's default. Auto and what it resolves to
/// differ, and an omp before 19 has only the second.
pub(super) fn thinking_of(state: &Value) -> Option<&str> {
    state["configuredThinkingLevel"]
        .as_str()
        .or_else(|| state["thinkingLevel"].as_str())
}

// The tests drive a real process through a script.
#[cfg(all(test, unix))]
mod tests;
