//! The record of what is not saved yet: `.motionwright/history/journal.jsonl`.
//!
//! Each line holds, for one step, the whole new content of the files that the step changes.
//! Edits would be shorter, but could not say what an undo goes back to, and could not be made
//! again on a project of which a crash left half the files saved. Whole files can: reading all
//! the lines gives the same result whichever of the files were saved already.
//!
//! Each line also has a fingerprint of the file it replaces and of the one it makes. If a file
//! on the disk is neither, something else has changed it since, such as a folder that is kept
//! in step between two computers. The journal then no longer belongs to that file.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::disk::{Disk, patiently, replace_file, write_free};
use crate::names::is_same_file;

/// One line.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Entry {
    pub files: Vec<ChangedFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ChangedFile {
    /// The path from the project's folder, with `/` separators.
    pub file: String,
    /// The fingerprint of the file on the disk when the line was written. Empty if there was
    /// none.
    pub was: String,
    /// The fingerprint of the file that a save makes of `content`.
    pub is: String,
    pub content: Value,
}

/// Tells texts apart. It is written down, so it may never change: 64-bit FNV-1a.
pub(crate) fn fingerprint(text: impl AsRef<[u8]>) -> String {
    let bytes = text.as_ref().iter();
    let hash = bytes.fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{hash:016x}")
}

/// What a journal says about one file.
pub(crate) struct Latest {
    /// The last change. Its content is the newest.
    pub change: ChangedFile,
    /// The fingerprints of every version it tells of.
    pub known: Vec<String>,
}

/// A journal as it was found.
pub(crate) struct Found {
    path: PathBuf,
    bytes: Vec<u8>,
    entries: Vec<Entry>,
    /// Where the last whole line ends.
    length: u64,
}

impl Found {
    pub fn read(path: &Path) -> io::Result<Self> {
        let bytes = match patiently(|| fs::read(path)) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
            bytes => bytes?,
        };
        let (entries, length) = read_entries(&bytes);
        let path = path.to_owned();
        Ok(Self {
            path,
            bytes,
            entries,
            length,
        })
    }

    /// Whether it holds more than can be read. A torn last line is only what a crash leaves.
    /// More lines after one that cannot be read are not.
    pub fn is_damaged(&self) -> bool {
        self.bytes[self.length as usize..].contains(&b'\n')
    }

    /// The newest of each file it names. `files` are those that the project has now: on Windows
    /// a folder may have had the letters of its name changed from small to large.
    pub fn latest(&self, files: &[&str]) -> BTreeMap<String, Latest> {
        let mut latest: BTreeMap<String, Latest> = BTreeMap::new();
        for change in self.entries.iter().flat_map(|entry| &entry.files) {
            let mut change = change.clone();
            if let Some(file) = files.iter().find(|file| is_same_file(file, &change.file)) {
                change.file = (*file).to_owned();
            }
            let versions = [change.was.clone(), change.is.clone()];
            match latest.get_mut(&change.file) {
                Some(latest) => {
                    latest.known.extend(versions);
                    latest.change = change;
                }
                None => {
                    let known = versions.into();
                    latest.insert(change.file.clone(), Latest { change, known });
                }
            }
        }
        latest
    }

    /// Keeps a copy of all of it for whoever wants to look. The answer is the copy's name.
    pub fn keep_copy(&self, disk: &dyn Disk) -> io::Result<String> {
        let name = |number| match number {
            1 => "journal-unused.jsonl".to_owned(),
            _ => format!("journal-unused-{number}.jsonl"),
        };
        let folder = self.path.parent().unwrap_or(Path::new(""));
        write_free(disk, folder, name, &self.bytes)
    }

    /// Goes on with the journal after the last line that can be read.
    pub fn go_on(self) -> io::Result<Journal> {
        Journal::open(&self.path, self.length)
    }

    /// Goes on with a journal that holds only this, for a journal of which a copy was kept.
    pub fn start_again(self, disk: &dyn Disk, files: Vec<ChangedFile>) -> io::Result<Journal> {
        let mut line = String::new();
        if !files.is_empty() {
            line = serde_json::to_string(&Entry { files })? + "\n";
        }
        replace_file(disk, &self.path, &line)?;
        Journal::open(&self.path, line.len() as u64)
    }
}

pub(crate) struct Journal {
    file: File,
    /// Where the last whole line ends.
    length: u64,
}

impl Journal {
    fn open(path: &Path, length: u64) -> io::Result<Self> {
        let file = patiently(|| {
            let mut options = OpenOptions::new();
            options.write(true).create(true).truncate(false).open(path)
        })?;
        Ok(Self { file, length })
    }

    /// Adds a line. After a failure the journal is as it was before.
    ///
    /// The line is not flushed: a crash of the app does not lose it, and a power cut loses no
    /// more than what the next save, a second later, would have saved.
    pub fn add(&mut self, disk: &dyn Disk, entry: &Entry) -> io::Result<()> {
        let mut line = serde_json::to_vec(entry)?;
        line.push(b'\n');
        // Whatever lies past the last whole line is what is left of one that was cut off.
        if self.file.metadata()?.len() != self.length {
            disk.cut(&self.file, self.length)?;
        }
        self.file.seek(SeekFrom::Start(self.length))?;
        disk.write(&mut self.file, &line)?;
        self.length += line.len() as u64;
        Ok(())
    }

    /// Empties the journal, once all that it holds is saved. The answer is a file to flush:
    /// the journal must be empty on the disk before the next save, or a power cut could bring
    /// back what is older than that save. Flushing may take long, and lines may be added
    /// meanwhile.
    pub fn clear(&mut self, disk: &dyn Disk) -> io::Result<Option<File>> {
        if self.file.metadata()?.len() == 0 {
            return Ok(None);
        }
        disk.cut(&self.file, 0)?;
        self.length = 0;
        self.file.try_clone().map(Some)
    }
}

/// The lines up to the first that cannot be read, and where the last of them ends.
fn read_entries(bytes: &[u8]) -> (Vec<Entry>, u64) {
    let mut entries = Vec::new();
    let mut length = 0;
    for line in bytes.split_inclusive(|&byte| byte == b'\n') {
        match serde_json::from_slice(line) {
            Ok(entry) if line.ends_with(b"\n") => entries.push(entry),
            _ => break,
        }
        length += line.len() as u64;
    }
    (entries, length)
}
