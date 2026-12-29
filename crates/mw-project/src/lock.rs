//! Keeps a project from being open twice.

use std::fs::{File, OpenOptions, TryLockError};
use std::io;
use std::path::Path;
use std::time::Duration;

use crate::disk::patiently;

/// Held while a project is open. The operating system lets go of it when the app ends, however
/// it ends. The file stays, and means nothing by itself.
pub(crate) struct ProjectLock {
    _file: File,
}

impl ProjectLock {
    /// `None` if another program, or this one, holds the lock.
    pub fn take(path: &Path) -> io::Result<Option<Self>> {
        let file = patiently(|| {
            let mut options = OpenOptions::new();
            options.write(true).create(true).truncate(false).open(path)
        })?;
        // Windows may take a moment to let go of what a program that crashed had locked.
        for attempt in 1.. {
            match file.try_lock() {
                Ok(()) => break,
                Err(TryLockError::WouldBlock) if attempt < 10 => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(TryLockError::WouldBlock) => return Ok(None),
                Err(TryLockError::Error(error)) => return Err(error),
            }
        }
        Ok(Some(Self { _file: file }))
    }
}
