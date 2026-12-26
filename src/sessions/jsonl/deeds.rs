//! What an agent's shell script does, in the few words that a person would use, and
//! which of its commands put its work out into the world: a merge, a release, a deploy.
//!
//! An agent that ships in the middle of its work often does not say so, and
//! Director then told people that a change was not live an hour after it was. The
//! command that did it is in the chat's file, whatever the agent says.

use regex::Regex;
use std::sync::LazyLock;

const DEED_CHARS: usize = 70;
const NAME_CHARS: usize = 50;
/// What only stands in front of the command that is run.
const WRAPPERS: [&str; 7] = ["sudo", "env", "time", "nohup", "setsid", "exec", "timeout"];
/// Such a run changes nothing outside.
const TRIALS: [&str; 5] = ["--dry-run", "--build-only", "--help", "-h", "--delete"];
/// Programs that ship when they are told to `deploy`.
const DEPLOYERS: [&str; 18] = [
    "az",
    "bun",
    "cdk",
    "firebase",
    "fly",
    "flyctl",
    "gcloud",
    "just",
    "make",
    "netlify",
    "npm",
    "pnpm",
    "sam",
    "serverless",
    "sst",
    "vercel",
    "wrangler",
    "yarn",
];
/// What a script does around the commands that it is for.
const AROUND: [&str; 20] = [
    "[", "cd", "date", "do", "done", "echo", "else", "export", "fi", "for", "if", "mkdir",
    "printf", "read", "set", "sleep", "then", "true", "ulimit", "umask",
];
/// Commands that only show something, or make it shorter.
const LOOKS: [&str; 14] = [
    "awk", "cat", "cp", "cut", "grep", "head", "jq", "ls", "rg", "rm", "sed", "sort", "tail", "wc",
];

/// Those among the commands of a shell script, each as it would be typed.
pub(super) fn deeds(script: &str) -> Vec<String> {
    // Nearly every command of a chat ends here.
    let ships = ["deploy", "merge", "push", "publish", "release", "apply"];
    if !ships.iter().any(|word| script.contains(word)) {
        return Vec::new();
    }
    let all = commands(script);
    let shipped = all.iter().filter_map(|words| bare(words));
    shipped
        .filter(|(program, args)| ships_with(program, args))
        .map(|(program, args)| typed(program, &args, DEED_CHARS))
        .collect()
}

/// Whether the output of a script says that a command in it failed, though the script
/// did not. An agent that pipes a deploy through `tail` writes `echo "exit $?"` after
/// it, and one that the script refused was told as live.
pub(super) fn went_wrong(output: &str) -> bool {
    static SAYS: LazyLock<Regex> = LazyLock::new(|| {
        // At the start of its line: in a script that it shows, one is indented.
        let exit = r"^[^\w\s]*(real |the )?exit(ed)?( code| status| with)*\W*[1-9][0-9]*[^\w\n]*$";
        Regex::new(&format!("(?im){exit}|is not mergeable")).expect("a fixed pattern")
    });
    SAYS.is_match(output)
}

/// What a script is for: its last commands that are not only there to help.
pub(super) fn gist(script: &str) -> String {
    let all = commands(script);
    let does = all.iter().filter_map(|words| bare(words));
    let does = does.filter(|(program, args)| !AROUND.contains(program) && args[..] != ["-"]);
    let (looks, mains): (Vec<_>, Vec<_>) = does.partition(|(program, _)| LOOKS.contains(program));
    // One that only looks is named by what it looks at first.
    let named = if mains.is_empty() {
        &looks[..looks.len().min(1)]
    } else {
        &mains[mains.len().saturating_sub(3)..]
    };
    let named = named
        .iter()
        .map(|(program, args)| typed(program, args, NAME_CHARS));
    named.collect::<Vec<_>>().join(", ")
}

fn typed(program: &str, args: &[&str], max: usize) -> String {
    let words = std::iter::once(program).chain(args.iter().copied());
    let words: Vec<&str> = words.collect();
    words.join(" ").chars().take(max).collect()
}

/// The program that a command runs, by its name alone, and what it is given.
fn bare(words: &[String]) -> Option<(&str, Vec<&str>)> {
    let mut words = words.iter().map(String::as_str).peekable();
    while let Some(word) = words.peek() {
        let assigns = word
            .split_once('=')
            .is_some_and(|(name, _)| name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
        let count = word.starts_with(|c: char| c.is_ascii_digit());
        if !assigns && !count && !WRAPPERS.contains(word) {
            break;
        }
        words.next();
    }
    let program = words.next()?.rsplit('/').next()?;
    let mut args = Vec::new();
    while let Some(word) = words.next() {
        if word.ends_with(['>', '<']) {
            words.next();
        } else if !word.contains(['>', '<']) {
            args.push(word);
        }
    }
    Some((program, args))
}

fn ships_with(program: &str, args: &[&str]) -> bool {
    if args.iter().any(|arg| TRIALS.contains(arg)) {
        return false;
    }
    let begins = |with: &[&str]| args.starts_with(with);
    let mut parts = program.split(['-', '_', '.']);
    match program {
        "gh" => begins(&["pr", "merge"]) || begins(&["release", "create"]),
        "git" => begins(&["push"]) && args.iter().any(|arg| to_main(arg)),
        "kubectl" | "terraform" | "tofu" => begins(&["apply"]),
        "cargo" | "twine" => begins(&["publish"]) || begins(&["upload"]),
        _ if DEPLOYERS.contains(&program) => args
            .iter()
            .take(4)
            .any(|arg| matches!(*arg, "deploy" | "publish" | "--prod")),
        // A script of the project's own, by its name.
        _ => parts.clone().any(|part| part == "deploy") && !parts.any(|part| part == "test"),
    }
}

fn to_main(arg: &str) -> bool {
    let branch = arg.rsplit([':', '/']).next().unwrap_or(arg);
    matches!(branch, "main" | "master" | "--tags")
}

/// The simple commands of a script as their words. Quotes hold a word together
/// and a heredoc is somebody else's text; the rest of the shell does not matter
/// to what is looked for.
fn commands(script: &str) -> Vec<Vec<String>> {
    let mut all = vec![Vec::new()];
    let mut word = String::new();
    let mut quote = None;
    let mut heredoc: Option<String> = None;
    let mut rest = script.chars().peekable();
    while let Some(c) = rest.next() {
        if let Some(open) = quote {
            match c {
                _ if c == open => quote = None,
                '\\' if open == '"' => word.extend(rest.next()),
                _ => word.push(c),
            }
            continue;
        }
        match c {
            '\'' | '"' => quote = Some(c),
            // Up to the end of the line, apostrophes and all.
            '#' if word.is_empty() => while rest.next_if(|c| *c != '\n').is_some() {},
            '\\' => match rest.next() {
                Some('\n') | None => {}
                Some(next) => word.push(next),
            },
            // `2>&1` and `&>` are one word with what they are about.
            '&' if word.ends_with('>') || rest.peek() == Some(&'>') => word.push(c),
            ' ' | '\t' | '\n' | ';' | '&' | '|' | '(' | ')' | '`' => {
                if !word.is_empty() {
                    let word = std::mem::take(&mut word);
                    if let Some(end) = word.split_once("<<").map(|(_, end)| end)
                        && !end.starts_with('<')
                    {
                        heredoc = Some(end.trim_start_matches('-').to_owned());
                    } else if let Some(command) = all.last_mut() {
                        if heredoc.as_deref() == Some("") {
                            heredoc = Some(word);
                        } else {
                            command.push(word);
                        }
                    }
                }
                if !matches!(c, ' ' | '\t') && all.last().is_some_and(|last| !last.is_empty()) {
                    all.push(Vec::new());
                }
                if c == '\n'
                    && let Some(end) = heredoc.take()
                {
                    let mut line = String::new();
                    for c in rest.by_ref() {
                        if c != '\n' {
                            line.push(c);
                        } else if line.trim() == end {
                            break;
                        } else {
                            line.clear();
                        }
                    }
                }
            }
            _ => word.push(c),
        }
    }
    if let Some(command) = all.last_mut()
        && !word.is_empty()
    {
        command.push(word);
    }
    all
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_ships_is_told_from_what_only_mentions_it() {
        for (script, told) in [
            (
                "cd x && gh pr merge 50 --merge 2>&1 | tail -3; scripts/deploy/pulse-deploy.sh > /tmp/d.log 2>&1",
                &["gh pr merge 50 --merge", "pulse-deploy.sh"][..],
            ),
            (
                "timeout 600 env A=b ./deploy.sh --rollback",
                &["deploy.sh --rollback"],
            ),
            (
                "git push -q origin HEAD:main",
                &["git push -q origin HEAD:main"],
            ),
            ("npm run deploy", &["npm run deploy"]),
            ("(cd app && fly deploy)", &["fly deploy"]),
            ("cargo publish -p shop", &["cargo publish -p shop"]),
            ("git push -q -u origin feature 2>&1", &[]),
            ("git push origin --delete main", &[]),
            ("scripts/deploy/pulse-deploy.sh --build-only", &[]),
            ("scripts/deploy/deploy-parts.test.sh", &[]),
            (
                "rg deploy docs; echo 'gh pr merge 5'; cat scripts/deploy.sh",
                &[],
            ),
            ("git commit -m \"then\ngh pr merge 7\"", &[]),
            (
                "python3 - <<'E'\ngh pr merge 6\nE\ngh pr merge 7",
                &["gh pr merge 7"],
            ),
            ("cat <<- END > a.sh\n./deploy.sh\n\tEND\n", &[]),
            ("# don't stop\n./deploy.sh", &["deploy.sh"]),
        ] {
            assert_eq!(deeds(script), told, "{script}");
        }
    }

    #[test]
    fn an_exit_code_in_the_output_is_a_failure() {
        for output in [
            "Merge them first\nREAL EXIT 1",
            "exit=2\ndone",
            "[exit code 101]",
            "GraphQL: Pull Request is not mergeable (mergePullRequest)",
        ] {
            assert!(went_wrong(output), "{output}");
        }
        for output in [
            "is live, after 166 ms\nREAL EXIT 0",
            "20 passed, 0 failed",
            "  *)\n    exit 1\n    ;;",
            "  if ! ok; then exit 2",
            "",
        ] {
            assert!(!went_wrong(output), "{output}");
        }
    }

    #[test]
    fn a_script_is_named_by_what_it_is_for() {
        for (script, name) in [
            ("make test", "make test"),
            (
                "cd ~/x && git commit -q; git log -2 | cat; /tmp/cam.sh \"\" out.html 2>&1 | tail -3",
                "git commit -q, git log -2, cam.sh out.html",
            ),
            (
                "cd web; python3 - <<'E'\nprint(1)\nE\ntimeout 60 npm test -- menu > /tmp/a",
                "npm test -- menu",
            ),
            ("cd x; cat a.txt | head", "cat a.txt"),
            ("cd x", ""),
        ] {
            assert_eq!(gist(script), name, "{script}");
        }
    }
}
