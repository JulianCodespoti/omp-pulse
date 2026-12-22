//! Whole-file folds that resume where they stopped.
//!
//! Session files grow by appends and reach hundreds of megabytes, so a reader
//! that needs every line keeps its state and folds only what was appended.
//! The boundary it stopped at is sealed with a hash of the bytes before it; a
//! file rewritten under the fold no longer matches and is read again from the
//! start. An edit that moves no later byte is not seen once the file has also
//! grown: omp makes one, to the fixed-width title slot on the first line, so a
//! fold must not read the title.

use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

/// Bytes before the boundary hashed into the seal.
const SEAL_BYTES: u64 = 4096;
const BUFFER: usize = 256 * 1024;

/// `state` folded over every complete line of a file up to `offset`.
#[derive(Debug, Default)]
pub(crate) struct Fold<S> {
    pub state: S,
    offset: u64,
    seal: u64,
    /// Length and mtime last folded to: equal means nothing to read.
    stamp: Option<(u64, Option<SystemTime>)>,
}

impl<S: Default> Fold<S> {
    /// Fold the lines appended since the last call: `each` gets a line with
    /// its newline and the offset just past it. Returns the unterminated tail,
    /// which is not folded and may still be being written. After an
    /// error the next call goes on from the last line folded.
    pub fn advance(
        &mut self,
        path: &Path,
        mut each: impl FnMut(&mut S, &[u8], u64),
    ) -> io::Result<Option<Vec<u8>>> {
        let mut file = File::open(path)?;
        let meta = file.metadata()?;
        let stamp = (meta.len(), meta.modified().ok());
        let unchanged = self.stamp == Some(stamp) && stamp.1.is_some();
        // The same length at a new time is a rewrite in place, not an append.
        let rewritten = self.stamp.is_some_and(|old| old.0 == stamp.0 && !unchanged);
        if !unchanged
            && (rewritten || self.offset > stamp.0 || seal(&mut file, self.offset)? != self.seal)
        {
            *self = Self::default();
        }
        if self.offset == stamp.0 {
            self.seal = seal(&mut file, self.offset)?;
            self.stamp = Some(stamp);
            return Ok(None);
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut reader = BufReader::with_capacity(BUFFER, file.take(stamp.0 - self.offset));
        let mut line = Vec::new();
        let tail = loop {
            line.clear();
            let read = reader.read_until(b'\n', &mut line);
            match read {
                Ok(0) => break Ok(None),
                Ok(n) if line.last() == Some(&b'\n') => {
                    self.offset += n as u64;
                    each(&mut self.state, &line, self.offset);
                }
                Ok(_) => break Ok(Some(line)),
                Err(error) => break Err(error),
            }
        };
        let mut file = reader.into_inner().into_inner();
        self.seal = seal(&mut file, self.offset)?;
        self.stamp = tail.is_ok().then_some(stamp);
        tail
    }
}

impl<S> Fold<S> {
    /// The offset just past the last line folded.
    pub fn offset(&self) -> u64 {
        self.offset
    }
}

fn seal(file: &mut File, offset: u64) -> io::Result<u64> {
    let mut bytes = [0u8; SEAL_BYTES as usize];
    let start = offset.saturating_sub(SEAL_BYTES);
    let bytes = &mut bytes[..(offset - start) as usize];
    file.seek(SeekFrom::Start(start))?;
    file.read_exact(bytes)?;
    Ok(super::stable_revision(bytes))
}

/// The folds of the few files last read. One file's readers take turns, so a
/// second request for a large cold file waits for the first pass instead of
/// repeating it; other files are not held up.
pub(crate) struct FoldCache<S> {
    folds: Mutex<VecDeque<(PathBuf, SharedFold<S>)>>,
    capacity: usize,
}

type SharedFold<S> = Arc<Mutex<Fold<S>>>;

impl<S: Default> FoldCache<S> {
    pub const fn new(capacity: usize) -> Self {
        Self {
            folds: Mutex::new(VecDeque::new()),
            capacity,
        }
    }

    /// Run `read` on this file's fold, most recently used last.
    pub fn with<R>(&self, path: &Path, read: impl FnOnce(&mut Fold<S>) -> R) -> R {
        let fold = {
            let mut folds = self.folds.lock().unwrap_or_else(|p| p.into_inner());
            let known = folds.iter().position(|(known, _)| known == path);
            let fold = known
                .and_then(|at| folds.remove(at))
                .map_or_else(Arc::default, |(_, fold)| fold);
            folds.push_back((path.to_path_buf(), Arc::clone(&fold)));
            while folds.len() > self.capacity {
                folds.pop_front();
            }
            fold
        };
        let mut state = fold.lock().unwrap_or_else(|p| {
            // A panic mid-fold leaves half a line's state behind.
            fold.clear_poison();
            let mut state = p.into_inner();
            *state = Fold::default();
            state
        });
        read(&mut state)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::jsonl::tests::scratch;
    use std::fs;
    use std::io::Write;

    fn lines(fold: &mut Fold<Vec<String>>, path: &Path) -> (usize, Option<Vec<u8>>) {
        let mut read = 0;
        let tail = fold
            .advance(path, |state, line, _| {
                read += 1;
                state.push(String::from_utf8_lossy(line).trim_end().to_owned());
            })
            .unwrap();
        (read, tail)
    }

    #[test]
    fn reads_only_what_was_appended_and_never_folds_a_torn_line() {
        let path = scratch("resume-append", "a\nb\nto");
        let mut fold = Fold::default();
        assert_eq!(lines(&mut fold, &path), (2, Some(b"to".to_vec())));
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"rn\nc\n").unwrap();
        assert_eq!(lines(&mut fold, &path), (2, None));
        assert_eq!(fold.state, ["a", "b", "torn", "c"]);
        assert_eq!(lines(&mut fold, &path), (0, None));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn a_rewritten_file_starts_over() {
        let path = scratch("resume-rewrite", "a\nb\n");
        let mut fold = Fold::default();
        lines(&mut fold, &path);
        // Longer, shorter and the same length: none is an append.
        for content in ["x\ny\nz\n", "q\n", "r\n"] {
            // A coarse clock must not hide the last, same-length rewrite.
            std::thread::sleep(std::time::Duration::from_millis(20));
            fs::write(&path, content).unwrap();
            lines(&mut fold, &path);
            assert_eq!(fold.state.join("\n") + "\n", content);
        }
        let _ = fs::remove_file(path);
    }
}
