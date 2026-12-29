//! A stand-in for `mw-media`, with the same names, until that is merged. It keeps nothing but the
//! sounds, and knows only what the tests need.

use std::ffi::OsString;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use mw_project::{Frames, MediaItem};
use mw_runtime::{ToolError, Tools, run_tool};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, thiserror::Error)]
pub enum MediaError {
    #[error("MotionWright cannot read this kind of file.")]
    Unknown,
    #[error("The disk is full. Make some room on it, and try again.")]
    DiskFull,
    #[error("The work was cancelled.")]
    Cancelled,
}

impl MediaError {
    pub fn for_log(&self) -> String {
        self.to_string()
    }

    pub fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled)
    }
}

impl From<ToolError> for MediaError {
    fn from(error: ToolError) -> Self {
        match error {
            ToolError::Cancelled | ToolError::NotStopped => Self::Cancelled,
            ToolError::Failed { last_lines, .. } if last_lines.contains("No space left") => {
                Self::DiskFull
            }
            _ => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PictureFormat {
    Png,
    Jpeg,
    Webp,
    Bmp,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Probe {
    pub picture: Option<PictureFormat>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// How long the picture lasts, or a sound.
    pub seconds: Option<f64>,
    pub video: Option<Video>,
}

impl Probe {
    pub fn frames(&self, rate: f64) -> Option<Frames> {
        Some((((self.seconds? + 0.001) * rate).floor() as Frames).max(1))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Video {
    pub stream: u32,
    pub is_interlaced: bool,
    /// Its container is MP4 or MOV.
    pub is_mp4: bool,
    pub colour: Colour,
    /// The time at which the file itself begins, in millionths of a second. The real one will come
    /// with the rule for reading streams.
    pub file_start: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Colour {
    pub matrix: String,
}

impl Colour {
    pub fn to_bt709(&self) -> String {
        let old = ["smpte170m", "bt470bg"];
        let matrix = old.iter().find(|name| **name == self.matrix);
        format!(
            "scale=in_color_matrix={}:out_color_matrix=bt709:out_range=tv,format=yuv420p,\
             setparams=range=tv:colorspace=bt709:color_trc=bt709:color_primaries=bt709",
            matrix.unwrap_or(&"bt709")
        )
    }
}

pub fn original(project: &Path, item: &MediaItem) -> PathBuf {
    project.join(&item.file)
}

pub fn input_arguments(file: &Path, picture: Option<PictureFormat>) -> Vec<OsString> {
    let mut arguments = args(&["-protocol_whitelist", "file"]);
    match picture {
        Some(PictureFormat::Png) => arguments.extend(args(&["-f", "png_pipe"])),
        Some(PictureFormat::Jpeg) => arguments.extend(args(&["-f", "jpeg_pipe"])),
        Some(PictureFormat::Webp) => arguments.extend(args(&["-f", "webp_pipe"])),
        Some(PictureFormat::Bmp) => arguments.extend(args(&["-f", "bmp_pipe"])),
        None => arguments.extend(args(&[
            "-format_whitelist",
            "mov,matroska,avi,mpegts,wav,flac,mp3",
        ])),
    }
    let mut name = OsString::from("file:");
    name.push(file);
    arguments.extend(["-i".into(), name]);
    arguments
}

fn args(texts: &[&str]) -> Vec<OsString> {
    texts.iter().map(OsString::from).collect()
}

pub async fn probe(
    tools: &Tools,
    file: &Path,
    cancel: &CancellationToken,
) -> Result<Probe, MediaError> {
    let mut start = Vec::new();
    let read = |file: &Path, start: &mut Vec<u8>| -> io::Result<usize> {
        std::fs::File::open(file)?.take(12).read_to_end(start)
    };
    read(file, &mut start).map_err(|_| MediaError::Unknown)?;
    let picture = match start.as_slice() {
        [0x89, b'P', ..] => Some(PictureFormat::Png),
        [0xff, 0xd8, ..] => Some(PictureFormat::Jpeg),
        [b'B', b'M', ..] => Some(PictureFormat::Bmp),
        [.., b'W', b'E', b'B', b'P'] => Some(PictureFormat::Webp),
        _ => None,
    };
    let mut arguments = args(&["-loglevel", "error", "-of", "json", "-show_entries"]);
    arguments.push(
        "format=format_name,start_time,duration:\
         stream=index,codec_type,width,height,field_order,color_space,duration"
            .into(),
    );
    arguments.extend(input_arguments(file, picture));
    let mut json = String::new();
    run_tool(&tools.ffprobe, &arguments, cancel.clone(), |line| {
        json += line;
    })
    .await?;
    let answer: Value = serde_json::from_str(&json).map_err(|_| MediaError::Unknown)?;
    let mut streams = answer["streams"].as_array().into_iter().flatten();
    let stream = streams.find(|stream| stream["codec_type"] == "video");
    let number = |name: &str| Some(stream?[name].as_u64()? as u32);
    let text = |name: &str| stream.and_then(|stream| stream[name].as_str());
    let start = answer["format"]["start_time"].as_str();
    let start: f64 = start.and_then(|start| start.parse().ok()).unwrap_or(0.0);
    let video = number("index").filter(|_| picture.is_none());
    let format = &answer["format"];
    let is_mp4 = format["format_name"]
        .as_str()
        .is_some_and(|name| name.starts_with("mov"));
    let told = match video {
        Some(_) if is_mp4 => text("duration"),
        None => format["duration"].as_str(),
        _ => None,
    };
    let seconds = match (told, video) {
        (Some(told), _) => told.parse().ok(),
        (None, Some(video)) => Some(last_end(tools, file, video, cancel).await? - start),
        (None, None) => None,
    };
    Ok(Probe {
        picture,
        width: number("width"),
        height: number("height"),
        seconds,
        video: video.map(|stream| Video {
            stream,
            is_interlaced: matches!(text("field_order"), Some("tt" | "bb" | "tb" | "bt")),
            is_mp4,
            file_start: (start * 1_000_000.0).round() as i64,
            colour: Colour {
                matrix: text("color_space").unwrap_or_default().into(),
            },
        }),
    })
}

/// When the last picture ends. The whole file is read for it.
async fn last_end(
    tools: &Tools,
    file: &Path,
    stream: u32,
    cancel: &CancellationToken,
) -> Result<f64, MediaError> {
    let mut arguments = args(&["-loglevel", "error", "-of", "csv=p=0", "-select_streams"]);
    arguments.push(stream.to_string().into());
    arguments.extend(args(&["-show_entries", "packet=pts_time,duration_time"]));
    arguments.extend(input_arguments(file, None));
    let mut end = 0.0;
    run_tool(&tools.ffprobe, &arguments, cancel.clone(), |line| {
        let numbers = line
            .split(',')
            .filter_map(|number| number.parse::<f64>().ok());
        end = f64::max(end, numbers.sum());
    })
    .await?;
    Ok(end)
}

pub async fn sound_at_speed(
    tools: &Tools,
    project: &Path,
    item: &MediaItem,
    speed_percent: u32,
    cancel: CancellationToken,
) -> Result<PathBuf, MediaError> {
    let folder = project.join(".motionwright/cache/media");
    std::fs::create_dir_all(&folder).map_err(|_| MediaError::Unknown)?;
    let made = folder.join(format!("{}-{speed_percent}.wav", item.id.0));
    if made.exists() {
        return Ok(made);
    }
    let part = made.with_extension("part");
    let mut filter = "aresample=48000:async=1:first_pts=0".to_owned();
    if speed_percent != 100 {
        filter += &format!(",atempo={}", f64::from(speed_percent) / 100.0);
    }
    let mut arguments = args(&["-loglevel", "error", "-nostdin", "-y"]);
    arguments.extend(input_arguments(&original(project, item), None));
    arguments.extend(args(&["-vn", "-af", &filter, "-ar", "48000", "-ac", "2"]));
    arguments.extend(args(&["-c:a", "pcm_s16le", "-f", "wav"]));
    arguments.push(part.clone().into());
    run_tool(&tools.ffmpeg, &arguments, cancel, |_| {}).await?;
    std::fs::rename(&part, &made).map_err(|_| MediaError::Unknown)?;
    Ok(made)
}
