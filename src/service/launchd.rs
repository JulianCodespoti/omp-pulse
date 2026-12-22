//! launchd (macOS): a LaunchAgent in the user's own `gui/<uid>` domain.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::{Definition, Installed, Manager, Registered, Run, taken_line, taken_names, xml_escape};

const LABEL: &str = "sh.omp.pulse";
/// How long the daemon gets to end its omp processes and let go of its port.
const STOP_LIMIT: Duration = Duration::from_secs(30);

pub(super) struct Launchd<'a> {
    pub run: Run<'a>,
    pub home: PathBuf,
    pub uid: u32,
}

impl Launchd<'_> {
    fn plist(&self) -> PathBuf {
        self.home
            .join("Library/LaunchAgents")
            .join(format!("{LABEL}.plist"))
    }

    fn domain(&self) -> String {
        format!("gui/{}", self.uid)
    }

    fn target(&self) -> String {
        format!("gui/{}/{LABEL}", self.uid)
    }

    /// What launchd says about the agent, or `None` when it hasn't loaded it.
    fn loaded(&self) -> Option<String> {
        let reply = (self.run)("launchctl", &["print", &self.target()]).ok()?;
        reply.ok.then_some(reply.stdout)
    }

    fn load(&self) -> Result<(), String> {
        // An earlier Pulse unloaded with `-w`, which leaves the agent disabled,
        // and launchd doesn't load a disabled one.
        let _ = (self.run)("launchctl", &["enable", &self.target()]);
        let plist = self.plist();
        let reply = (self.run)(
            "launchctl",
            &["bootstrap", &self.domain(), &plist.to_string_lossy()],
        )?;
        if reply.ok {
            return Ok(());
        }
        let reason = reply.reason();
        // The domain exists only while this user is logged in at the screen.
        // Over ssh to a Mac that nobody uses, the old `load -w` fallback failed
        // without a word, and setup waited for a daemon that never came.
        if reason.contains("125:") {
            return Err(format!(
                "macOS starts Pulse only while you are logged in at this Mac's own screen, and \
                 nobody is.\nIt will start by itself the next time you log in there. Until then, \
                 run `omp-pulse serve` in this terminal.\n({reason})"
            ));
        }
        Err(format!("launchd refused to start Pulse: {reason}"))
    }

    /// End the daemon and wait for it: a second one can't have the port, and
    /// launchd can't load an agent it is still unloading.
    fn unload(&self) -> Result<(), String> {
        let _ = (self.run)("launchctl", &["bootout", &self.target()]);
        let deadline = Instant::now() + STOP_LIMIT;
        while self.loaded().is_some() {
            if Instant::now() > deadline {
                return Err("launchd couldn't stop Pulse. Log out and in again.".to_string());
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        Ok(())
    }
}

/// The agent can be loaded while its program isn't running, for instance
/// because it keeps failing.
fn is_running(print: &str) -> bool {
    print.lines().any(|line| line.trim() == "state = running")
}

impl Manager for Launchd<'_> {
    fn registered(&self) -> Result<Option<Registered>, String> {
        let file = self.plist();
        if !file.is_file() {
            return Ok(None);
        }
        let path = file.to_string_lossy();
        let reply = (self.run)("plutil", &["-convert", "json", "-o", "-", &path])?;
        let plist: Value = serde_json::from_str(&reply.stdout)
            .map_err(|_| format!("cannot read {path}: {}", reply.reason()))?;
        let text = |value: &Value| value.as_str().unwrap_or_default().to_string();
        let argv: Vec<String> = plist["ProgramArguments"]
            .as_array()
            .into_iter()
            .flatten()
            .map(text)
            .collect();
        let env: Vec<(String, String)> = plist["EnvironmentVariables"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(name, value)| (name.clone(), text(value)))
            .collect();
        let listed = env.clone();
        let var = |name: &str| {
            let (_, value) = listed.iter().find(|(key, _)| key == name)?;
            Some(OsString::from(value))
        };
        let taken = taken_names(&std::fs::read_to_string(&file).unwrap_or_default());
        let mut service = Registered::read(&argv, env, &taken, &var)
            .ok_or("cannot determine base directories")?;
        let loaded = self.loaded();
        service.running = loaded.as_deref().is_some_and(is_running);
        service.detail = match loaded {
            None => "not loaded",
            Some(_) if service.running => "running",
            Some(_) => "loaded, not running",
        }
        .to_string();
        Ok(Some(service))
    }

    fn install(
        &self,
        exe: &Path,
        definition: &Definition,
        _current: Option<&Registered>,
    ) -> Result<Installed, String> {
        let file = self.plist();
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)
                .map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
        }
        std::fs::write(&file, plist_text(exe, definition))
            .map_err(|e| format!("cannot write {}: {e}", file.display()))?;
        let installed = |started| Installed {
            started,
            place: file.display().to_string(),
        };
        // launchd reads the file when it loads the agent, and loading a loaded
        // one fails. Unloading ends the daemon, so a running one is left alone.
        match self.loaded() {
            Some(print) if is_running(&print) => return Ok(installed(false)),
            Some(_) => self.unload()?,
            None => {}
        }
        self.load()?;
        Ok(installed(true))
    }

    fn restart(&self) -> Result<(), String> {
        self.unload()?;
        self.load()
    }

    fn uninstall(&self) -> Result<(), String> {
        self.unload()?;
        let file = self.plist();
        if file.is_file() {
            std::fs::remove_file(&file)
                .map_err(|e| format!("cannot remove {}: {e}", file.display()))?;
        }
        Ok(())
    }
}

fn plist_text(exe: &Path, definition: &Definition) -> String {
    let string = |text: &str| format!("<string>{}</string>\n", xml_escape(text));
    let mut out = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n<dict>\n",
    );
    out.push_str(&format!("  <key>Label</key>\n  {}", string(LABEL)));
    out.push_str("  <key>ProgramArguments</key>\n  <array>\n");
    out.push_str(&format!("    {}", string(&exe.to_string_lossy())));
    for argument in definition.serve.argv() {
        out.push_str(&format!("    {}", string(&argument)));
    }
    out.push_str("  </array>\n");
    let variables: Vec<_> = definition
        .by_hand
        .iter()
        .chain(&definition.carried)
        .collect();
    if !variables.is_empty() {
        out.push_str("  <key>EnvironmentVariables</key>\n  <dict>\n");
        if let Some(line) = taken_line(&definition.carried) {
            out.push_str(&format!("    <!-- {line} -->\n"));
        }
        for (name, value) in variables {
            out.push_str(&format!(
                "    <key>{}</key>\n    {}",
                xml_escape(name),
                string(value)
            ));
        }
        out.push_str("  </dict>\n");
    }
    out.push_str("  <key>RunAtLoad</key>\n  <true/>\n");
    out.push_str("  <key>KeepAlive</key>\n  <true/>\n");
    if let Some(state_dir) = &definition.serve.state_dir {
        for (key, name) in [
            ("StandardOutPath", "launchd.stdout.log"),
            ("StandardErrorPath", "launchd.stderr.log"),
        ] {
            let file = state_dir.join("logs").join(name);
            out.push_str(&format!(
                "  <key>{key}</key>\n  {}",
                string(&file.to_string_lossy())
            ));
        }
    }
    out.push_str("</dict>\n</plist>\n");
    out
}

#[cfg(test)]
mod tests;
