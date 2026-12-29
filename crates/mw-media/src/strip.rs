//! The small pictures of a video on its clips in the timeline, in one image.

use std::path::{Path, PathBuf};

use mw_project::{FrameRate, Frames};

use crate::MediaError;
use crate::cache::{self, Content, Work};
use crate::editing_copy::{KEY_EVERY, rate_of};
use crate::ffmpeg::{self, Lane, Making, args, input_arguments};
use crate::probe::Probe;

/// How high each picture is, in pixels.
const HEIGHT: u32 = 120;
/// How many pixels the image may have: 600 pictures of 16:9. The window holds all of them in
/// memory, with 4 bytes each: 62 MB.
const MOST_PIXELS: u32 = 600 * 214 * HEIGHT;
const MOST_PICTURES: u32 = 600;
/// As wide as the image gets. Browsers show none that is over 16,384 on a side.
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
        // A longer video has a picture every 2 seconds, or 3, and so on.
        let most = (MOST_PIXELS / (width * HEIGHT)).clamp(1, MOST_PICTURES);
        let seconds = frames.div_ceil(a_second).div_ceil(most);
        let every_frames = a_second.saturating_mul(seconds);
        let pictures = frames.div_ceil(every_frames);
        let columns = pictures.min(WIDE / width);
        Some(Layout {
            every_frames,
            width,
            height: HEIGHT,
            columns,
            rows: pictures.div_ceil(columns),
        })
    }

    /// How many bytes the image takes at most.
    pub(crate) fn expected_bytes(&self) -> u64 {
        let pictures = u64::from(self.columns) * u64::from(self.rows);
        pictures * u64::from(self.width) * u64::from(self.height)
    }

    /// Part of a name in the cache. The number goes up when the way of making it changes.
    pub(crate) fn name(&self, rate: FrameRate) -> String {
        format!(
            "strip2-{}x{}-e{}-{}x{}.jpg",
            self.width, self.height, self.every_frames, rate.num, rate.den
        )
    }
}

/// The video to take the pictures from. Its frames are those of the project.
pub(crate) struct From<'a> {
    pub file: &'a Path,
    pub stream: u32,
    pub is_copy: bool,
    /// The matrix of its colours, in FFmpeg's words.
    pub matrix: &'a str,
}

/// Makes the image, if it is not there.
pub(crate) async fn make(
    work: &Work<'_>,
    content: &Content,
    from: From<'_>,
    layout: Layout,
    rate: FrameRate,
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
        "select=not(mod(n\\,{every})),scale={}:{}:in_color_matrix={}:in_range=tv:\
         out_color_matrix=smpte170m:out_range=pc,format=yuv420p,setsar=1,tile={}x{},\
         setparams=range=pc:colorspace=smpte170m",
        layout.width, layout.height, from.matrix, layout.columns, layout.rows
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
    let made = content.made(work.project, &layout.name(rate));
    let make = |part: PathBuf, stop| async move {
        ffmpeg::make(work.tools, making, &part, &stop, |_| {}).await?;
        ffmpeg::check_not_empty(&part)
    };
    cache::make(
        work,
        made,
        Lane::small_things(),
        layout.expected_bytes(),
        make,
    )
    .await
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
            is_see_through: false,
            clock: Default::default(),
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
        let ten_minutes = layout(1920, 1080, 600.0, film);
        assert_eq!((ten_minutes.every_frames, ten_minutes.columns), (30, 19));
        let hour = layout(1920, 1080, 3600.0, film);
        assert_eq!(hour.every_frames, 30 * 6);
        let day = layout(1920, 1080, 86_400.0, film);
        assert_eq!(day.every_frames, 30 * 144);
        let wide = layout(4000, 100, 3600.0, film);
        let tall = layout(100, 4000, 86_400.0, film);
        for layout in [short, minute, ten_minutes, hour, day, wide, tall] {
            let (width, height) = (layout.columns * layout.width, layout.rows * layout.height);
            assert!(width <= 16_384 && height <= 16_384, "{layout:?}");
            // The last row need not be full.
            assert!(width * (height - HEIGHT) * 4 <= 62_000_000, "{layout:?}");
        }
        let ntsc = FrameRate {
            num: 30_000,
            den: 1001,
        };
        assert_eq!(layout(640, 360, 5.0, ntsc).every_frames, 30);
        assert_eq!(layout(10, 4000, 5.0, film).width, 2);
    }
}
