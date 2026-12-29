//! Moving and deleting files that another program may be looking at.

use std::io::{self, ErrorKind};
use std::path::Path;
use std::thread::sleep;
use std::time::{Duration, Instant};

const PAUSE: Duration = Duration::from_millis(100);

/// Tries again while the system refuses because a file is in use, as Windows does while antivirus
/// software reads a new file. It gives up after `most`, or once `stop` says so. This is for a
/// thread that may wait.
pub fn patiently(
    most: Duration,
    stop: impl Fn() -> bool,
    mut work: impl FnMut() -> io::Result<()>,
) -> io::Result<()> {
    let until = Instant::now() + most;
    loop {
        match work() {
            Err(error) if is_in_use(&error) && !stop() && Instant::now() < until => sleep(PAUSE),
            done => return done,
        }
    }
}

pub fn is_in_use(error: &io::Error) -> bool {
    const ERROR_SHARING_VIOLATION: i32 = 32;
    error.kind() == ErrorKind::PermissionDenied
        || (cfg!(windows) && error.raw_os_error() == Some(ERROR_SHARING_VIOLATION))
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

/// Whether a file could be replaced now. Windows refuses that while a program such as a player has
/// it open and does not allow it.
#[cfg(windows)]
pub fn can_be_replaced(file: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;

    use windows_sys::Win32::Foundation::GENERIC_READ;
    use windows_sys::Win32::Storage::FileSystem::DELETE;

    let mut options = std::fs::OpenOptions::new();
    let opened = options.access_mode(GENERIC_READ | DELETE).open(file);
    // The usual sharing is asked for, so only another program's refusal is found.
    !opened.is_err_and(|error| is_in_use(&error))
}

/// Elsewhere a file can be replaced while it is open.
#[cfg(not(windows))]
pub fn can_be_replaced(_: &Path) -> bool {
    true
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
                    false => Err(io::Error::from(ErrorKind::PermissionDenied)),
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
