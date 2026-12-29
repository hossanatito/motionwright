//! What can go wrong with an imported file, in words for the user.

use std::io;

use mw_runtime::ToolError;

use crate::room::SPARE;

/// The messages are shown to users. `for_log` has what helps to find a fault.
#[derive(Debug, Clone, thiserror::Error)]
pub enum MediaError {
    #[error("This file is empty.")]
    Empty,
    #[error("This is a folder. Import the files in it instead.")]
    Folder,
    #[error("The file is not there any more.")]
    Missing,
    #[error("MotionWright cannot read this kind of file.")]
    Unknown,
    #[error(
        "MotionWright cannot use this kind of picture. Save it as a PNG or a JPEG, and import that."
    )]
    UnknownPicture,
    #[error(
        "This picture is too large. MotionWright takes pictures of up to 250 million pixels. Make it smaller, and import that."
    )]
    LargePicture,
    #[error(
        "This file holds several recordings, one after the other, whose times do not fit \
         together. Import each recording as a file of its own."
    )]
    SeveralRecordings,
    #[error(
        "MotionWright cannot use the sound of this video, and does not want to leave it out \
         without a word. Save the video again as an MP4 with another program, and import that."
    )]
    UnusableSound,
    /// `free` leaves out what other work still needs.
    #[error(
        "There is not enough room on the disk. {} {}, and {} is free.",
        files_in_words(*.files),
        size_in_words(*.needed),
        size_in_words(*.free)
    )]
    NoRoom {
        files: usize,
        needed: u64,
        free: u64,
    },
    #[error("The disk is full. Make some room on it, and try again.")]
    DiskFull,
    #[error("The file could not be read. Check that it is still there and that you may open it.")]
    CannotRead(io::ErrorKind),
    #[error(
        "MotionWright could not write to the project's folder. Check that it is still there and \
         that you may change it."
    )]
    CannotWrite(io::ErrorKind),
    #[error("This file has no sound.")]
    NoSound,
    #[error("The speed has to be from 10 to 1000 percent.")]
    Speed,
    /// FFmpeg gave up on the file. Of what it said nothing is kept, because that can hold the
    /// file's title.
    #[error("This file could not be prepared. It may be damaged.")]
    NotPrepared { code: Option<i32> },
    #[error("A program MotionWright needs is missing or cannot be run.")]
    CannotStart,
    /// The project did not take the file. The reason is written for the user.
    #[error("{0}")]
    Refused(String),
    #[error("The work was cancelled.")]
    Cancelled,
}

impl MediaError {
    /// Our own words and numbers only: nothing out of a file and nothing FFmpeg said.
    pub fn for_log(&self) -> String {
        match self {
            Self::CannotRead(kind) | Self::CannotWrite(kind) => format!("{self} ({kind:?})"),
            Self::NotPrepared { code } => format!("{self} (exit code {code:?})"),
            Self::Refused(_) => "The project refused the file.".into(),
            _ => self.to_string(),
        }
    }

    pub fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled)
    }

    /// How much room has to be there before it is worth to try again, if the failure is not the
    /// file's own fault. That is 0 if it is not a matter of room.
    pub(crate) fn passes_with(&self) -> Option<u64> {
        match self {
            Self::NoRoom { needed, .. } => Some(*needed),
            Self::DiskFull => Some(SPARE),
            Self::CannotStart | Self::CannotWrite(_) => Some(0),
            _ => None,
        }
    }

    pub(crate) fn reading(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::NotFound => Self::Missing,
            kind => Self::CannotRead(kind),
        }
    }

    pub(crate) fn writing(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Self::DiskFull,
            kind => Self::CannotWrite(kind),
        }
    }
}

impl From<ToolError> for MediaError {
    fn from(error: ToolError) -> Self {
        match error {
            // It names the path, which can hold the name of the user.
            ToolError::CannotStart(_) => Self::CannotStart,
            // FFmpeg has no exit code of its own for this that all versions share.
            ToolError::Failed { last_lines, .. } if last_lines.contains("No space left") => {
                Self::DiskFull
            }
            ToolError::Failed { code, .. } => Self::NotPrepared { code },
            ToolError::Cancelled | ToolError::NotStopped => Self::Cancelled,
        }
    }
}

fn files_in_words(files: usize) -> String {
    match files {
        1 => "This file needs".into(),
        files => format!("These {files} files need"),
    }
}

/// Such as `1.2 GB`, counted as Windows does.
fn size_in_words(bytes: u64) -> String {
    const MB: f64 = 1024.0 * 1024.0;
    let mb = bytes as f64 / MB;
    if mb >= 1024.0 {
        format!("{:.1} GB", mb / 1024.0)
    } else {
        format!("{:.0} MB", mb.ceil())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_disk_is_said_with_numbers() {
        let error = MediaError::NoRoom {
            files: 1,
            needed: 6 * 1024 * 1024 * 1024 + 300 * 1024 * 1024,
            free: 900 * 1024 * 1024,
        };
        assert_eq!(
            error.to_string(),
            "There is not enough room on the disk. This file needs 6.3 GB, and 900 MB is free."
        );
    }

    #[test]
    fn what_ffmpeg_said_stays_out_of_the_log() {
        let failed = |last_lines: &str| {
            MediaError::from(ToolError::Failed {
                code: Some(69),
                last_lines: last_lines.into(),
            })
        };
        let error = failed("title: secret plans");
        assert!(!format!("{error:?} {error} {}", error.for_log()).contains("secret"));
        assert!(error.for_log().contains("69"));
        let gone = ToolError::CannotStart("C:\\Users\\Ann Smith\\ffmpeg.exe".into());
        let gone = MediaError::from(gone);
        assert!(!format!("{gone:?} {}", gone.for_log()).contains("Ann"));
        let full = failed("file:C:\\x: No space left on device");
        assert!(matches!(full, MediaError::DiskFull));
    }
}
