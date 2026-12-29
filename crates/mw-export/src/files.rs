//! Moving and deleting files that another program may be looking at.

use std::io::{self, ErrorKind};
use std::path::Path;
use std::thread::sleep;
use std::time::{Duration, Instant};

const PAUSE: Duration = Duration::from_millis(100);

/// How long to wait for a file that another program holds before that counts as trouble. A virus
/// scan can keep a computer busy for 40 seconds, and no work may be lost for that.
pub const HELD: Duration = Duration::from_secs(90);

/// Tries again while the system refuses because a file is in use, as Windows does while antivirus
/// software reads a new file. It gives up after `most`, or once `stop` says so. This is for a
/// thread that may wait.
pub fn patiently<T>(
    most: Duration,
    stop: impl Fn() -> bool,
    mut work: impl FnMut() -> io::Result<T>,
) -> io::Result<T> {
    let until = Instant::now() + most;
    loop {
        match work() {
            Err(error) if may_be_in_use(&error) && !stop() && Instant::now() < until => {
                sleep(PAUSE)
            }
            done => return done,
        }
    }
}

/// Windows has two ways to say that a file is in use, and uses the second also for what is not
/// allowed at all.
fn may_be_in_use(error: &io::Error) -> bool {
    is_in_use(error) || (cfg!(windows) && error.kind() == ErrorKind::PermissionDenied)
}

/// Whether another program has the file open, for sure.
pub fn is_in_use(error: &io::Error) -> bool {
    const ERROR_SHARING_VIOLATION: i32 = 32;
    const ERROR_LOCK_VIOLATION: i32 = 33;
    let codes = [ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION];
    let code = error.raw_os_error();
    error.kind() == ErrorKind::ResourceBusy
        || (cfg!(windows) && code.is_some_and(|code| codes.contains(&code)))
}

/// Whether a place is not there any more, such as a stick that was pulled out.
pub fn is_gone(error: &io::Error) -> bool {
    // Windows has many words for it: the drive is not there, not ready or not connected, and the
    // same for a folder on the network.
    const CODES: [i32; 10] = [15, 21, 53, 55, 59, 64, 67, 433, 1167, 1231];
    let code = error.raw_os_error();
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
        || (cfg!(windows) && code.is_some_and(|code| CODES.contains(&code)))
}

/// Deletes a file, or a folder with all that is in it, if it is there.
pub fn remove(path: &Path, most: Duration) -> io::Result<()> {
    let removed = patiently(
        most,
        || false,
        || {
            if std::fs::symlink_metadata(path)?.is_dir() {
                std::fs::remove_dir_all(path)
            } else {
                std::fs::remove_file(path)
            }
        },
    );
    match removed {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        done => done,
    }
}

/// Tries whether a file could be replaced now. Windows refuses that while a program such as a
/// player has it open and does not allow it.
#[cfg(windows)]
pub fn try_replacing(file: &Path) -> io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;

    use windows_sys::Win32::Storage::FileSystem::DELETE;

    // The usual sharing is asked for, so only another program's refusal is found.
    let mut options = std::fs::OpenOptions::new();
    options.access_mode(DELETE).open(file).map(drop)
}

/// Elsewhere a file can be replaced while it is open.
#[cfg(not(windows))]
pub fn try_replacing(_: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    #[test]
    fn a_file_in_use_is_tried_again_until_told_to_stop() {
        let tried = Cell::new(0);
        let refuse = |times: u32| {
            tried.set(0);
            let tried = &tried;
            move || {
                tried.set(tried.get() + 1);
                match tried.get() > times {
                    true => Ok(()),
                    false => Err(io::Error::from(ErrorKind::ResourceBusy)),
                }
            }
        };
        let long = Duration::from_secs(60);
        patiently(long, || false, refuse(2)).unwrap();
        assert_eq!(tried.get(), 3);
        patiently(long, || true, refuse(9)).unwrap_err();
        assert_eq!(tried.get(), 1);
        patiently(Duration::ZERO, || false, refuse(9)).unwrap_err();
        assert_eq!(tried.get(), 1);
    }

    #[test]
    fn what_is_not_there_is_no_trouble_to_delete() {
        let folder = tempfile::tempdir().unwrap();
        let inner = folder.path().join("a");
        std::fs::create_dir(&inner).unwrap();
        std::fs::write(inner.join("b"), "").unwrap();
        for _ in 0..2 {
            remove(&inner, Duration::ZERO).unwrap();
            assert!(!inner.exists());
        }
    }
}
