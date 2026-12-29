//! Which videos the preview plays as they are, and the lighter copy that it plays of any other.
//!
//! Both are decided here and nowhere else. The names of the files in the cache follow from
//! `RECIPE`, so a change of it makes every copy again.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use mw_project::{FrameRate, Frames};
use mw_runtime::Tools;
use tokio_util::sync::CancellationToken;

use crate::MediaError;
use crate::cache::{self, Content, Work, blocking};
use crate::clock::Clock;
use crate::ffmpeg::{self, Lane, Making, Written, args, ask, half_the_cores, input_arguments};
use crate::probe::{Packet, Probe, ROUNDING, Video, on_clock, packets};

struct Recipe {
    /// Goes up when the way of making a copy changes in more than the numbers below, or when
    /// other videos are played as they are.
    version: u32,
    /// The longest side, in pixels.
    longest_side: u32,
    /// Every so many frames one stands on its own, so that a jump is quick.
    key_every: Frames,
    /// x264's quality, where less is better, and its speed.
    quality: u32,
    preset: &'static str,
}

const RECIPE: Recipe = Recipe {
    version: 2,
    longest_side: 1920,
    key_every: 15,
    quality: 20,
    // The one faster than this, `ultrafast`, leaves blocks in a smooth sky.
    preset: "superfast",
};

/// What a video may be to be played as it is.
const PLAYED_LONGEST: u32 = 1920;
const PLAYED_SHORTEST: u32 = 1080;
/// In seconds.
const PLAYED_KEY_EVERY: f64 = 2.0;

/// How often a frame of the copy stands on its own.
pub(crate) const KEY_EVERY: Frames = RECIPE.key_every;

fn name(rate: FrameRate) -> String {
    let Recipe {
        version,
        longest_side,
        key_every,
        quality,
        preset,
    } = RECIPE;
    format!(
        "copy{version}-{longest_side}-k{key_every}-q{quality}-{preset}-{}x{}",
        rate.num, rate.den
    )
}

pub(crate) fn rate_of(rate: FrameRate) -> f64 {
    f64::from(rate.num) / f64::from(rate.den)
}

/// Whether the preview can play a video as it is, by what the file says of itself.
fn looks_playable(probe: &Probe, video: &Video, rate: f64) -> bool {
    let (width, height) = (probe.width.unwrap_or(0), probe.height.unwrap_or(0));
    video.is_mp4
        && video.codec == "h264"
        && video.pixels == "yuv420p"
        && width.max(height) <= PLAYED_LONGEST
        && width.min(height) <= PLAYED_SHORTEST
        && !video.is_turned
        && !video.is_interlaced
        && video.has_square_pixels
        && video.colour.is_shown_right()
        && video.starts_after.abs() <= ROUNDING
        // A guess that spares reading files that cannot pass. The pictures themselves decide.
        && video.average_rate.is_some_and(|average| (average / rate - 1.0).abs() < 0.02)
}

/// Whether each picture lies on the project's frame of the same number, and whether enough of
/// them stand on their own.
fn is_even(packets: &[Packet], rate: f64) -> bool {
    let mut last_key = None;
    for (number, packet) in packets.iter().enumerate() {
        let late = packet.time - number as f64 / rate;
        // Times are written with 6 digits, so a bit more than the rounding is still right.
        if packet.is_left_out || late.abs() > ROUNDING + 0.00001 {
            return false;
        }
        if packet.is_key {
            last_key = Some(packet.time);
        }
        if last_key.is_none_or(|key| packet.time - key >= PLAYED_KEY_EVERY) {
            return false;
        }
    }
    !packets.is_empty()
}

/// The size of the copy: upright, no larger than the source, and with even sides.
fn size(probe: &Probe) -> (u32, u32) {
    let (width, height) = (probe.width.unwrap_or(2), probe.height.unwrap_or(2));
    let longest = width.max(height);
    let share = f64::from(RECIPE.longest_side.min(longest)) / f64::from(longest);
    let side = |side: u32| ((f64::from(side) * share / 2.0).round() as u32 * 2).max(2);
    (side(width), side(height))
}

/// About how many bytes the copy of a video will take.
pub(crate) fn expected_bytes(probe: &Probe) -> u64 {
    let (width, height) = size(probe);
    // A lively video of 1920×1080 takes about 3 MB a second.
    let a_second = 3_000_000.0 * f64::from(width) * f64::from(height) / (1920.0 * 1080.0);
    (a_second * probe.seconds.unwrap_or(0.0)) as u64
}

/// What the preview plays of a video.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Played {
    AsItIs,
    /// The copy in the cache. It may still have to be made.
    Copy(PathBuf),
}

/// The answer to `played`, if it was worked out before.
pub(crate) fn known(project: &Path, content: &Content, rate: FrameRate) -> Option<Played> {
    let recipe = name(rate);
    if content
        .made(project, &format!("{recipe}.as-it-is"))
        .is_file()
    {
        return Some(Played::AsItIs);
    }
    let copy = content.made(project, &format!("{recipe}.mp4"));
    copy.is_file().then_some(Played::Copy(copy))
}

/// Works out what the preview plays of a video. For one that may be played as it is, the whole
/// file is read.
pub(crate) async fn played(
    work: &Work<'_>,
    source: &Path,
    content: &Content,
    probe: &Probe,
    rate: FrameRate,
) -> Result<Played, MediaError> {
    let project = work.project;
    if let Some(known) = known(project, content, rate) {
        return Ok(known);
    }
    let video = probe.video.as_ref().ok_or(MediaError::Unknown)?;
    let frames = rate_of(rate);
    let recipe = name(rate);
    if looks_playable(probe, video, frames) {
        let _lane = Lane::small_things().enter(work.cancel).await?;
        let streams = [video.stream];
        let packets = packets(work.tools, source, &streams, work.cancel).await?;
        let packets = on_clock(packets, &probe.clock);
        // A file that breaks off has fewer pictures than it says.
        let is_whole = probe
            .frames(frames)
            .is_some_and(|all| packets.len() + 1 >= all as usize);
        if is_whole && is_even(&packets, frames) {
            let mark = content.made(project, &format!("{recipe}.as-it-is"));
            let project = project.to_owned();
            blocking(move || {
                let temp = cache::Temp::new(&project).map_err(MediaError::writing)?;
                std::fs::write(temp.path(), "").map_err(MediaError::writing)?;
                temp.keep(&mark).map_err(MediaError::writing)
            })
            .await?;
            return Ok(Played::AsItIs);
        }
    }
    Ok(Played::Copy(
        content.made(project, &format!("{recipe}.mp4")),
    ))
}

/// Makes the copy, if it is not there. Frame `n` of it shows what the source shows at `n` ÷ frame
/// rate: the last picture at or before that moment, allowing a millisecond.
pub(crate) async fn make(
    work: &Work<'_>,
    source: &Path,
    probe: &Probe,
    rate: FrameRate,
    copy: PathBuf,
    mut progress: impl FnMut(f64) + Send,
) -> Result<PathBuf, MediaError> {
    let video = probe.video.as_ref().ok_or(MediaError::Unknown)?;
    let frames = probe.frames(rate_of(rate)).ok_or(MediaError::Unknown)?;
    let making = Making {
        threads: half_the_cores(),
        input: input_arguments(source, None),
        output: output(video, &probe.clock, size(probe), rate, frames),
    };
    let make = |part: PathBuf, stop| async move {
        let tell = |written| {
            if let Written::Frames(written) = written {
                progress((written as f64 / f64::from(frames)).min(1.0));
            }
        };
        ffmpeg::make(work.tools, making, &part, &stop, tell).await?;
        // FFmpeg is content with less when the source breaks off.
        if frames_in(work.tools, &part, &stop).await? != Some(frames) {
            return Err(MediaError::NotPrepared { code: None });
        }
        Ok(())
    };
    let expected = expected_bytes(probe);
    cache::make(work, copy, Lane::editing_copies(), expected, make).await
}

fn output(
    video: &Video,
    clock: &Clock,
    size: (u32, u32),
    rate: FrameRate,
    frames: Frames,
) -> Vec<OsString> {
    let mut filters = Vec::new();
    if video.is_interlaced {
        filters.push("bwdif=mode=send_frame".to_owned());
    }
    // A frame's time is rounded up to the project's next frame, so that no picture shows before
    // its time. The millisecond is taken off first, for files that round their times.
    let micros = (ROUNDING * 1_000_000.0) as u32;
    filters.push(format!("{},setpts=PTS-{micros}", clock.picture()));
    filters.push(format!(
        "fps=fps={}/{}:round=up:start_time=0",
        rate.num, rate.den
    ));
    filters.push(format!("scale={}:{},setsar=1", size.0, size.1));
    filters.push(video.colour.to_bt709());
    // The last picture stays until the end, which the count below sets.
    filters.push("tpad=stop=-1:stop_mode=clone".to_owned());

    let key = RECIPE.key_every.to_string();
    let mut output = args(["-map", &format!("0:{}", video.stream), "-an", "-sn", "-dn"]);
    output.extend(args(["-vf", &filters.join(",")]));
    output.extend(args(["-frames:v", &frames.to_string()]));
    output.extend(args(["-fps_mode", "passthrough"]));
    output.extend(args(["-c:v", "libx264", "-preset", RECIPE.preset]));
    output.extend(args(["-crf", &RECIPE.quality.to_string()]));
    output.extend(args(["-pix_fmt", "yuv420p", "-profile:v", "high"]));
    // A key frame exactly every so many frames, and no frame that waits for a later one.
    output.extend(args(["-g", &key, "-keyint_min", &key]));
    output.extend(args(["-sc_threshold", "0", "-bf", "0"]));
    output.extend(args(["-color_range", "tv", "-colorspace", "bt709"]));
    output.extend(args(["-color_trc", "bt709", "-color_primaries", "bt709"]));
    output.extend(args(["-movflags", "+faststart", "-f", "mp4"]));
    output
}

/// How many frames an MP4 says it has.
async fn frames_in(
    tools: &Tools,
    file: &Path,
    cancel: &CancellationToken,
) -> Result<Option<Frames>, MediaError> {
    let mut questions = args([
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=nb_frames",
    ]);
    questions.extend(args(["-of", "csv=p=0"]));
    let mut frames = None;
    let input = input_arguments(file, None);
    ask(tools, questions, input, cancel, |line| {
        frames = frames.or(line.trim().trim_end_matches(',').parse().ok());
    })
    .await?;
    Ok(frames)
}

#[cfg(test)]
mod tests {
    use mw_project::MediaKind;

    use super::*;
    use crate::colour::Colour;

    fn probe(width: u32, height: u32) -> Probe {
        Probe {
            kind: MediaKind::Video,
            picture: None,
            width: Some(width),
            height: Some(height),
            seconds: Some(2.0),
            video: Some(Video {
                stream: 0,
                codec: "h264".into(),
                pixels: "yuv420p".into(),
                is_turned: false,
                is_interlaced: false,
                file_start: 0,
                has_square_pixels: true,
                colour: Colour {
                    lines: 1080,
                    ..Colour::default()
                },
                is_mp4: true,
                starts_after: 0.0,
                average_rate: Some(30.0),
            }),
            sound: None,
            is_see_through: false,
            clock: Clock::default(),
        }
    }

    #[test]
    fn a_copy_is_no_longer_than_1920_and_has_even_sides() {
        for ((width, height), expected) in [
            ((3840, 2160), (1920, 1080)),
            ((2160, 3840), (1080, 1920)),
            ((1920, 1440), (1920, 1440)),
            ((641, 361), (642, 362)),
            ((4000, 10), (1920, 4)),
            ((1, 1), (2, 2)),
        ] {
            assert_eq!(size(&probe(width, height)), expected, "{width}×{height}");
        }
    }

    #[test]
    fn only_a_plain_h264_video_is_played_as_it_is() {
        type Change = fn(&mut Probe, &mut Video);
        let looks = |change: Change| {
            let mut probe = probe(1920, 1080);
            let mut video = probe.video.clone().unwrap();
            change(&mut probe, &mut video);
            looks_playable(&probe, &video, 30.0)
        };
        assert!(looks(|_, _| {}));
        assert!(looks(|_, video| video.colour.matrix = "bt709".into()));
        assert!(looks(|probe, _| {
            (probe.width, probe.height) = (Some(1080), Some(1920));
        }));
        let not: [(&str, Change); 11] = [
            ("codec", |_, video| video.codec = "hevc".into()),
            ("10 bits", |_, video| video.pixels = "yuv420p10le".into()),
            ("4:2:2", |_, video| video.pixels = "yuv422p".into()),
            ("larger", |probe, _| probe.width = Some(1922)),
            ("too tall", |probe, _| probe.height = Some(1440)),
            ("turned", |_, video| video.is_turned = true),
            ("colour", |_, video| {
                video.colour.matrix = "smpte170m".into()
            }),
            ("HDR", |_, video| {
                video.colour.transfer = "arib-std-b67".into();
            }),
            ("container", |_, video| video.is_mp4 = false),
            ("rate", |_, video| video.average_rate = Some(60.0)),
            ("start", |_, video| video.starts_after = 0.5),
        ];
        for (what, change) in not {
            assert!(!looks(change), "{what}");
        }
    }

    #[test]
    fn pictures_have_to_lie_on_the_frames_with_a_key_every_2_seconds() {
        let packets = |rate: f64, key_every: usize| {
            let packet = |number: usize| Packet {
                stream: 0,
                time: number as f64 / rate,
                length: 1.0 / rate,
                is_key: number.is_multiple_of(key_every),
                is_left_out: false,
            };
            Vec::from_iter((0..300).map(packet))
        };
        assert!(is_even(&packets(30.0, 60), 30.0));
        assert!(!is_even(&packets(30.0, 61), 30.0));
        assert!(!is_even(&packets(30000.0 / 1001.0, 30), 30.0));
        assert!(is_even(&packets(30000.0 / 1001.0, 30), 30000.0 / 1001.0));
        assert!(!is_even(&[], 30.0));
        let mut uneven = packets(30.0, 30);
        uneven[7].time += 0.005;
        assert!(!is_even(&uneven, 30.0));
        let mut cut = packets(30.0, 30);
        cut[0].is_left_out = true;
        assert!(!is_even(&cut, 30.0));
        let mut no_key = packets(30.0, 30);
        no_key[0].is_key = false;
        assert!(!is_even(&no_key, 30.0));
    }

    #[test]
    fn the_name_of_a_copy_tells_its_recipe_and_its_rate() {
        assert_eq!(
            name(FrameRate { num: 30, den: 1 }),
            "copy2-1920-k15-q20-superfast-30x1"
        );
    }
}
