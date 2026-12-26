//! `omp-pulse director`: which other computers' chats this computer's Director looks
//! after. The running daemon keeps the list, so it is the one that changes it.

use super::current_token;
use omp_pulse::cli::{self, DirectorArgs, DirectorCommand};
use omp_pulse::paths::{self, RuntimeInfo};
use omp_pulse::types::{CliOverrides, Config};
use serde_json::{Value, json};

pub fn run(args: DirectorArgs) -> Result<(), String> {
    let cfg = Config::from_layers(&CliOverrides::default())?;
    let token = current_token(&cfg)
        .ok_or("no owner credential found: run `omp-pulse setup` first (or set OMP_PULSE_TOKEN)")?;
    let daemon = paths::read_runtime(&cfg.paths)
        .ok_or("Pulse isn't running. Start it with `omp-pulse setup`.")?;
    let ask = |method: &str, path: &str, body: Value| {
        cli::ask_daemon(&daemon, &token, method, path, &body)
    };
    match args.command {
        None => list(&daemon, &token),
        Some(DirectorCommand::Add { link }) => {
            let added = ask("POST", "/api/computers", json!({ "link": link }))?;
            let computer = &added["computer"];
            let name = computer["name"].as_str().unwrap_or_default();
            println!("Director looks after the chats on {name} now, and lives here for both.");
            let jobs: Vec<&str> = computer["jobs"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            if !jobs.is_empty() {
                println!(
                    "The jobs of its own Director rest for as long: {}.",
                    jobs.join(", ")
                );
            }
            println!("To take it back, remove it here or under Settings > Devices on {name}.");
            Ok(())
        }
        Some(DirectorCommand::Remove { computer }) => {
            let gone = ask("DELETE", &format!("/api/computers/{computer}"), json!({}))?;
            println!("Director no longer sees the chats on {computer}.");
            if gone["told"] != true {
                println!(
                    "{computer} did not answer, so it does not know yet. Remove \"Director on …\" \
                     under Settings > Devices there."
                );
            }
            Ok(())
        }
    }
}

fn list(daemon: &RuntimeInfo, token: &str) -> Result<(), String> {
    let known = cli::ask_daemon(daemon, token, "GET", "/api/computers", &json!({}))?;
    if let Some(home) = known["home"]["name"].as_str() {
        println!("Director lives on {home} and looks after the chats here from there.");
        return Ok(());
    }
    let here = known["here"].as_str().unwrap_or("this computer");
    let computers = known["computers"].as_array().cloned().unwrap_or_default();
    if computers.is_empty() {
        println!(
            "Director looks after the chats on {here} alone. To add another computer, run \
             `omp-pulse pair --role control` there, and `omp-pulse director add <link>` here."
        );
        return Ok(());
    }
    println!("Director lives on {here} and looks after its chats, and those on:");
    for computer in &computers {
        let reach = match computer["reach"].as_str() {
            Some("online") => "answers",
            Some("offline") => "does not answer",
            Some("refused") => "no longer lets Director in",
            _ => "not asked yet",
        };
        println!(
            "  {}  {reach}  {}",
            computer["id"].as_str().unwrap_or_default(),
            computer["url"].as_str().unwrap_or_default()
        );
    }
    Ok(())
}
