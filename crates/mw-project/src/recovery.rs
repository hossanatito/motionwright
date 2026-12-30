//! Reading a project's folder, and putting right what a crash, a power cut or another program
//! did to it. Nothing that is put aside is deleted, and all of it is told to the user.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::path::Path;

use time::OffsetDateTime;

use crate::disk::{Disk, NEW, is_name_of, is_there, new_name, patiently, write_free};
use crate::journal::{ChangedFile, Found, Journal, fingerprint};
use crate::problems::clips_without_graphic;
use crate::store::{OpenError, read_document};
use crate::{ClipId, LoadError, Problem, parse_graphic, parse_project};

pub(crate) const PROJECT_FILE: &str = "motionwright.json";
/// The file that makes a folder in `graphics/` a graphic.
pub const GRAPHIC_FILE: &str = "graphic.json";
pub(crate) const HISTORY_FOLDER: &str = ".motionwright/history";
const JOURNAL: &str = ".motionwright/history/journal.jsonl";

/// The text of files, by the path from the project's folder.
pub(crate) type Texts = BTreeMap<String, String>;

/// A project's files, as they were found and as they should be.
pub(crate) struct Recovered {
    /// What the files on the disk hold, whole or damaged.
    pub on_disk: Texts,
    /// The fingerprint of each file on the disk.
    pub fingerprints: BTreeMap<String, String>,
    /// What the files should hold, with the changes that were not saved.
    pub texts: Texts,
    pub journal: Journal,
    /// What the user has to know about it.
    pub notices: Vec<Problem>,
}

/// Whether there is a project in the folder, or what is left of one.
pub(crate) fn may_hold_project(folder: &Path) -> bool {
    let has_journal = || {
        let journal = fs::metadata(folder.join(JOURNAL));
        is_there(folder, JOURNAL) && journal.is_ok_and(|journal| journal.len() > 0)
    };
    is_there(folder, PROJECT_FILE)
        || matches!(whole_copy(folder, PROJECT_FILE), Ok(Some(_)))
        || has_journal()
}

/// Reads a project's files, with the changes that a crash kept from being saved. The caller
/// holds the project's lock.
pub(crate) fn recover(disk: &dyn Disk, folder: &Path) -> Result<Recovered, OpenError> {
    let mut notices = Vec::new();
    let mut files = read_files(folder)?;
    put_copy_back(disk, folder, PROJECT_FILE, &mut files, &mut notices)?;
    let damaged_project = match files.get(PROJECT_FILE) {
        Some(bytes) => match parse_project(&text(bytes)) {
            Err(error @ LoadError::Damaged { .. }) => Some(error),
            project => {
                project.map_err(|error| OpenError::load(folder, error))?;
                None
            }
        },
        None => None,
    };
    for name in graphic_folders(folder)? {
        put_copy_back(disk, folder, &graphic_file(&name), &mut files, &mut notices)?;
    }

    let found = Found::read(&folder.join(JOURNAL))?;
    let names: Vec<_> = files.keys().map(String::as_str).collect();
    let mut put_back: BTreeMap<String, ChangedFile> = BTreeMap::new();
    let mut everything = texts_of(&files);
    let mut unfit = Vec::new();
    for (file, latest) in found.latest(&names) {
        let content = latest.change.content.to_string();
        let is_whole = is_whole(&file, content.as_bytes());
        let fits = match files.get(&file) {
            Some(bytes) if !is_damaged(&file, bytes) => latest.known.contains(&fingerprint(bytes)),
            _ => is_there(
                folder,
                file.rsplit_once('/').map_or("", |(folder, _)| folder),
            ),
        };
        if is_whole {
            everything.insert(file.clone(), content);
        }
        if is_whole && fits {
            put_back.insert(file, latest.change);
        } else {
            unfit.push(file);
        }
    }

    let mut texts = with_changes(&files, &put_back);
    // Changes to several files belong together. Without some of them, the others may leave a
    // clip that shows nothing.
    let torn_apart = !unfit.is_empty() && {
        let before = clips_without_graphic_in(&texts_of(&files));
        let meant = clips_without_graphic_in(&everything);
        let now = clips_without_graphic_in(&texts);
        now.iter()
            .any(|clip| !before.contains(clip) && !meant.contains(clip))
    };
    if torn_apart {
        // A file that is lost still has nothing better than the journal.
        put_back.retain(|file, _| files.get(file).is_none_or(|bytes| is_damaged(file, bytes)));
        texts = with_changes(&files, &put_back);
    }
    if !texts.contains_key(PROJECT_FILE) {
        return Err(OpenError::NoProject);
    }
    if let (Some(error), false) = (damaged_project, put_back.contains_key(PROJECT_FILE)) {
        return Err(OpenError::load(folder, error));
    }

    for file in put_back.keys() {
        let damaged = files.get(file).map(Vec::as_slice);
        if damaged.is_none_or(|bytes| is_damaged(file, bytes)) {
            notices.push(put_back_notice(disk, folder, file, damaged)?);
        }
    }
    let fingerprints: BTreeMap<_, _> = files
        .iter()
        .map(|(file, bytes)| (file.clone(), fingerprint(bytes)))
        .collect();
    let is_damaged = found.is_damaged();
    let journal = if unfit.is_empty() && !is_damaged {
        found.go_on()?
    } else {
        let kept = format!("{HISTORY_FOLDER}/{}", found.keep_copy(disk)?);
        let unfit = unfit.join(" and ");
        let message = if torn_apart {
            format!(
                "The changes that were not saved could not be put back, because {unfit} is gone \
                 or was changed by another program. They were kept as {kept}."
            )
        } else if !unfit.is_empty() {
            format!(
                "Some changes that were not saved could not be put back, because another program \
                 has changed {unfit} since. They were kept as {kept}."
            )
        } else {
            format!(
                "Some changes that were not saved could not be read, because their record is \
                 damaged. It was kept as {kept}."
            )
        };
        let path = kept;
        notices.push(Problem { path, message });
        // Until they are saved, the changes that were put back need a journal of their own.
        let changes = put_back.into_values().map(|change| ChangedFile {
            was: fingerprints.get(&change.file).cloned().unwrap_or_default(),
            ..change
        });
        found.start_again(disk, changes.collect())?
    };
    Ok(Recovered {
        on_disk: texts_of(&files),
        fingerprints,
        texts,
        journal,
        notices,
    })
}

/// Keeps a copy of a file in the project's history, under a name with the date and time. The
/// answer is its path from the project's folder.
pub(crate) fn keep_copy(
    disk: &dyn Disk,
    folder: &Path,
    file: &str,
    bytes: &[u8],
) -> io::Result<String> {
    let history = folder.join(HISTORY_FOLDER);
    fs::create_dir_all(&history)?;
    let stem = graphic_folder(file).unwrap_or("motionwright");
    // Not every system tells a program's threads the local time.
    let now = OffsetDateTime::now_local().unwrap_or_else(|_| OffsetDateTime::now_utc());
    let (date, hour, minute, second) = (now.date(), now.hour(), now.minute(), now.second());
    let name = |number| {
        let number = match number {
            1 => String::new(),
            _ => format!(" {number}"),
        };
        format!("{stem} {date} {hour:02}.{minute:02}.{second:02}{number}.json")
    };
    let name = write_free(disk, &history, name, bytes)?;
    Ok(format!("{HISTORY_FOLDER}/{name}"))
}

pub(crate) fn graphic_file(folder: &str) -> String {
    format!("graphics/{folder}/{GRAPHIC_FILE}")
}

/// Whether a file in a graphic's folder is the project's own: its `graphic.json`, or what a save
/// has beside it for a moment. `path` is from that folder. All other files belong to the graphic,
/// also one with such a name further down.
///
/// These come and go while a project is open, and can be older than the graphic. So whoever copies
/// the folder, or wants to know whether something in it has changed, leaves them out.
pub fn is_graphic_file(path: &str) -> bool {
    is_name_of(GRAPHIC_FILE, path)
}

/// The name of the graphic's folder, if this is the file of a graphic.
pub(crate) fn graphic_folder(file: &str) -> Option<&str> {
    file.strip_prefix("graphics/")?
        .strip_suffix(GRAPHIC_FILE)?
        .strip_suffix('/')
}

/// Puts the `.new` file that a save had written in the place of a file that is missing or
/// damaged. It is as new as the last save that was tried.
fn put_copy_back(
    disk: &dyn Disk,
    folder: &Path,
    file: &str,
    files: &mut BTreeMap<String, Vec<u8>>,
    notices: &mut Vec<Problem>,
) -> io::Result<()> {
    let damaged = files.get(file).map(Vec::as_slice);
    if damaged.is_some_and(|bytes| !is_damaged(file, bytes)) {
        return Ok(());
    }
    if let Some(bytes) = whole_copy(folder, file)? {
        notices.push(put_back_notice(disk, folder, file, damaged)?);
        let path = folder.join(file);
        patiently(|| disk.rename(&new_name(&path), &path))?;
        files.insert(file.to_owned(), bytes);
    }
    Ok(())
}

/// Keeps what is left of a damaged file, and says that a whole one takes its place.
fn put_back_notice(
    disk: &dyn Disk,
    folder: &Path,
    file: &str,
    damaged: Option<&[u8]>,
) -> io::Result<Problem> {
    let what = if damaged.is_some() {
        "damaged"
    } else {
        "missing"
    };
    let mut message = format!("{file} was {what}, and the last whole copy was put back.");
    if let Some(bytes) = damaged
        && !bytes.is_empty()
    {
        let kept = keep_copy(disk, folder, file, bytes)?;
        message += &format!(" The damaged file was kept as {kept}.");
    }
    let path = file.to_owned();
    Ok(Problem { path, message })
}

/// What is in the `.new` beside a file, if that is a whole file.
fn whole_copy(folder: &Path, file: &str) -> io::Result<Option<Vec<u8>>> {
    if !is_there(folder, &format!("{file}{NEW}")) {
        return Ok(None);
    }
    let bytes = patiently(|| fs::read(new_name(&folder.join(file))))?;
    Ok(is_whole(file, &bytes).then_some(bytes))
}

/// `motionwright.json` and every `graphic.json` that is there.
fn read_files(folder: &Path) -> io::Result<BTreeMap<String, Vec<u8>>> {
    let graphics = graphic_folders(folder)?.into_iter();
    let names = graphics.map(|name| graphic_file(&name));
    std::iter::once(PROJECT_FILE.to_owned())
        .chain(names)
        .filter(|file| is_there(folder, file))
        .map(|file| {
            let bytes = patiently(|| fs::read(folder.join(&file)))?;
            Ok((file, bytes))
        })
        .collect()
}

/// The names of the folders in `graphics/`.
fn graphic_folders(folder: &Path) -> io::Result<Vec<String>> {
    let graphics = match fs::read_dir(folder.join("graphics")) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        graphics => graphics?,
    };
    // A folder with another kind of name was not made by this app.
    let names =
        graphics.filter_map(|entry| entry.map(|e| e.file_name().into_string().ok()).transpose());
    names.collect()
}

/// The text of a file. What is not text is damaged, and reading nothing says so too.
fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_owned()).unwrap_or_default()
}

fn texts_of(files: &BTreeMap<String, Vec<u8>>) -> Texts {
    let files = files.iter();
    files
        .map(|(file, bytes)| (file.clone(), text(bytes)))
        .collect()
}

fn with_changes(
    files: &BTreeMap<String, Vec<u8>>,
    changes: &BTreeMap<String, ChangedFile>,
) -> Texts {
    let mut texts = texts_of(files);
    let changes = changes.iter();
    texts.extend(changes.map(|(file, change)| (file.clone(), change.content.to_string())));
    texts
}

fn load(file: &str, bytes: &[u8]) -> Result<(), LoadError> {
    let text = text(bytes);
    if file == PROJECT_FILE {
        parse_project(&text).map(drop)
    } else {
        parse_graphic(&text).map(drop)
    }
}

fn is_whole(file: &str, bytes: &[u8]) -> bool {
    load(file, bytes).is_ok()
}

/// Whether nobody can read the file any more. One from a newer app is not damaged.
fn is_damaged(file: &str, bytes: &[u8]) -> bool {
    matches!(load(file, bytes), Err(LoadError::Damaged { .. }))
}

fn clips_without_graphic_in(texts: &Texts) -> BTreeSet<ClipId> {
    match read_document(texts) {
        Ok((document, ..)) => clips_without_graphic(&document),
        Err(_) => BTreeSet::new(),
    }
}
