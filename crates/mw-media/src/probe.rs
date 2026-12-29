//! Finding out what a file is.

use std::ffi::OsString;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use mw_project::{Frames, MediaKind};
use mw_runtime::Tools;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::MediaError;
use crate::cache::blocking;
use crate::clock::{Clock, Moment};
use crate::colour::Colour;
use crate::ffmpeg::{PictureFormat, args, ask, first_shown, input_arguments};
use crate::picture;

/// Files that hold times in milliseconds round them, so a time may be this much off, in seconds.
pub(crate) const ROUNDING: f64 = 0.001;

/// What there is to know of a file, whatever project it is in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub kind: MediaKind,
    /// There for a still picture.
    pub picture: Option<PictureFormat>,
    /// The size as it is seen: upright, and with square pixels.
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// How long a video's picture lasts, or a sound as far as the file tells, in seconds.
    pub seconds: Option<f64>,
    pub video: Option<Video>,
    pub sound: Option<Sound>,
    /// Some of a still picture can be transparent.
    pub is_see_through: bool,
    /// What everything that FFmpeg makes of the file has to heed.
    pub clock: Clock,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sound {
    /// The number of its stream.
    pub stream: u32,
    pub channels: u32,
}

/// A video's picture.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Video {
    /// The number of its stream.
    pub stream: u32,
    pub codec: String,
    pub pixels: String,
    /// It has to be turned to stand upright.
    pub is_turned: bool,
    pub is_interlaced: bool,
    /// The time at which the file itself begins, in millionths of a second: the start of
    /// `Probe::clock`, for whoever reads from the middle of the file with `-copyts`. If the clock
    /// has jumps, use its `picture` and `seek` instead.
    pub file_start: i64,
    pub has_square_pixels: bool,
    pub colour: Colour,
    /// Its container is MP4 or MOV.
    pub is_mp4: bool,
    /// How much later than the file it starts, in seconds.
    pub starts_after: f64,
    /// Pictures a second, on average, as far as the file tells.
    pub average_rate: Option<f64>,
}

impl Probe {
    /// The length for a project of this many frames a second. A sound's length is only as good
    /// as what the file says of itself.
    pub fn frames(&self, rate: f64) -> Option<Frames> {
        Some(whole_frames(self.seconds?, rate))
    }
}

/// Rounded down, but at least 1.
pub(crate) fn whole_frames(seconds: f64, rate: f64) -> Frames {
    // `as` keeps what is too large at the largest number there is.
    (((seconds + ROUNDING) * rate).floor() as Frames).max(1)
}

/// One picture of a video, as it lies in the file.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Packet {
    pub stream: u32,
    /// In seconds, by the clock of the file or from its start.
    pub time: f64,
    pub length: f64,
    pub is_key: bool,
    /// The file says to leave it out.
    pub is_left_out: bool,
}

/// Looks into a file. What is no video, sound or picture that MotionWright can use is refused,
/// in words for the user.
pub async fn probe(
    tools: &Tools,
    file: &Path,
    cancel: &CancellationToken,
) -> Result<Probe, MediaError> {
    Ok(look(tools, file, Care::Exact, cancel).await?.probe)
}

/// What a quick look finds.
pub(crate) struct Glance {
    pub probe: Probe,
    /// The length can be far off: an MPEG file tells only when it begins and ends, and one that
    /// was joined of several can have hours in between of which it holds nothing.
    pub is_length_rough: bool,
}

/// Finds out whether a file can be used, and about how much it holds. It reads the file only until
/// there is something to show and to hear, so the times are what the file tells of itself.
pub(crate) async fn glance(
    tools: &Tools,
    file: &Path,
    cancel: &CancellationToken,
) -> Result<Glance, MediaError> {
    look(tools, file, Care::Quick, cancel).await
}

#[derive(Clone, Copy, PartialEq)]
enum Care {
    Exact,
    Quick,
}

async fn look(
    tools: &Tools,
    file: &Path,
    care: Care,
    cancel: &CancellationToken,
) -> Result<Glance, MediaError> {
    let path = file.to_owned();
    let sniffed = blocking(move || {
        let sniffed = sniff(&path)?;
        if let Sniffed::Picture(format) = sniffed {
            picture::check(&path, format)?;
        }
        Ok(sniffed)
    });
    match sniffed.await? {
        Sniffed::Picture(format) => Ok(Glance {
            probe: probe_picture(tools, file, format, cancel).await?,
            is_length_rough: false,
        }),
        Sniffed::Other => probe_other(tools, file, care, cancel).await,
    }
}

/// Which still picture a file is, if it is one.
pub(crate) fn picture_format(file: &Path) -> Option<PictureFormat> {
    match sniff(file) {
        Ok(Sniffed::Picture(format)) => Some(format),
        _ => None,
    }
}

enum Sniffed {
    Picture(PictureFormat),
    Other,
}

/// Tells a still picture by the way the file begins, whatever its name is.
fn sniff(file: &Path) -> Result<Sniffed, MediaError> {
    let found = fs::metadata(file).map_err(MediaError::reading)?;
    if found.is_dir() {
        return Err(MediaError::Folder);
    }
    if !found.is_file() {
        return Err(MediaError::Unknown);
    }
    if found.len() == 0 {
        return Err(MediaError::Empty);
    }
    let mut start = Vec::new();
    let opened = File::open(file).map_err(MediaError::reading)?;
    let read = opened.take(4096).read_to_end(&mut start);
    read.map_err(MediaError::reading)?;

    let has = |at: usize, bytes: &[u8]| start.get(at..).is_some_and(|rest| rest.starts_with(bytes));
    // Its pictures move, so it is a video.
    let is_animated_png = start.windows(4).any(|bytes| bytes == b"acTL");
    let picture = if has(0, b"\x89PNG\r\n\x1a\n") && !is_animated_png {
        PictureFormat::Png
    } else if has(0, b"\xff\xd8\xff") {
        PictureFormat::Jpeg
    } else if has(0, b"RIFF") && has(8, b"WEBP") {
        // FFmpeg shows nothing of one that moves.
        let is_animated = has(12, b"VP8X") && start.get(20).is_some_and(|flags| flags & 2 != 0);
        if is_animated {
            return Err(MediaError::UnknownPicture);
        }
        PictureFormat::Webp
    } else if has(0, b"BM") && has(14, &[40, 0, 0, 0]) || has(0, b"BM") && has(14, &[124, 0, 0, 0])
    {
        PictureFormat::Bmp
    } else {
        // The pictures of iPhones, among others: they look like an MP4.
        let brands: [&[u8]; 6] = [b"heic", b"heix", b"mif1", b"msf1", b"avif", b"avis"];
        let is_heic = has(4, b"ftyp") && brands.iter().any(|brand| has(8, brand));
        let is_tiff = has(0, b"II*\0") || has(0, b"MM\0*");
        if is_heic || is_tiff || has(0, b"8BPS") {
            return Err(MediaError::UnknownPicture);
        }
        return Ok(Sniffed::Other);
    };
    Ok(Sniffed::Picture(picture))
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Answer {
    streams: Vec<Stream>,
    frames: Vec<Frame>,
    format: Format,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Format {
    format_name: String,
    start_time: Option<String>,
    duration: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Stream {
    index: u32,
    codec_type: String,
    codec_name: Option<String>,
    channels: u32,
    width: u32,
    height: u32,
    sample_aspect_ratio: Option<String>,
    pix_fmt: Option<String>,
    field_order: Option<String>,
    color_range: Option<String>,
    color_space: Option<String>,
    color_transfer: Option<String>,
    color_primaries: Option<String>,
    avg_frame_rate: Option<String>,
    start_time: Option<String>,
    duration: Option<String>,
    disposition: Disposition,
    side_data_list: Vec<SideData>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Disposition {
    default: u8,
    attached_pic: u8,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Frame {
    width: u32,
    height: u32,
    pix_fmt: String,
    side_data_list: Vec<SideData>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct SideData {
    rotation: Option<f64>,
}

async fn answer(
    tools: &Tools,
    questions: Vec<OsString>,
    input: Vec<OsString>,
    cancel: &CancellationToken,
) -> Result<Answer, MediaError> {
    let mut json = String::new();
    let mut questions = questions;
    questions.extend(args(["-of", "json"]));
    ask(tools, questions, input, cancel, |line| json += line)
        .await
        .map_err(not_readable)?;
    serde_json::from_str(&json).map_err(|_| MediaError::Unknown)
}

/// FFprobe gives up on what it does not know.
fn not_readable(error: MediaError) -> MediaError {
    match error {
        MediaError::NotPrepared { .. } => MediaError::Unknown,
        other => other,
    }
}

async fn probe_picture(
    tools: &Tools,
    file: &Path,
    format: PictureFormat,
    cancel: &CancellationToken,
) -> Result<Probe, MediaError> {
    // The first frame is decoded, so a picture that is damaged from the start is refused here.
    let questions = args([
        "-read_intervals",
        "%+#1",
        "-show_entries",
        "frame=width,height,pix_fmt:frame_side_data=rotation",
    ]);
    let input = input_arguments(file, Some(format));
    let answer = answer(tools, questions, input, cancel).await?;
    let frame = answer.frames.first().ok_or(MediaError::Unknown)?;
    let (width, height) = match format {
        // Only newer versions of FFmpeg heed how such a picture was held. What counts is what the
        // one does that makes the window's picture and the export.
        PictureFormat::Png | PictureFormat::Webp => {
            let input = input_arguments(file, Some(format));
            let shown = first_shown(tools, input, 0, cancel).await?;
            shown.ok_or(MediaError::Unknown)?
        }
        _ => turned(frame.width, frame.height, &frame.side_data_list),
    };
    if width == 0 || height == 0 {
        return Err(MediaError::Unknown);
    }
    Ok(Probe {
        kind: MediaKind::Image,
        picture: Some(format),
        width: Some(width),
        height: Some(height),
        seconds: None,
        video: None,
        sound: None,
        is_see_through: is_see_through(&frame.pix_fmt),
        clock: Clock::default(),
    })
}

/// Whether pixels of this kind can be transparent. Those of a palette may be or not.
fn is_see_through(pixels: &str) -> bool {
    [
        "rgba", "bgra", "argb", "abgr", "yuva", "gbrap", "ya8", "ya16", "pal8",
    ]
    .iter()
    .any(|kind| pixels.starts_with(kind))
}

async fn probe_other(
    tools: &Tools,
    file: &Path,
    care: Care,
    cancel: &CancellationToken,
) -> Result<Glance, MediaError> {
    const FIELDS: &str = "format=format_name,start_time,duration:\
        stream=index,codec_type,codec_name,channels,width,height,sample_aspect_ratio,pix_fmt,field_order,\
        color_range,color_space,color_transfer,color_primaries,avg_frame_rate,start_time,duration:\
        stream_disposition=default,attached_pic:stream_side_data=rotation";
    let questions = args(["-show_entries", FIELDS]);
    let answer = answer(tools, questions, input_arguments(file, None), cancel).await?;

    // Text and other data in a file are left alone, and so is what FFmpeg has no decoder for.
    let usable = |kind: &'static str| {
        let streams = answer.streams.iter();
        streams.filter(move |stream| {
            let is_known = stream
                .codec_name
                .as_deref()
                .is_some_and(|name| name != "unknown");
            stream.codec_type == kind && is_known
        })
    };
    // The cover of a song is a video to FFmpeg.
    let pictures = || {
        usable("video").filter(|stream| {
            stream.disposition.attached_pic == 0 && stream.width > 0 && stream.height > 0
        })
    };
    let video = pictures()
        .find(|stream| stream.disposition.default == 1)
        .or_else(|| pictures().next());
    let video = match video {
        Some(video) if shows_something(tools, file, video.index, cancel).await? => Some(video),
        _ => None,
    };
    let mut sound = None;
    for stream in usable("audio") {
        if shows_something(tools, file, stream.index, cancel).await? {
            sound = Some(Sound {
                stream: stream.index,
                channels: stream.channels,
            });
            break;
        }
    }
    if video.is_some() && sound.is_none() {
        for stream in &answer.streams {
            let is_sound = stream.codec_type == "audio";
            if is_sound && !is_empty(tools, file, stream.index, cancel).await? {
                return Err(MediaError::UnusableSound);
            }
        }
    }
    let start = seconds(&answer.format.start_time).unwrap_or(0.0);
    let mut names = answer.format.format_name.split(',');
    // Such files have a clock of their own, and are simply joined.
    let is_mpeg = matches!(names.next(), Some("mpegts" | "mpeg"));
    let is_length_rough = is_mpeg && care == Care::Quick;
    let mut streams = Vec::from_iter(video.map(|video| video.index));
    streams.extend(sound.map(|sound| sound.stream));
    let mut clock = Clock::starting_at(start);
    let mut found = Vec::new();
    if is_mpeg && care == Care::Exact {
        found = packets(tools, file, &streams, cancel).await?;
        let moments: Vec<_> = found.iter().map(Packet::moment).collect();
        clock = Clock::of(start, &moments)?;
    }
    let Some(stream) = video else {
        if sound.is_none() || pictures().next().is_some() {
            // Such as a film whose picture lies in another file.
            return Err(MediaError::Unknown);
        }
        let probe = Probe {
            kind: MediaKind::Audio,
            picture: None,
            width: None,
            height: None,
            seconds: if found.is_empty() {
                seconds(&answer.format.duration).filter(|length| *length > 0.0)
            } else {
                end_of(&on_clock(found, &clock))
            },
            video: None,
            sound,
            is_see_through: false,
            clock,
        };
        return Ok(Glance {
            probe,
            is_length_rough,
        });
    };

    let starts_after = seconds(&stream.start_time).map_or(0.0, |time| clock.time(time));
    let is_mp4 = answer
        .format
        .format_name
        .split(',')
        .any(|name| name == "mp4");
    // Only an MP4 tells the length of the picture alone, and even there it can be missing.
    let length = seconds(&stream.duration).filter(|length| is_mp4 && *length > 0.0);
    let told = seconds(&answer.format.duration).filter(|length| *length > 0.0);
    let length = match (length, care, told) {
        (Some(length), ..) => starts_after + length,
        (None, Care::Quick, Some(told)) => told,
        _ => {
            if found.is_empty() {
                found = packets(tools, file, &streams[..1], cancel).await?;
            }
            found.retain(|packet| packet.stream == stream.index);
            end_of(&on_clock(found, &clock)).ok_or(MediaError::Unknown)?
        }
    };
    let ratio = stream.sample_aspect_ratio.as_deref().and_then(ratio);
    let ratio = ratio.filter(|ratio| *ratio > 0.0).unwrap_or(1.0);
    let wide = (f64::from(stream.width) * ratio).round().max(1.0) as u32;
    let (width, height) = turned(wide, stream.height, &stream.side_data_list);
    let text = |field: &Option<String>| field.clone().unwrap_or_default();
    let order = stream.field_order.as_deref();
    let probe = Probe {
        kind: MediaKind::Video,
        picture: None,
        width: Some(width),
        height: Some(height),
        seconds: Some(length),
        video: Some(Video {
            stream: stream.index,
            codec: text(&stream.codec_name),
            pixels: text(&stream.pix_fmt),
            is_turned: rotation(&stream.side_data_list) != 0,
            is_interlaced: matches!(order, Some("tt" | "bb" | "tb" | "bt")),
            file_start: clock.file_start(),
            has_square_pixels: (ratio - 1.0).abs() < 0.001,
            colour: Colour {
                range: text(&stream.color_range),
                matrix: text(&stream.color_space),
                transfer: text(&stream.color_transfer),
                primaries: text(&stream.color_primaries),
                lines: stream.height,
            },
            is_mp4,
            starts_after,
            average_rate: stream.avg_frame_rate.as_deref().and_then(ratio_of_rate),
        }),
        sound,
        is_see_through: false,
        clock,
    };
    Ok(Glance {
        probe,
        is_length_rough,
    })
}

/// Whether something of a stream can really be shown or heard. A film can be only a list of
/// pictures that lie in other files, which are not opened.
async fn shows_something(
    tools: &Tools,
    file: &Path,
    stream: u32,
    cancel: &CancellationToken,
) -> Result<bool, MediaError> {
    let shown = first_shown(tools, input_arguments(file, None), stream, cancel).await?;
    Ok(shown.is_some())
}

/// Whether a stream of which nothing is shown has nothing to show: there is nothing in it, or the
/// file says to leave out all of it, as when a video was cut after its sound had ended. If not,
/// it cannot be read.
async fn is_empty(
    tools: &Tools,
    file: &Path,
    stream: u32,
    cancel: &CancellationToken,
) -> Result<bool, MediaError> {
    if packets(tools, file, &[stream], cancel).await?.is_empty() {
        return Ok(true);
    }
    // Only an MP4 or MOV can say so. FFmpeg refuses the option for others.
    let mut input = args(["-ignore_editlist", "1"]);
    input.extend(input_arguments(file, None));
    let hidden = first_shown(tools, input, stream, cancel).await?;
    Ok(hidden.is_some())
}

/// Everything that the file holds of some streams, as it lies there. The whole file is read for
/// it.
pub(crate) async fn packets(
    tools: &Tools,
    file: &Path,
    streams: &[u32],
    cancel: &CancellationToken,
) -> Result<Vec<Packet>, MediaError> {
    let mut questions = Vec::new();
    // FFprobe can be asked for one of them or for all.
    if let [stream] = streams {
        questions.extend(args(["-select_streams", &stream.to_string()]));
    }
    questions.extend(args([
        "-show_entries",
        "packet=stream_index,pts_time,dts_time,duration_time,flags",
    ]));
    // With names, because versions differ in the order.
    questions.extend(args(["-of", "compact=p=0"]));
    let mut packets = Vec::new();
    let input = input_arguments(file, None);
    ask(tools, questions, input, cancel, |line| {
        packets.extend(packet(line).filter(|packet| streams.contains(&packet.stream)));
    })
    .await
    .map_err(not_readable)?;
    Ok(packets)
}

/// The packets from the first shown to the last, with their times from the start of the file.
pub(crate) fn on_clock(mut packets: Vec<Packet>, clock: &Clock) -> Vec<Packet> {
    for packet in &mut packets {
        packet.time = clock.time(packet.time);
    }
    packets.sort_by(|a, b| a.time.total_cmp(&b.time));
    packets
}

impl Packet {
    fn moment(&self) -> Moment {
        Moment {
            stream: self.stream,
            from: self.time,
            to: self.time + self.length,
        }
    }
}

fn packet(line: &str) -> Option<Packet> {
    let field = |name: &str| {
        let mut fields = line.split('|').filter_map(|field| field.split_once('='));
        fields
            .find(|(field, _)| *field == name)
            .map(|(_, value)| value)
    };
    let number = |name| field(name).and_then(|value| value.trim().parse::<f64>().ok());
    let flags = field("flags").unwrap_or_default();
    Some(Packet {
        stream: field("stream_index")?.trim().parse().ok()?,
        // AVI knows only the order in which pictures are decoded.
        time: number("pts_time").or_else(|| number("dts_time"))?,
        length: number("duration_time").unwrap_or(0.0),
        is_key: flags.contains('K'),
        is_left_out: flags.contains('D'),
    })
}

/// When the last picture ends.
fn end_of(packets: &[Packet]) -> Option<f64> {
    let last = packets.last()?;
    // One without a length is taken to last as long as the one before.
    let before = packets
        .len()
        .checked_sub(2)
        .map(|index| packets[index].time);
    let length = if last.length > 0.0 {
        last.length
    } else {
        before.map_or(0.0, |before| last.time - before)
    };
    Some(last.time + length)
}

fn seconds(field: &Option<String>) -> Option<f64> {
    let seconds: f64 = field.as_deref()?.parse().ok()?;
    seconds.is_finite().then_some(seconds)
}

/// Reads `16:15`.
fn ratio(text: &str) -> Option<f64> {
    let (a, b) = text.split_once(':')?;
    divide(a, b)
}

/// Reads `30000/1001`.
fn ratio_of_rate(text: &str) -> Option<f64> {
    let (a, b) = text.split_once('/')?;
    divide(a, b).filter(|rate| *rate > 0.0)
}

fn divide(a: &str, b: &str) -> Option<f64> {
    let (a, b): (f64, f64) = (a.parse().ok()?, b.parse().ok()?);
    (b != 0.0).then(|| a / b)
}

/// In quarter turns, from 0 to 3.
fn rotation(side_data: &[SideData]) -> u8 {
    let degrees = side_data.iter().find_map(|data| data.rotation);
    ((degrees.unwrap_or(0.0) / 90.0).round() as i64).rem_euclid(4) as u8
}

fn turned(width: u32, height: u32, side_data: &[SideData]) -> (u32, u32) {
    if rotation(side_data) % 2 == 1 {
        (height, width)
    } else {
        (width, height)
    }
}

/// The full path of an item's own file, as the user gave it. The export reads this one.
pub fn original(project: &Path, item: &mw_project::MediaItem) -> PathBuf {
    project.join(&item.file)
}
