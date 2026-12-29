//! Names for files and folders, as Windows sees them.

use crate::validate::is_device_name;

/// Short enough that what lies deep in a project's folder stays under the 260 characters that
/// some programs on Windows allow for a whole path.
const LONGEST: usize = 60;

/// The nearest name to the one given that a file or folder can have on Windows. `None` if
/// nothing of it can be used.
pub fn safe_name(name: &str) -> Option<String> {
    let allowed = |c: char| {
        if c.is_control() || r#"\/:*?"<>|"#.contains(c) {
            '-'
        } else {
            c
        }
    };
    let name: String = name.trim().chars().map(allowed).take(LONGEST).collect();
    // Windows drops these from the end of a name.
    let name = name.trim_end_matches(['.', ' ']);
    if name.is_empty() {
        None
    } else if is_device_name(name) {
        Some(format!("_{name}"))
    } else {
        Some(name.to_owned())
    }
}

/// Whether two paths inside a project mean one file. Windows and macOS do not tell large letters
/// from small ones, and a project has to mean the same on every computer.
pub fn is_same_file(a: &str, b: &str) -> bool {
    a == b || a.to_lowercase() == b.to_lowercase()
}
