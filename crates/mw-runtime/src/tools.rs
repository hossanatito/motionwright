//! Running the programs MotionWright uses, such as FFmpeg.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::pin;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::{Child, Command};
use tokio::task::spawn_blocking;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use crate::helper::{KILL_GRACE, keep_line, plain_path};
use crate::process_group::{Kind, ProcessGroup, is_closing};

/// How long to go on reading what a program wrote after it has ended.
const DRAIN_GRACE: Duration = Duration::from_secs(5);
/// How much of a line is kept, in bytes.
const LINE_LIMIT: usize = 8 * 1024;

/// Where the programs that MotionWright downloads are.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tools {
    pub chrome: PathBuf,
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
}

/// Why a program did not do its work. The messages are shown to users.
#[derive(Debug, Clone, thiserror::Error)]
pub enum ToolError {
    /// Holds the program's path and what the system said. That is for the log.
    #[error("A program MotionWright needs is missing or cannot be run.")]
    CannotStart(String),
    /// `last_lines` holds the last lines the program logged, one per line. They are technical.
    #[error("A program MotionWright needs reported a problem.")]
    Failed {
        code: Option<i32>,
        last_lines: String,
    },
    /// The program has ended.
    #[error("The work was cancelled.")]
    Cancelled,
    /// The program was told to end, but had not 2 seconds later. It may still be using its files.
    #[error("The work was cancelled, but it may still be running.")]
    NotStopped,
}

/// Runs a program to its end.
///
/// `line` gets each line of the program's standard output as it comes, without its ending: a line
/// feed, a carriage return or both. A line longer than 8 KiB is cut there. What the program writes
/// to standard error is its log, whose last lines are kept for `ToolError::Failed`. So have FFmpeg
/// write its progress with `-progress pipe:1 -nostats`.
///
/// A cancel ends the program at once, without asking it to clean up. The answer is then
/// `Cancelled` once the program has ended, or `NotStopped` if it does not end. Files it was writing
/// are the caller's to delete. Dropping the future ends the program too, without waiting for it.
/// Whatever the program started ends with it, however it ends. When the app closes, every program
/// is ended, and the answer is `Cancelled` too.
pub async fn run_tool(
    program: &Path,
    args: &[OsString],
    cancel: CancellationToken,
    mut line: impl FnMut(&str),
) -> Result<(), ToolError> {
    if cancel.is_cancelled() {
        return Err(ToolError::Cancelled);
    }
    let mut starting = pin!(start(program, args));
    let started = tokio::select! {
        biased;
        () = cancel.cancelled() => None,
        started = &mut starting => Some(started?),
    };
    let Some((mut child, group)) = started else {
        return Err(after_cancel(async {
            match starting.await {
                Ok((mut child, group)) => end(&mut child, &group).await,
                Err(_) => Ok(()),
            }
        })
        .await);
    };
    // They are there, because `start` asks for them.
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err(ToolError::CannotStart(program.display().to_string()));
    };

    let mut log = VecDeque::new();
    let ended = {
        let mut read = pin!(async {
            tokio::join!(
                for_each_short_line(stdout, |text| line(&String::from_utf8_lossy(text))),
                for_each_short_line(stderr, |text| keep_line(&mut log, text)),
            )
        });
        let finish = async {
            tokio::select! {
                status = child.wait() => {
                    // A program that it started could keep its output open.
                    group.end();
                    let _ = timeout(DRAIN_GRACE, &mut read).await;
                    status
                }
                _ = &mut read => child.wait().await,
            }
        };
        tokio::select! {
            biased;
            () = cancel.cancelled() => None,
            status = finish => Some(status),
        }
    };

    match ended {
        None => Err(after_cancel(end(&mut child, &group)).await),
        Some(Ok(status)) if status.success() => Ok(()),
        // Closing the app has ended it.
        Some(_) if is_closing() => Err(ToolError::Cancelled),
        Some(status) => Err(ToolError::Failed {
            code: status.ok().and_then(|status| status.code()),
            last_lines: Vec::from(log).join("\n"),
        }),
    }
}

/// Ends a program with all that it started, and waits until it has ended.
async fn end(child: &mut Child, group: &ProcessGroup) -> io::Result<()> {
    group.end();
    child.wait().await.map(|_| ())
}

/// What to answer to a cancel, given what ends the program.
async fn after_cancel(ending: impl Future<Output = io::Result<()>>) -> ToolError {
    match timeout(KILL_GRACE, ending).await {
        Ok(Ok(())) => ToolError::Cancelled,
        _ => ToolError::NotStopped,
    }
}

/// Calls `each` with every line, without its ending, until the pipe closes. Of a long line only
/// the start is kept, so that a program that never ends a line cannot fill the memory.
async fn for_each_short_line(pipe: impl AsyncRead + Unpin, mut each: impl FnMut(&[u8])) {
    let mut reader = BufReader::new(pipe);
    let mut line = Vec::new();
    let mut last = None;
    while let Ok(bytes) = reader.fill_buf().await
        && !bytes.is_empty()
    {
        for &byte in bytes {
            match byte {
                // The second half of an ending that has already been told.
                b'\n' if last == Some(b'\r') => {}
                b'\n' | b'\r' => {
                    each(&line);
                    line.clear();
                }
                _ if line.len() < LINE_LIMIT => line.push(byte),
                _ => {}
            }
            last = Some(byte);
        }
        let read = bytes.len();
        reader.consume(read);
    }
    if last.is_some_and(|byte| !matches!(byte, b'\n' | b'\r')) {
        each(&line);
    }
}

/// Starting a program can block for a long time, for example while antivirus software examines
/// it. If that finishes after `run_tool` has stopped waiting, the unclaimed group is
/// dropped, which ends the program.
async fn start(program: &Path, args: &[OsString]) -> Result<(Child, ProcessGroup), ToolError> {
    let program = plain_path(program);
    let mut command = Command::new(&program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let failed =
        move |why: String| ToolError::CannotStart(format!("{} ({why})", program.display()));
    match spawn_blocking(move || ProcessGroup::spawn(Kind::Tool, &mut command)).await {
        Ok(Ok(started)) => Ok(started),
        _ if is_closing() => Err(ToolError::Cancelled),
        Ok(Err(error)) => Err(failed(error.to_string())),
        Err(error) => Err(failed(error.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_cancel_tells_whether_the_program_has_ended() {
        let ended = after_cancel(async { Ok(()) }).await;
        assert!(matches!(ended, ToolError::Cancelled), "{ended:?}");
        let stuck = after_cancel(std::future::pending()).await;
        assert!(matches!(stuck, ToolError::NotStopped), "{stuck:?}");
    }
}
