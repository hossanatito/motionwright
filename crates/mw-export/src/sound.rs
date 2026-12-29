//! Mixing the sound. It is done here and not by FFmpeg, so that every sample of every clip lies
//! exactly where the plan says, however many clips there are.

use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use mw_project::FrameRate;
use tokio_util::sync::CancellationToken;

use crate::ExportError;
use crate::plan::{ExportPlan, SoundPiece};
use crate::timing::{SAMPLE_RATE, sample_at};

/// How many samples are mixed at a time.
const BLOCK: u64 = 8192;
/// Two channels of 16 bits.
const SAMPLE_BYTES: u64 = 4;

/// A clip's sound, and the WAV file that has it at the clip's speed. The file begins where the
/// source begins.
#[derive(Debug, Clone)]
pub struct Voice {
    pub piece: SoundPiece,
    pub file: PathBuf,
}

/// Mixes everything into a file of plain samples, as long as the timeline: 48 kHz, 16 bits,
/// stereo. Only the files that are heard at the moment are open.
pub fn mix(
    plan: &ExportPlan,
    voices: Vec<Voice>,
    to: &Path,
    cancel: &CancellationToken,
    mut progress: impl FnMut(f64),
) -> Result<(), ExportError> {
    let rate = plan.frame_rate;
    let end = sample_at(plan.length.into(), rate);
    let mut waiting = Vec::from_iter(voices.into_iter().map(|voice| Turn::of(voice, rate)));
    // The next one is last.
    waiting.sort_by_key(|turn| std::cmp::Reverse(turn.start));
    let mut heard: Vec<Reading> = Vec::new();

    let file = File::create(to).map_err(ExportError::in_project)?;
    let mut to = BufWriter::with_capacity(1 << 18, file);
    let mut at = 0;
    while at < end {
        if cancel.is_cancelled() {
            return Err(ExportError::Cancelled);
        }
        let count = BLOCK.min(end - at);
        while let Some(turn) = waiting.pop_if(|turn| turn.start < at + count) {
            heard.push(Reading::open(turn).map_err(ExportError::in_project)?);
        }
        let mut block = vec![[0.0_f64; 2]; count as usize];
        for reading in &mut heard {
            let added = reading.add_to(&mut block, at, rate);
            added.map_err(ExportError::in_project)?;
        }
        heard.retain(|reading| reading.turn.end > at + count);
        for sample in block.as_flattened() {
            // `as` keeps what is too loud at the loudest there is.
            let sample = sample.round() as i16;
            let written = to.write_all(&sample.to_le_bytes());
            written.map_err(ExportError::in_project)?;
        }
        at += count;
        progress(at as f64 / end as f64);
    }
    to.flush().map_err(ExportError::in_project)
}

/// When a voice is heard, in samples of the timeline.
struct Turn {
    voice: Voice,
    start: u64,
    end: u64,
    /// Where in its file it begins.
    from: u64,
}

impl Turn {
    fn of(voice: Voice, rate: FrameRate) -> Turn {
        let clip = &voice.piece.clip;
        let (start, trim) = (u64::from(clip.start), u64::from(clip.trim_start));
        // Fewer samples go by in the file until then if it is played faster.
        let samples = u128::from(trim) * u128::from(rate.den) * u128::from(SAMPLE_RATE) * 100;
        let from = samples / (u128::from(rate.num) * u128::from(clip.speed_percent));
        Turn {
            start: sample_at(start, rate),
            end: sample_at(start + u64::from(clip.length), rate),
            from: from as u64,
            voice,
        }
    }
}

struct Reading {
    turn: Turn,
    reader: BufReader<File>,
    /// How many samples the file still has.
    left: u64,
}

impl Reading {
    fn open(turn: Turn) -> io::Result<Reading> {
        let (mut reader, samples) = open_wav(&turn.voice.file)?;
        let from = turn.from.min(samples);
        reader.seek_relative((from * SAMPLE_BYTES) as i64)?;
        Ok(Reading {
            turn,
            reader,
            left: samples - from,
        })
    }

    /// Adds what is heard of it in a block that begins at a sample of the timeline.
    fn add_to(&mut self, block: &mut [[f64; 2]], at: u64, rate: FrameRate) -> io::Result<()> {
        let from = self.turn.start.max(at);
        let to = self.turn.end.min(at + block.len() as u64);
        // After the end of its file there is silence.
        let count = to.saturating_sub(from).min(self.left);
        let mut bytes = vec![0; (count * SAMPLE_BYTES) as usize];
        self.reader.read_exact(&mut bytes)?;
        self.left -= count;
        let frames_a_sample = f64::from(rate.num) / (f64::from(rate.den) * f64::from(SAMPLE_RATE));
        for (n, sample) in bytes.as_chunks::<4>().0.iter().enumerate() {
            let place = from + n as u64;
            let gain = self.turn.voice.piece.gain(place as f64 * frames_a_sample);
            let mixed = &mut block[(place - at) as usize];
            let [a, b, c, d] = *sample;
            mixed[0] += f64::from(i16::from_le_bytes([a, b])) * gain;
            mixed[1] += f64::from(i16::from_le_bytes([c, d])) * gain;
        }
        Ok(())
    }
}

/// How many samples a WAV file has on each side.
pub fn samples_in(file: &Path) -> io::Result<u64> {
    open_wav(file).map(|(_, samples)| samples)
}

/// Finds the sound in a WAV file that `mw-media` has made. The reader stands at its beginning,
/// and the number says how many samples each channel has.
fn open_wav(file: &Path) -> io::Result<(BufReader<File>, u64)> {
    let file = File::open(file)?;
    let size = file.metadata()?.len();
    let mut reader = BufReader::with_capacity(1 << 18, file);
    // `RIFF`, a length and `WAVE`.
    let mut place = 12;
    loop {
        reader.seek(SeekFrom::Start(place))?;
        let mut header = [0; 8];
        reader.read_exact(&mut header)?;
        place += 8;
        let [a, b, c, d, length @ ..] = header;
        if [a, b, c, d] == *b"data" {
            // It is the last thing in the file. The length that is written here does not hold
            // more than 4 GB.
            return Ok((reader, (size - place) / SAMPLE_BYTES));
        }
        let length = u64::from(u32::from_le_bytes(length));
        place += length + length % 2;
    }
}

#[cfg(test)]
mod tests {
    use mw_project::{Clip, ClipId, ClipSource, Fit, MediaId};
    use uuid::Uuid;

    use super::*;
    use crate::plan::Size;

    /// A sound that stays as loud as it is, cut into clips that touch.
    #[test]
    fn a_cut_in_a_steady_sound_is_not_heard() {
        let folder = tempfile::tempdir().unwrap();
        let steady = folder.path().join("steady.wav");
        let mut wav = Vec::from(*b"RIFF\0\0\0\0WAVEdata\0\0\0\0");
        wav.extend([1000_i16.to_le_bytes(); 480_000].as_flattened());
        std::fs::write(&steady, wav).unwrap();
        for (num, den) in [
            (30_000, 1001),
            (24_000, 1001),
            (60_000, 1001),
            (30, 1),
            (24, 1),
        ] {
            let mut start = 0;
            let mut voices = Vec::new();
            for length in [1, 2, 7, 1, 13, 29, 3, 50, 1] {
                voices.push(Voice {
                    piece: SoundPiece {
                        clip: Clip {
                            id: ClipId(Uuid::new_v4()),
                            source: ClipSource::Media {
                                media_id: MediaId(Uuid::nil()),
                            },
                            start,
                            length,
                            trim_start: 0,
                            speed_percent: 100,
                            volume_percent: 100,
                            fade_in: 0,
                            fade_out: 0,
                            fit: Fit::Cover,
                            transition_in: None,
                        },
                        media: MediaId(Uuid::nil()),
                        overlap_in: 0,
                        overlap_out: 0,
                    },
                    file: steady.clone(),
                });
                start += length;
            }
            let plan = ExportPlan {
                size: Size {
                    width: 2,
                    height: 2,
                },
                scale: 1,
                frame_rate: FrameRate { num, den },
                length: start,
                layers: Vec::new(),
                sounds: Vec::new(),
                graphics: Vec::new(),
                media: Vec::new(),
                missing: Vec::new(),
            };
            let made = folder.path().join("made");
            mix(&plan, voices, &made, &CancellationToken::new(), |_| {}).unwrap();
            let bytes = std::fs::read(&made).unwrap();
            let samples = bytes.as_chunks::<2>().0.iter();
            let mut other = samples
                .map(|bytes| i16::from_le_bytes(*bytes))
                .enumerate()
                .filter(|(_, sample)| *sample != 1000);
            assert_eq!(other.next(), None, "{num}/{den}");
        }
    }
}
