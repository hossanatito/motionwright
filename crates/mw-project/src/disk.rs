//! Changing files so that a crash or a full disk leaves them whole.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::is_same_file;

/// Each step in which a save changes the disk. Tests put one in its place that fails or ends
/// the program at a chosen step.
pub trait Disk: Send + Sync {
    fn write(&self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
        file.write_all(bytes)
    }

    /// Waits until the file is really on the disk, not only on its way there.
    fn flush(&self, file: &File) -> io::Result<()> {
        file.sync_all()
    }

    /// Puts a file in the place of another.
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        fs::rename(from, to)
    }

    fn cut(&self, file: &File, length: u64) -> io::Result<()> {
        file.set_len(length)
    }
}

pub struct RealDisk;

impl Disk for RealDisk {}

/// The ends of the names under which a save writes a file before it takes the place of the old one.
pub(crate) const NEW: &str = ".new";
const NEWER: &str = ".newer";

/// Replaces a file, or makes it. The text goes into a new file beside it, which then takes its
/// place, so that there is always a whole file: the old one or the new one.
pub(crate) fn replace_file(disk: &dyn Disk, path: &Path, text: &str) -> io::Result<()> {
    let new = new_name(path);
    if exists(path) || !exists(&new) {
        return replace_through(disk, &new, path, text);
    }
    // The file itself is gone, so `.new` may be the last whole copy. It stays until there is
    // another.
    replace_through(disk, &with_end(path, NEWER), path, text)?;
    // If it cannot be deleted now, the next save does it.
    let _ = fs::remove_file(new);
    Ok(())
}

fn replace_through(disk: &dyn Disk, new: &Path, path: &Path, text: &str) -> io::Result<()> {
    let written = write_new(disk, new, text);
    let is_whole = written.is_ok();
    let replaced = written.and_then(|()| {
        patiently(|| disk.rename(new, path))?;
        flush_folder(path);
        Ok(())
    });
    if replaced.is_err() && (exists(path) || !is_whole) {
        // Nothing needs it, but a full disk needs the room. If it cannot be deleted now, the
        // next save does it.
        let _ = fs::remove_file(new);
    }
    replaced
}

/// Where a save writes a file before it takes the place of the old one.
pub(crate) fn new_name(path: &Path) -> PathBuf {
    with_end(path, NEW)
}

/// Whether this is the name of a file, or one of those that a save of it writes beside it.
pub(crate) fn is_name_of(file: &str, name: &str) -> bool {
    ["", NEW, NEWER]
        .iter()
        .any(|end| is_same_file(name, &format!("{file}{end}")))
}

fn with_end(path: &Path, end: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(end);
    name.into()
}

fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn write_new(disk: &dyn Disk, path: &Path, text: &str) -> io::Result<()> {
    // One may be left from a save that was cut off. A link in its place is not followed.
    match patiently(|| fs::remove_file(path)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let mut file = patiently(|| OpenOptions::new().write(true).create_new(true).open(path))?;
    disk.write(&mut file, text.as_bytes())?;
    disk.flush(&file)
}

/// Writes a file under the first of the names for 1, 2, 3 and so on that is not taken. The
/// answer is that name.
pub(crate) fn write_free(
    disk: &dyn Disk,
    folder: &Path,
    name: impl Fn(u32) -> String,
    bytes: &[u8],
) -> io::Result<String> {
    for name in (1..).map(name) {
        let path = folder.join(&name);
        let mut file = match OpenOptions::new().write(true).create_new(true).open(&path) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            file => file?,
        };
        let written = disk
            .write(&mut file, bytes)
            .and_then(|()| disk.flush(&file));
        if let Err(error) = written {
            drop(file);
            // Half a copy is of no use to anyone.
            let _ = fs::remove_file(&path);
            return Err(error);
        }
        return Ok(name);
    }
    unreachable!("numbers do not run out")
}

/// Makes the new name last through a power cut. NTFS writes such changes down in order by
/// itself, and Windows does not let a folder be flushed.
fn flush_folder(path: &Path) {
    if cfg!(unix)
        && let Some(folder) = path.parent()
        && let Ok(folder) = File::open(folder)
    {
        // Not every file system can do it.
        let _ = folder.sync_all();
    }
}

/// Tries again for about a second when another program, such as a virus scanner, has the file
/// open. That happens on Windows only, mostly just after a file was written.
pub fn patiently<T>(mut attempt: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut wait = Duration::from_millis(10);
    loop {
        match attempt() {
            Err(error) if is_held(&error) && wait < Duration::from_secs(1) => {
                std::thread::sleep(wait);
                wait *= 2;
            }
            result => return result,
        }
    }
}

fn is_held(error: &io::Error) -> bool {
    const ACCESS_DENIED: i32 = 5;
    const SHARING_VIOLATION: i32 = 32;
    const LOCK_VIOLATION: i32 = 33;
    const USER_MAPPED_FILE: i32 = 1224;
    cfg!(windows)
        && matches!(
            error.raw_os_error(),
            Some(ACCESS_DENIED | SHARING_VIOLATION | LOCK_VIOLATION | USER_MAPPED_FILE)
        )
}

/// The kind of fault and the system's own number for it, for the log. All else that an error says
/// can hold the names of the user's folders.
pub fn disk_fault(error: &io::Error) -> String {
    match error.raw_os_error() {
        Some(code) => format!("{:?}, code {code}", error.kind()),
        None => format!("{:?}", error.kind()),
    }
}

/// What the user can do about it, where that can be told.
pub(crate) fn sentence(error: &io::Error) -> &'static str {
    const NOT_ALLOWED: &str =
        "MotionWright may not change this folder, or another program is using it.";
    match error.kind() {
        _ if is_held(error) => NOT_ALLOWED,
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => {
            "The disk is full. Make some room on it."
        }
        io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => NOT_ALLOWED,
        io::ErrorKind::NotFound => "The project's folder is not there any more.",
        _ => "The disk reported an error.",
    }
}

/// Whether the path leads to something without going through a link, which could lead out of
/// the project. `path` is relative to `folder` and has `/` separators.
pub(crate) fn is_there(folder: &Path, path: &str) -> bool {
    let mut place = folder.to_owned();
    path.split('/').all(|part| {
        place.push(part);
        fs::symlink_metadata(&place).is_ok_and(|found| !found.file_type().is_symlink())
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    /// Writes down which names a file has before it gets its own.
    #[derive(Default)]
    struct Names(Mutex<Vec<String>>);

    impl Disk for Names {
        fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
            let name = from.file_name().unwrap().to_str().unwrap();
            self.0.lock().unwrap().push(name.to_owned());
            fs::rename(from, to)
        }
    }

    #[test]
    fn every_name_that_a_save_gives_a_file_is_known() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("graphic.json");
        let names = Names::default();
        replace_file(&names, &path, "one").unwrap();
        // The last whole copy is the one that a save was about to put there.
        fs::rename(&path, new_name(&path)).unwrap();
        replace_file(&names, &path, "two").unwrap();
        let names = names.0.into_inner().unwrap();
        assert_eq!(names, ["graphic.json.new", "graphic.json.newer"]);
        for name in names.iter().map(String::as_str).chain(["graphic.json"]) {
            assert!(is_name_of("graphic.json", name), "{name}");
        }
        for name in [
            "graphic.json.old",
            "graphic.json.new.new",
            "src/graphic.json",
            "logo.png",
        ] {
            assert!(!is_name_of("graphic.json", name), "{name}");
        }
    }
}
