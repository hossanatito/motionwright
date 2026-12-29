//! Moving and deleting files that another program may be looking at.

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::thread::sleep;
use std::time::Duration;

/// How often to try while a file is in use. Antivirus software can hold on to new files for a
/// while, and Windows then refuses to move or delete them, or the folder they are in.
const TRIES: u32 = 40;
/// How often to try after a refusal that may be for good. On Windows, a file that is about to be
/// deleted gives the same error for a moment.
const TRIES_IF_REFUSED: u32 = 8;
const PAUSE: Duration = Duration::from_millis(250);

/// What a folder's name ends with while it is being deleted.
const DELETING: &str = "deleting";

/// Tries again while the system refuses because a file is in use, or seems to be. This can take 10
/// seconds, so it is for a thread that may wait.
fn patiently(work: impl FnMut() -> io::Result<()>) -> io::Result<()> {
    try_for(TRIES_IF_REFUSED, work)
}

fn try_for(tries_if_refused: u32, mut work: impl FnMut() -> io::Result<()>) -> io::Result<()> {
    let mut tried = 1;
    loop {
        let done = work();
        let tries = match &done {
            Err(error) if is_in_use(error) => TRIES,
            Err(error) if error.kind() == ErrorKind::PermissionDenied => tries_if_refused,
            _ => return done,
        };
        if tried >= tries {
            return done;
        }
        tried += 1;
        sleep(PAUSE);
    }
}

/// Only Windows refuses for that.
fn is_in_use(error: &io::Error) -> bool {
    const ERROR_SHARING_VIOLATION: i32 = 32;
    const ERROR_LOCK_VIOLATION: i32 = 33;
    let codes = [ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION];
    cfg!(windows)
        && error
            .raw_os_error()
            .is_some_and(|code| codes.contains(&code))
}

/// Moves a file or a folder.
pub fn rename(from: &Path, to: &Path) -> io::Result<()> {
    // Windows gives the same error for a folder that may not be moved as for one with a file in
    // it that is in use, so there a folder is always tried for long.
    let tries_if_refused = if cfg!(windows) && from.is_dir() {
        TRIES
    } else {
        TRIES_IF_REFUSED
    };
    try_for(tries_if_refused, || fs::rename(from, to))
}

/// Deletes a file.
pub fn remove_file(path: &Path) -> io::Result<()> {
    patiently(|| fs::remove_file(path))
}

/// Deletes a folder with all that is in it, under the name it has.
pub fn remove_all(folder: &Path) -> io::Result<()> {
    patiently(|| fs::remove_dir_all(folder))
}

/// Deletes a folder with all that is in it, if it is there. It gets another name first, so that
/// half a folder never passes for a whole one if this is cut short.
///
/// That name is the folder's own with `.deleting` after it. Whatever has it already is taken for
/// what an earlier try left, and deleted too. So this is only for places where the app gives all
/// the names, and not for a user's folders.
pub fn remove_folder(folder: &Path) -> io::Result<()> {
    match set_aside(folder)? {
        Some(doomed) => remove_all(&doomed),
        None => Ok(()),
    }
}

/// Gives a folder a name that never counts. The answer is nothing if there is no such folder.
fn set_aside(folder: &Path) -> io::Result<Option<PathBuf>> {
    if !folder.exists() {
        return Ok(None);
    }
    if folder.extension().is_some_and(|end| end == DELETING) {
        return Ok(Some(folder.to_owned()));
    }
    let doomed = folder.with_added_extension(DELETING);
    if doomed.exists() {
        // An earlier try was cut short.
        remove_all(&doomed)?;
    }
    rename(folder, &doomed)?;
    Ok(Some(doomed))
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    #[test]
    fn a_file_that_is_in_use_for_a_moment_is_tried_again() {
        let codes: &[i32] = if cfg!(windows) {
            // ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION and ERROR_LOCK_VIOLATION.
            &[5, 32, 33]
        } else {
            // EACCES.
            &[13]
        };
        for &code in codes {
            let tried = Cell::new(0);
            let done = patiently(|| {
                tried.set(tried.get() + 1);
                if tried.get() < 3 {
                    return Err(io::Error::from_raw_os_error(code));
                }
                Ok(())
            });
            assert!(done.is_ok(), "{code}: {done:?}");
            assert_eq!(tried.get(), 3);
        }
    }

    /// Nothing but its error tells a real refusal from a file that is about to go.
    #[test]
    fn a_refusal_is_not_tried_for_long() {
        let code = if cfg!(windows) { 5 } else { 13 };
        let began = std::time::Instant::now();
        let done = patiently(|| Err(io::Error::from_raw_os_error(code)));
        assert_eq!(done.unwrap_err().kind(), ErrorKind::PermissionDenied);
        assert!(began.elapsed() < Duration::from_secs(4));
    }

    #[test]
    fn other_trouble_is_told_at_once() {
        let tried = Cell::new(0);
        let done = patiently(|| {
            tried.set(tried.get() + 1);
            Err(ErrorKind::NotFound.into())
        });
        assert_eq!(done.unwrap_err().kind(), ErrorKind::NotFound);
        assert_eq!(tried.get(), 1);
    }

    #[test]
    fn a_folder_gets_a_name_that_never_counts_before_it_is_deleted() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("chrome-1.0.0");
        let doomed = temp.path().join("chrome-1.0.0.deleting");
        // An earlier try was cut short.
        fs::create_dir(&doomed).unwrap();
        fs::write(doomed.join("old"), "").unwrap();
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("new"), "").unwrap();

        assert_eq!(set_aside(&folder).unwrap(), Some(doomed.clone()));
        assert!(!folder.exists());
        assert!(doomed.join("new").exists() && !doomed.join("old").exists());

        remove_folder(&doomed).unwrap();
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);
        // One that is not there is no trouble.
        remove_folder(&folder).unwrap();
    }

    /// As antivirus software does while it reads a new program.
    #[cfg(windows)]
    #[test]
    fn a_folder_with_an_open_file_is_moved_and_deleted_once_the_file_is_let_go() {
        use std::os::windows::fs::OpenOptionsExt;

        let hold = |path: PathBuf| {
            let mut options = fs::OpenOptions::new();
            let file = options.read(true).share_mode(0).open(path).unwrap();
            std::thread::spawn(move || {
                sleep(Duration::from_millis(600));
                drop(file);
            })
        };
        let temp = tempfile::tempdir().unwrap();
        let (from, to) = (temp.path().join("from"), temp.path().join("to"));
        fs::create_dir(&from).unwrap();
        fs::write(from.join("a.exe"), "program").unwrap();
        let held = hold(from.join("a.exe"));
        rename(&from, &to).unwrap();
        held.join().unwrap();
        let held = hold(to.join("a.exe"));
        remove_folder(&to).unwrap();
        held.join().unwrap();
        fs::create_dir(&to).unwrap();
        fs::write(to.join("a.exe"), "program").unwrap();
        let held = hold(to.join("a.exe"));
        remove_all(&to).unwrap();
        held.join().unwrap();
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);
    }
}
