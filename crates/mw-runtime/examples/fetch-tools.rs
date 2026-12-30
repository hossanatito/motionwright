//! Fetches Chrome and FFmpeg as the app does, for the tests on the build computers.
//!
//!     cargo run -p mw-runtime --example fetch-tools -- apps/desktop/src-tauri/tools.json <folder>
//!
//! What is in the folder already is not fetched again, and what does not belong there is deleted.
//! It prints one line for each program, such as `MW_FFMPEG_PATH=<path>`, and tells the rest on the
//! other output.

use std::path::PathBuf;
use std::process::ExitCode;

use mw_runtime::{Fetching, ToolFolder, ToolPins};

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let args = Vec::from_iter(std::env::args_os().skip(1).map(PathBuf::from));
    let [list, folder] = args.as_slice() else {
        eprintln!("Name the list of the programs, and the folder for them.");
        return ExitCode::FAILURE;
    };
    match fetch(list, folder).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}\n{error:?}");
            ExitCode::FAILURE
        }
    }
}

async fn fetch(list: &PathBuf, folder: &PathBuf) -> Result<(), Box<dyn std::error::Error>> {
    let pins: ToolPins = serde_json::from_str(&std::fs::read_to_string(list)?)?;
    let folder = ToolFolder::new(std::path::absolute(folder)?, pins);
    let mut tenth = None;
    let tools = folder
        .fetch(|now| match now {
            Fetching::Downloading { what, done, total } => {
                let now = done * 10 / total.max(1);
                if tenth.replace(now) != Some(now) {
                    eprintln!("{what}: {done} of {total} bytes of all");
                }
            }
            Fetching::Checking => eprintln!("Checking and unpacking"),
        })
        .await?;
    println!("MW_CHROME_PATH={}", tools.chrome.display());
    println!("MW_FFMPEG_PATH={}", tools.ffmpeg.display());
    println!("MW_FFPROBE_PATH={}", tools.ffprobe.display());
    Ok(())
}
