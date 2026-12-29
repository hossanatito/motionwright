//! The waves on the timeline: how loud each hundredth of a second of a sound is.

use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use tokio_util::sync::CancellationToken;

use crate::MediaError;
use crate::cache::{self, Content, blocking};
use crate::ffmpeg::Lane;
use crate::sound::{RATE, Samples};

/// Part of a name in the cache. The number goes up when the way of making it changes.
pub(crate) const NAME: &str = "peaks1.bin";

/// Makes the waves of a sound from its WAV file at 100%, if they are not there. Each byte is the
/// loudest moment of a hundredth of a second, from 0 for silence to 255.
pub(crate) async fn make(
    project: &Path,
    content: &Content,
    wav: &Path,
    cancel: &CancellationToken,
) -> Result<PathBuf, MediaError> {
    let made = content.made(project, NAME);
    let wav = wav.to_owned();
    let stop = cancel.clone();
    let work = |part: PathBuf| {
        blocking(move || {
            let peaks = peaks_of(&wav, &stop).map_err(MediaError::reading)?;
            let mut file = std::fs::File::create(part).map_err(MediaError::writing)?;
            file.write_all(&peaks).map_err(MediaError::writing)
        })
    };
    cache::make(project, made, Lane::small_things(), cancel, work).await
}

fn peaks_of(wav: &Path, cancel: &CancellationToken) -> io::Result<Vec<u8>> {
    let mut samples = Samples::open(wav)?;
    let mut peaks = Vec::new();
    // A hundredth of a second, of two channels of 2 bytes.
    let mut piece = vec![0; RATE as usize / 100 * 4];
    let mut left = samples.count as usize * 4;
    // What is made of a sound that is cancelled here is thrown away.
    while left > 0 && !cancel.is_cancelled() {
        let size = left.min(piece.len());
        samples.reader.read_exact(&mut piece[..size])?;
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
