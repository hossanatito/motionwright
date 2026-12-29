//! That everything made of a file shows and sounds at the right moment, in believable colours.

mod common;

use std::path::Path;

use common::{Film, asked, decoded, ffmpeg, ffmpeg_with, in_time, tools};
use mw_media::sound_at_speed;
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
    use mw_media::Library;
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
    let old = "-vf scale=out_color_matrix=smpte170m:out_range=tv,format=yuv420p -c:v libx264 \
               -qp 1 -colorspace smpte170m -color_primaries smpte170m -color_trc smpte170m";
    is_near(colour_of(source, old).await, wanted);
    let full = "-vf scale=out_color_matrix=bt709:out_range=pc,format=yuv420p -c:v libx264 -qp 1 \
                -colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range pc";
    is_near(colour_of(source, full).await, wanted);
    is_near(colour_of(source, "-c:v png").await, wanted);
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
    let peaks = std::fs::read(film.cached("peaks1.bin")).unwrap();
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
