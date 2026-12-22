//! Task Scheduler (Windows): a task at this user's own logon.
//!
//! The task is registered from XML, because the flags of `schtasks` can't say
//! what a background program needs. `/SC ONLOGON` means any user's logon, which
//! only an administrator may register, so setup ended in "Access is denied" in
//! every ordinary terminal. And the defaults suit a nightly job: no start on
//! battery, an end when the charger is unplugged, and an end after three days.

use std::ffi::OsString;
use std::iter::repeat_n;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::{Definition, Installed, Manager, Registered, Run, pairs, supervisor, xml_escape};

const TASK: &str = "OmpPulse";
/// How long Windows gets to end the task.
const STOP_LIMIT: Duration = Duration::from_secs(20);
/// `SCHED_S_TASK_RUNNING`, which `schtasks` prints as the last result while a
/// task runs. The status beside it is in the language of the system.
const RUNNING: &str = "267009";

pub(super) struct TaskScheduler<'a> {
    pub run: Run<'a>,
    /// The security identifier of the account the task belongs to.
    pub user: Option<String>,
    /// Where the XML goes while `schtasks` reads it.
    pub scratch: PathBuf,
}

impl TaskScheduler<'_> {
    fn schtasks(&self, args: &[&str]) -> Result<String, String> {
        let reply = (self.run)("schtasks", args)?;
        if reply.ok {
            Ok(reply.stdout)
        } else {
            Err(reply.reason())
        }
    }

    fn is_running(&self) -> bool {
        self.schtasks(&["/Query", "/TN", TASK, "/V", "/FO", "LIST"])
            .is_ok_and(|text| text.split_whitespace().any(|word| word == RUNNING))
    }

    fn start(&self) -> Result<(), String> {
        self.schtasks(&["/Run", "/TN", TASK])
            .map(drop)
            .map_err(|why| format!("Windows didn't start the logon task {TASK}: {why}"))
    }

    /// End the running instance. Deleting a task leaves its program running,
    /// and the daemon then held the port against every later setup.
    fn stop(&self) -> Result<(), String> {
        let ended = self.schtasks(&["/End", "/TN", TASK]);
        let deadline = Instant::now() + STOP_LIMIT;
        while self.is_running() {
            if Instant::now() > deadline {
                let why = ended.err().unwrap_or_else(|| "it is still running".into());
                return Err(format!("Windows couldn't end the logon task {TASK}: {why}"));
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        Ok(())
    }
}

/// An administrator's task can't be changed or removed from an ordinary
/// terminal. Pulse's old setup only worked in an administrator's one, so that
/// is whose task an upgrade finds.
fn refused(what: &str, why: &str) -> String {
    format!(
        "Windows didn't let Pulse {what} its logon task: {why}\n\
         If the task was made in an administrator's terminal, remove it in one and then try \
         again here:\n  schtasks /Delete /TN {TASK} /F"
    )
}

impl Manager for TaskScheduler<'_> {
    fn registered(&self) -> Result<Option<Registered>, String> {
        // It fails for a task that isn't there, in the system's language.
        let Ok(xml) = self.schtasks(&["/Query", "/TN", TASK, "/XML"]) else {
            return Ok(None);
        };
        let arguments = xml
            .split_once("<Arguments>")
            .and_then(|(_, rest)| rest.split_once("</Arguments>"))
            .map_or("", |(arguments, _)| arguments);
        let words = split_arguments(&xml_unescape(arguments));
        let argv: Vec<String> = supervisor::arguments(
            std::iter::once(TASK.into()).chain(words.into_iter().map(OsString::from)),
        )
        .into_iter()
        .map(|word| word.to_string_lossy().into_owned())
        .collect();
        let env = pairs(&variables(&argv));
        // They all come from an install: a task has no place to add one by hand.
        let taken: Vec<String> = env.iter().map(|(name, _)| name.clone()).collect();
        let listed = env.clone();
        let var = |name: &str| {
            let (_, value) = listed.iter().find(|(key, _)| key == name)?;
            Some(OsString::from(value))
        };
        let mut service = Registered::read(&argv, env, &taken, &var)
            .ok_or("cannot determine base directories")?;
        service.running = self.is_running();
        service.detail = if service.running { "running" } else { "ready" }.to_string();
        Ok(Some(service))
    }

    fn install(
        &self,
        exe: &Path,
        definition: &Definition,
        current: Option<&Registered>,
    ) -> Result<Installed, String> {
        let user = self
            .user
            .as_deref()
            .ok_or("Windows didn't say which account this is, so Pulse can't add a logon task.")?;
        let file = self
            .scratch
            .join(format!("omp-pulse-task-{}.xml", std::process::id()));
        // schtasks reads UTF-16, which is what it exports.
        let xml: Vec<u8> = std::iter::once(0xfeff)
            .chain(task_xml(user, exe, definition).encode_utf16())
            .flat_map(u16::to_le_bytes)
            .collect();
        std::fs::write(&file, xml).map_err(|e| format!("cannot write {}: {e}", file.display()))?;
        let created = self.schtasks(&[
            "/Create",
            "/TN",
            TASK,
            "/XML",
            &file.to_string_lossy(),
            "/F",
        ]);
        let _ = std::fs::remove_file(&file);
        created.map_err(|why| refused("add", &why))?;
        let running = current.is_some_and(|service| service.running);
        if !running {
            self.start()?;
        }
        Ok(Installed {
            started: !running,
            place: format!("the task {TASK} in Task Scheduler"),
        })
    }

    fn restart(&self) -> Result<(), String> {
        self.stop()?;
        self.start()
    }

    fn uninstall(&self) -> Result<(), String> {
        if self.schtasks(&["/Query", "/TN", TASK]).is_err() {
            return Ok(());
        }
        self.stop()?;
        self.schtasks(&["/Delete", "/TN", TASK, "/F"])
            .map(drop)
            .map_err(|why| refused("remove", &why))
    }
}

/// The task. A user may register one for their own logon without being an
/// administrator, so both the trigger and the account name that user.
///
/// It runs the supervisor (`service run`) and not the daemon: see
/// [`super::supervisor`]. Task Scheduler's own restart only covers a start that
/// failed. The priority is the normal one; the default for a task slows its
/// disk access down.
fn task_xml(user: &str, exe: &Path, definition: &Definition) -> String {
    let mut arguments = vec!["service".to_string(), "run".to_string()];
    arguments.extend(definition.serve.argv().into_iter().skip(1));
    for (name, value) in definition.by_hand.iter().chain(&definition.carried) {
        arguments.extend(["--env".to_string(), format!("{name}={value}")]);
    }
    let arguments: Vec<String> = arguments
        .iter()
        .map(|word| quote_argument(&escaped(word)))
        .collect();
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Runs Pulse in the background while you are signed in.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>255</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{command}</Command>
      <Arguments>{arguments}</Arguments>
    </Exec>
  </Actions>
</Task>
"#,
        user = xml_escape(user),
        command = xml_escape(&exe.to_string_lossy()),
        arguments = xml_escape(&arguments.join(" ")),
    )
}

/// A word of the task's command line in ASCII, with `%` and two digits for each
/// byte of any other letter. `schtasks` prints a task in the console's code
/// page, where `ü` is a byte of its own and `日` is a `?`. A state folder under
/// such a user name came back as another folder, and setup then refused to touch
/// a service that seemed to keep its pairings elsewhere.
fn escaped(word: &str) -> String {
    let mut out = String::with_capacity(word.len());
    for byte in word.bytes() {
        if byte.is_ascii() && byte != b'%' {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// The reverse of [`escaped`].
pub(super) fn unescaped(word: &str) -> String {
    let mut bytes = Vec::with_capacity(word.len());
    let mut rest = word.as_bytes();
    while let Some((&first, tail)) = rest.split_first() {
        let code = tail
            .get(..2)
            .filter(|_| first == b'%')
            .and_then(|digits| std::str::from_utf8(digits).ok())
            .and_then(|digits| u8::from_str_radix(digits, 16).ok());
        bytes.push(code.unwrap_or(first));
        rest = if code.is_some() { &tail[2..] } else { tail };
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// The values of `--env` on a supervisor's command line.
fn variables(argv: &[String]) -> Vec<String> {
    argv.windows(2)
        .filter(|pair| pair[0] == "--env")
        .map(|pair| pair[1].clone())
        .collect()
}

fn xml_unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// One argument, written so that Windows programs read it back whole. A
/// backslash is special only in front of a quote.
fn quote_argument(argument: &str) -> String {
    if !argument.is_empty() && !argument.contains([' ', '\t', '"']) {
        return argument.to_string();
    }
    let mut out = String::from("\"");
    let mut slashes = 0;
    for c in argument.chars() {
        match c {
            '\\' => slashes += 1,
            '"' => {
                out.extend(repeat_n('\\', slashes + 1));
                slashes = 0;
            }
            _ => slashes = 0,
        }
        out.push(c);
    }
    out.extend(repeat_n('\\', slashes));
    out.push('"');
    out
}

/// The reverse of [`quote_argument`], for a whole command line.
fn split_arguments(line: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut quoted = false;
    let mut slashes = 0;
    for c in line.chars() {
        match c {
            '\\' => {
                slashes += 1;
                continue;
            }
            '"' => {
                let word = word.get_or_insert_default();
                word.extend(repeat_n('\\', slashes / 2));
                if slashes % 2 == 1 {
                    word.push('"');
                } else {
                    quoted = !quoted;
                }
            }
            c => {
                if slashes > 0 {
                    word.get_or_insert_default().extend(repeat_n('\\', slashes));
                }
                if c.is_whitespace() && !quoted {
                    words.extend(word.take());
                } else {
                    word.get_or_insert_default().push(c);
                }
            }
        }
        slashes = 0;
    }
    if slashes > 0 {
        word.get_or_insert_default().extend(repeat_n('\\', slashes));
    }
    words.extend(word);
    words
}

#[cfg(test)]
mod tests;
