//! Settle one local checkpoint without buying a model review or waiting on other jobs.
use super::*;
use crate::authority::{activity, command_ledger::ReceiptState};
use crate::server::director_brief::Place;
use crate::server::director_jobs::supervision::push::Send;
use crate::server::http::prompt;

async fn snapshot(state: &Arc<AppState>, job: &Job) -> Option<(Job, Option<Send>)> {
    let Watch::Chats(paths) = &job.watch else {
        return None;
    };
    let chats = super::super::local_chats(state, paths.clone()).await?;
    let mut next = job.clone();
    off_runtime(move || {
        let now = now_ms();
        let due = next.asked || next.next <= now;
        let moment = Moment {
            now,
            here: Place {
                asleep: activity::asleep(),
                ..Default::default()
            },
            ..Default::default()
        };
        let send = if let Some(reason) = next.limit(now) {
            next.pause(reason);
            None
        } else if !next.schedule.open(&jobs::local(now)) {
            None
        } else {
            match next.advance(&chats, &moment) {
                Ok(send) => send,
                Err(error) => {
                    next.pause(&error);
                    None
                }
            }
        };
        if due {
            next.reschedule(now);
        }
        next.asked = false;
        (next, send)
    })
    .await
}

pub(super) async fn step(
    state: &Arc<AppState>,
    job: &Job,
    pending: &mut BTreeSet<String>,
) -> Duration {
    let Some((mut next, mut send)) = snapshot(state, job).await else {
        pause_at_limit(state, job, "Could not read the workers").await;
        return WATCHING;
    };
    if next == *job {
        return Duration::ZERO;
    }
    if let Some(proposed) = &send {
        // Do not join the hour-long phone outbox queue. Reconsider after
        // the next agent end, with fresh costs, inputs and permission.
        if !state.children.can_admit(&proposed.path) {
            if job.next <= now_ms() || job.asked {
                later(state, job).await;
            }
            return WATCHING;
        }
        let clear =
            super::super::ahead::clear(state, proposed.path.clone(), proposed.text.clone()).await;
        let Some((checked, fresh)) = snapshot(state, job).await else {
            return WATCHING;
        };
        if fresh != send {
            pending.insert(job.id.clone());
            return WATCHING;
        }
        next = checked;
        if !clear {
            if let Some(s) = next.shift.as_mut() {
                s.actions.pop();
            }
            next.pause("Check for duplicate work or a plan limit");
            send = None;
        }
    }
    let previous = job.clone();
    let now = now_ms();
    next.looks += 1;
    next.looked = Some(now);
    let action = next
        .shift
        .as_ref()
        .and_then(|s| s.actions.last())
        .map(|a| a.at);
    let committed = save(state, move |book| {
        let current = book.job(&previous.id)?;
        if current != &previous {
            return Ok(false);
        }
        *current = next;
        if current.state == JobState::Paused
            && let Some(s) = &current.shift
        {
            let item = Outgoing {
                job: current.id.clone(),
                title: current.title.clone(),
                at: now,
                report: s.report(&current.why),
                told: false,
            };
            book.outgoing.push(item);
        }
        Ok(true)
    })
    .await;
    if committed != Some(true) {
        return WATCHING;
    }
    if let (Some(send), Some(at)) = (send, action) {
        let id = job.id.clone();
        let command = format!("after1-{:016x}-push-{id}-{at}", send.revision);
        let body = json!({"commandId":command,"sessionPath":format!("{}#unchanged",send.path),"text":send.text});
        let grant = prompt::Grant {
            id: id.clone(),
            at,
            dir: state.cfg.state_dir.clone(),
            inputs: send.inputs,
        };
        let _response = prompt::send(Arc::clone(state), body, Some(grant)).await;
        let delivery = match state.commands.get(&command) {
            Ok(Some(receipt)) => match receipt.state {
                ReceiptState::Received | ReceiptState::Running | ReceiptState::Completed => {
                    Delivery::Arrived
                }
                ReceiptState::Forwarded => Delivery::Forwarded,
                ReceiptState::Failed if receipt.code.as_deref() == Some("chat_changed") => {
                    Delivery::Changed
                }
                ReceiptState::Failed => Delivery::Failed,
                _ => Delivery::Unknown,
            },
            _ => Delivery::Unknown,
        };
        save(state, move |book| {
            let job = book.job(&id)?;
            if let Some(s) = job.shift.as_mut()
                && let Some(a) = s
                    .actions
                    .iter_mut()
                    .find(|a| a.at == at && a.path == send.path)
            {
                a.result = delivery;
            }
            Ok(())
        })
        .await;
        pending.insert(job.id.clone());
    }
    Duration::ZERO
}
