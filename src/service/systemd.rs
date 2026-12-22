//! The systemd user manager (Linux): a unit in the user's own unit folder.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use super::{
    Definition, Installed, Manager, Process, Registered, Run, TAKEN, pairs, taken_line, taken_names,
};

const UNIT: &str = "omp-pulse.service";

pub(super) struct Systemd<'a> {
    pub run: Run<'a>,
    pub process: &'a dyn Fn(u32) -> Option<Process>,
    pub home: PathBuf,
}

impl Systemd<'_> {
    fn systemctl(&self, args: &[&str]) -> Result<String, String> {
        let args: Vec<&str> = [&["--user"], args].concat();
        let reply = (self.run)("systemctl", &args)?;
        if reply.ok {
            return Ok(reply.stdout);
        }
        let reason = reply.reason();
        // `su` and `sudo` give a shell that has no connection to the manager.
        let hint = if reason.contains(" bus") {
            "\nLog in as this user directly, not with `su` or `sudo`, and run this again."
        } else {
            ""
        };
        Err(format!(
            "`systemctl {}` failed: {reason}{hint}",
            args.join(" ")
        ))
    }

    /// Properties of the unit, or of the manager itself.
    fn show(
        &self,
        unit: Option<&str>,
        properties: &[&str],
    ) -> Result<HashMap<String, String>, String> {
        let mut args = vec!["show"];
        args.extend(unit);
        for property in properties {
            args.extend(["-p", property]);
        }
        Ok(self
            .systemctl(&args)?
            .lines()
            .filter_map(|line| line.split_once('='))
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect())
    }

    /// The user's own unit, in the folder the manager reads. The manager says
    /// which: a terminal with an `XDG_CONFIG_HOME` the manager doesn't have
    /// got its unit written where nothing ever looked.
    fn unit_file(&self) -> PathBuf {
        self.show(None, &["UnitPath"])
            .ok()
            .and_then(|manager| {
                words(manager.get("UnitPath")?)
                    .into_iter()
                    .find(|dir| dir.ends_with("/systemd/user"))
            })
            .map_or_else(|| self.home.join(".config/systemd/user"), PathBuf::from)
            .join(UNIT)
    }

    /// What every program the manager starts gets, before a unit adds its own.
    fn manager_environment(&self) -> Vec<(String, String)> {
        let text = self.systemctl(&["show-environment"]).unwrap_or_default();
        text.lines()
            .filter_map(|line| line.split_once('='))
            .map(|(name, value)| {
                // Printed for a shell: `$'…'` around anything out of the ordinary.
                let value = value
                    .strip_prefix("$'")
                    .and_then(|value| value.strip_suffix('\''))
                    .unwrap_or(value);
                (name.to_string(), value.to_string())
            })
            .collect()
    }
}

impl Manager for Systemd<'_> {
    fn registered(&self) -> Result<Option<Registered>, String> {
        let unit = self.show(
            Some(UNIT),
            &[
                "LoadState",
                "ActiveState",
                "UnitFileState",
                "MainPID",
                "FragmentPath",
                "DropInPaths",
                "Environment",
            ],
        )?;
        let get = |name: &str| unit.get(name).map_or("", String::as_str);
        if matches!(get("LoadState"), "" | "not-found") {
            return Ok(None);
        }
        let mut text = std::fs::read_to_string(get("FragmentPath")).unwrap_or_default();
        for drop_in in words(get("DropInPaths")) {
            text.push('\n');
            text.push_str(&std::fs::read_to_string(drop_in).unwrap_or_default());
        }
        let argv = exec_start(&text);
        let own = pairs(&words(get("Environment")));
        let daemon = get("MainPID")
            .parse()
            .ok()
            .filter(|pid| *pid != 0)
            .and_then(self.process);
        // A running daemon keeps the state folder it was started with, whatever
        // the unit has said since.
        let state_dir = daemon
            .as_ref()
            .and_then(|daemon| super::serve_args(&daemon.argv).state_dir);
        let env = daemon.map_or_else(
            || [own.clone(), self.manager_environment()].concat(),
            |daemon| daemon.env,
        );
        let var = |name: &str| {
            let (_, value) = env.iter().find(|(key, _)| key == name)?;
            Some(OsString::from(value))
        };
        let mut service = Registered::read(&argv, own, &taken_names(&text), &var)
            .ok_or("cannot determine base directories")?;
        if let Some(state_dir) = state_dir {
            service.state_dir = state_dir;
        }
        service.running = get("ActiveState") == "active";
        service.detail = format!("{}, {}", get("ActiveState"), get("UnitFileState"));
        Ok(Some(service))
    }

    fn install(
        &self,
        exe: &Path,
        definition: &Definition,
        current: Option<&Registered>,
    ) -> Result<Installed, String> {
        let file = self.unit_file();
        // The unit the manager uses now can be in another folder, such as one
        // for every user. The new one takes its place and keeps its lines.
        let loaded = self.show(Some(UNIT), &["FragmentPath"]).unwrap_or_default();
        let existing = [
            loaded.get("FragmentPath").map(PathBuf::from),
            Some(file.clone()),
        ]
        .into_iter()
        .flatten()
        .find_map(|path| std::fs::read_to_string(path).ok());
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)
                .map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
        }
        std::fs::write(&file, unit_text(exe, definition, existing.as_deref()))
            .map_err(|e| format!("cannot write {}: {e}", file.display()))?;

        let running = current.is_some_and(|service| service.running);
        self.systemctl(&["daemon-reload"])
            .and_then(|_| {
                if running {
                    self.systemctl(&["enable", UNIT])
                } else {
                    self.systemctl(&["enable", "--now", UNIT])
                }
            })
            .map_err(|why| format!("The service is written but didn't start.\n{why}"))?;
        Ok(Installed {
            started: !running,
            place: file.display().to_string(),
        })
    }

    fn restart(&self) -> Result<(), String> {
        self.systemctl(&["restart", UNIT]).map(drop)
    }

    fn uninstall(&self) -> Result<(), String> {
        let file = self.unit_file();
        // Fails for a unit that isn't there, and then there is nothing to stop.
        let _ = self.systemctl(&["disable", "--now", UNIT]);
        if file.is_file() {
            std::fs::remove_file(&file)
                .map_err(|e| format!("cannot remove {}: {e}", file.display()))?;
        }
        let _ = self.systemctl(&["daemon-reload"]);
        Ok(())
    }
}

/// The unit's text. An `existing` unit keeps every line that isn't Pulse's
/// own: people add `Environment=` lines to it, as the configuration page says
/// to, and writing it afresh dropped them.
fn unit_text(exe: &Path, definition: &Definition, existing: Option<&str>) -> String {
    let environment = |variables: &[(String, String)]| -> String {
        variables
            .iter()
            .map(|(name, value)| {
                // `%` starts a specifier in a unit file; doubled it is itself.
                let value = quoted(&format!("{name}={value}")).replace('%', "%%");
                format!("Environment=\"{value}\"\n")
            })
            .collect()
    };
    let mut own = taken_line(&definition.carried)
        .map(|line| format!("# {line}\n"))
        .unwrap_or_default();
    own.push_str(&environment(&definition.carried));
    // Specifiers are expanded in the program's path too: a `%` in it made a
    // unit that systemd refused to load.
    let exe = quoted(&exe.to_string_lossy()).replace('%', "%%");
    own.push_str(&format!("ExecStart=\"{exe}\""));
    for word in definition.serve.argv() {
        own.push(' ');
        own.push_str(&exec_word(&word));
    }
    own.push('\n');

    if let Some(updated) = existing.and_then(|text| with_own_lines(text, &own)) {
        return updated;
    }
    let by_hand = environment(&definition.by_hand);
    format!(
        "[Unit]\n\
         Description=omp-pulse daemon (drive desktop omp sessions from your phone)\n\
         After=network-online.target\n\
         Wants=network-online.target\n\
         \n\
         [Service]\n\
         Type=simple\n\
         {by_hand}\
         {own}\
         Restart=on-failure\n\
         RestartSec=2\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n"
    )
}

/// `text` with the lines an earlier install wrote replaced by `own`, or `None`
/// for a unit that starts nothing.
fn with_own_lines(text: &str, own: &str) -> Option<String> {
    let taken = taken_names(text);
    // Only a line of its own: one with more assignments was written by hand.
    let taken_from_terminal = |line: &str| {
        let assigned = line.strip_prefix("Environment=").map(words);
        matches!(assigned.as_deref(), Some([one])
            if one.split_once('=').is_some_and(|(name, _)| taken.iter().any(|known| known == name)))
    };
    let mut out = String::with_capacity(text.len() + own.len());
    let mut placed = false;
    let mut continued = false;
    for line in text.lines() {
        let trimmed = line.trim();
        let starts = trimmed
            .strip_prefix("ExecStart")
            .is_some_and(|rest| rest.trim_start().starts_with('='));
        if starts || continued {
            continued = line.ends_with('\\');
            if starts && !placed {
                out.push_str(own);
                placed = true;
            }
        } else if !(trimmed.contains(TAKEN) || taken_from_terminal(trimmed)) {
            out.push_str(line);
            out.push('\n');
        }
    }
    placed.then_some(out)
}

/// The program and arguments a unit starts. Drop-ins replace the line by
/// emptying it first, so the last one that says something counts.
fn exec_start(unit: &str) -> Vec<String> {
    let unit = unit.replace("\\\n", " ");
    let line = unit
        .lines()
        .filter_map(|line| {
            line.trim()
                .strip_prefix("ExecStart")?
                .trim_start()
                .strip_prefix('=')
        })
        .rfind(|line| !line.trim().is_empty())
        .unwrap_or_default();
    words(line)
        .into_iter()
        .map(|word| word.replace("%%", "%").replace("$$", "$"))
        .collect()
}

fn quoted(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}

/// One argument of `ExecStart=`, where systemd expands `%` and `$` even inside
/// quotes.
fn exec_word(word: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || "-_./:@+=,".contains(c);
    if !word.is_empty() && word.chars().all(plain) {
        return word.to_string();
    }
    format!("\"{}\"", quoted(word).replace('%', "%%").replace('$', "$$"))
}

/// Split a line the way systemd writes and reads one: at spaces, with quotes
/// around words that have some and a backslash before a special character.
fn words(line: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut quote = None;
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => word
                .get_or_insert_default()
                .extend(chars.next().map(|c| if c == 'n' { '\n' } else { c })),
            '"' | '\'' if quote.is_none() => {
                quote = Some(c);
                word.get_or_insert_default();
            }
            c if quote == Some(c) => quote = None,
            c if c.is_whitespace() && quote.is_none() => words.extend(word.take()),
            c => word.get_or_insert_default().push(c),
        }
    }
    words.extend(word);
    words
}

#[cfg(test)]
mod tests;
