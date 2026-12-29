//! That everything made of a file shows and sounds at the right moment, in believable colours.

mod common;

use std::path::Path;

use common::{Film, asked, decoded, ffmpeg, ffmpeg_with, in_time, tools};
use mw_media::{Library, MediaError, News, import_all, pretend_free_space, sound_at_speed};
use mw_project::{FrameRate, MediaItem};

/// How many pictures a second the counter has.
const COUNTS: u32 = 120;
const BITS: u32 = 13;

/// A picture that shows its own number in black and white stripes, and a click each second.
fn counter(seconds: u32, filter: &str, codecs: &str, to: &Path) {
    let mut picture = format!("color=black:s={}x64:r={COUNTS}:d={seconds}", BITS * 16);
    for bit in 0..BITS {
        picture += &format!(
            ",drawbox=x={}:w=16:h=64:c=white:t=fill:enable='mod(floor(n/{})\\,2)'",
            bit * 16,
            1 << bit
        );
    }
    picture += filter;
    let click =
        format!("aevalsrc='if(lt(mod(t\\,1)\\,0.004)\\,0.8*sin(2*PI*1000*t))':s=48000:d={seconds}");
    let mut arguments = vec!["-f", "lavfi", "-i", &picture, "-f", "lavfi", "-i", &click];
    arguments.extend(codecs.split_whitespace());
    ffmpeg_with(&arguments, to);
}

const H264: &str = "-fps_mode vfr -c:v libx264 -preset ultrafast -crf 16 -pix_fmt yuv420p -c:a aac";

/// In an MKV file AAC would begin 21 ms before the picture, as the coder needs a run-up.
const PLAIN_SOUND: &str = "-c:a pcm_s16le";

/// The number in each picture of a video.
fn numbers(video: &Path) -> Vec<u32> {
    let bits = BITS as usize;
    let scale = format!("-an -vf scale={BITS}:1:flags=area -pix_fmt gray -f rawvideo");
    let pictures = decoded(video, &scale);
    assert_eq!(pictures.len() % bits, 0);
    let number = |picture: &[u8]| {
        let ones = picture
            .iter()
            .enumerate()
            .filter(|(_, light)| **light > 127);
        ones.map(|(bit, _)| 1 << bit).sum()
    };
    pictures.chunks(bits).map(number).collect()
}

fn samples(sound: &[u8]) -> Vec<i16> {
    let samples = sound.as_chunks::<2>().0.iter();
    samples.map(|sample| i16::from_le_bytes(*sample)).collect()
}

/// Where the clicks of a WAV file begin, in seconds.
fn clicks(wav: &Path) -> Vec<f64> {
    let sound = decoded(wav, "-ac 1 -ar 48000 -f s16le");
    let mut clicks: Vec<f64> = Vec::new();
    for (place, sample) in samples(&sound).into_iter().enumerate() {
        let time = place as f64 / 48_000.0;
        let is_new = clicks.last().is_none_or(|last| time - last > 0.05);
        if sample.unsigned_abs() > 4000 && is_new {
            clicks.push(time);
        }
    }
    clicks
}

async fn sound(film: &Film, item: &MediaItem, speed: u32) -> std::path::PathBuf {
    let tools = tools();
    let made = sound_at_speed(&tools, film.folder(), item, speed, film.closed());
    in_time(made).await.unwrap()
}

/// Checks that frame `n` of the editing copy shows the last picture at or before its time.
fn check(copy: &Path, kept: &[u32], rate: f64) {
    let shown = numbers(copy);
    assert!(!shown.is_empty());
    let first = f64::from(kept[0]) / f64::from(COUNTS);
    for (frame, number) in shown.iter().enumerate() {
        let now = first + frame as f64 / rate + 0.001;
        let expected = kept
            .iter()
            .rfind(|kept| f64::from(**kept) / f64::from(COUNTS) <= now);
        assert_eq!(Some(number), expected, "frame {frame}");
    }
}

/// As a phone films: an uneven number of pictures a second, for a minute.
#[tokio::test]
async fn an_uneven_minute_stays_in_step_with_its_clicks() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("phone.mp4");
    // From 24 to 60 pictures a second, never the same for long.
    let keep = "select='not(mod(n\\,2+mod(floor(n/90)\\,4)))'";
    counter(60, &format!(",{keep}"), H264, &file);
    let kept: Vec<u32> = (0..60 * COUNTS)
        .filter(|n| n % (2 + n / 90 % 4) == 0)
        .collect();

    let (_place, film) = Film::new();
    let item = film.import(&file).await.unwrap();
    assert!(matches!(item.length, Some(1799 | 1800)), "{item:?}");
    let copy = film.cached(".mp4");
    assert_eq!(numbers(&copy).len(), item.length.unwrap() as usize);
    check(&copy, &kept, 30.0);

    let clicks = clicks(&sound(&film, &item, 100).await);
    assert_eq!(clicks.len(), 60);
    for (second, click) in clicks.iter().enumerate() {
        let late = click - second as f64;
        assert!(late.abs() < 1.0 / 60.0, "click {second} is {late} s late");
    }
}

/// The 29.97 pictures of a camera do not lie on the frames of a project of 30, so it gets a copy.
/// In a project of the same rate it does not.
#[tokio::test]
async fn footage_of_29_97_is_played_as_it_is_only_in_a_project_of_29_97() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("camera.mp4");
    let source = "-f lavfi -i testsrc2=s=128x72:r=30000/1001:d=3";
    ffmpeg(
        &format!("{source} -c:v libx264 -g 30 -pix_fmt yuv420p"),
        &file,
    );
    let ntsc = FrameRate {
        num: 30_000,
        den: 1001,
    };
    for (rate, copies) in [(FrameRate::default(), 1), (ntsc, 0)] {
        let (_place, film) = Film::at(rate);
        let item = film.import(&file).await.unwrap();
        let made = film
            .cache()
            .into_iter()
            .filter(|name| name.ends_with(".mp4"));
        assert_eq!(made.count(), copies, "{rate:?}");
        let view = film.view(item.id).await;
        let is_own = view.video.unwrap().contains("/media/camera.mp4?v=");
        assert_eq!(is_own, copies == 0);
    }
}

#[tokio::test]
async fn slow_footage_repeats_its_pictures_as_the_agreement_says() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("film.mkv");
    // 24 a second, in a file that rounds its times to milliseconds.
    counter(
        2,
        ",select='not(mod(n\\,5))'",
        &format!("{H264} {PLAIN_SOUND}"),
        &file,
    );
    let (_place, film) = Film::new();
    film.import(&file).await.unwrap();
    let shown = numbers(&film.cached(".mp4"));
    let first: Vec<u32> = shown.iter().take(8).map(|number| number / 5).collect();
    assert_eq!(first, [0, 0, 1, 2, 3, 4, 4, 5]);
    let kept: Vec<u32> = (0..2 * COUNTS).step_by(5).collect();
    check(&film.cached(".mp4"), &kept, 30.0);
}

/// Such as a screen recording, whose picture comes a moment after its sound.
#[tokio::test]
async fn a_picture_that_starts_later_than_the_sound_stays_in_step() {
    let folder = tempfile::tempdir().unwrap();
    let (flat, file) = (
        folder.path().join("flat.mkv"),
        folder.path().join("late.mkv"),
    );
    counter(
        2,
        ",select='not(mod(n\\,4))'",
        &format!("{H264} {PLAIN_SOUND}"),
        &flat,
    );
    let flat = flat.to_str().unwrap();
    let mut arguments = vec!["-i", flat, "-itsoffset", "0.5", "-i", flat];
    arguments.extend(["-map", "1:v", "-map", "0:a", "-c", "copy"]);
    ffmpeg_with(&arguments, &file);
    let (_place, film) = Film::new();
    let item = film.import(&file).await.unwrap();
    assert!(matches!(item.length, Some(74 | 75)), "{item:?}");
    let shown = numbers(&film.cached(".mp4"));
    // Until then its first picture stands.
    assert!(shown[..=15].iter().all(|number| *number == 0), "{shown:?}");
    assert_eq!((shown[16], shown[45]), (4, 120));
    let clicks = clicks(&sound(&film, &item, 100).await);
    assert!(
        clicks.len() == 2 && (clicks[1] - 1.0).abs() < 0.01,
        "{clicks:?}"
    );
}

/// Makes a file from the picture of one file and the sound of another, each moved in time.
fn joined(picture: (&Path, &str), sound: (&Path, &str), to: &Path) {
    let (from, other) = (picture.0.to_str().unwrap(), sound.0.to_str().unwrap());
    let mut arguments = vec!["-itsoffset", picture.1, "-i", from];
    arguments.extend(["-itsoffset", sound.1, "-i", other]);
    arguments.extend(["-map", "0:v", "-map", "1:a", "-c", "copy"]);
    ffmpeg_with(&arguments, to);
}

/// As phones shorten a video: from the key frame before the cut on everything is still there, and
/// the file says to leave it out. Such a file begins with more than any first look would read.
#[tokio::test]
async fn a_video_that_was_cut_without_recoding_keeps_its_picture_and_its_sound() {
    let folder = tempfile::tempdir().unwrap();
    let path = |name: &str| folder.path().join(name);
    // A key frame every 4 seconds, so that up to 4 seconds are hidden.
    let whole = path("whole.mov");
    let codecs = format!("{H264} -g 120");
    counter(12, ",select='not(mod(n\\,4))'", &codecs, &whole);
    let whole = whole.to_str().unwrap();
    // The sound begins where the picture is cut, or it hides another stretch of its own.
    for (picture, sound, name) in [
        ("1.5", "1.5", "a.mp4"),
        ("3.9", "3.9", "b.mov"),
        ("6.2", "6.2", "c.mp4"),
        ("7.9", "4.3", "d.mov"),
        ("0.4", "7.7", "e.mp4"),
    ] {
        let (one, two) = (path(&format!("p-{name}")), path(&format!("s-{name}")));
        for (cut, to) in [(picture, &one), (sound, &two)] {
            ffmpeg_with(&["-ss", cut, "-i", whole, "-c", "copy", "-t", "3.6"], to);
        }
        let file = path(name);
        if picture == sound {
            std::fs::copy(&one, &file).unwrap();
        } else {
            // Both lists of what to leave out have to survive, so it is cut in one go.
            let mut arguments = vec!["-ss", picture, "-i", whole, "-ss", sound, "-i", whole];
            arguments.extend(["-map", "0:v", "-map", "1:a", "-c", "copy", "-t", "3.6"]);
            ffmpeg_with(&arguments, &file);
        }
        let (_place, film) = Film::new();
        let item = film.import(&file).await.unwrap();
        assert!(item.has_audio, "{name}: {item:?}");
        let shown = numbers(&film.cached(".mp4"));
        assert_eq!(shown.len(), item.length.unwrap() as usize, "{name}");
        // The first second of the picture that begins after the cut.
        let start: f64 = picture.parse().unwrap();
        let place = shown
            .iter()
            .position(|number| number.is_multiple_of(COUNTS));
        let late = place.unwrap() as f64 / 30.0 - (start.ceil() - start);
        assert!(late.abs() <= 1.0 / 30.0 + 0.001, "{name}: {late}");
        let start: f64 = sound.parse().unwrap();
        let clicks = clicks(&self::sound(&film, &item, 100).await);
        let late = clicks[0] - (start.ceil() - start);
        assert!(late.abs() < 0.012, "{name}: {clicks:?}");
    }
}

/// Says in the file that its sound was made in a way that nobody knows.
fn with_strange_sound(file: &Path) {
    let mut content = std::fs::read(file).unwrap();
    for (name, other) in [(b"mp4a", b"zzzz"), (b"esds", b"free")] {
        let places: Vec<_> = (0..content.len() - 4)
            .filter(|place| content[*place..].starts_with(name))
            .collect();
        assert!(!places.is_empty());
        for place in places {
            content[place..place + 4].copy_from_slice(other);
        }
    }
    std::fs::write(file, content).unwrap();
}

#[tokio::test]
async fn a_sound_is_never_left_out_without_a_word() {
    let folder = tempfile::tempdir().unwrap();
    let path = |name: &str| folder.path().join(name);
    let whole = path("whole.mp4");
    let whole_name = whole.to_str().unwrap();
    counter(3, ",select='not(mod(n\\,4))'", H264, &whole);

    // A sound track with nothing in it, as some screen recorders write it.
    let empty = path("empty.mov");
    let mut arguments = vec!["-f", "lavfi", "-i", "testsrc2=s=64x36:r=30:d=6"];
    arguments.extend(["-f", "lavfi", "-i", "sine=d=2.5", "-g", "90", "-c:a", "aac"]);
    let short = path("short.mov");
    ffmpeg_with(&arguments, &short);
    // Its sound ends before the cut.
    let short = short.to_str().unwrap();
    ffmpeg_with(&["-ss", "2.8", "-i", short, "-c", "copy"], &empty);
    // This would fail if there were no track.
    let track = ["-i", empty.to_str().unwrap(), "-map", "0:a", "-c", "copy"];
    ffmpeg_with(&track, &path("track.mov"));
    let (_place, film) = Film::new();
    let item = film.import(&empty).await.unwrap();
    assert!(!item.has_audio);

    let strange = path("strange.mp4");
    std::fs::copy(&whole, &strange).unwrap();
    with_strange_sound(&strange);
    let refused = film.import(&strange).await.unwrap_err().to_string();
    assert_eq!(
        refused,
        "MotionWright cannot use the sound of this video, and does not want to leave it out \
         without a word. Save the video again as an MP4 with another program, and import that."
    );

    // Another track that can be used is enough, such as beside the one for spatial sound.
    let two = path("two.mp4");
    let mut arguments = vec!["-i", strange.to_str().unwrap(), "-i", whole_name];
    arguments.extend(["-map", "0:v", "-map", "1:a", "-map", "1:a", "-c", "copy"]);
    ffmpeg_with(&arguments, &two);
    let content = std::fs::read(&two).unwrap();
    let place = content.windows(4).position(|name| name == b"mp4a").unwrap();
    let mut content = content;
    content[place..place + 4].copy_from_slice(b"zzzz");
    std::fs::write(&two, content).unwrap();
    let item = film.import(&two).await.unwrap();
    assert!(item.has_audio);
    assert_eq!(clicks(&sound(&film, &item, 100).await).len(), 3);
}

/// As a broadcast is recorded. Its clock begins anywhere, and MP2 has no run-up as AAC has.
const TS: &str = "-fps_mode vfr -c:v libx264 -preset ultrafast -crf 16 -g 15 -pix_fmt yuv420p \
                  -c:a mp2 -b:a 256k";

#[tokio::test]
async fn an_mpeg_ts_keeps_what_lies_between_its_picture_and_its_sound() {
    let folder = tempfile::tempdir().unwrap();
    let flat = folder.path().join("flat.ts");
    counter(3, ",select='not(mod(n\\,4))'", TS, &flat);
    // The file's clock begins with whichever comes first.
    for (picture, sound) in [("0.52", "0"), ("0", "0.52"), ("7.52", "7")] {
        let file = folder.path().join(format!("{picture} {sound}.ts"));
        joined((&flat, picture), (&flat, sound), &file);
        let (_place, film) = Film::new();
        let item = film.import(&file).await.unwrap();
        let shown = numbers(&film.cached(".mp4"));
        assert_eq!(shown.len(), item.length.unwrap() as usize);
        let (picture, sound): (f64, f64) = (picture.parse().unwrap(), sound.parse().unwrap());
        let start = picture.min(sound);
        // The picture of the first second comes this many frames after the file's start.
        let second = shown.iter().position(|number| *number == COUNTS).unwrap();
        let wanted = (picture - start + 1.0) * 30.0;
        assert!(
            (second as f64 - wanted).abs() <= 1.0,
            "{picture} {sound}: {second}"
        );
        // No picture stands still at the end.
        let still = shown
            .iter()
            .rev()
            .take_while(|number| **number == shown[shown.len() - 1]);
        assert!(still.count() <= 2, "{picture} {sound}: {shown:?}");
        let clicks = clicks(&self::sound(&film, &item, 100).await);
        let wanted = sound - start + 1.0;
        // MP2 is heard 481 samples late.
        let near = clicks
            .iter()
            .any(|click| (click - wanted - 0.010).abs() < 0.012);
        assert!(near, "{picture} {sound}: {clicks:?}");
    }
}

/// Two recordings of 3 seconds in one file, whose clocks begin at these times.
fn two_recordings(folder: &Path, first: &str, second: &str) -> std::path::PathBuf {
    let keep = ",select='not(mod(n\\,4))'";
    let (one, two) = (folder.join("one.ts"), folder.join("two.ts"));
    for (start, to) in [(first, &one), (second, &two)] {
        counter(3, keep, &format!("{TS} -output_ts_offset {start}"), to);
    }
    let both = [std::fs::read(one).unwrap(), std::fs::read(two).unwrap()].concat();
    let file = folder.join(format!("{first} {second}.ts"));
    std::fs::write(&file, both).unwrap();
    file
}

#[tokio::test]
async fn a_clock_that_jumps_ahead_is_closed_up_for_picture_and_sound_alike() {
    let folder = tempfile::tempdir().unwrap();
    let file = two_recordings(folder.path(), "0", "63");
    let (_place, film) = Film::new();
    let item = film.import(&file).await.unwrap();
    assert!(matches!(item.length, Some(179..=182)), "{item:?}");
    let shown = numbers(&film.cached(".mp4"));
    let seconds = (0..shown.len()).filter(|frame| {
        // Each second's first picture, in both recordings.
        shown[*frame].is_multiple_of(COUNTS) && (*frame == 0 || shown[*frame] != shown[frame - 1])
    });
    let seconds: Vec<_> = seconds.map(|frame| frame as f64 / 30.0).collect();
    let clicks = clicks(&sound(&film, &item, 100).await);
    assert_eq!(
        (seconds.len(), clicks.len()),
        (6, 6),
        "{seconds:?} {clicks:?}"
    );
    for (picture, click) in seconds.iter().zip(&clicks) {
        assert!(
            (picture - click).abs() < 1.0 / 30.0 + 0.011,
            "{seconds:?} {clicks:?}"
        );
    }
    assert!((seconds[3] - 3.0).abs() < 0.07, "{seconds:?}");
}

/// The export jumps into the middle of a file, and has to show the same as the preview.
#[tokio::test]
async fn reading_from_the_middle_shows_what_the_copy_shows_there() {
    let folder = tempfile::tempdir().unwrap();
    let starting = |start: &str| {
        let file = folder.path().join(format!("{start}.ts"));
        let codecs = format!("{TS} -output_ts_offset {start}");
        counter(6, ",select='not(mod(n\\,4))'", &codecs, &file);
        file
    };
    let jumps = two_recordings(folder.path(), "1.4", "63");
    // The clock of such files starts again at 0 after 26.5 hours, at 95443.7 seconds. FFmpeg takes
    // one that goes back far for that too.
    let back = two_recordings(folder.path(), "1000", "1.4");
    let again = [starting("95439"), starting("95300"), back];
    let ordinary = [starting("7.5"), jumps.clone()];
    for file in ordinary.iter().chain(&again) {
        let (_place, film) = Film::new();
        film.import(file).await.unwrap();
        let copy = numbers(&film.cached(".mp4"));
        let go = tokio_util::sync::CancellationToken::new();
        let found = mw_media::probe(&tools(), file, &go).await.unwrap();
        let video = found.video.unwrap();
        let start = (found.clock.start * 1_000_000.0).round() as i64;
        assert_eq!(video.file_start, start);
        for second in [2_u32, 4, 5] {
            // It begins to read a second before, as the pictures there may build on others.
            let place = found.clock.seek(f64::from(second) - 1.0);
            if *file == jumps && second > 4 {
                // It does not read all that lies before.
                assert!((62.0..64.0).contains(&place), "{place}");
            }
            let place = place.to_string();
            let filter = format!(
                "{},setpts=PTS-1000,fps=30:round=up:start_time={second},setpts=PTS-STARTPTS",
                found.clock.picture()
            );
            let part = folder.path().join("part.mp4");
            let mut arguments = vec!["-copyts", "-noaccurate_seek", "-ss", &place, "-i"];
            arguments.extend([file.to_str().unwrap(), "-an", "-vf", &filter]);
            arguments.extend(["-frames:v", "20", "-c:v", "libx264", "-crf", "16"]);
            ffmpeg_with(&arguments, &part);
            let at = second as usize * 30;
            assert_eq!(
                numbers(&part),
                copy[at..at + 20],
                "{} {second}",
                file.display()
            );
        }
    }
}

#[tokio::test]
async fn a_clock_that_goes_back_is_refused_with_a_sentence() {
    let folder = tempfile::tempdir().unwrap();
    let file = two_recordings(folder.path(), "0", "0");
    let (_place, film) = Film::new();
    let refused = film.import(&file).await.unwrap_err().to_string();
    assert_eq!(
        refused,
        "This file holds several recordings, one after the other, whose times do not fit \
         together. Import each recording as a file of its own."
    );
    assert_eq!((film.media(), film.cache()), (vec![], vec![]));
}

/// What such a file says of its length can be hours, and would never fit.
#[tokio::test]
async fn joined_recordings_need_room_for_what_they_really_hold() {
    let folder = tempfile::tempdir().unwrap();
    let ahead = two_recordings(folder.path(), "0", "36000");
    let back = two_recordings(folder.path(), "1000", "990");
    let sentence = MediaError::SeveralRecordings.to_string();
    let (_place, film) = Film::new();
    pretend_free_space(film.folder(), Some(150 << 20));
    let item = film.import(&ahead).await.unwrap();
    assert!(matches!(item.length, Some(179..=182)), "{item:?}");
    assert_eq!(film.import(&back).await.unwrap_err().to_string(), sentence);
    pretend_free_space(film.folder(), None);

    let (_place, film) = Film::new();
    pretend_free_space(film.folder(), Some(150 << 20));
    let ends: std::sync::Arc<std::sync::Mutex<Vec<_>>> = Default::default();
    let hearing = ends.clone();
    let hear = move |number, news| {
        if let News::Done(end) = news {
            let end = end.map_err(|error| error.to_string());
            hearing.lock().unwrap().push((number, end));
        }
    };
    in_time(import_all(&film, &tools(), vec![back, ahead.clone()], hear)).await;
    let ends = ends.lock().unwrap().clone();
    assert_eq!(ends.len(), 2, "{ends:?}");
    assert_eq!(ends[0], (0, Err(sentence)));
    assert!(matches!(ends[1], (1, Ok(_))), "{ends:?}");
    // Measured as it is, it can still be too much.
    let (_place, film) = Film::new();
    pretend_free_space(film.folder(), Some(100 << 20));
    let refused = film.import(&ahead).await.unwrap_err();
    let MediaError::NoRoom { needed, .. } = refused else {
        panic!("{refused:?}");
    };
    assert!(needed < 110 << 20, "{needed}");
    pretend_free_space(film.folder(), None);
}

/// As a microphone that loses its connection leaves them.
#[tokio::test]
async fn short_gaps_in_a_sound_stay() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("gaps.mkv");
    let gaps = "aevalsrc='if(lt(mod(t\\,1)\\,0.004)\\,0.8*sin(2*PI*1000*t))':s=48000:d=4:n=480,\
                aselect='not(between(mod(t\\,1)\\,0.5\\,0.5799)*lt(t\\,3))'";
    ffmpeg_with(&["-f", "lavfi", "-i", gaps, "-c:a", "pcm_s16le"], &file);
    let (_place, film) = Film::new();
    let item = film.import(&file).await.unwrap();
    let clicks = clicks(&sound(&film, &item, 100).await);
    assert_eq!(clicks.len(), 4, "{clicks:?}");
    for (second, click) in clicks.iter().enumerate() {
        let samples = (click - second as f64) * 48_000.0;
        assert!((0.0..4.0).contains(&samples), "{clicks:?}");
    }
}

/// Such as a film whose sound was added later in another program.
#[tokio::test]
async fn a_sound_that_starts_later_than_the_picture_stays_in_step() {
    let folder = tempfile::tempdir().unwrap();
    let (flat, file) = (
        folder.path().join("flat.mkv"),
        folder.path().join("late.mkv"),
    );
    counter(
        3,
        ",select='not(mod(n\\,4))'",
        &format!("{H264} {PLAIN_SOUND}"),
        &flat,
    );
    let flat = flat.to_str().unwrap();
    let mut arguments = vec!["-i", flat, "-itsoffset", "0.7", "-i", flat];
    arguments.extend(["-map", "0:v", "-map", "1:a", "-c", "copy"]);
    ffmpeg_with(&arguments, &file);
    let (_place, film) = Film::new();
    let item = film.import(&file).await.unwrap();
    assert_eq!(numbers(&film.cached(".mp4"))[45], 45 * 4);
    let clicks = clicks(&sound(&film, &item, 100).await);
    let near = clicks.iter().zip([0.7, 1.7, 2.7]);
    let near = near.filter(|(click, wanted)| (*click - wanted).abs() < 0.01);
    assert_eq!(near.count(), 3, "{clicks:?}");
}

#[tokio::test]
async fn a_sound_at_another_speed_keeps_every_click_in_its_place() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("song.m4a");
    let click = "aevalsrc='if(lt(mod(t\\,1)\\,0.02)\\,0.8*sin(2*PI*1000*t))':s=48000:d=12";
    ffmpeg_with(&["-f", "lavfi", "-i", click, "-c:a", "aac"], &file);
    let (_place, film) = Film::new();
    let item = film.import(&file).await.unwrap();
    let samples = |wav: &Path| (std::fs::metadata(wav).unwrap().len() - 44) / 4;
    let whole = samples(&sound(&film, &item, 100).await);
    assert!((575_000..580_000).contains(&whole), "{whole}");
    for speed in [25, 50, 90, 150, 200, 400] {
        let wav = sound(&film, &item, speed).await;
        assert_eq!(samples(&wav), whole * 100 / u64::from(speed), "{speed}%");
        // The filter works in pieces, so a click can be heard in two of them. The first counts.
        let mut found = clicks(&wav);
        found.dedup_by(|later, first| *later - *first < 0.1);
        for second in 1..12 {
            let expected = f64::from(second) * 100.0 / f64::from(speed);
            // A frame of the timeline, or one of the source where that is longer.
            let frame = (100.0 / f64::from(speed)).max(1.0) / 30.0;
            let near = |click: &f64| (click - expected).abs() < frame;
            assert!(
                found.iter().any(near),
                "{speed}%, click {second}: {found:?}"
            );
        }
    }
    // The pitch stays: a second of the sound still swings 1000 times.
    let sine = folder.path().join("sine.wav");
    ffmpeg("-f lavfi -i sine=1000:d=4", &sine);
    let item = film.import(&sine).await.unwrap();
    let fast = self::samples(&decoded(&sound(&film, &item, 200).await, "-ac 1 -f s16le"));
    let swings = fast[24_000..72_000]
        .windows(2)
        .filter(|two| two[0] < 0 && two[1] >= 0)
        .count();
    assert!((970..=1030).contains(&swings), "{swings}");
}

/// The middle of the first picture of a video: red, green and blue.
fn middle(video: &Path) -> [i32; 3] {
    let matrix = "scale=in_color_matrix=bt709:in_range=tv:out_range=pc,format=rgb24";
    let filter = format!("-frames:v 1 -vf crop=2:2,{matrix} -f rawvideo");
    let pixels = decoded(video, &filter);
    [0, 1, 2].map(|part| i32::from(pixels[part]))
}

/// The filter that lets a video say what its colours are. FFmpeg 9 heeds no options for that any
/// more, but for the matrix.
fn says(matrix: &str, others: &str) -> String {
    let (primaries, transfer) = others.split_once(' ').unwrap_or((others, others));
    format!("setparams=colorspace={matrix}:color_primaries={primaries}:color_trc={transfer}")
}

/// Imports a plain colour that was coded as `codecs` says, and gives it as the copy shows it.
async fn colour_of(source: &str, codecs: &str) -> [i32; 3] {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("colour.mov");
    let mut arguments = vec!["-f", "lavfi", "-i", source];
    arguments.extend(codecs.split_whitespace());
    ffmpeg_with(&arguments, &file);
    let (_place, film) = Film::new();
    film.import(&file).await.unwrap();
    let copy = film.cached(".mp4");
    let marks = asked(
        &copy,
        "stream=pix_fmt,color_range,color_space,color_transfer,color_primaries",
    );
    for mark in [
        "pix_fmt=yuv420p|",
        "color_range=tv",
        "color_space=bt709",
        "color_transfer=bt709",
        "color_primaries=bt709",
    ] {
        assert!(marks.contains(mark), "no {mark} in {marks}");
    }
    middle(&copy)
}

fn hdr(transfer: &str) -> String {
    format!(
        "-pix_fmt yuv420p10le -c:v libx265 -preset ultrafast -x265-params \
         log-level=none:lossless=1:colorprim=bt2020:transfer={transfer}:colormatrix=bt2020nc \
         -color_range tv -color_primaries bt2020 -color_trc {transfer} -colorspace bt2020nc"
    )
}

#[tokio::test]
async fn hdr_gets_believable_colours() {
    // Grey of 18%, and white as BT.2408 sets it, in HLG and in PQ.
    let source = |light: f64| {
        let light = (64.0 + 876.0 * light).round();
        format!("color=black:s=64x64:r=30:d=0.2,format=yuv420p10le,geq=lum={light}:cb=512:cr=512")
    };
    for (transfer, light, expected) in [
        ("arib-std-b67", 0.38, 95..=125),
        ("arib-std-b67", 0.75, 200..=235),
        ("arib-std-b67", 1.0, 240..=255),
        ("smpte2084", 0.38, 95..=125),
        ("smpte2084", 0.58, 200..=235),
        ("smpte2084", 0.0, 0..=3),
    ] {
        let [red, green, blue] = colour_of(&source(light), &hdr(transfer)).await;
        assert!(expected.contains(&green), "{transfer} {light}: {green}");
        assert!((red - green).abs() <= 3 && (blue - green).abs() <= 3);
    }
    // A strong red of HLG stays a red.
    let red = "color=black:s=64x64:r=30:d=0.2,format=yuv420p10le,geq=lum=350:cb=420:cr=800";
    let [red, green, blue] = colour_of(red, &hdr("arib-std-b67")).await;
    assert!(
        red > 150 && green < red / 2 && blue < red / 2,
        "{red} {green} {blue}"
    );
}

#[tokio::test]
async fn older_colours_become_those_of_the_preview() {
    let is_near = |found: [i32; 3], wanted: [i32; 3]| {
        let near = found.iter().zip(wanted).all(|(a, b)| (a - b).abs() <= 6);
        assert!(near, "{found:?} is not {wanted:?}");
    };
    let source = "color=0xC04020:s=64x64:r=30:d=0.2,format=gbrp";
    let wanted = [0xC0, 0x40, 0x20];
    let old = format!(
        "-vf scale=out_color_matrix=smpte170m:out_range=tv,format=yuv420p,{} -c:v libx264 -qp 1",
        says("smpte170m", "smpte170m")
    );
    is_near(colour_of(source, &old).await, wanted);
    let full = format!(
        "-vf scale=out_color_matrix=bt709:out_range=pc,format=yuv420p,{}:range=pc -c:v libx264 \
         -qp 1",
        says("bt709", "bt709")
    );
    is_near(colour_of(source, &full).await, wanted);
    is_near(colour_of(source, "-c:v png").await, wanted);
}

/// The app's window reads a video that says nothing by the older standard below 720 lines, and by
/// that of HD from there on.
#[tokio::test]
async fn a_video_that_does_not_say_its_colours_gets_those_that_the_window_shows() {
    let wanted = [0xC0, 0x40, 0x20];
    for (size, matrix) in [
        ("640x360", "smpte170m"),
        ("1280x718", "smpte170m"),
        ("1280x720", "bt709"),
        // It goes by the lines of the file, not by the shorter side.
        ("406x720", "bt709"),
        ("720x406", "smpte170m"),
    ] {
        let source = format!("color=0xC04020:s={size}:r=30:d=0.2,format=gbrp");
        let codecs = format!(
            "-vf scale=out_color_matrix={matrix}:out_range=tv,format=yuv420p,{} -c:v mpeg4 -q:v 1",
            says("unknown", "unknown")
        );
        let found = colour_of(&source, &codecs).await;
        let is_near = found.iter().zip(wanted).all(|(a, b)| (a - b).abs() <= 6);
        assert!(is_near, "{size}: {found:?} is not {wanted:?}");
    }
}

/// The window heeds what a video says of its colours only if it says all of it.
#[tokio::test]
async fn a_small_video_that_says_half_of_its_colours_is_not_played_as_it_is() {
    let folder = tempfile::tempdir().unwrap();
    for (size, matrix, others, copies) in [
        ("320x180", "unknown", "unknown", 0),
        ("320x180", "bt709", "bt709", 0),
        ("320x180", "bt709", "unknown", 1),
        ("1280x720", "bt709", "unknown", 0),
    ] {
        let file = folder.path().join("clip.mp4");
        let source = format!("-f lavfi -i testsrc2=s={size}:r=30:d=1");
        ffmpeg(
            &format!(
                "{source} -vf format=yuv420p,{} -c:v libx264 -g 30",
                says(matrix, others)
            ),
            &file,
        );
        let (_place, film) = Film::new();
        film.import(&file).await.unwrap();
        let made = film
            .cache()
            .into_iter()
            .filter(|name| name.ends_with(".mp4"));
        assert_eq!(made.count(), copies, "{size} {matrix} {others}");
    }
}

#[tokio::test]
async fn a_strip_has_the_colours_of_its_video() {
    let folder = tempfile::tempdir().unwrap();
    for (size, matrix) in [("320x180", "smpte170m"), ("1280x720", "bt709")] {
        let file = folder.path().join(format!("{size}.mp4"));
        let source = format!("color=0xC04020:s={size}:r=30:d=1,format=gbrp");
        let filter = format!(
            "scale=out_color_matrix={matrix}:out_range=tv,format=yuv420p,{}",
            says("unknown", "unknown")
        );
        let mut arguments = vec!["-f", "lavfi", "-i", &source, "-vf", &filter];
        arguments.extend(["-c:v", "libx264", "-qp", "1", "-g", "30"]);
        ffmpeg_with(&arguments, &file);
        let (_place, film) = Film::new();
        film.import(&file).await.unwrap();
        assert!(film.cache().iter().all(|name| !name.ends_with(".mp4")));
        let pixels = decoded(
            &film.cached(".jpg"),
            "-vf crop=2:2,format=rgb24 -f rawvideo",
        );
        let near = pixels.iter().zip([0xC0_u8, 0x40, 0x20]);
        let near = near.filter(|(a, b)| a.abs_diff(*b) <= 8);
        assert_eq!(near.count(), 3, "{size}: {:?}", &pixels[..3]);
    }
}

/// iPhones film in the wider colours of P3 also without HDR.
#[tokio::test]
async fn the_wide_red_of_p3_is_brought_to_the_preview() {
    let video = &format!(
        "-vf scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,{} -c:v libx264 -qp 1",
        says("bt709", "smpte432 bt709")
    );
    let source = |colour: &str| format!("color={colour}:s=64x64:r=30:d=0.2,format=gbrp");
    // A muted red of P3 is a stronger red of BT.709.
    let [red, green, blue] = colour_of(&source("0xA05040"), video).await;
    assert!(red >= 0xA0 + 5 && green <= 0x50 - 4, "{red} {green} {blue}");
    let grey = colour_of(&source("0x808080"), video).await;
    assert!(grey.iter().all(|part| (part - 0x80).abs() <= 3), "{grey:?}");
}

/// Titles, places and the like stay in the user's own file.
#[tokio::test]
async fn what_a_file_says_of_itself_does_not_get_into_what_is_made_of_it() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("clip.mkv");
    let secret = "Secret garden";
    counter(
        1,
        ",select='not(mod(n\\,4))'",
        &format!("{H264} -metadata title=T"),
        &file,
    );
    let titled = folder.path().join("titled.mkv");
    let title = format!("title={secret}");
    let mut arguments = vec![
        "-i",
        file.to_str().unwrap(),
        "-c",
        "copy",
        "-metadata",
        &title,
    ];
    arguments.extend(["-metadata:s:v", &title, "-metadata:s:a", &title]);
    ffmpeg_with(&arguments, &titled);
    let holds_it = |file: &Path| {
        let content = std::fs::read(file).unwrap();
        content
            .windows(secret.len())
            .any(|part| part == secret.as_bytes())
    };
    assert!(holds_it(&titled));
    let (_place, film) = Film::new();
    let item = film.import(&titled).await.unwrap();
    sound(&film, &item, 150).await;
    for name in film.cache() {
        assert!(!holds_it(&film.cached(&name)), "{name}");
    }
}

#[tokio::test]
async fn a_turned_video_gets_an_upright_copy_with_a_key_every_15_frames() {
    let folder = tempfile::tempdir().unwrap();
    let (flat, file) = (
        folder.path().join("flat.mp4"),
        folder.path().join("phone.mp4"),
    );
    // The left half is white.
    let source = "color=black:s=2560x1440:r=30:d=2,drawbox=w=1280:h=1440:c=white:t=fill";
    ffmpeg_with(
        &[
            "-f",
            "lavfi",
            "-i",
            source,
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
        ],
        &flat,
    );
    let input = flat.to_str().unwrap();
    ffmpeg_with(
        &["-display_rotation:v:0", "90", "-i", input, "-c", "copy"],
        &file,
    );

    let (_place, film) = Film::new();
    let item = film.import(&file).await.unwrap();
    assert_eq!((item.width, item.height), (Some(1440), Some(2560)));
    let copy = film.cached(".mp4");
    let about = asked(
        &copy,
        "stream=codec_name,width,height,avg_frame_rate,nb_frames",
    );
    assert!(
        about
            .starts_with("codec_name=h264|width=1080|height=1920|avg_frame_rate=30/1|nb_frames=60"),
        "{about}"
    );
    // A quarter turn against the clock brings the left side to the bottom.
    let halves = decoded(
        &copy,
        "-frames:v 1 -vf scale=1:2:flags=area -pix_fmt gray -f rawvideo",
    );
    assert!(halves[0] < 30 && halves[1] > 225, "{halves:?}");
    let flags = asked(&copy, "packet=flags");
    let keys = flags
        .lines()
        .enumerate()
        .filter(|(_, line)| line.contains('K'));
    let keys: Vec<_> = keys.map(|(frame, _)| frame).collect();
    assert_eq!(keys, [0, 15, 30, 45]);
}

#[tokio::test]
async fn a_strip_shows_a_picture_of_each_second() {
    let folder = tempfile::tempdir().unwrap();
    // The first needs a copy, and the second is played as it is.
    let uneven = ",select='not(mod(n\\,3))'";
    let even = ",select='not(mod(n\\,4))'";
    let even_codecs = format!("{H264} -g 30");
    for (filter, codecs, copies) in [(uneven, H264, 1), (even, &*even_codecs, 0)] {
        let file = folder.path().join(format!("clip {copies}.mp4"));
        counter(5, filter, codecs, &file);
        let (_place, film) = Film::new();
        let item = film.import(&file).await.unwrap();
        let made = film
            .cache()
            .into_iter()
            .filter(|name| name.ends_with(".mp4"));
        assert_eq!(made.count(), copies);
        let strip = film.view(item.id).await.strip.unwrap();
        assert_eq!(
            (strip.every_frames, strip.width, strip.height),
            (30, 390, 120)
        );
        let image = film.cached(".jpg");
        let size = asked(&image, "stream=width,height");
        assert!(size.starts_with("width=1950|height=120"), "{size}");
        for second in 0..5 {
            let cut = format!(
                "-vf crop=390:120:{}:0,scale={BITS}:1:flags=area -pix_fmt gray -f rawvideo",
                390 * second
            );
            let bits = decoded(&image, &cut);
            let number: u32 = (0..BITS)
                .map(|bit| u32::from(bits[bit as usize] > 127) << bit)
                .sum();
            assert_eq!(number, second * COUNTS, "second {second}");
        }
    }
}

#[tokio::test]
async fn waves_tell_how_loud_each_hundredth_of_a_second_is() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("beep.wav");
    // Silence, then half as loud as can be from second 1 to 2.
    let beep = "aevalsrc='if(between(t\\,1\\,2)\\,0.5*sin(2*PI*440*t))':s=48000:d=3.005";
    ffmpeg_with(&["-f", "lavfi", "-i", beep], &file);
    let (_place, film) = Film::new();
    let item = film.import(&file).await.unwrap();
    assert_eq!(item.length, Some(90));
    let peaks = std::fs::read(film.cached("peaks2.bin")).unwrap();
    assert_eq!(peaks.len(), 301);
    assert!(
        peaks[..99]
            .iter()
            .chain(&peaks[201..])
            .all(|peak| *peak == 0)
    );
    assert!(
        peaks[101..199]
            .iter()
            .all(|peak| (125..=129).contains(peak))
    );
}
