//! The clock of a file, by which its picture and its sound stay in step.
//!
//! Some files begin at any time, such as recordings of broadcasts (MPEG-TS). FFmpeg moves what it
//! reads to 0 by itself, but each stream on its own if it reads only that one, and then the two
//! are out of step. So wherever FFmpeg makes something of a file, it gets `-copyts`, which leaves
//! the times as they are in the file, and the filter here takes the same off for both.

use serde::{Deserialize, Serialize};

use crate::MediaError;

/// How long there may be neither picture nor sound before it counts as a jump of the clock, in
/// seconds. No recording has a gap in both that is as long, but for one that was joined of several.
const JUMP: f64 = 3.0;
/// Pictures lie in the file in the order in which they are decoded, so a time can be a bit lower
/// than the one before.
const BACK: f64 = 1.0;
/// Where the clock of an MPEG file starts again at 0, in seconds: it counts to 2^33, 90,000 a second.
const WRAP: f64 = 8_589_934_592.0 / 90_000.0;
/// Each one makes the filters longer.
const MOST_JUMPS: usize = 100;

/// What to take off the times of a file, in seconds.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Clock {
    /// When its first picture or sound comes.
    pub start: f64,
    /// Where the clock jumps ahead, as it does between recordings that were joined. The time in
    /// between is left out, for picture and sound alike.
    pub jumps: Vec<Jump>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Jump {
    /// What comes later than this, by the clock of the file, comes after the jump.
    pub after: f64,
    pub length: f64,
}

/// When something of a stream comes and ends, by the clock of the file.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Moment {
    pub stream: u32,
    pub from: f64,
    pub to: f64,
}

impl Clock {
    pub(crate) fn starting_at(start: f64) -> Clock {
        let jumps = Vec::new();
        Clock { start, jumps }
    }

    /// The clock of a file in which these moments lie in this order. One that goes back has no
    /// time for each picture, so that is refused.
    pub(crate) fn of(start: f64, moments: &[Moment]) -> Result<Clock, MediaError> {
        let mut latest: Vec<Moment> = Vec::new();
        for moment in moments {
            match latest.iter_mut().find(|last| last.stream == moment.stream) {
                Some(last) if moment.from < last.from - BACK => {
                    return Err(MediaError::SeveralRecordings);
                }
                Some(last) if moment.from > last.from => *last = *moment,
                Some(_) => {}
                None => latest.push(*moment),
            }
        }
        let mut moments = moments.to_vec();
        moments.sort_by(|a, b| a.from.total_cmp(&b.from));
        let mut jumps = Vec::new();
        let mut end = start;
        for moment in moments {
            let length = moment.from - end;
            if length > JUMP {
                let after = end + length / 2.0;
                jumps.push(Jump { after, length });
            }
            end = moment.to.max(moment.from).max(end);
        }
        if jumps.len() > MOST_JUMPS {
            return Err(MediaError::SeveralRecordings);
        }
        Ok(Clock { start, jumps })
    }

    /// When something comes, in seconds from the start of the file, that has this time in it.
    pub(crate) fn time(&self, time: f64) -> f64 {
        let jumps = self.jumps.iter().filter(|jump| time > jump.after);
        time - self.start - jumps.map(|jump| jump.length).sum::<f64>()
    }

    /// The start in millionths of a second, as the filters take it off.
    pub(crate) fn file_start(&self) -> i64 {
        micros(self.start)
    }

    /// Where to jump with `-ss` before `-i`, in seconds, for what comes this many seconds after
    /// the start. FFmpeg adds the start of the file itself, but knows nothing of the jumps.
    ///
    /// The place can lie much earlier than asked for, where a later one would give no picture or a
    /// wrong one. So read on until the time that is wanted, by what `picture` makes of the times.
    pub fn seek(&self, seconds: f64) -> f64 {
        // A file that begins just before the clock starts again has times below 0. FFmpeg finds
        // them in an MPEG-TS file, but not in an MPEG file.
        if self.start < -JUMP {
            return 0.0;
        }
        let mut place = seconds;
        for jump in &self.jumps {
            // A jump lies half way in the time that is left out.
            let from = jump.after - jump.length / 2.0;
            if place + self.start < from {
                break;
            }
            // A clock that goes back far looks as if it had started again, so FFmpeg adds to its
            // times. After a jump to a place behind that it adds nothing, and all is too early.
            if from < WRAP && from + jump.length >= WRAP {
                return (from - self.start - BACK).max(0.0);
            }
            place += jump.length;
        }
        place
    }

    /// The FFmpeg filters that have to come first for the picture of the file. FFmpeg needs
    /// `-copyts` with them. After them the file begins at 0, in millionths of a second.
    pub fn picture(&self) -> String {
        format!("settb=1/1000000,setpts='{}'", self.expression())
    }

    /// The same for its sound.
    pub fn sound(&self) -> String {
        format!("asettb=1/1000000,asetpts='{}'", self.expression())
    }

    fn expression(&self) -> String {
        let mut expression = format!("PTS-({})", self.file_start());
        for jump in &self.jumps {
            let (after, length) = (micros(jump.after), micros(jump.length));
            expression += &format!("-{length}*gt(PTS,{after})");
        }
        expression
    }
}

fn micros(seconds: f64) -> i64 {
    (seconds * 1_000_000.0).round() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A stream with something each tenth of a second.
    fn stream(stream: u32, from: f64, seconds: f64) -> Vec<Moment> {
        let count = (seconds * 10.0).round() as u32;
        let moments = (0..count).map(|number| {
            let from = from + f64::from(number) / 10.0;
            let to = from + 0.1;
            Moment { stream, from, to }
        });
        moments.collect()
    }

    #[test]
    fn only_a_jump_of_all_streams_is_left_out() {
        let picture = [stream(0, 10.5, 5.0), stream(0, 75.5, 5.0)].concat();
        let sound = [stream(1, 10.0, 5.2), stream(1, 75.0, 5.0)].concat();
        let clock = Clock::of(10.0, &[picture.clone(), sound].concat()).unwrap();
        // The picture lasts to 15.5, and the sound goes on at 75.
        assert_eq!(clock.jumps.len(), 1);
        assert!((clock.jumps[0].length - 59.5).abs() < 0.001);
        assert!((clock.time(10.5) - 0.5).abs() < 0.001);
        assert!((clock.time(75.5) - 6.0).abs() < 0.001);
        // The way back, less the start, which FFmpeg adds.
        assert!((clock.seek(5.0) - 5.0).abs() < 0.001);
        assert!((clock.seek(6.0) - 65.5).abs() < 0.001);
        assert_eq!(
            clock.picture(),
            "settb=1/1000000,setpts='PTS-(10000000)-59500000*gt(PTS,45250000)'"
        );
        // Such as a camera whose lens was covered: the sound goes on.
        let sound = stream(1, 10.0, 75.0);
        let clock = Clock::of(10.0, &[picture, sound].concat()).unwrap();
        assert_eq!(clock, Clock::starting_at(10.0));
    }

    /// `reading_from_the_middle…` in `tests/timing.rs` shows what FFmpeg makes of the places.
    #[test]
    fn no_place_lies_behind_a_jump_past_the_end_of_the_clock() {
        // 1000 seconds, and then 0, to which FFmpeg adds 26.5 hours. A third one follows.
        let moments = [
            stream(0, 1000.0, 30.0),
            stream(0, WRAP, 30.0),
            stream(0, WRAP + 500.0, 30.0),
        ];
        let clock = Clock::of(1000.0, &moments.concat()).unwrap();
        assert_eq!(clock.jumps.len(), 2);
        assert!((clock.seek(28.0) - 28.0).abs() < 0.001);
        for seconds in [31.0, 45.0, 70.0] {
            assert!((clock.seek(seconds) - 29.0).abs() < 0.001, "{seconds}");
        }
        // A recording that goes on past the end is found, also after a later jump.
        let moments = [stream(0, WRAP - 100.0, 200.0), stream(0, WRAP + 500.0, 9.0)];
        let clock = Clock::of(WRAP - 100.0, &moments.concat()).unwrap();
        assert!((clock.seek(150.0) - 150.0).abs() < 0.001);
        assert!((clock.seek(205.0) - 605.0).abs() < 0.001);
        assert_eq!(Clock::starting_at(-50.0).seek(20.0), 0.0);
        // As the sound of an ordinary film begins.
        assert_eq!(Clock::starting_at(-0.02).seek(20.0), 20.0);
    }

    #[test]
    fn a_clock_that_goes_back_is_refused_and_the_order_of_decoding_is_not() {
        let back = [stream(0, 10.0, 5.0), stream(0, 10.0, 5.0)].concat();
        let refused = Clock::of(10.0, &back).unwrap_err();
        assert!(matches!(refused, MediaError::SeveralRecordings));
        let mut decoded = stream(0, 10.0, 5.0);
        for four in decoded.chunks_mut(4) {
            four.reverse();
        }
        Clock::of(10.0, &decoded).unwrap();
        let often: Vec<_> = (0..200)
            .flat_map(|number| stream(0, 10.0 * f64::from(number), 1.0))
            .collect();
        Clock::of(0.0, &often).unwrap_err();
    }
}
