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
//! An owner may re-key its wire id on hello. During reconnect grace, the
//! owner's stable dialog key keeps the phone's id (and any draft) unchanged.

use serde_json::{Value, json};

use super::AnswerError;
use crate::omp::ui_dialog::{self, PendingDialog};

/// The owner's extension holds the same bound; past it a dialog stays in the
/// terminal only.
const MAX_PENDING: usize = 64;

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Dialogs {
    /// Oldest first: omp shows one dialog at a time, in this order.
    pending: Vec<Dialog>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Dialog {
    request: PendingDialog,
    /// Only stored when it differs from the phone's id.
    key: Option<String>,
    wire_id: Option<String>,
}

impl Dialog {
    fn open(frame: &Value, key: &str, now_ms: u64) -> Option<Self> {
        let mut request = PendingDialog::open(frame, now_ms)?;
        let key = (key != request.id()).then(|| key.to_owned());
        if let Some(fields) = request.payload_mut().as_object_mut() {
            fields.remove("dialogKey");
        }
        Some(Self {
            request,
            key,
            wire_id: None,
        })
    }

    fn key(&self) -> &str {
        self.key.as_deref().unwrap_or_else(|| self.request.id())
    }

    fn wire_id(&self) -> &str {
        self.wire_id.as_deref().unwrap_or_else(|| self.request.id())
    }

    fn cancel(self) -> Value {
        let id = self.request.id();
        ui_dialog::forget_partial(id);
        cancel_frame(id)
    }
}

fn identifiers(frame: &Value) -> Option<(&str, &str)> {
    let id = frame
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())?;
    let key = frame
        .get("dialogKey")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty())
        .unwrap_or(id);
    Some((id, key))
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
        self.pending
            .iter()
            .map(|d| d.request.payload().clone())
            .collect()
    }

    /// Every pending request for a phone that just attached, oldest first.
    pub(super) fn replay(&self, now_ms: u64) -> Vec<Value> {
        self.pending
            .iter()
            .map(|d| d.request.replay(now_ms))
            .collect()
    }

    /// Take a request the owner raised. Returns what the phone should be
    /// sent, or `None` when it is not offered to the phone.
    pub(super) fn open(&mut self, frame: &Value, now_ms: u64) -> Option<Value> {
        let (id, key) = identifiers(frame)?;
        if self.pending.len() >= MAX_PENDING || self.has_owner_dialog(id, key) {
            return None;
        }
        let dialog = Dialog::open(frame, key, now_ms)?;
        let request = dialog.request.payload().clone();
        self.pending.push(dialog);
        Some(request)
    }

    pub(super) fn contains(&self, phone_id: &str) -> bool {
        self.pending.iter().any(|d| d.request.id() == phone_id)
    }

    fn has_owner_dialog(&self, id: &str, key: &str) -> bool {
        self.pending
            .iter()
            .any(|d| d.wire_id() == id || d.key() == key)
    }

    /// A hello is the owner's exact pending set, not a second source. Keep
    /// matching questions and their deadlines; retire ones that settled
    /// while the socket was down. The caller has already proved continuity.
    pub(super) fn reconcile(&mut self, reported: &Value, now_ms: u64) -> Vec<Value> {
        let mut old = std::mem::take(&mut self.pending);
        for frame in reported.as_array().into_iter().flatten().take(MAX_PENDING) {
            let Some((id, key)) = identifiers(frame) else {
                continue;
            };
            if self.has_owner_dialog(id, key) {
                continue;
            }
            if let Some(index) = old.iter().position(|d| d.key() == key) {
                let mut dialog = old.swap_remove(index);
                dialog.wire_id = (dialog.request.id() != id).then(|| id.to_owned());
                self.pending.push(dialog);
            } else if let Some(dialog) = Dialog::open(frame, key, now_ms) {
                self.pending.push(dialog);
            }
        }
        old.into_iter().map(Dialog::cancel).collect()
    }

    /// Translate the owner's withdrawal to the id the phone knows. False
    /// when the owner cancelled something other than a pending dialog.
    pub(super) fn close(&mut self, frame: &mut Value) -> bool {
        let Some(target) = frame.get("targetId").and_then(Value::as_str) else {
            return false;
        };
        let Some(index) = self.pending.iter().position(|d| d.wire_id() == target) else {
            return false;
        };
        let dialog = self.pending.remove(index);
        let id = dialog.request.id();
        ui_dialog::forget_partial(id);
        if id != target {
            frame["targetId"] = json!(id);
        }
        true
    }

    /// Drop everything, returning the frames that close each dialog on the
    /// phone: the owner that raised them is gone or has moved on.
    pub(super) fn withdraw_all(&mut self) -> Vec<Value> {
        self.pending.drain(..).map(Dialog::cancel).collect()
    }

    /// What to send the owner for `reply`, a response `ui_dialog` already
    /// checked against the stored request.
    ///
    /// # Errors
    ///
    /// The dialog is gone, or the answers do not fit the form behind it.
    pub(super) fn owner_response(&self, reply: &Value) -> Result<Value, AnswerError> {
        let id = reply.get("id").and_then(Value::as_str);
        let dialog = self
            .pending
            .iter()
            .find(|d| Some(d.request.id()) == id)
            .ok_or_else(AnswerError::gone)?;
        let mut response = dialog
            .request
            .owner_response(reply)
            .map_err(AnswerError::Invalid)?
            .into_owned();
        if let Some(wire_id) = &dialog.wire_id {
            response["id"] = json!(wire_id);
        }
        Ok(response)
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
                     "options": [{"label": "SQLite"}, {"label": "Postgres"}],
                     "form": {"required": false, "allowCustom": true, "initialOptions": [0]}},
                    {"id": "q1", "question": "Notes", "multi": false, "options": [],
                     "form": {"required": false, "allowCustom": true, "multiline": true}},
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
    fn native_form_defaults_are_draft_only_and_submission_preserves_its_data_shape() {
        let request = json!({
            "id": "mixed", "type": "extension_ui_request", "method": "form",
            "html": r#"<form>
              <label>Region <select name=region><option disabled>Hidden</option><option>East</option><option selected>West</option></select></label>
              <fieldset><legend>Targets</legend><label><input name=targets type=checkbox required> Core</label><label><input name=targets type=checkbox value=edge checked> Edge</label></fieldset>
              <label>Notes<textarea name=notes>
 line 1 &amp; two
 &lt;line 2&gt; </textarea></label>
              <label>Token<input name=token type=password value=private-default></label>
              <booldeck no=Keep><card name=archive><p>Archive it?</p></card></booldeck>
            </form>"#,
        });
        let mut dialogs = Dialogs::default();
        let shown = dialogs.open(&request, 1_000).unwrap();
        let questions = shown["questions"].as_array().unwrap();
        assert_eq!(
            questions[0]["form"],
            json!({"required": false, "allowCustom": false, "initialOptions": [2], "select": true}),
        );
        assert_eq!(
            questions[0]["options"][0],
            json!({"label": "Hidden", "disabled": true}),
            "shown, though it cannot be picked"
        );
        assert_eq!(
            questions[1]["form"],
            json!({"required": true, "allowCustom": true, "initialOptions": [1]}),
        );
        let notes = " line 1 & two\n <line 2> ";
        assert_eq!(questions[2]["form"]["initialText"], notes);
        assert_eq!(questions[2]["form"]["multiline"], true);
        assert_eq!(questions[3]["form"]["secret"], true);
        assert!(!shown.to_string().contains("private-default"));
        assert_eq!(questions[4]["question"], "Archive it?");

        let mut answers = json!({"answers": [
            {"id": "q0", "selectedOptions": []},
            {"id": "q1", "selectedOptions": []},
            {"id": "q2", "customInput": notes},
            {"id": "q3", "customInput": "edited-secret"},
            {"id": "q4", "selectedOptions": ["Keep"]},
        ]});
        assert!(
            ui_dialog::reply_frame(&shown, &answers).is_err(),
            "required checkbox group"
        );
        answers["answers"][1]["selectedOptions"] = json!(["Edge"]);
        let reply = ui_dialog::reply_frame(&shown, &answers).unwrap();
        assert_eq!(
            dialogs.owner_response(&reply).unwrap()["data"],
            json!({"targets": ["edge"], "notes": notes, "token": "edited-secret", "archive": false}),
            "a cleared optional default is not submitted on behalf of the phone",
        );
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

        assert!(dialogs.close(&mut cancel_frame("s1")));
        assert!(!dialogs.close(&mut cancel_frame("s1")));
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
    fn reconnect_keeps_the_public_id_and_deadline_but_routes_to_the_new_wire_id() {
        let mut dialogs = Dialogs::default();
        let form = form_request();
        dialogs.open(&form, 1_000).unwrap();
        let mut approval = json!({"id": "old", "method": "confirm", "title": "Approve?"});
        dialogs.open(&approval, 1_010).unwrap();

        let mut reoffered = form;
        reoffered["id"] = json!("d1-reconnected");
        reoffered["dialogKey"] = json!("d1");
        approval["id"] = json!("new");
        let cancelled = dialogs.reconcile(&json!([reoffered, approval]), 3_000);
        assert_eq!(cancelled, [cancel_frame("old")]);
        let replayed = dialogs.replay(4_000);
        assert_eq!(replayed.len(), 2);
        assert_eq!(replayed[0]["id"], "d1");
        assert_eq!(replayed[0]["timeout"], 57_000);
        assert!(replayed[0].get("dialogKey").is_none());

        let reply = ui_dialog::reply_frame(
            &replayed[0],
            &json!({"answers": [
                {"id": "q0", "selectedOptions": ["Postgres"]},
                {"id": "q1", "customInput": "use pgbouncer"},
            ]}),
        )
        .unwrap();
        let native = dialogs.owner_response(&reply).unwrap();
        assert_eq!(native["id"], "d1-reconnected");
        assert_eq!(
            native["data"],
            json!({"db": "pg", "notes": "use pgbouncer"})
        );
        let mut withdrawal = cancel_frame("d1-reconnected");
        assert!(dialogs.close(&mut withdrawal));
        assert_eq!(withdrawal["targetId"], "d1");
        assert_eq!(dialogs.owner_response(&reply), Err(AnswerError::gone()));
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

    #[test]
    fn a_forms_svg_reaches_the_phone_as_a_typed_block_and_replays_with_it() {
        let svg = r#"<svg viewBox="0 0 4 4" aria-label="Plan"><rect width="2" height="2"/></svg>"#;
        let request = json!({
            "type": "extension_ui_request", "id": "d1", "method": "form",
            "html": format!(r#"<form>{svg}<label>Region <input name="r"></label>
                <label>Notes <input name="n"></label></form>"#),
        });
        let mut dialogs = Dialogs::default();
        let shown = dialogs.open(&request, 0).expect("offered");
        let questions = shown["questions"].as_array().expect("questions");
        assert_eq!(
            questions[0]["before"],
            json!([{"type": "svg", "svg": svg, "label": "Plan"}])
        );
        assert!(questions[1].get("before").is_none());
        let wire = shown.to_string();
        assert!(!wire.contains("<form") && !wire.contains("<input"));
        assert_eq!(
            dialogs.stored()[0]["questions"][0]["before"],
            questions[0]["before"]
        );
    }
}
