//! The sound of an item as a WAV file, at any speed and with its pitch kept.

use std::ffi::OsString;
use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use mw_project::MediaItem;
use mw_runtime::Tools;
use tokio_util::sync::CancellationToken;

use crate::MediaError;
use crate::cache::{self, Content, Work, blocking};
use crate::clock::Clock;
use crate::ffmpeg::{self, Lane, Making, Written, args, input_arguments};
use crate::probe::{Sound, original};
use crate::room::Room;
use crate::view::probe_of_content;

/// Samples a second.
pub const RATE: u32 = 48_000;
/// Two channels of 16 bits.
const FRAME_BYTES: u64 = 4;
/// Longer ones get the header that WAV files over 4 GB need.
const LONGEST_PLAIN: f64 = 6.0 * 60.0 * 60.0;

/// Part of a name in the cache. The number goes up when the way of making a sound changes.
pub(crate) fn name(speed_percent: u32) -> String {
    format!("sound2-{speed_percent}.wav")
}

/// About how many bytes the sound of a file takes at 100%.
pub(crate) fn expected_bytes(seconds: f64) -> u64 {
    (seconds * f64::from(RATE)) as u64 * FRAME_BYTES
}

/// The item's whole sound at a speed, with its pitch kept: a WAV file of 48 kHz, 16 bits, stereo.
/// It begins where the file begins, so its sample `n` is heard at `n` ÷ 48000 seconds of the file
/// played at that speed. The preview plays the same file.
///
/// It is made first if it is not in the cache. Two that ask for the same get the same.
pub async fn sound_at_speed(
    tools: &Tools,
    project: &Path,
    item: &MediaItem,
    speed_percent: u32,
    cancel: CancellationToken,
) -> Result<PathBuf, MediaError> {
    if !(10..=1000).contains(&speed_percent) {
        return Err(MediaError::Speed);
    }
    if !item.has_audio {
        return Err(MediaError::NoSound);
    }
    let (folder, file, stop) = (project.to_owned(), item.file.clone(), cancel.clone());
    let content = blocking(move || cache::content(&folder, &file, &stop)).await?;
    let made = content.made(project, &name(speed_percent));
    if made.is_file() {
        return Ok(made);
    }
    let lane = Lane::asked_for();
    let source = original(project, item);
    let probe = probe_of_content(tools, project, &source, &content, lane, &cancel).await?;
    let room = Room::new(project);
    let work = Work {
        tools,
        project,
        room: &room,
        cancel: &cancel,
    };
    let whole = Whole {
        source: &source,
        sound: probe.sound.ok_or(MediaError::NoSound)?,
        clock: &probe.clock,
        seconds: probe.seconds,
        content: &content,
    };
    let whole = whole.make(&work, lane, |_| {}).await?;
    if speed_percent == 100 {
        return Ok(whole);
    }
    let samples = {
        let whole = whole.clone();
        blocking(move || Ok(Samples::open(&whole).map_err(MediaError::reading)?.count)).await?
    };
    let making = Making {
        threads: 1,
        input: input_arguments(&whole, None),
        output: at_speed(samples, speed_percent),
    };
    let wanted = samples * 100 / u64::from(speed_percent);
    let make = |part: PathBuf, stop| async move {
        ffmpeg::make(tools, making, &part, &stop, |_| {}).await?;
        check(part, Some(wanted)).await
    };
    cache::make(&work, made, lane, wanted * FRAME_BYTES, make).await
}

/// The sound at 100%, from which the waves and all other speeds are made.
pub(crate) struct Whole<'a> {
    pub source: &'a Path,
    pub sound: Sound,
    pub clock: &'a Clock,
    pub seconds: Option<f64>,
    pub content: &'a Content,
}

impl Whole<'_> {
    pub(crate) async fn make(
        &self,
        work: &Work<'_>,
        lane: &'static Lane,
        mut progress: impl FnMut(f64) + Send,
    ) -> Result<PathBuf, MediaError> {
        // One channel is heard on both sides as loud as it is. FFmpeg by itself makes it quieter.
        let both_sides = match self.sound.channels {
            1 => "pan=stereo|c0=c0|c1=c0,",
            _ => "",
        };
        // Silence stands where the file has no sound, such as when it begins later than the
        // picture, so that everything is heard at its time. FFmpeg by itself leaves gaps out that
        // are shorter than a tenth of a second.
        // `first_pts` turns `async` on by itself, in FFmpeg 6.1 and 9.0, so no test fails without
        // `async=1`. It is there for whoever reads this.
        let filter = format!(
            "{},{both_sides}aresample={RATE}:async=1:first_pts=0:min_hard_comp=0.01,\
             aformat=sample_fmts=s16:sample_rates={RATE}:channel_layouts=stereo",
            self.clock.sound()
        );
        let mut output = args([
            "-map",
            &format!("0:{}", self.sound.stream),
            "-vn",
            "-sn",
            "-dn",
        ]);
        output.extend(args(["-af", &filter]));
        output.extend(wav(self.seconds));
        let making = Making {
            threads: 1,
            input: input_arguments(self.source, None),
            output,
        };
        let bytes = self.seconds.unwrap_or(f64::INFINITY) * f64::from(RATE) * FRAME_BYTES as f64;
        let make = |part: PathBuf, stop| async move {
            let tell = |written| {
                if let Written::Bytes(written) = written {
                    progress((written as f64 / bytes).min(1.0));
                }
            };
            ffmpeg::make(work.tools, making, &part, &stop, tell).await?;
            check(part, None).await
        };
        let made = self.content.made(work.project, &name(100));
        let expected = expected_bytes(self.seconds.unwrap_or(0.0));
        cache::make(work, made, lane, expected, make).await
    }
}

/// The filter changes the speed at most by half or double at once, because beyond that it leaves
/// out pieces of the sound.
fn at_speed(samples: u64, speed_percent: u32) -> Vec<OsString> {
    let mut left = f64::from(speed_percent) / 100.0;
    let mut filters = Vec::new();
    while !(0.5..=2.0).contains(&left) {
        let step = if left < 0.5 { 0.5 } else { 2.0 };
        filters.push(format!("atempo={step}"));
        left /= step;
    }
    filters.push(format!("atempo={left}"));
    // The filter's end is not exact, so it is made to be.
    let wanted = samples * 100 / u64::from(speed_percent);
    filters.push(format!("apad=whole_len={wanted},atrim=end_sample={wanted}"));
    let mut output = args(["-map", "0:a:0", "-af", &filters.join(",")]);
    output.extend(wav(Some(wanted as f64 / f64::from(RATE))));
    output
}

/// A WAV file whose header has the usual 44 bytes, and nothing but the sound after it.
fn wav(seconds: Option<f64>) -> Vec<OsString> {
    let mut output = args(["-ar", &RATE.to_string(), "-ac", "2", "-c:a", "pcm_s16le"]);
    output.extend(args(["-fflags", "+bitexact", "-flags:a", "+bitexact"]));
    if seconds.is_some_and(|seconds| seconds > LONGEST_PLAIN) {
        output.extend(args(["-rf64", "auto"]));
    }
    output.extend(args(["-f", "wav"]));
    output
}

/// Refuses a WAV file without sound, or of another length than it should have.
async fn check(part: PathBuf, samples: Option<u64>) -> Result<(), MediaError> {
    blocking(move || {
        let found = Samples::open(&part).map_err(MediaError::reading)?.count;
        if found == 0 || samples.is_some_and(|wanted| wanted != found) {
            return Err(MediaError::NotPrepared { code: None });
        }
        Ok(())
    })
    .await
}

/// The sound in one of the WAV files made here.
pub(crate) struct Samples {
    pub reader: BufReader<File>,
    /// How many there are of each channel.
    pub count: u64,
}

impl Samples {
    /// Finds the sound in the file. The reader stands at its beginning.
    pub(crate) fn open(file: &Path) -> io::Result<Samples> {
        let file = File::open(file)?;
        let size = file.metadata()?.len();
        let mut reader = BufReader::with_capacity(1 << 20, file);
        // `RIFF`, a length and `WAVE`.
        let mut place = 12;
        loop {
            reader.seek(SeekFrom::Start(place))?;
            let mut header = [0; 8];
            reader.read_exact(&mut header)?;
            place += 8;
            let [a, b, c, d, length @ ..] = header;
            if [a, b, c, d] == *b"data" {
                // The sound is the last thing in the file. The length written here does not
                // hold more than 4 GB.
                let count = (size - place) / FRAME_BYTES;
                return Ok(Samples { reader, count });
            }
            let length = u64::from(u32::from_le_bytes(length));
            place += length + length % 2;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn speeds_beyond_half_and_double_are_reached_in_steps() {
        let filters = |speed| {
            let output = at_speed(48_000, speed);
            output[3].to_string_lossy().into_owned()
        };
        assert_eq!(
            filters(150),
            "atempo=1.5,apad=whole_len=32000,atrim=end_sample=32000"
        );
        assert!(filters(50).starts_with("atempo=0.5,apad"));
        assert!(filters(200).starts_with("atempo=2,apad"));
        assert!(filters(25).starts_with("atempo=0.5,atempo=0.5,apad"));
        assert!(filters(10).starts_with("atempo=0.5,atempo=0.5,atempo=0.5,atempo=0.8,apad"));
        assert!(filters(1000).starts_with("atempo=2,atempo=2,atempo=2,atempo=1.25,apad"));
    }
}
