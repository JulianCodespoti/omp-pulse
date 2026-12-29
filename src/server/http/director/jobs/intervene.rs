//! Reserve one fixed intervention before the extension uses the normal delivery path.
use super::*;
use crate::server::director_brief;
use crate::server::director_jobs::supervision::eligible;

fn target<'a>(
    chats: &'a [director_brief::Chat],
    id: &str,
) -> Result<&'a director_brief::Chat, String> {
    let mut matching = chats.iter().filter(|c| c.id() == id || c.path == id);
    let chat = matching.next().ok_or("No local chat with that id.")?;
    if matching.next().is_some() {
        return Err("That id is ambiguous.".into());
    }
    Ok(chat)
}

/// A reservation is spent even if the preflight fails. Before dispatch, verify
/// that the same run still has the same worker, time and money. In particular,
/// stopping a job while a plan check is slow must revoke the pending send.
fn permit(
    job: &mut Job,
    request: &JobRequest,
    local: &[director_brief::Chat],
) -> Result<Value, String> {
    let run = job.running.as_ref().ok_or("This run is over.")?;
    let shift = job.shift.as_mut().ok_or("Watch only.")?;
    let chat = request.chat.as_deref().unwrap_or_default();
    if request.action == Action::Receipt {
        let entry = shift
            .actions
            .iter_mut()
            .find(|a| a.at == run.started && a.result == Delivery::Unknown)
            .ok_or("No pending intervention.")?;
        let result = request.result.ok_or("Missing delivery status.")?;
        if entry.action == Move::Launch && !chat.is_empty() {
            entry.path = chat.to_owned();
        }
        entry.result = result;
        return Ok(json!({"ok":true}));
    }
    let action = request.r#move.ok_or("Which intervention?")?;
    let now = now_ms();
    if job.state != JobState::Active
        || run.report.is_some()
        || shift.replay.is_some()
        || now >= shift.policy.deadline
        || !job.schedule.open(&jobs::local(now))
        || !Path::new(&shift.policy.project).is_dir()
    {
        return Err("Outside the approved run, time or project.".into());
    }
    // An unconfirmed launch from an earlier review makes the worker cost
    // unknown. This run's own launch has no worker to charge yet.
    shift.refresh_cost((request.action == Action::Confirm).then_some(run.started))?;
    if shift.used(job.cost) + RunEnd::read(Path::new(&run.session)).cost
        >= f64::from(shift.policy.budget) / 100.0
    {
        return Err("Budget reached.".into());
    }
    let target = if chat.is_empty() {
        None
    } else {
        let target = target(local, chat)?;
        if !shift.contains(target) {
            return Err("That worker is outside this project.".into());
        }
        Some(target)
    };
    if request.action == Action::Confirm {
        let entry = shift
            .actions
            .iter()
            .find(|a| a.at == run.started && a.action == action && a.result == Delivery::Unknown)
            .ok_or("No pending intervention.")?;
        match target {
            None if action == Move::Launch => {}
            Some(chat) if chat.path == entry.path => {
                let case = shift
                    .cases
                    .iter()
                    .find(|c| c.at == run.started && c.path == entry.path)
                    .ok_or("The review changed.")?;
                jsonl::with_story(Path::new(&chat.path), |story| {
                    eligible(action, chat, story, case)
                })?;
            }
            _ => return Err("The worker changed.".into()),
        }
        return Ok(json!({"ok":true}));
    }
    let permit = match target {
        None => job.reserve(action, None, now)?,
        Some(chat) => jsonl::with_story(Path::new(&chat.path), |story| {
            job.reserve(action, Some((chat, story)), now)
        })?,
    };
    let mut body = json!(permit);
    body["ok"] = json!(true);
    Ok(body)
}

pub(super) async fn handle(state: &Arc<AppState>, request: JobRequest) -> Response {
    let Some(session) = request.session.clone() else {
        return err("session required");
    };
    let chat = request.chat.as_deref().unwrap_or_default();
    let local = if request.action != Action::Receipt && !chat.is_empty() {
        let Some(local) = chats_here(state).await else {
            return err("Could not check the worker.");
        };
        local
    } else {
        vec![]
    };
    if request.action == Action::Receipt
        && !chat.is_empty()
        && (!is_known(state, chat)
            || jsonl::is_director_session(Path::new(chat))
            || crate::server::computers::elsewhere(chat).is_some())
    {
        return err("No such worker.");
    }
    let dir = state.cfg.state_dir.clone();
    let result = off_runtime(move || {
        jobs::update(&dir, |book| {
            let job = book
                .jobs
                .iter_mut()
                .find(|j| j.running.as_ref().is_some_and(|r| r.session == session))
                .ok_or("This run is over.")?;
            permit(job, &request, &local)
        })
    })
    .await;
    match result {
        Some(Ok(body)) => {
            changed_for_all(state);
            ok(body)
        }
        Some(Err(error)) => err(&error),
        None => err("Could not record this intervention."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::director_jobs::Schedule;

    #[test]
    fn one_launch_only_for_the_explicit_project_and_owner_brief() {
        let now = now_ms();
        let mut book = jobs::Book::default();
        let path = std::env::temp_dir();
        let mut job = book
            .create(
                Wish {
                    title: Some("Manager".into()),
                    task: Some("Do the first proof".into()),
                    watch: Some(Watch::Chats(vec![])),
                    schedule: Some(Schedule {
                        every: Some(30),
                        ..Default::default()
                    }),
                },
                String::new(),
                now,
            )
            .unwrap();
        let policy=serde_json::from_value(json!({"mode":"manage","project":path,"moves":["launch"],"limit":2,"budget":50,"deadline":now+60000,"brief":"Draft a report"})).unwrap();
        job.configure(policy, now).unwrap();
        job.begin("hidden".into(), Default::default(), now);
        let request = |action| {
            serde_json::from_value(json!({"action":action,"move":"launch","text":"discard this","project":"not approved"})).unwrap()
        };
        let reserved = permit(&mut job, &request("reserve"), &[]).unwrap();
        assert!(
            reserved["text"]
                .as_str()
                .unwrap()
                .contains("Draft a report")
        );
        assert_eq!(reserved["project"], json!(path));
        assert!(permit(&mut job, &request("confirm"), &[]).is_ok());
        assert!(permit(&mut job, &request("reserve"), &[]).is_err());
        job.pause("");
        assert!(permit(&mut job, &request("confirm"), &[]).is_err());
    }

    #[test]
    fn only_the_phone_can_assign_authority_and_stale_grants_cannot_be_restored() {
        let now = now_ms();
        let mut book = jobs::Book::default();
        let grant = json!({"action":"create","title":"Night watch","task":"Check","schedule":{"every":30},"watch":{"kind":"chats","of":[]},"policy":{"events":true}});
        let update = |book: &mut jobs::Book, body: Value, director: bool| {
            apply(book, serde_json::from_value(body).unwrap(), director, now)
        };
        assert!(update(&mut book, grant.clone(), true).is_err());
        let (job, _) = update(&mut book, grant, false).unwrap();
        assert_eq!(
            job.shift.unwrap().policy.mode,
            jobs::supervision::Mode::Watch
        );
        for action in ["replay", "rate", "run", "resume", "change"] {
            assert!(update(&mut book, json!({"action":action,"id":"j1"}), true).is_err());
        }
        assert!(
            update(
                &mut book,
                json!({"action":"change","id":"j1","revision":0,"policy":{"events":false}}),
                false
            )
            .is_err()
        );
        assert!(
            update(
                &mut book,
                json!({"action":"change","id":"j1","acts":true}),
                false
            )
            .is_err()
        );
    }
}
