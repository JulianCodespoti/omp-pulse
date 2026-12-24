//! A shell script that stands in for the omp binary: it answers one call at a
//! time, in order, and does with a session file what the test tells it to.

use super::*;
use std::os::unix::fs::PermissionsExt as _;
use std::path::PathBuf;

/// Marker files steer it. `hold-<command>` keeps that call unanswered while it
/// exists. `moves-at-<command>` holds the path of the copy it goes on in when
/// it runs that command; the copy's content is in `copy`. `held` lists the
/// sessions another omp has the lease of; without it the omp is one that has no
/// such command. Told to stop, it adds a line to its file, as omp does, or
/// takes no notice while `stubborn` exists. `/session delete` leaves it on a
/// session nobody asked for. It refuses a command while `refuses-<command>`
/// exists. It starts on model `fixture/default` at the effort `xhigh`, and as
/// omp does with a session that has nothing in it, opens one at `auto`.
///
/// It has a PATH of its own because configuration tests change the one of this
/// process while others run. Started just then it had no `cat` to read `held`
/// with, and said that nobody holds the chat.
const SCRIPT: &str = concat!(
    "#!/bin/sh\nPATH='",
    env!("PATH"),
    r#"'
here=${0%/*}
file= level=xhigh model='"provider":"fixture","id":"default"'
trap 'while [ -e "$here/stubborn" ]; do sleep 0.02; done; [ -z "$file" ] || echo "{}" >> "$file"; exit' TERM
while IFS= read -r line; do
  id=${line#*'"id":"'}; id=${id%%'"'*}
  type=${line##*'"type":"'}; type=${type%%'"'*}
  printf '%s %s\n' "$type" "$id" >> "$here/calls"
  if [ "$type" = switch_session ]; then
    file=${line#*'"sessionPath":"'}; file=${file%%'"'*}
    level=auto
  fi
  while [ -e "$here/hold-$type" ]; do sleep 0.02; done
  [ "$type" != negotiate_protocol ] || echo '{"type":"notice","level":"info","message":"Ready"}'
  if [ -e "$here/moves-at-$type" ]; then
    file=$(cat "$here/moves-at-$type")
    [ -e "$here/copy" ] && cp "$here/copy" "$file"
  fi
  if [ -e "$here/refuses-$type" ]; then
    printf '{"type":"response","id":"%s","success":false,"error":"no %s today"}\n' "$id" "$type"
    continue
  fi
  case "$type" in
  set_thinking_level) level=${line#*'"level":"'}; level=${level%%'"'*} ;;
  set_model)
    provider=${line#*'"provider":"'}; model=${line#*'"modelId":"'}
    model="\"provider\":\"${provider%%'"'*}\",\"id\":\"${model%%'"'*}\"" ;;
  esac
  slash=
  case "$line" in *'"message":"/'*) slash=',"agentInvoked":false' ;; esac
  case "$line" in *'"/session delete"'*)
    rm "$file"
    printf '{"type":"command_output","text":"Session deleted: %s"}\n' "$file"
    file="$here/sessions/-proj/fresh.jsonl" ;;
  esac
  if [ "$type" = get_session_lease ] && [ -e "$here/held" ]; then
    printf '{"type":"response","id":"%s","success":true,"data":{"held":[%s],"unknown":[]}}\n' "$id" "$(cat "$here/held")"
  elif [ "$type" = get_session_lease ]; then
    printf '{"type":"response","id":"%s","success":false,"error":"Unknown command: get_session_lease"}\n' "$id"
  else
    session=${file##*_}
    printf '{"type":"response","id":"%s","success":true,"data":{"sessionFile":"%s","sessionId":"%s","isCompacting":false,"configuredThinkingLevel":"%s","model":{%s}%s}}\n' "$id" "$file" "${session%.jsonl}" "$level" "$model" "$slash"
  fi
done
"#
);

pub(in crate::omp::child) struct Scripted {
    pub(in crate::omp::child) manager: Arc<ChildManager>,
    root: PathBuf,
}

impl Drop for Scripted {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

impl Scripted {
    pub(in crate::omp::child) fn new(tag: &str, max_children: usize) -> Self {
        // macOS keeps its temporary folder behind a link, and the registry goes
        // by the resolved path.
        let root = crate::paths::canonicalize_plain(&std::env::temp_dir()).unwrap();
        let root = root.join(crate::paths::testenv::scratch(tag).file_name().unwrap());
        let mut manager = fixture_manager();
        let config = Arc::make_mut(&mut manager.config);
        config.max_children = max_children;
        config.home = root.clone();
        config.sessions_root = root.join("sessions");
        config.state_dir = root.join("state");
        Arc::make_mut(&mut config.paths).state_dir = config.state_dir.clone();
        config.omp_bin = root.join("omp");
        std::fs::create_dir_all(root.join("sessions/-proj")).unwrap();
        std::fs::create_dir_all(&config.state_dir).unwrap();
        std::fs::write(&config.omp_bin, SCRIPT).unwrap();
        std::fs::set_permissions(&config.omp_bin, std::fs::Permissions::from_mode(0o700)).unwrap();
        // One event per call would overrun the fixture's channel.
        manager.tx = broadcast::channel(256).0;
        Self {
            manager: Arc::new(manager),
            root,
        }
    }

    /// Write a session made at `hour`, with one turn per entry id.
    pub(in crate::omp::child) fn session(
        &self,
        hour: u32,
        id: &str,
        link: Value,
        turns: &[&str],
    ) -> String {
        let path = self.path(hour, id);
        std::fs::write(&path, self.content(hour, id, link, turns)).unwrap();
        path
    }

    pub(in crate::omp::child) fn path(&self, hour: u32, id: &str) -> String {
        let name = format!("2026-09-05T{hour:02}-00-00-000Z_{id}.jsonl");
        let path = self.root.join("sessions/-proj").join(name);
        path.to_str().unwrap().to_string()
    }

    pub(in crate::omp::child) fn content(
        &self,
        hour: u32,
        id: &str,
        link: Value,
        turns: &[&str],
    ) -> String {
        let mut header = json!({"type": "session", "id": id, "cwd": self.root,
            "timestamp": format!("2026-09-05T{hour:02}:00:00.000Z")});
        for (key, value) in link.as_object().into_iter().flatten() {
            header[key] = value.clone();
        }
        let mut text = format!("{header}\n");
        for (at, entry) in turns.iter().enumerate() {
            let turn = json!({"type": "message", "id": entry,
                "timestamp": format!("2026-09-05T12:00:{at:02}.000Z"),
                "message": {"role": "user", "content": [{"type": "text", "text": entry}]}});
            text.push_str(&format!("{turn}\n"));
        }
        text
    }

    /// The next time omp runs `command` it goes on in `copy` instead.
    pub(in crate::omp::child) fn moves_at(&self, command: &str, copy: &str, content: &str) {
        std::fs::write(self.root.join("copy"), content).unwrap();
        std::fs::write(self.root.join(format!("moves-at-{command}")), copy).unwrap();
    }

    /// The folder of another project, for a chat to be moved to.
    pub(in crate::omp::child) fn other_project(&self) -> PathBuf {
        let folder = self.root.join("sessions/-other");
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }

    /// The sessions folder by another name.
    pub(in crate::omp::child) fn linked_sessions(&self) -> PathBuf {
        let link = self.root.join("linked");
        std::os::unix::fs::symlink(self.root.join("sessions"), &link).unwrap();
        link
    }

    /// omp no longer ends when it is told to.
    pub(in crate::omp::child) fn stubborn(&self) {
        std::fs::write(self.root.join("stubborn"), "").unwrap();
    }

    /// Wait until no omp of ours is left, not even one that is stopping.
    pub(in crate::omp::child) async fn gone(&self) {
        let gone = async {
            while self.manager.occupied.load(Ordering::SeqCst) != 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(20), gone)
            .await
            .expect("every agent ends");
    }

    /// Another omp has the lease of this session, or of none.
    pub(in crate::omp::child) fn held_elsewhere(&self, id: Option<&str>) {
        let ids = id.map(|id| format!("\"{id}\"")).unwrap_or_default();
        std::fs::write(self.root.join("held"), ids).unwrap();
    }

    /// omp says no to every command of this kind, or to none any more.
    pub(in crate::omp::child) fn refuse(&self, command: &str, refuse: bool) {
        let marker = self.root.join(format!("refuses-{command}"));
        match refuse {
            true => std::fs::write(marker, "").unwrap(),
            false => std::fs::remove_file(marker).unwrap(),
        }
    }

    /// The calls of these kinds that reached any omp, in order.
    pub(in crate::omp::child) fn told(&self, kinds: &[&str]) -> Vec<String> {
        let calls = std::fs::read_to_string(self.root.join("calls")).unwrap_or_default();
        calls
            .lines()
            .filter_map(|line| line.split_once(' '))
            .filter(|(kind, _)| kinds.contains(kind))
            .map(|(kind, _)| kind.to_string())
            .collect()
    }

    pub(in crate::omp::child) fn home(&self) -> &str {
        self.root.to_str().unwrap()
    }

    pub(in crate::omp::child) fn hold(&self, command: &str) {
        std::fs::write(self.root.join(format!("hold-{command}")), "").unwrap();
    }

    pub(in crate::omp::child) fn release(&self, command: &str) {
        std::fs::remove_file(self.root.join(format!("hold-{command}"))).unwrap();
    }

    /// The ids of the calls of one kind that reached any omp.
    pub(in crate::omp::child) fn calls(&self, command: &str) -> Vec<String> {
        let calls = std::fs::read_to_string(self.root.join("calls")).unwrap_or_default();
        calls
            .lines()
            .filter_map(|line| line.split_once(' '))
            .filter(|(kind, _)| *kind == command)
            .map(|(_, id)| id.to_string())
            .collect()
    }

    /// Wait until omp has read a call of this kind.
    pub(in crate::omp::child) async fn reads(&self, command: &str) {
        let read = async {
            while self.calls(command).is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(20), read)
            .await
            .unwrap_or_else(|_| panic!("omp was never sent {command}"));
    }

    pub(in crate::omp::child) async fn send(
        &self,
        session: &str,
        id: &str,
    ) -> Result<(), DispatchError> {
        send(&self.manager, session, id).await.map(drop)
    }
}
