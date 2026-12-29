//! The small pictures of a video on its clips in the timeline, in one image.

use std::path::{Path, PathBuf};

use mw_project::{FrameRate, Frames};
use mw_runtime::Tools;
use tokio_util::sync::CancellationToken;

use crate::MediaError;
use crate::cache::{self, Content};
use crate::editing_copy::{KEY_EVERY, rate_of};
use crate::ffmpeg::{self, Lane, Making, args, input_arguments};
use crate::probe::Probe;

/// How high each picture is, in pixels.
const HEIGHT: u32 = 120;
/// Browsers show no image that is longer than this on a side.
const LONGEST_SIDE: u32 = 16_384;
/// As wide as the image gets while its height allows it.
const WIDE: u32 = 4096;

/// How the pictures lie in the image. It follows from the video alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Layout {
    pub every_frames: Frames,
    pub width: u32,
    pub height: u32,
    columns: u32,
    rows: u32,
}

impl Layout {
    pub(crate) fn of(probe: &Probe, rate: FrameRate) -> Option<Layout> {
        let frames = probe.frames(rate_of(rate))?;
        let shape = f64::from(probe.width?) / f64::from(probe.height?);
        let width = (f64::from(HEIGHT) * shape / 2.0).round() as u32 * 2;
        let width = width.clamp(2, WIDE);
        let a_second = (rate_of(rate).round() as Frames).max(1);
        // Only a video of hours has too many pictures for one image. It gets one every 2
        // seconds, or 3, and so on.
        let most = LONGEST_SIDE / width * (LONGEST_SIDE / HEIGHT);
        let seconds = frames.div_ceil(a_second).div_ceil(most);
        let every_frames = a_second.saturating_mul(seconds);
        let pictures = frames.div_ceil(every_frames);
        let mut columns = pictures.min(WIDE / width);
        if pictures.div_ceil(columns) > LONGEST_SIDE / HEIGHT {
            columns = LONGEST_SIDE / width;
        }
        Some(Layout {
            every_frames,
            width,
            height: HEIGHT,
            columns,
            rows: pictures.div_ceil(columns),
        })
    }

    /// Part of a name in the cache. The number goes up when the way of making it changes.
    pub(crate) fn name(&self, rate: FrameRate) -> String {
        format!(
            "strip1-{}x{}-e{}-{}x{}.jpg",
            self.width, self.height, self.every_frames, rate.num, rate.den
        )
    }
}

/// The video to take the pictures from. Its frames are those of the project.
pub(crate) struct From<'a> {
    pub file: &'a Path,
    pub stream: u32,
    pub is_copy: bool,
}

/// Makes the image, if it is not there.
pub(crate) async fn make(
    tools: &Tools,
    project: &Path,
    content: &Content,
    from: From<'_>,
    layout: Layout,
    rate: FrameRate,
    cancel: &CancellationToken,
) -> Result<PathBuf, MediaError> {
    let mut input = Vec::new();
    let mut every = layout.every_frames;
    if from.is_copy && every.is_multiple_of(KEY_EVERY) {
        // The frames wanted all stand on their own, so no other is decoded.
        input = args(["-skip_frame", "nokey"]);
        every /= KEY_EVERY;
    }
    input.extend(input_arguments(from.file, None));
    let filters = format!(
        "select=not(mod(n\\,{every})),scale={}:{}:in_color_matrix=bt709:in_range=tv:\
         out_color_matrix=smpte170m:out_range=pc,format=yuv420p,setsar=1,tile={}x{},\
         setparams=range=pc:colorspace=smpte170m",
        layout.width, layout.height, layout.columns, layout.rows
    );
    let mut output = args(["-map", &format!("0:{}", from.stream), "-an", "-sn", "-dn"]);
    output.extend(args(["-vf", &filters, "-frames:v", "1"]));
    output.extend(args(["-c:v", "mjpeg", "-q:v", "4", "-color_range", "pc"]));
    // The usual range of a JPEG counts as unusual for these pixels.
    output.extend(args(["-strict", "unofficial", "-f", "image2pipe"]));
    let making = Making {
        threads: 2,
        input,
        output,
    };
    let made = content.made(project, &layout.name(rate));
    let work = |part: PathBuf| async move {
        ffmpeg::make(tools, making, &part, cancel, |_| {}).await?;
        // FFmpeg is content also when there was no picture.
        match std::fs::metadata(&part).map_err(MediaError::reading)?.len() {
            0 => Err(MediaError::NotPrepared { code: None }),
            _ => Ok(()),
        }
    };
    cache::make(project, made, Lane::small_things(), cancel, work).await
}

#[cfg(test)]
mod tests {
    use mw_project::MediaKind;

    use super::*;

    fn layout(width: u32, height: u32, seconds: f64, rate: FrameRate) -> Layout {
        let probe = Probe {
            kind: MediaKind::Video,
            picture: None,
            width: Some(width),
            height: Some(height),
            seconds: Some(seconds),
            video: None,
            sound: None,
        };
        Layout::of(&probe, rate).unwrap()
    }

    #[test]
    fn a_strip_has_a_picture_a_second_in_rows_that_a_browser_can_show() {
        let film = FrameRate { num: 30, den: 1 };
        let short = layout(1920, 1080, 3.5, film);
        assert_eq!(
            (short.every_frames, short.width, short.height),
            (30, 214, 120)
        );
        assert_eq!((short.columns, short.rows), (4, 1));
        let minute = layout(1080, 1920, 60.0, film);
        assert_eq!((minute.width, minute.columns, minute.rows), (68, 60, 1));
        let hour = layout(1920, 1080, 3600.0, film);
        assert_eq!((hour.every_frames, hour.columns), (30, 76));
        let day = layout(1920, 1080, 86_400.0, film);
        assert_eq!(day.every_frames, 30 * 9);
        for layout in [short, minute, hour, day] {
            assert!(layout.columns * layout.width <= LONGEST_SIDE);
            assert!(layout.rows * layout.height <= LONGEST_SIDE);
        }
        let ntsc = FrameRate {
            num: 30_000,
            den: 1001,
        };
        assert_eq!(layout(640, 360, 5.0, ntsc).every_frames, 30);
        assert_eq!(layout(10, 4000, 5.0, film).width, 2);
    }
}
