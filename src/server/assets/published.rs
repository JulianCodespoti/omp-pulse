//! Web clients and the Android app published beside the daemon, on disk.
//!
//! `<state_dir>/client/` holds each published release in a directory of its own
//! that is never written to again, and small files that name one of them:
//!
//! - `for-<daemon id>`: the client that daemon serves. Bound to one daemon, so a
//!   client never outlives the daemon it was built with, and going back to an
//!   earlier daemon finds its own client again. A daemon nothing is published for
//!   serves the client it carries.
//! - `apk`: the Android app on offer. It updates itself by its version, whatever
//!   the daemon, so there is one for all.
//!
//! `scripts/deploy/pulse-deploy.sh` is what writes here: a release under another
//! name first, then renamed, then the file that names it, renamed as well.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::Source;

const APK_POINTER: &str = "apk";
const APK_FILES: [&str; 2] = ["app-release.apk", "app-release.json"];

pub(super) fn root(state_dir: &Path) -> PathBuf {
    state_dir.join("client")
}

/// The file that names the client of the daemon with this identity.
pub(super) fn pointer(root: &Path, daemon_id: &str) -> PathBuf {
    root.join(format!("for-{daemon_id}"))
}

/// Everything published, read once: a request looks a name up here and touches
/// the disk only for the bytes. A name that is not in the listing does not exist,
/// so no request path can lead out of a release.
#[derive(Default)]
pub(super) struct Published {
    pub client: Option<Release>,
    /// Hashed assets of the other clients still kept, by name, with the
    /// directory each is in.
    retired: HashMap<String, Arc<Path>>,
    apk: Option<PathBuf>,
}

/// One published web client.
pub(super) struct Release {
    pub id: String,
    dir: PathBuf,
    files: HashSet<String>,
}

impl Published {
    pub fn load(root: &Path, daemon_id: &str) -> Self {
        let client = named_by(&pointer(root, daemon_id)).and_then(|dir| {
            let release = Release::open(&dir);
            if release.is_none() {
                tracing::warn!(path = %dir.display(), "the published web client is not usable");
            }
            release
        });
        let apk = named_by(&root.join(APK_POINTER))
            .filter(|dir| APK_FILES.iter().all(|file| dir.join(file).is_file()));
        let mut retired = HashMap::new();
        for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
            let dir = entry.path();
            // One that is still being written has a dot before its name.
            if entry.file_name().as_encoded_bytes().starts_with(b".")
                || client.as_ref().is_some_and(|client| client.dir == dir)
            {
                continue;
            }
            let dir: Arc<Path> = dir.into();
            let mut files = Vec::new();
            list(&dir.join("assets"), "assets/", &mut files);
            for file in files {
                retired.entry(file).or_insert_with(|| Arc::clone(&dir));
            }
        }
        Self {
            client,
            retired,
            apk,
        }
    }

    pub fn retired_file(&self, name: &str) -> Option<Source> {
        let dir = self.retired.get(name)?;
        Some(Source::File(dir.join(name)))
    }

    pub fn apk_file(&self, name: &str) -> Option<Source> {
        let dir = self.apk.as_ref().filter(|_| APK_FILES.contains(&name))?;
        Some(Source::File(dir.join(name)))
    }
}

impl Release {
    /// `None` for a directory that is not a finished client of the name it has.
    fn open(dir: &Path) -> Option<Self> {
        let id = std::fs::read_to_string(dir.join("release-id")).ok()?;
        let id = id.trim();
        if dir.file_name()? != id {
            return None;
        }
        let mut files = Vec::new();
        list(dir, "", &mut files);
        let release = Self {
            id: id.to_owned(),
            dir: dir.to_owned(),
            files: files.into_iter().collect(),
        };
        release.files.contains("index.html").then_some(release)
    }

    pub fn file(&self, name: &str) -> Option<Source> {
        let known = self.files.contains(name);
        known.then(|| Source::File(self.dir.join(name)))
    }
}

/// The directory beside `pointer` that it names. A file that is not there names
/// nothing; one that names something else than a neighbour is ignored.
fn named_by(pointer: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(pointer).ok()?;
    let name = text.trim();
    let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.');
    if name.is_empty() || name.starts_with('.') || !name.bytes().all(plain) {
        tracing::warn!(path = %pointer.display(), "not the name of a published release");
        return None;
    }
    Some(pointer.with_file_name(name))
}

/// Regular files below `dir`, by path with `/` between the parts. Links are left
/// out: one could lead anywhere.
fn list(dir: &Path, prefix: &str, files: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let (Ok(kind), Ok(name)) = (entry.file_type(), entry.file_name().into_string()) else {
            continue;
        };
        if kind.is_dir() {
            list(&entry.path(), &format!("{prefix}{name}/"), files);
        } else if kind.is_file() {
            files.push(format!("{prefix}{name}"));
        }
    }
}

/// Run `changed` when a client is published for this daemon, or an Android app.
pub(super) fn watch(
    root: &Path,
    daemon_id: &str,
    changed: impl Fn() + Send + 'static,
) -> notify::Result<notify::RecommendedWatcher> {
    use notify::Watcher as _;
    let pointers = [
        pointer(Path::new(""), daemon_id),
        PathBuf::from(APK_POINTER),
    ];
    let mut watcher = notify::RecommendedWatcher::new(
        move |event: notify::Result<notify::Event>| {
            use notify::event::{EventKind, ModifyKind, RenameMode};
            // By name: macOS reports the path with its links resolved. Reading a
            // pointer is an event as well, and must not lead to reading it again;
            // inotify sums a rename up in a second event.
            let ours = |event: &notify::Event| {
                !matches!(
                    event.kind,
                    EventKind::Access(_) | EventKind::Modify(ModifyKind::Name(RenameMode::Both))
                ) && event.paths.iter().any(|path| {
                    pointers
                        .iter()
                        .any(|pointer| path.file_name() == pointer.file_name())
                })
            };
            // An error or an overflow may have hidden the event.
            if event.map_or(true, |event| event.need_rescan() || ours(&event)) {
                changed();
            }
        },
        notify::Config::default().with_follow_symlinks(false),
    )?;
    watcher.watch(root, notify::RecursiveMode::NonRecursive)?;
    Ok(watcher)
}
