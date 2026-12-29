//! The sums of "How a clip plays" and "Transitions" in `docs/agreements/project-format.md`. The
//! preview does the same ones in TypeScript, and both are held to `timing.json`.

use mw_project::{Clip, FrameRate, Frames};

/// Samples of sound a second, in the MP4 and in everything it is mixed from.
pub const SAMPLE_RATE: u32 = 48_000;

/// The frame of the source that a clip shows at its own frame `i`. It may lie past the end of a
/// graphic.
pub fn source_frame(clip: &Clip, i: Frames) -> u64 {
    u64::from(clip.trim_start) + u64::from(i) * u64::from(clip.speed_percent) / 100
}

/// How much is there `at` a time in something that comes evenly within `length`: from 0 to 1. What
/// takes no time is there at once, also a hair before its time, which is where the first sample of
/// a clip can lie.
pub fn ramp(at: f64, length: Frames) -> f64 {
    if length == 0 {
        return 1.0;
    }
    (at / f64::from(length)).clamp(0.0, 1.0)
}

/// What the fades leave of a clip at its own time `i`, in frames: from 0 to 1. For the sound, `i`
/// also falls between frames.
pub fn fade(clip: &Clip, i: f64) -> f64 {
    ramp(i, clip.fade_in) * ramp(f64::from(clip.length) - i, clip.fade_out)
}

/// When a frame begins, in units of which there are so many a second, rounded down.
fn at(frame: u64, rate: FrameRate, a_second: u64) -> u64 {
    let units = u128::from(frame) * u128::from(rate.den) * u128::from(a_second);
    // A project's times fit in 32 bits of frames, so this fits easily.
    (units / u128::from(rate.num)) as u64
}

/// The number of the sample that is heard as a timeline frame begins.
pub fn sample_at(frame: u64, rate: FrameRate) -> u64 {
    at(frame, rate, SAMPLE_RATE.into())
}

/// When a frame begins, in whole millionths of a second, rounded down.
pub fn micros_at(frame: u64, rate: FrameRate) -> u64 {
    at(frame, rate, 1_000_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_do_not_drift_at_a_broken_rate() {
        let rate = FrameRate {
            num: 30_000,
            den: 1001,
        };
        assert_eq!(sample_at(1, rate), 1601);
        assert_eq!(sample_at(5, rate), 8008);
        // An hour and 3.6 seconds.
        assert_eq!(sample_at(108_000, rate), 172_972_800);
        assert_eq!(micros_at(108_000, rate), 3_603_600_000);
        assert_eq!(micros_at(1, rate), 33_366);
        let most = u64::from(Frames::MAX);
        let slow = FrameRate { num: 1, den: 1 };
        assert_eq!(sample_at(most, slow), most * 48_000);
    }
}
