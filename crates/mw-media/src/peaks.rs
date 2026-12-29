//! The waves on the timeline: how loud each hundredth of a second of a sound is.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use tokio_util::sync::CancellationToken;

use crate::MediaError;
use crate::cache::{self, Content, Work, blocking};
use crate::ffmpeg::Lane;
use crate::sound::{RATE, Samples};

/// Part of a name in the cache. The number goes up when the way of making it changes.
pub(crate) const NAME: &str = "peaks2.bin";

/// Makes the waves of a sound from its WAV file at 100%, if they are not there. Each byte is the
/// loudest moment of a hundredth of a second, from 0 for silence to 255.
pub(crate) async fn make(
    work: &Work<'_>,
    content: &Content,
    wav: &Path,
) -> Result<PathBuf, MediaError> {
    let made = content.made(work.project, NAME);
    let wav = wav.to_owned();
    // A byte for each hundredth of a second, of 4 bytes for each sample.
    let expected = std::fs::metadata(&wav).map_or(0, |wav| wav.len() / u64::from(RATE / 100 * 4));
    let make = |part: PathBuf, stop| {
        blocking(move || {
            let peaks = peaks_of(&wav, &stop)?;
            let mut file = std::fs::File::create(part).map_err(MediaError::writing)?;
            file.write_all(&peaks).map_err(MediaError::writing)
        })
    };
    cache::make(work, made, Lane::small_things(), expected, make).await
}

fn peaks_of(wav: &Path, cancel: &CancellationToken) -> Result<Vec<u8>, MediaError> {
    let mut samples = Samples::open(wav).map_err(MediaError::reading)?;
    let mut peaks = Vec::new();
    // A hundredth of a second, of two channels of 2 bytes.
    let mut piece = vec![0; RATE as usize / 100 * 4];
    let mut left = samples.count as usize * 4;
    while left > 0 {
        if cancel.is_cancelled() {
            return Err(MediaError::Cancelled);
        }
        let size = left.min(piece.len());
        let read = samples.reader.read_exact(&mut piece[..size]);
        read.map_err(MediaError::reading)?;
        peaks.push(loudest(&piece[..size]));
        left -= size;
    }
    Ok(peaks)
}

fn loudest(piece: &[u8]) -> u8 {
    let (samples, _) = piece.as_chunks::<2>();
    let samples = samples.iter().map(|&bytes| i16::from_le_bytes(bytes));
    let loudest = samples.map(i16::unsigned_abs).max().unwrap_or(0);
    // 32768 becomes 255.
    ((u32::from(loudest) * 255 + 16_384) / 32_768) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Such as when the disk fills up. A part of the waves must not pass for all of them.
    #[test]
    fn waves_that_were_stopped_are_a_failure() {
        let folder = tempfile::tempdir().unwrap();
        let wav = folder.path().join("a.wav");
        let sound = [&b"RIFF\0\0\0\0WAVEdata\0\0\0\0"[..], &[0; 48_000]].concat();
        std::fs::write(&wav, sound).unwrap();
        let cancel = CancellationToken::new();
        assert_eq!(peaks_of(&wav, &cancel).unwrap().len(), 25);
        cancel.cancel();
        assert!(peaks_of(&wav, &cancel).unwrap_err().is_cancelled());
    }

    #[test]
    fn silence_is_0_and_the_loudest_sound_is_255() {
        let piece = |samples: &[i16]| {
            let bytes = samples.iter().flat_map(|sample| sample.to_le_bytes());
            loudest(&Vec::from_iter(bytes))
        };
        assert_eq!(piece(&[0, 0]), 0);
        assert_eq!(piece(&[0, i16::MIN, 5, 0]), 255);
        assert_eq!(piece(&[0, i16::MAX]), 255);
        assert_eq!(piece(&[-16_384, 100]), 128);
    }
}
