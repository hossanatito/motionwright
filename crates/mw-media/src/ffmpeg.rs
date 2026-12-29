//! Starting FFmpeg and FFprobe so that a file can neither lead them astray nor take the whole
//! computer.

use std::ffi::OsString;
use std::path::Path;
use std::sync::LazyLock;

use mw_runtime::{Tools, run_tool};
use serde::{Deserialize, Serialize};
use tokio::sync::{Semaphore, SemaphorePermit};
use tokio_util::sync::CancellationToken;

use crate::MediaError;

/// The kinds of file that are opened. A playlist (HLS, DASH, concat, ASX), a script and the
/// like are not among them, because those name other files and addresses to open.
const CONTAINERS: &str =
    "mov,matroska,avi,mpegts,mpeg,asf,flv,ogg,wav,w64,aiff,caf,mp3,aac,flac,amr,dv,gif,apng";

/// What limits the work on all files together, however many the user drops, so that the computer
/// stays usable while they edit. At most four things go on at a time: one of each lane.
pub(crate) struct Lane(Semaphore);

impl Lane {
    /// Copying into the project. Two copies at once would only make a disk slower.
    pub(crate) fn files() -> &'static Lane {
        static LANE: Lane = Lane(Semaphore::const_new(1));
        &LANE
    }

    /// Editing copies. Each takes half of the processor's cores for up to minutes.
    pub(crate) fn editing_copies() -> &'static Lane {
        static LANE: Lane = Lane(Semaphore::const_new(1));
        &LANE
    }

    /// Looking at files, sounds, waves and strips, which take seconds and one core or two. They
    /// do not have to wait for a long editing copy.
    pub(crate) fn small_things() -> &'static Lane {
        static LANE: Lane = Lane(Semaphore::const_new(1));
        &LANE
    }

    /// A sound that somebody is waiting for. It passes everything that is made ahead of time.
    pub(crate) fn asked_for() -> &'static Lane {
        static LANE: Lane = Lane(Semaphore::const_new(1));
        &LANE
    }

    pub(crate) async fn enter(
        &'static self,
        cancel: &CancellationToken,
    ) -> Result<SemaphorePermit<'static>, MediaError> {
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err(MediaError::Cancelled),
            // It is never closed.
            permit = self.0.acquire() => permit.map_err(|_| MediaError::Cancelled),
        }
    }
}

/// How many threads an editing copy may use: half of the cores, so that the window, its preview
/// and other programs have the rest.
pub(crate) fn half_the_cores() -> usize {
    static HALF: LazyLock<usize> =
        LazyLock::new(|| std::thread::available_parallelism().map_or(1, |cores| cores.get() / 2));
    (*HALF).max(1)
}

/// The pictures that are taken. FFmpeg is told which one it gets, because by the name alone it
/// can take one for a numbered series of files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PictureFormat {
    Png,
    Jpeg,
    Webp,
    Bmp,
}

impl PictureFormat {
    /// What the name of such a file ends with.
    pub(crate) fn ending(self) -> &'static str {
        match self {
            Self::Png => ".png",
            Self::Jpeg => ".jpg",
            Self::Webp => ".webp",
            Self::Bmp => ".bmp",
        }
    }

    fn demuxer(self) -> &'static str {
        match self {
            Self::Png => "png_pipe",
            Self::Jpeg => "jpeg_pipe",
            Self::Webp => "webp_pipe",
            Self::Bmp => "bmp_pipe",
        }
    }
}

/// The arguments with which FFmpeg and FFprobe open an imported file, `-i` included. No name can
/// be read as an option, a pattern or a protocol, and what the file itself names is not opened:
/// no address, and no other file.
///
/// `picture` is there for a still picture, and only then.
pub fn input_arguments(file: &Path, picture: Option<PictureFormat>) -> Vec<OsString> {
    let mut arguments = args(["-protocol_whitelist", "file"]);
    arguments.extend(match picture {
        Some(picture) => args(["-f", picture.demuxer()]),
        None => args(["-format_whitelist", CONTAINERS]),
    });
    arguments.extend(["-i".into(), file_argument(file)]);
    arguments
}

/// A path as FFmpeg takes it: whatever follows `file:` is the name, letter by letter. It also keeps
/// a film from leading to files in the folder in which FFmpeg works.
fn file_argument(file: &Path) -> OsString {
    let mut argument = OsString::from("file:");
    argument.push(file);
    argument
}

pub(crate) fn args<const N: usize>(texts: [&str; N]) -> Vec<OsString> {
    texts.map(OsString::from).into()
}

/// What FFmpeg makes of one input.
pub(crate) struct Making {
    /// How many threads may decode, and how many may encode.
    pub threads: usize,
    pub input: Vec<OsString>,
    /// Everything between the input and the output's name, with `-f`: the output has a name that
    /// says nothing about its format.
    pub output: Vec<OsString>,
}

/// How much of its output FFmpeg has written. It tells the time too, but with `-copyts` it counts
/// that from the first time it tells.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Written {
    Frames(u64),
    Bytes(u64),
}

/// Runs FFmpeg. `progress` hears how far it is.
pub(crate) async fn make(
    tools: &Tools,
    making: Making,
    to: &Path,
    cancel: &CancellationToken,
    mut progress: impl FnMut(Written) + Send,
) -> Result<(), MediaError> {
    let threads = making.threads.to_string();
    let mut arguments = args(["-hide_banner", "-nostdin", "-loglevel", "error"]);
    // The times stay as they are in the file. `Clock` says why.
    arguments.extend(args(["-nostats", "-progress", "pipe:1", "-y", "-copyts"]));
    arguments.extend(args(["-filter_threads", &threads, "-threads", &threads]));
    arguments.extend(making.input);
    // Titles, chapters and the like stay in the user's own file.
    arguments.extend(args(["-map_metadata", "-1", "-map_chapters", "-1"]));
    arguments.extend(args(["-threads", &threads]));
    arguments.extend(making.output);
    arguments.push(file_argument(to));
    run_tool(&tools.ffmpeg, &arguments, cancel.clone(), |line| {
        // It can say `N/A` until there is something.
        let number = |name| line.strip_prefix(name)?.trim().parse().ok();
        if let Some(frames) = number("frame=") {
            progress(Written::Frames(frames));
        } else if let Some(bytes) = number("total_size=") {
            progress(Written::Bytes(bytes));
        }
    })
    .await?;
    Ok(())
}

/// Reads a stream until something of it can be shown or heard, however much the file says to leave
/// out before. The answer has the size of the picture as FFmpeg turns it, or 0 by 0 for a sound.
pub(crate) async fn first_shown(
    tools: &Tools,
    input: Vec<OsString>,
    stream: u32,
    cancel: &CancellationToken,
) -> Result<Option<(u32, u32)>, MediaError> {
    let mut arguments = args(["-hide_banner", "-nostdin", "-loglevel", "error"]);
    arguments.extend(input);
    arguments.extend(args(["-map", &format!("0:{stream}"), "-frames", "1"]));
    // It writes a line for the frame, and before it some about the stream that begin with `#`.
    arguments.extend(args(["-f", "framecrc", "-"]));
    let (mut size, mut is_shown) = ((0, 0), false);
    let ran = run_tool(&tools.ffmpeg, &arguments, cancel.clone(), |line| {
        if let Some(sides) = line.strip_prefix("#dimensions 0: ") {
            let sides = sides.trim().split_once('x');
            size = sides
                .and_then(|(width, height)| Some((width.parse().ok()?, height.parse().ok()?)))
                .unwrap_or_default();
        } else if !line.starts_with('#') && !line.trim().is_empty() {
            is_shown = true;
        }
    });
    match ran.await.map_err(MediaError::from) {
        Ok(_) | Err(MediaError::NotPrepared { .. }) => Ok(is_shown.then_some(size)),
        Err(error) => Err(error),
    }
}

/// FFmpeg is content also when there was nothing to write.
pub(crate) fn check_not_empty(file: &Path) -> Result<(), MediaError> {
    match std::fs::metadata(file).map_err(MediaError::reading)?.len() {
        0 => Err(MediaError::NotPrepared { code: None }),
        _ => Ok(()),
    }
}

/// Runs FFprobe and gives all that it wrote. Ask for single fields only: a line is cut at 8 KiB.
pub(crate) async fn ask(
    tools: &Tools,
    questions: Vec<OsString>,
    input: Vec<OsString>,
    cancel: &CancellationToken,
    mut line: impl FnMut(&str) + Send,
) -> Result<(), MediaError> {
    let mut arguments = args(["-hide_banner", "-loglevel", "error"]);
    arguments.extend(questions);
    arguments.extend(input);
    run_tool(&tools.ffprobe, &arguments, cancel.clone(), |text| {
        line(text)
    })
    .await?;
    Ok(())
}
