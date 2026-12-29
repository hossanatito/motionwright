//! Running the programs MotionWright uses, such as FFmpeg.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::{Child, Command};
use tokio::task::spawn_blocking;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use crate::helper::{KILL_GRACE, for_each_line, keep_line, plain_path};

/// How long to go on reading what a program wrote after it has ended. Only a program that it
/// started itself could keep its output open longer.
const DRAIN_GRACE: Duration = Duration::from_secs(5);

/// Where the programs that MotionWright downloads are.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tools {
    pub chrome: PathBuf,
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
}

/// Why a program did not do its work.
#[derive(Debug, Clone, thiserror::Error)]
pub enum ToolError {
    #[error("A program MotionWright needs could not be run: {0}")]
    CannotStart(String),
    /// `last_lines` holds the last lines the program logged, one per line. They are technical.
    #[error("A program MotionWright needs reported a problem.")]
    Failed {
        code: Option<i32>,
        last_lines: String,
    },
    #[error("The work was cancelled.")]
    Cancelled,
}

/// Runs a program to its end.
///
/// `line` gets each line of the program's standard output as it comes, without its ending. What
/// the program writes to standard error is its log, whose last lines are kept for
/// `ToolError::Failed`. So have FFmpeg write its progress with `-progress pipe:1 -nostats`.
///
/// A cancel ends the program at once, without asking it to clean up, and is answered when it has
/// ended. Files it was writing are then the caller's to delete. Dropping the future ends the
/// program too.
pub async fn run_tool(
    program: &Path,
    args: &[OsString],
    cancel: CancellationToken,
    mut line: impl FnMut(&str),
) -> Result<(), ToolError> {
    let mut child = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(ToolError::Cancelled),
        child = start(program, args) => child?,
    };
    // They are there, because `start` asks for them.
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err(ToolError::CannotStart(program.display().to_string()));
    };

    let mut log = VecDeque::new();
    let ended = {
        let read = async {
            tokio::join!(
                for_each_line(stdout, |text| line(&String::from_utf8_lossy(text))),
                for_each_line(stderr, |text| keep_line(&mut log, text)),
            )
        };
        tokio::pin!(read);
        let end = async {
            tokio::select! {
                status = child.wait() => {
                    let _ = timeout(DRAIN_GRACE, &mut read).await;
                    status
                }
                _ = &mut read => child.wait().await,
            }
        };
        tokio::select! {
            biased;
            () = cancel.cancelled() => None,
            status = end => Some(status),
        }
    };

    match ended {
        None => {
            let _ = child.start_kill();
            let _ = timeout(KILL_GRACE, child.wait()).await;
            Err(ToolError::Cancelled)
        }
        Some(Ok(status)) if status.success() => Ok(()),
        Some(status) => Err(ToolError::Failed {
            code: status.ok().and_then(|status| status.code()),
            last_lines: Vec::from(log).join("\n"),
        }),
    }
}

/// Starting a program can block for a long time, for example while antivirus software examines
/// it. If that finishes after a cancel, the unclaimed `Child` is dropped, which ends the program.
async fn start(program: &Path, args: &[OsString]) -> Result<Child, ToolError> {
    let program = plain_path(program);
    let mut command = Command::new(&program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    let failed =
        move |why: String| ToolError::CannotStart(format!("{} ({why})", program.display()));
    match spawn_blocking(move || command.spawn()).await {
        Ok(Ok(child)) => Ok(child),
        Ok(Err(error)) => Err(failed(error.to_string())),
        Err(error) => Err(failed(error.to_string())),
    }
}
