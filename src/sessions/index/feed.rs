//! What one phone holds of the listing, and the frame that brings it up to
//! date.
//!
//! WHY: the listing socket only said that something had changed, and the phone
//! then fetched the whole page. With other chats at work that was a request
//! every two seconds for as long as the app was on screen (180 in 11 minutes,
//! recorded on a phone that sat in one chat). Now the phone says once which
//! page it holds, and is sent the rows that differ from it.
//!
//! INVARIANT: `held` is the page the phone has after everything sent to it.
//! There is one per socket, moved on only by the task that writes to it, so
//! no queue of changes exists to overflow: a phone that reads slowly is sent
//! one change that covers all it missed. When the daemon no longer has the
//! page a change would start from, it says only that there is news, and the
//! phone fetches.

use super::*;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::watch;

/// A change this small is always worth sending. A larger one must also be less
/// than half the page: HTTP compresses, and this socket does not.
const SMALL_CHANGE: usize = 8 * 1024;

static CHANGES: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::Sender::new(()));

/// Feeds whose phone has a list of chats on screen.
static BROWSING: AtomicUsize = AtomicUsize::new(0);

/// Some page of the listing changed.
pub(super) fn announce() {
    CHANGES.send_replace(());
}

pub(super) fn browsing() -> bool {
    BROWSING.load(Ordering::Relaxed) > 0
}

/// How soon after a refresh a grown file is worth another.
pub(super) fn growth_gap() -> Duration {
    if browsing() {
        MIN_INTERVAL
    } else {
        GLANCE_INTERVAL
    }
}

/// The page a phone says it holds: `{"type":"listing", …}`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Holds {
    q: String,
    project: Option<String>,
    limit: usize,
    pinned: Vec<String>,
    live: bool,
    etag: String,
    /// A list of chats is on screen, not only a chat.
    browsing: bool,
}

impl Default for Holds {
    fn default() -> Self {
        Self {
            q: String::new(),
            project: None,
            limit: DEFAULT_PAGE_SIZE,
            pinned: Vec::new(),
            live: true,
            etag: String::new(),
            browsing: true,
        }
    }
}

pub struct ListingFeed {
    changes: watch::Receiver<()>,
    held: Option<(String, Arc<ListingEntry>)>,
    browsing: bool,
}

impl Default for ListingFeed {
    fn default() -> Self {
        BROWSING.fetch_add(1, Ordering::Relaxed);
        Self {
            changes: CHANGES.subscribe(),
            held: None,
            browsing: true,
        }
    }
}

impl Drop for ListingFeed {
    fn drop(&mut self) {
        self.set_browsing(false);
    }
}

impl ListingFeed {
    fn set_browsing(&mut self, browsing: bool) {
        match (self.browsing, browsing) {
            (false, true) => BROWSING.fetch_add(1, Ordering::Relaxed),
            (true, false) => BROWSING.fetch_sub(1, Ordering::Relaxed),
            _ => return,
        };
        self.browsing = browsing;
    }

    /// The phone says which page it holds. The frame it is owed when that is
    /// not the current one.
    pub fn hold(&mut self, frame: Value) -> Option<String> {
        let holds: Holds = serde_json::from_value(frame).ok()?;
        self.set_browsing(holds.browsing);
        let key = ListingKey::new(
            ListingRequest {
                q: holds.q,
                project: holds.project,
                limit: holds.limit,
                cursor: None,
                pinned: holds.pinned,
                include_live: holds.live,
            },
            None,
        )
        .cache_key();
        self.held = current(&key)
            .filter(|entry| entry.etag == holds.etag)
            .map(|entry| (key, entry));
        self.held.is_none().then(news)
    }

    /// Resolves once some page has changed. Safe to drop and call again.
    pub async fn changed(&mut self) {
        if self.changes.changed().await.is_err() {
            // `CHANGES` is a static and never closes.
            std::future::pending::<()>().await;
        }
    }

    /// What this phone is told of it: nothing when its own page is the same.
    pub fn take_change(&mut self) -> Option<String> {
        let Some((key, held)) = self.held.take() else {
            return Some(news());
        };
        let Some(entry) = current(&key) else {
            return Some(news());
        };
        if entry.etag == held.etag {
            self.held = Some((key, held));
            return None;
        }
        let Some(changes) = changes_between(&held, &entry) else {
            return Some(news());
        };
        self.held = Some((key, entry));
        Some(changes)
    }
}

fn current(key: &str) -> Option<Arc<ListingEntry>> {
    let g = INDEX.lock().unwrap_or_else(|p| p.into_inner());
    g.as_ref()?.entries.get(key).map(Arc::clone)
}

/// The listing changed, without saying how: the phone fetches it.
fn news() -> String {
    json!({"type": "sessions", "etag": current_etag()}).to_string()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page<'a> {
    #[serde(borrow)]
    sessions: Vec<&'a RawValue>,
    #[serde(borrow)]
    next_cursor: &'a RawValue,
    #[serde(borrow)]
    projects: &'a RawValue,
}

#[derive(Deserialize)]
struct RowPath<'a> {
    #[serde(borrow)]
    path: Cow<'a, str>,
}

fn path_of(row: &RawValue) -> Option<Cow<'_, str>> {
    Some(serde_json::from_str::<RowPath<'_>>(row.get()).ok()?.path)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Changes<'a> {
    r#type: &'static str,
    /// The page this starts from.
    base: &'a str,
    etag: &'a str,
    /// Rows that are new or not what they were.
    rows: Vec<&'a RawValue>,
    /// The whole page as places in the one before it, a place past its end
    /// counting into `rows`. Absent while every row stays where it was. A row
    /// moves up with each message, and 50 paths would weigh more than the rows.
    #[serde(skip_serializing_if = "Option::is_none")]
    order: Option<Vec<usize>>,
    next_cursor: &'a RawValue,
    projects: &'a RawValue,
}

/// How `now` differs from `had`; `None` when fetching it whole is cheaper.
fn changes_between(had: &ListingEntry, now: &ListingEntry) -> Option<String> {
    let before: Page<'_> = serde_json::from_slice(&had.payload).ok()?;
    let after: Page<'_> = serde_json::from_slice(&now.payload).ok()?;
    let mut places = HashMap::with_capacity(before.sessions.len());
    for (place, row) in before.sessions.iter().enumerate() {
        places.insert(path_of(row)?, place);
    }
    let mut rows = Vec::new();
    let mut order = Vec::with_capacity(after.sessions.len());
    for row in after.sessions {
        let place = places.get(&path_of(row)?).copied();
        order.push(place.unwrap_or(before.sessions.len() + rows.len()));
        if place.is_none_or(|place| before.sessions[place].get() != row.get()) {
            rows.push(row);
        }
    }
    let stays = order.len() == before.sessions.len() && order.iter().copied().eq(0..order.len());
    let text = serde_json::to_string(&Changes {
        r#type: "listing",
        base: &had.etag,
        etag: &now.etag,
        rows,
        order: (!stays).then_some(order),
        next_cursor: after.next_cursor,
        projects: after.projects,
    })
    .ok()?;
    (text.len() <= SMALL_CHANGE || text.len() * 2 < now.payload.len()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(rows: &[(&str, &str)]) -> Arc<ListingEntry> {
        let rows: Vec<_> = rows
            .iter()
            .map(|(path, title)| json!({"path": path, "title": title}))
            .collect();
        let payload = json!({"sessions": rows, "nextCursor": null, "projects": []}).to_string();
        make_entry(payload.into(), None)
    }

    /// What the phone does with a change (`applyListingChange` in the web client).
    fn applied(had: &ListingEntry, change: &str) -> Value {
        let had: Value = serde_json::from_slice(&had.payload).unwrap();
        let change: Value = serde_json::from_str(change).unwrap();
        let had = had["sessions"].as_array().unwrap();
        let rows = change["rows"].as_array().unwrap();
        let order: Vec<usize> = match change["order"].as_array() {
            Some(order) => order.iter().map(|n| n.as_u64().unwrap() as usize).collect(),
            None => (0..had.len()).collect(),
        };
        order
            .into_iter()
            .map(|place| {
                let Some(row) = had.get(place) else {
                    return rows[place - had.len()].clone();
                };
                rows.iter()
                    .find(|new| new["path"] == row["path"])
                    .unwrap_or(row)
                    .clone()
            })
            .collect()
    }

    #[test]
    fn a_change_turns_the_page_held_into_the_current_one() {
        let had = page(&[("/a", "one"), ("/b", "two"), ("/c", "three")]);
        for now in [
            page(&[("/a", "one"), ("/b", "renamed"), ("/c", "three")]),
            page(&[("/c", "three"), ("/a", "one"), ("/b", "two")]),
            page(&[
                ("/new", "x"),
                ("/c", "grown"),
                ("/new2", "y"),
                ("/a", "one"),
            ]),
            page(&[("/a", "one")]),
            page(&[]),
        ] {
            let change = changes_between(&had, &now).unwrap();
            let expected: Value = serde_json::from_slice(&now.payload).unwrap();
            assert_eq!(applied(&had, &change), expected["sessions"], "{change}");
        }
        // Rows that stay in place cost no order, and unchanged ones nothing at all.
        let renamed = page(&[("/a", "one"), ("/b", "renamed"), ("/c", "three")]);
        let change: Value =
            serde_json::from_str(&changes_between(&had, &renamed).unwrap()).unwrap();
        assert!(change.get("order").is_none());
        assert_eq!(change["rows"].as_array().unwrap().len(), 1);
        assert_eq!(change["base"], had.etag.as_str());
        assert_eq!(change["etag"], renamed.etag.as_str());
    }

    #[test]
    fn most_of_a_large_page_is_fetched_rather_than_sent() {
        let long = "x".repeat(4 * 1024);
        let paths: Vec<String> = (0..10).map(|n| format!("/{n}")).collect();
        let rows = |changed: usize| -> Vec<(&str, &str)> {
            paths
                .iter()
                .enumerate()
                .map(|(n, path)| (path.as_str(), if n < changed { &long[1..] } else { &long }))
                .collect()
        };
        let had = page(&rows(0));
        assert!(changes_between(&had, &page(&rows(3))).is_some());
        assert!(changes_between(&had, &page(&rows(8))).is_none());
    }

    #[test]
    fn growth_waits_longer_while_every_phone_only_glances_at_the_list() {
        // Other tests of this process open no feed, so the count is this one's.
        assert_eq!(growth_gap(), GLANCE_INTERVAL);
        let mut one = ListingFeed::default();
        assert_eq!(growth_gap(), MIN_INTERVAL);
        // It holds nothing the daemon knows, so it is told to fetch.
        assert!(
            one.hold(json!({"type": "listing", "etag": "\"none\"", "browsing": false}))
                .is_some()
        );
        assert_eq!(growth_gap(), GLANCE_INTERVAL);
        let other = ListingFeed::default();
        assert_eq!(growth_gap(), MIN_INTERVAL);
        drop(one);
        assert_eq!(growth_gap(), MIN_INTERVAL);
        drop(other);
        assert_eq!(growth_gap(), GLANCE_INTERVAL);
    }
}
