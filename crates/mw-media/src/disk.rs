//! What the standard library does not say about disks.

use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use crate::cache::lock;

/// What tests say is free, by the project's folder.
static PRETENDED: LazyLock<Mutex<HashMap<PathBuf, u64>>> = LazyLock::new(Mutex::default);

/// For tests: lets a project's disk have so many free bytes, or as many as there are.
pub fn pretend_free_space(project: &Path, bytes: Option<u64>) {
    let mut pretended = lock(&PRETENDED);
    match bytes {
        Some(bytes) => pretended.insert(project.to_owned(), bytes),
        None => pretended.remove(project),
    };
}

/// How many bytes this user can still write to the disk that holds a project.
pub(crate) fn free_space(project: &Path) -> io::Result<u64> {
    let pretended = lock(&PRETENDED).get(project).copied();
    pretended.map_or_else(|| really_free(project), Ok)
}

#[cfg(unix)]
fn really_free(folder: &Path) -> io::Result<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let folder = CString::new(folder.as_os_str().as_bytes())?;
    // SAFETY: all zeros is a valid `statvfs`, and the call only fills it in.
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: both pointers are valid during the call, and the path ends with a zero.
    if unsafe { libc::statvfs(folder.as_ptr(), &mut stat) } != 0 {
        return Err(io::Error::last_os_error());
    }
    #[allow(
        clippy::unnecessary_cast,
        clippy::useless_conversion,
        reason = "the types differ between systems"
    )]
    Ok((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

#[cfg(windows)]
fn really_free(folder: &Path) -> io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;

    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    // A folder on another computer has to end with a backslash.
    let mut wide: Vec<u16> = folder.as_os_str().encode_wide().collect();
    if wide.last() != Some(&u16::from(b'\\')) {
        wide.push(u16::from(b'\\'));
    }
    wide.push(0);
    let mut free = 0;
    // SAFETY: the pointers are valid during the call, the path ends with a zero, and the two
    // numbers that are not wanted may be null.
    let done = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, null_mut(), null_mut()) };
    if done == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(free)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn free_space_is_told() {
        let folder = tempfile::tempdir().unwrap();
        assert!(free_space(folder.path()).unwrap() > 0);
        free_space(&folder.path().join("nothing")).unwrap_err();
    }
}
