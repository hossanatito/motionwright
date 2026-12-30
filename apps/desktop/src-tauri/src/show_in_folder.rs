//! Shows a file in the computer's own file manager, such as Explorer.

use std::path::Path;

#[cfg(windows)]
pub fn show_in_folder(file: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    let folder = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    // Explorer has its own way of reading what follows, and a name cannot hold a quotation mark.
    let mut argument = std::ffi::OsString::from("/select,\"");
    argument.push(file);
    argument.push("\"");
    let mut explorer = std::process::Command::new(Path::new(&folder).join("explorer.exe"));
    open_with(explorer.raw_arg(argument))
}

#[cfg(not(windows))]
pub fn show_in_folder(file: &Path) -> Result<(), String> {
    let folder = file.parent().unwrap_or(file);
    open_with(std::process::Command::new("xdg-open").arg(folder))
}

fn open_with(program: &mut std::process::Command) -> Result<(), String> {
    match program.spawn() {
        Ok(mut child) => {
            // Its answer says nothing, but somebody has to take it.
            std::thread::spawn(move || child.wait());
            Ok(())
        }
        Err(error) => {
            log::error!("The folder could not be shown: {:?}", error.kind());
            Err("The folder could not be shown.".into())
        }
    }
}
