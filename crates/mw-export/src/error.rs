//! What can go wrong with an export, in words for the user.

use std::io;

use mw_media::MediaError;
use mw_runtime::ToolError;

use crate::files::is_gone;

/// The messages are shown to users. They can hold the names of files and graphics, so log
/// `for_log` instead.
#[derive(Debug, Clone, thiserror::Error)]
pub enum ExportError {
    #[error("The export was cancelled.")]
    Cancelled,
    /// A program was told to end, but has not.
    #[error(
        "The export was cancelled, but a program it used may still be running. Close MotionWright \
         and open it again before the next export."
    )]
    NotStopped,
    #[error("This size cannot be exported.")]
    Scale,
    #[error("There is nothing to export yet. Put something on the timeline first.")]
    Empty,
    #[error(
        "A graphic on the timeline is not in the project any more. Remove its clip, and export \
         again."
    )]
    GraphicMissing,
    #[error("“{name}” is not in the project's folder any more. Put it back, or remove its clips.")]
    FileMissing { name: String },
    #[error(
        "“{name}” breaks off before the end of a clip that uses it. It may be damaged, or only a \
         part of it was copied. Put a whole copy in its place, or shorten the clip."
    )]
    FileCut { name: String },
    /// `reason` is a sentence for the user.
    #[error("“{name}” could not be used. {reason}")]
    Media { name: String, reason: MediaError },
    /// The project's disk has no room for the sound of a file. `reason` is a sentence for the user.
    #[error("The sound of “{name}” could not be prepared. {reason}")]
    NoRoom { name: String, reason: MediaError },
    /// `reason` is a sentence for the user, from the engine. It can quote the graphic.
    #[error("The graphic “{name}” could not be rendered. {reason}")]
    Graphic { name: String, reason: String },
    #[error("The helper that renders graphics stopped working. Export again.")]
    Helper,
    #[error("The disk that holds the project is full. Make some room on it, and export again.")]
    ProjectDiskFull,
    #[error("The disk you are saving to is full. Make some room on it, and export again.")]
    TargetDiskFull,
    #[error(
        "MotionWright could not work in the project's folder. Check that it is still there and \
         that you may change it."
    )]
    ProjectFolder(io::ErrorKind),
    #[error(
        "The folder you are saving to is not there any more. If it is on a stick or on the \
         network, connect it again, or choose another place."
    )]
    TargetGone(io::ErrorKind),
    #[error("You are not allowed to save in that folder. Choose another place for the video.")]
    TargetNotAllowed(io::ErrorKind),
    /// Anything else, such as a disk that is broken.
    #[error("The video could not be saved there. Choose another place for it.")]
    TargetFolder(io::ErrorKind),
    #[error("“{name}” is a folder. Choose another name for the video.")]
    TargetIsFolder { name: String },
    #[error("“{name}” is write-protected. Take the protection off, or choose another name.")]
    TargetProtected { name: String },
    #[error(
        "MotionWright keeps its own files in that folder. Choose a place outside the project's \
         folder."
    )]
    TargetInProject,
    #[error(
        "“{name}” is in use by another program, such as a video player. Close it there, and \
         export again."
    )]
    TargetInUse { name: String },
    /// Holds the program's path and what the system said, for the log.
    #[error("A program MotionWright needs is missing or cannot be run.")]
    CannotStart(String),
    #[error("The video could not be put together. Try to export it again.")]
    Failed { code: Option<i32> },
}

impl ExportError {
    /// Our own words and numbers only: no names, and nothing that an engine or FFmpeg said.
    pub fn for_log(&self) -> String {
        match self {
            Self::FileMissing { .. } => "A file of the project is missing.".into(),
            Self::FileCut { .. } => "A file of the project breaks off.".into(),
            Self::Media { reason, .. } => format!("A file could not be used: {}", reason.for_log()),
            Self::NoRoom { reason, .. } => reason.for_log(),
            Self::Graphic { .. } => "A graphic could not be rendered.".into(),
            Self::TargetInUse { .. } => "The file to replace is in use.".into(),
            Self::TargetIsFolder { .. } => "The file to replace is a folder.".into(),
            Self::TargetProtected { .. } => "The file to replace is write-protected.".into(),
            Self::ProjectFolder(kind)
            | Self::TargetGone(kind)
            | Self::TargetNotAllowed(kind)
            | Self::TargetFolder(kind) => format!("{self} ({kind:?})"),
            Self::CannotStart(why) => format!("{self} {why}"),
            Self::Failed { code } => format!("{self} (exit code {code:?})"),
            _ => self.to_string(),
        }
    }

    /// Trouble with a file in the project's cache.
    pub(crate) fn in_project(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Self::ProjectDiskFull,
            kind => Self::ProjectFolder(kind),
        }
    }

    /// Trouble with the finished file.
    pub(crate) fn in_target(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Self::TargetDiskFull,
            kind if is_gone(&error) => Self::TargetGone(kind),
            kind @ (io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem) => {
                Self::TargetNotAllowed(kind)
            }
            kind => Self::TargetFolder(kind),
        }
    }

    /// `full` is what a full disk means for what the program was writing.
    pub(crate) fn from_tool(error: ToolError, full: Self) -> Self {
        match error {
            ToolError::CannotStart(why) => Self::CannotStart(why),
            // FFmpeg has no exit code of its own for this that all versions share.
            ToolError::Failed { last_lines, .. } if last_lines.contains("No space left") => full,
            ToolError::Failed { code, .. } => Self::Failed { code },
            ToolError::Cancelled => Self::Cancelled,
            ToolError::NotStopped => Self::NotStopped,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_disk_is_told_from_other_trouble() {
        let failed = |last_lines: &str| {
            let error = ToolError::Failed {
                code: Some(1),
                last_lines: last_lines.into(),
            };
            ExportError::from_tool(error, ExportError::TargetDiskFull)
        };
        let full = failed("file:C:\\secret.mp4: No space left on device");
        assert!(matches!(full, ExportError::TargetDiskFull));
        let other = failed("secret.mp4: Invalid data");
        assert!(matches!(other, ExportError::Failed { code: Some(1) }));
        assert!(!format!("{other:?} {}", other.for_log()).contains("secret"));
    }

    #[test]
    fn names_and_what_an_engine_says_stay_out_of_the_log() {
        for error in [
            ExportError::FileMissing {
                name: "secret".into(),
            },
            ExportError::FileCut {
                name: "secret".into(),
            },
            ExportError::Graphic {
                name: "secret".into(),
                reason: "secret".into(),
            },
            ExportError::TargetInUse {
                name: "secret".into(),
            },
            ExportError::TargetIsFolder {
                name: "secret".into(),
            },
            ExportError::TargetProtected {
                name: "secret".into(),
            },
        ] {
            assert!(error.to_string().contains("secret"));
            assert!(!error.for_log().contains("secret"));
        }
    }
}
