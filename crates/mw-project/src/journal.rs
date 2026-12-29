//! The record of what is not saved yet: `.motionwright/history/journal.jsonl`.
//!
//! Each line holds, for one step, the whole new content of the files that the step changes.
//! Edits would be shorter, but could not say what an undo goes back to, and could not be made
//! again on a project of which a crash left half the files saved. Whole files can: reading all
//! the lines gives the same result whichever of the files were saved already.
//!
//! Each line also has a fingerprint of the file it replaces and of the one it makes. If a file
//! on the disk is neither, something else has changed it since, such as a folder that is kept
//! in step between two computers. The journal then no longer belongs to it and is put aside.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::disk::{Disk, patiently};

/// One line.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Entry {
    pub files: Vec<ChangedFile>,
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct ChangedFile {
    /// The path from the project's folder, with `/` separators.
    pub file: String,
    /// The fingerprint of the file on the disk when the line was written.
    pub was: String,
    /// The fingerprint of the file that a save makes of `content`.
    pub is: String,
    pub content: Value,
}

/// Tells texts apart. It is written down, so it may never change: 64-bit FNV-1a.
pub(crate) fn fingerprint(text: &str) -> String {
    let hash = text.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{hash:016x}")
}

/// What the journal says the files should hold.
pub(crate) enum Recovered {
    Nothing,
    /// The newest content of each file it names.
    Files(BTreeMap<String, String>),
    /// It is about other versions of the files.
    Foreign,
}

pub(crate) struct Journal {
    file: File,
    /// Where the last whole line ends.
    length: u64,
}

impl Journal {
    /// Reads the journal that a crash may have left, and opens it for more. `on_disk` holds the
    /// text of each file that the project has. `usable` is asked whether what was found can be
    /// used; if not, the journal counts as foreign.
    pub fn open(
        path: &Path,
        on_disk: &BTreeMap<String, String>,
        usable: impl FnOnce(&BTreeMap<String, String>) -> bool,
    ) -> io::Result<(Self, Recovered)> {
        let bytes = match patiently(|| fs::read(path)) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
            bytes => bytes?,
        };
        let (entries, mut length) = read_entries(&bytes);
        let recovered = match recover(entries, on_disk) {
            Recovered::Files(files) if !usable(&files) => Recovered::Foreign,
            recovered => recovered,
        };
        // A torn last line is what a crash leaves. More lines after one that cannot be read are
        // not, so they are kept for whoever wants to look.
        let unread = &bytes[length as usize..];
        if matches!(recovered, Recovered::Foreign) {
            patiently(|| fs::rename(path, free_name(path)))?;
            length = 0;
        } else if unread.contains(&b'\n') {
            fs::write(free_name(path), &bytes)?;
        }
        let file = patiently(|| {
            let mut options = OpenOptions::new();
            options.write(true).create(true).truncate(false).open(path)
        })?;
        Ok((Self { file, length }, recovered))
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

    /// Empties the journal, once all that it holds is saved. It must be empty on the disk
    /// before the next save, or a power cut could bring back what is older than that save.
    pub fn clear(&mut self, disk: &dyn Disk) -> io::Result<()> {
        if self.file.metadata()?.len() > 0 {
            patiently(|| disk.cut(&self.file, 0))?;
            self.length = 0;
            disk.flush(&self.file)?;
        }
        Ok(())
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

fn recover(entries: Vec<Entry>, on_disk: &BTreeMap<String, String>) -> Recovered {
    let mut known: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut newest = BTreeMap::new();
    for changed in entries.into_iter().flat_map(|entry| entry.files) {
        // The folder of a graphic may have been deleted since.
        if on_disk.contains_key(&changed.file) {
            let known = known.entry(changed.file.clone()).or_default();
            known.extend([changed.was, changed.is]);
            newest.insert(changed.file, changed.content.to_string());
        }
    }
    let belongs =
        |(file, known): (&String, &Vec<String>)| known.contains(&fingerprint(&on_disk[file]));
    if newest.is_empty() {
        Recovered::Nothing
    } else if known.iter().all(belongs) {
        Recovered::Files(newest)
    } else {
        Recovered::Foreign
    }
}

/// `journal-unused.jsonl` beside the journal, or the first with a number that is not taken.
fn free_name(path: &Path) -> PathBuf {
    let name = |number| match number {
        1 => "journal-unused.jsonl".to_owned(),
        _ => format!("journal-unused-{number}.jsonl"),
    };
    let mut paths = (1..).map(|number| path.with_file_name(name(number)));
    paths
        .find(|path| !path.exists())
        .expect("numbers do not run out")
}
