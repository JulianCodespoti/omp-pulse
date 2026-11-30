//! Dialogs a desktop omp's terminal is showing, as the phone sees and answers
//! them.
//!
//! The owner's extension offers every blocking terminal dialog over the link
//! in the vocabulary `omp --mode rpc-ui` uses for the daemon's own children
//! (`extension_ui_request` with `select`, `confirm`, `input`, `editor`, `ask`
//! or `form`). `ui_dialog` projects the HTML forms both owners raise into
//! questions and translates answers back to the form's field values.
//!
//! The terminal and the phone race, and the owner is the arbiter: whichever
//! answers first wins, and the owner withdraws the request with a `cancel`
//! frame. What is kept here is only what a newly attached phone must be
//! shown and what a reply is checked against.

use serde_json::{Value, json};

use crate::omp::ui_dialog::{self, PendingDialog};

/// The owner's extension holds the same bound; past it a dialog stays in the
/// terminal only.
const MAX_PENDING: usize = 64;

#[derive(Default)]
pub(super) struct Dialogs {
    /// Oldest first: omp shows one dialog at a time, in this order.
    pending: Vec<PendingDialog>,
}

/// Whether an owner frame is about a dialog this module may hold. A `cancel`
/// can also close a notice, so it is tried here first and then falls through.
pub(super) fn is_dialog(method: Option<&str>) -> bool {
    ui_dialog::is_blocking(method)
}

fn cancel_frame(id: &str) -> Value {
    json!({
        "type": "extension_ui_request",
        "id": format!("{id}:end"),
        "method": "cancel",
        "targetId": id,
    })
}

impl Dialogs {
    pub(super) fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    /// Every pending request as stored, for checking a reply against.
    pub(super) fn stored(&self) -> Vec<Value> {
        self.pending.iter().map(|d| d.payload().clone()).collect()
    }

    /// Every pending request for a phone that just attached, oldest first.
    pub(super) fn replay(&self, now_ms: u64) -> Vec<Value> {
        self.pending.iter().map(|d| d.replay(now_ms)).collect()
    }

    /// Take a request the owner raised. Returns what the phone should be
    /// sent, or `None` when it is not offered to the phone.
    pub(super) fn open(&mut self, frame: &Value, now_ms: u64) -> Option<Value> {
        let dialog = PendingDialog::open(frame, now_ms)?;
        if self.pending.len() >= MAX_PENDING || self.pending.iter().any(|d| d.id() == dialog.id()) {
            return None;
        }
        let request = dialog.payload().clone();
        self.pending.push(dialog);
        Some(request)
    }

    /// The owner withdrew `target`: it was answered, cancelled or timed out.
    /// False when no dialog here has that id.
    pub(super) fn close(&mut self, target: &str) -> bool {
        let before = self.pending.len();
        self.pending.retain(|d| d.id() != target);
        ui_dialog::forget_partial(target);
        self.pending.len() != before
    }

    /// Drop everything, returning the frames that close each dialog on the
    /// phone: the owner that raised them is gone or has moved on.
    pub(super) fn withdraw_all(&mut self) -> Vec<Value> {
        self.pending
            .drain(..)
            .map(|d| {
                ui_dialog::forget_partial(d.id());
                cancel_frame(d.id())
            })
            .collect()
    }

    /// What to send the owner for `reply`, a response `ui_dialog` already
    /// checked against the stored request.
    ///
    /// # Errors
    ///
    /// The dialog is gone, or the answers do not fit the form behind it.
    pub(super) fn owner_response(&self, reply: &Value) -> Result<Value, String> {
        let id = reply.get("id").and_then(Value::as_str);
        let dialog = self
            .pending
            .iter()
            .find(|d| Some(d.id()) == id)
            .ok_or_else(|| "that question is no longer waiting".to_string())?;
        dialog
            .owner_response(reply)
            .map(std::borrow::Cow::into_owned)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form_request() -> Value {
        json!({
            "type": "extension_ui_request", "id": "d1", "method": "form", "timeout": 60_000,
            "html": r#"<form><fieldset><legend>Database?</legend>
                <label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
                <label><input type="radio" name="db" value="pg"> Postgres</label></fieldset>
                <label>Notes <textarea name="notes"></textarea></label></form>"#,
        })
    }

    #[test]
    fn a_form_is_offered_as_an_ask_and_answered_as_form_data() {
        let mut dialogs = Dialogs::default();
        let shown = dialogs.open(&form_request(), 1_000).expect("offered");
        assert_eq!(
            shown,
            json!({
                "type": "extension_ui_request", "id": "d1", "method": "ask", "timeout": 60_000,
                "questions": [
                    {"id": "q0", "question": "Database?", "multi": false, "recommended": 0,
                     "options": [{"label": "SQLite"}, {"label": "Postgres"}]},
                    {"id": "q1", "question": "Notes", "multi": true, "options": []},
                ],
            })
        );
        // The phone's answer passes the same checks as a child's `ask`.
        let stored = dialogs.stored();
        let reply = ui_dialog::reply_frame(
            &stored[0],
            &json!({"answers": [
                {"id": "q0", "selectedOptions": ["Postgres"]},
                {"id": "q1", "selectedOptions": [], "customInput": "use pgbouncer"},
            ]}),
        )
        .expect("a valid ask answer");
        assert_eq!(
            dialogs.owner_response(&reply),
            Ok(json!({
                "type": "extension_ui_response", "id": "d1",
                "data": {"db": "pg", "notes": "use pgbouncer"},
            }))
        );
        let dismissed =
            ui_dialog::reply_frame(&stored[0], &json!({"cancelled": true})).expect("a dismissal");
        assert_eq!(dialogs.owner_response(&dismissed), Ok(dismissed.clone()));
    }

    #[test]
    fn a_replay_counts_down_and_a_withdrawn_dialog_is_forgotten() {
        let mut dialogs = Dialogs::default();
        let select = json!({
            "type": "extension_ui_request", "id": "s1", "method": "select",
            "title": "Pick", "options": ["A", "B"], "timeout": 10_000,
        });
        assert_eq!(dialogs.open(&select, 1_000), Some(select.clone()));
        assert_eq!(dialogs.open(&select, 2_000), None, "one dialog per id");
        assert_eq!(dialogs.replay(4_000)[0]["timeout"], json!(7_000));
        let reply = json!({"type": "extension_ui_response", "id": "s1", "value": "A"});
        assert_eq!(dialogs.owner_response(&reply), Ok(reply.clone()));

        assert!(dialogs.close("s1"));
        assert!(!dialogs.close("s1"));
        assert!(dialogs.is_empty());
        assert!(dialogs.owner_response(&reply).is_err());

        dialogs.open(&select, 5_000);
        dialogs.open(&form_request(), 5_000);
        let closing = dialogs.withdraw_all();
        assert_eq!(
            closing,
            [
                json!({"type": "extension_ui_request", "id": "s1:end", "method": "cancel", "targetId": "s1"}),
                json!({"type": "extension_ui_request", "id": "d1:end", "method": "cancel", "targetId": "d1"}),
            ]
        );
        assert!(dialogs.is_empty());
    }

    #[test]
    fn a_form_with_nothing_to_ask_and_a_request_without_an_id_stay_in_the_terminal() {
        let mut dialogs = Dialogs::default();
        let empty = json!({"type": "extension_ui_request", "id": "f", "method": "form", "html": "<form><p>Read this</p></form>"});
        assert_eq!(dialogs.open(&empty, 0), None);
        let nameless =
            json!({"type": "extension_ui_request", "method": "confirm", "title": "Sure?"});
        assert_eq!(dialogs.open(&nameless, 0), None);
        assert!(dialogs.is_empty());
    }
}
