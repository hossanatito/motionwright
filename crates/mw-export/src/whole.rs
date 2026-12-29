//! Whether a file of the project gives all that its clips need. One that breaks off, such as a
//! copy that was never finished, would be black, frozen or silent from there on, and FFmpeg says
//! nothing of it.
//!
//! Some files tell of themselves how long they are, and go on telling it when a part is missing.
//! Others are as long as what is there. So both are looked at: what a file has now against what it
//! had when it was brought into the project, and what it gives against what it tells.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use mw_media::{MediaError, input_arguments};
use mw_project::{Clip, FrameRate, Frames, MediaId};
use mw_runtime::{Tools, run_tool};
use serde_json::Value;
use tokio::task::spawn_blocking;
use tokio_util::sync::CancellationToken;

use crate::plan::{ExportPlan, Source};
use crate::sound::samples_in;
use crate::timing::{SAMPLE_RATE, source_frame};

/// What may be missing at the end of a whole file, in seconds. Programs round lengths, and some
/// leave out the last pictures or a bit of sound. Nobody notices a picture that stands so long.
const SLACK: f64 = 0.1;

/// The same in frames.
pub fn slack(rate: FrameRate) -> u64 {
    ((SLACK * f64::from(rate.num) / f64::from(rate.den)).ceil() as u64).max(2)
}

/// How many frames of a file the clips use, from its beginning.
pub fn used(plan: &ExportPlan, media: MediaId) -> u64 {
    let end = |clip: &Clip| source_frame(clip, clip.length.saturating_sub(1)) + 1;
    let layers = plan.layers.iter();
    let seen = layers.filter(|layer| layer.source == Source::Media(media));
    let heard = plan.sounds.iter().filter(|piece| piece.media == media);
    let seen = seen.map(|layer| end(&layer.clip));
    seen.chain(heard.map(|piece| end(&piece.clip)))
        .max()
        .unwrap_or(0)
}

/// Whether a file had more when it was brought into the project than it `has` now, and that is
/// used.
pub fn has_lost(had: Option<Frames>, has: Option<Frames>, used: u64, rate: FrameRate) -> bool {
    let (Some(had), Some(has)) = (had, has) else {
        return false;
    };
    let has = u64::from(has) + slack(rate);
    used.min(had.into()) > has
}

/// A sound, and what is known of it.
pub struct Heard<'a> {
    pub file: &'a Path,
    /// The same at the speed of the clip, as a WAV.
    pub at_speed: &'a Path,
    /// When the file begins, in seconds by its own clock.
    pub file_start: f64,
    /// How long the import has found it to be, by counting. Only for a file that is just a sound.
    pub counted: Option<Frames>,
}

/// Whether the sound at a clip's speed ends before the clip does, although there was more when it
/// was brought into the project, or the file tells that it has more. A sound that is just shorter
/// than the picture is whole.
pub async fn sound_breaks_off(
    tools: &Tools,
    heard: Heard<'_>,
    clip: &Clip,
    rate: FrameRate,
    cancel: &CancellationToken,
) -> Result<bool, MediaError> {
    let at_speed = heard.at_speed.to_owned();
    let samples = spawn_blocking(move || samples_in(&at_speed)).await;
    let samples = samples.ok().and_then(Result::ok);
    let samples = samples.ok_or(MediaError::Unknown)?;
    let speed = f64::from(clip.speed_percent) / 100.0;
    let has = samples as f64 / f64::from(SAMPLE_RATE) * speed;
    let frames = f64::from(clip.trim_start) + f64::from(clip.length) * speed;
    let seconds = |frames: f64| frames * f64::from(rate.den) / f64::from(rate.num);
    let used = seconds(frames);
    if used <= has + SLACK {
        return Ok(false);
    }
    let told = match heard.counted {
        Some(counted) => Some(seconds(counted.into())),
        None => told_length(tools, heard.file, heard.file_start, cancel).await?,
    };
    Ok(told.is_some_and(|told| used.min(told) > has + SLACK))
}

/// When the sound of a file ends, in seconds from the start of the file, if the file
/// really tells that. For many kinds FFprobe only guesses.
async fn told_length(
    tools: &Tools,
    file: &Path,
    file_start: f64,
    cancel: &CancellationToken,
) -> Result<Option<f64>, MediaError> {
    let mut arguments = Vec::from(["-loglevel", "error", "-of", "json", "-select_streams"]);
    let entries = "format=format_name:stream=start_time,duration";
    arguments.extend(["a:0", "-show_entries", entries]);
    let mut arguments = Vec::from_iter(arguments.into_iter().map(Into::into));
    arguments.extend(input_arguments(file, None));
    let mut json = String::new();
    run_tool(&tools.ffprobe, &arguments, cancel.clone(), |line| {
        json += line;
    })
    .await?;
    let answer: Value = serde_json::from_str(&json).map_err(|_| MediaError::Unknown)?;
    let kind = answer["format"]["format_name"].as_str().unwrap_or_default();
    let tells = match kind.split(',').next() {
        Some("mov" | "flac" | "aiff" | "caf") => true,
        Some("mp3") => {
            let file = PathBuf::from(file);
            let has_count = spawn_blocking(move || mp3_has_count(&file)).await;
            has_count.ok().and_then(Result::ok).unwrap_or(false)
        }
        _ => false,
    };
    let number = |name: &str| answer["streams"][0][name].as_str()?.parse::<f64>().ok();
    let length = number("duration").filter(|_| tells);
    let begins = number("start_time").map_or(0.0, |start| (start - file_start).max(0.0));
    Ok(length.map(|length| begins + length))
}

/// Whether an MP3 begins with the frame that says how many there are.
fn mp3_has_count(file: &Path) -> io::Result<bool> {
    let mut file = File::open(file)?;
    let mut start = [0; 10];
    file.read_exact(&mut start)?;
    let mut place = 0;
    if let [b'I', b'D', b'3', _, _, _, length @ ..] = start {
        // Seven bits of each byte count.
        let length = length
            .iter()
            .fold(0, |all, byte| all << 7 | u64::from(*byte));
        place = 10 + length;
    }
    file.seek(SeekFrom::Start(place))?;
    let mut frame = Vec::new();
    file.take(200).read_to_end(&mut frame)?;
    Ok(frame
        .windows(4)
        .any(|name| name == b"Xing" || name == b"Info"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: FrameRate = FrameRate { num: 30, den: 1 };

    #[test]
    fn only_what_is_used_can_be_missing() {
        for (had, has, used, expected) in [
            (Some(300), Some(120), 200, true),
            (Some(300), Some(120), 120, false),
            // What rounding and careless programs leave.
            (Some(300), Some(298), 300, false),
            (Some(300), Some(297), 300, false),
            (Some(300), Some(296), 300, true),
            // The file is longer now, or its length was never known.
            (Some(300), Some(400), 300, false),
            (None, Some(10), 300, false),
            (Some(300), None, 300, false),
        ] {
            assert_eq!(has_lost(had, has, used, RATE), expected, "{had:?} {has:?}");
        }
    }
}
