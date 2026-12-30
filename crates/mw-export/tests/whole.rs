//! Whole exports, whose MP4 is held against the plan frame by frame.

mod common;

use common::*;
use mw_export::{ExportPlan, Shown, Source, plan};
use mw_project::*;
use serde_json::json;
use tokio_util::sync::CancellationToken;

const RATE: FrameRate = FrameRate { num: 30, den: 1 };
const NTSC: FrameRate = FrameRate {
    num: 30_000,
    den: 1001,
};
const X264: &str = "-c:v libx264 -preset ultrafast -crf 10 -g 40";

fn number(band: usize) -> serde_json::Value {
    json!({ "kind": "number", "band": band })
}

fn of(source: ClipSource) -> Source {
    match source {
        ClipSource::Media { media_id } => Source::Media(media_id),
        ClipSource::Graphic { graphic_id } => Source::Graphic(graphic_id),
    }
}

/// The front layer that shows one of these.
fn front(plan: &ExportPlan, frame: usize, sources: &[ClipSource]) -> Option<Shown> {
    let mut shown = plan.shown(frame as Frames).into_iter();
    shown.rfind(|shown| sources.iter().any(|source| of(*source) == shown.source))
}

#[tokio::test]
async fn every_frame_shows_what_the_plan_says() {
    let mut film = Film::new();
    // The keys of the first are far apart, so clips begin in the middle of what depends on them.
    let plain = film.numbered("plain.mp4", 200, RATE, &format!("{X264} -bf 3"));
    let slow_file = FrameRate { num: 24, den: 1 };
    let other_rate = film.numbered("24 a second.mkv", 60, slow_file, X264);
    let stream = film.numbered("camera.ts", 90, RATE, X264);
    let title = film.drawn(number(2), 40);
    let matte = film.drawn(json!({ "kind": "wipe", "length": 10 }), 10);

    let trimmed = Clip {
        trim_start: 95,
        ..clip(plain, 0, 40)
    };
    let fast = Clip {
        trim_start: 7,
        speed_percent: 230,
        ..clip(plain, 40, 60)
    };
    let slow = Clip {
        trim_start: 33,
        speed_percent: 40,
        ..clip(plain, 100, 50)
    };
    let converted = Clip {
        trim_start: 5,
        ..clip(other_rate, 160, 60)
    };
    let late = Clip {
        trim_start: 50,
        ..clip(stream, 220, 30)
    };
    let short_title = Clip {
        trim_start: 10,
        ..clip(title, 20, 70)
    };
    let fast_title = Clip {
        speed_percent: 150,
        ..clip(title, 90, 60)
    };
    let film_length = 250;
    // Two that overlap, and one that only touches the last.
    let over = clip(plain, 0, 60).revealed_by(matte, 10);
    film.track(
        TrackKind::Footage,
        vec![trimmed, fast, slow, converted, late],
    );
    film.track(TrackKind::Graphics, vec![short_title, fast_title]);
    film.track(TrackKind::Footage, vec![over]);
    film.document.project.tracks[2].hidden = true;

    let plan = plan(&film.document, 1);
    assert_eq!(plan.length, film_length);
    let mut told = Vec::new();
    let helper = helper(&[]).await;
    let made = film
        .export_as(1, &helper, CancellationToken::new(), |now| told.push(now))
        .await
        .unwrap();
    assert_eq!(made, film.target());

    let pictures = Pictures::of(&made);
    assert_eq!(pictures.count(), film_length as usize);
    let videos = [plain, other_rate, stream];
    for frame in 0..pictures.count() {
        let Some(shown) = front(&plan, frame, &videos) else {
            assert!((150..160).contains(&frame));
            assert_colour(pictures.at(frame, 0.5, 0.1), [16, 128, 128], 1, "a gap");
            continue;
        };
        let mut expected = shown.source_frame as usize;
        if shown.source == of(other_rate) {
            // The last picture at or before that moment.
            expected = expected * 24 / 30;
        }
        assert_eq!(
            pictures.number(frame, VIDEO_BAND),
            expected,
            "frame {frame}"
        );
        let below = pictures.at(frame, 0.5, 0.5);
        match front(&plan, frame, &[title]) {
            Some(title) => {
                let found = pictures.number(frame, 2);
                assert_eq!(found, title.source_frame as usize, "title at {frame}");
            }
            None => assert_colour(below, [100, 128, 128], 3, "no title"),
        }
    }

    // How the file is made.
    let video = asked(
        &made,
        "v:0",
        "stream=codec_name,profile,pix_fmt,color_range,color_space,color_transfer,\
         color_primaries,nb_frames,r_frame_rate,start_time,time_base:format=duration",
    );
    for (name, expected) in [
        ("codec_name", "h264"),
        ("profile", "High"),
        ("pix_fmt", "yuv420p"),
        ("color_range", "tv"),
        ("color_space", "bt709"),
        ("color_transfer", "bt709"),
        ("color_primaries", "bt709"),
        ("nb_frames", "250"),
        ("r_frame_rate", "30/1"),
        ("start_time", "0.000000"),
        // As fine as FFmpeg's own choice, which every player knows.
        ("time_base", "1/30000"),
        ("duration", "8.333333"),
    ] {
        assert_eq!(video[name], expected, "{name}");
    }
    let sound = asked(
        &made,
        "a:0",
        "stream=codec_name,profile,sample_rate,channels,start_time,duration",
    );
    for (name, expected) in [
        ("codec_name", "aac"),
        ("profile", "LC"),
        ("sample_rate", "48000"),
        ("channels", "2"),
        ("start_time", "0.000000"),
        ("duration", "8.333333"),
    ] {
        assert_eq!(sound[name], expected, "{name}");
    }
    // It can play before all of it has arrived.
    let bytes = std::fs::read(&made).unwrap();
    let find = |name: &[u8]| bytes.windows(4).position(|four| four == name).unwrap();
    assert!(find(b"moov") < find(b"mdat"));

    // It told how far it was, and never went back.
    let share = |now: &mw_export::Progress| match now {
        mw_export::Progress::Rendering(share) => *share,
        mw_export::Progress::Combining(share) => 1.0 + share,
    };
    let shares = Vec::from_iter(told.iter().map(share));
    assert!(shares.is_sorted(), "{told:?}");
    assert_eq!(shares.first(), Some(&0.0));
    assert_eq!(shares.last(), Some(&2.0));
}

#[tokio::test]
async fn a_transition_reveals_the_new_clip_over_the_old_one() {
    let mut film = Film::new();
    let source = film.numbered("a.mp4", 120, RATE, X264);
    let white = film.file("white.mp4", MediaKind::Video, |to| {
        let look = "-f lavfi -i color=white:s=320x180:r=30:d=2 -pix_fmt yuv420p";
        ffmpeg(&[], &format!("{look} {X264}"), to);
    });
    let matte = film.drawn(json!({ "kind": "wipe", "length": 8 }), 8);
    // The first new clip overlaps the old one. The second only touches it, and is held.
    film.track(
        TrackKind::Footage,
        vec![
            clip(source, 0, 40),
            clip(white, 24, 26).revealed_by(matte, 16),
            Clip {
                trim_start: 60,
                ..clip(source, 50, 20)
            },
            clip(white, 70, 30).revealed_by(matte, 8),
        ],
    );
    let helper = helper(&[]).await;
    let made = film.export_with(&helper).await.unwrap();
    let pictures = Pictures::of(&made);
    let (new, old) = ([235, 128, 128], [100, 128, 128]);
    // White goes to the right by an eighth of the picture each frame of the matte. Two frames of
    // the first transition share one of them.
    for (start, each) in [(24, 2), (70, 1)] {
        for i in 0..8 * each {
            let edge = (i / each + 1) as f64 / 8.0;
            let frame = start + i;
            let about = format!("frame {frame}");
            assert_colour(pictures.at(frame, edge - 0.04, 0.6), new, 4, &about);
            if edge < 1.0 {
                assert_colour(pictures.at(frame, edge + 0.04, 0.6), old, 4, &about);
            }
        }
    }
    // The lowest bit is on the right, where the old clip is seen the longest.
    let last_bits = |frame: usize| pictures.number(frame, VIDEO_BAND) % 4;
    for frame in [70, 73, 75] {
        assert_eq!(last_bits(frame), 79 % 4, "held at {frame}");
    }
    assert_eq!(last_bits(28), 0);
    assert_eq!(last_bits(29), 1);
    assert_colour(pictures.at(40, 0.5, 0.1), new, 2, "after the transition");
}

#[tokio::test]
async fn fades_and_see_through_graphics_have_the_right_colours() {
    let mut film = Film::new();
    // Orange, as old cameras store it and as new ones do. In BT.709 both are the same.
    let mut orange = |name: &str, matrix: &str| {
        film.file(name, MediaKind::Video, |to| {
            let look = format!(
                "-f lavfi -i color=0xE08030:s=320x180:r=30:d=2,format=gbrp,\
                 scale=out_color_matrix={matrix}:out_range=tv,format=yuv420p {X264} \
                 -colorspace {matrix} -color_range tv"
            );
            ffmpeg(&[], &look, to);
        })
    };
    let (old, new) = (orange("old.mp4", "smpte170m"), orange("new.mp4", "bt709"));
    let photo = film.file("photo.jpg", MediaKind::Image, |to| {
        let look = "-f lavfi -i color=0xE08030:s=320x180,format=yuvj444p -frames:v 1 -q:v 1";
        ffmpeg(&[], look, to);
    });
    // White, half of which can be seen through. Where nothing is seen, its colour is black.
    let cut_out = film.file("logo.png", MediaKind::Image, |to| {
        let look = "-f lavfi -i nullsrc=s=16x9,format=rgba,\
                    geq=r=255*gte(X\\,8):g=255*gte(X\\,8):b=255*gte(X\\,8):a=128*gte(X\\,8)";
        ffmpeg(&[], &format!("{look} -frames:v 1"), to);
    });
    // White again, from not at all on the left to fully on the right.
    let glow = json!({ "kind": "see-through", "colour": [235, 128, 128] });
    let glow = film.drawn(glow, 10);
    let faded = Clip {
        fade_in: 10,
        fade_out: 5,
        ..clip(new, 30, 20)
    };
    film.track(
        TrackKind::Footage,
        vec![
            clip(old, 0, 10),
            clip(new, 10, 10),
            clip(photo, 20, 10),
            faded,
            clip(new, 50, 20),
        ],
    );
    film.track(
        TrackKind::Graphics,
        vec![clip(glow, 50, 10), clip(cut_out, 60, 10)],
    );
    let helper = helper(&[]).await;
    let made = film.export_with(&helper).await.unwrap();
    let pictures = Pictures::of(&made);

    let orange = [138, 83, 173];
    for frame in [5, 15, 25] {
        assert_colour(pictures.at(frame, 0.5, 0.5), orange, 2, &format!("{frame}"));
    }
    let mix = |share: f64, over: [u8; 3], under: [u8; 3]| -> [u8; 3] {
        std::array::from_fn(|part| {
            (f64::from(over[part]) * share + f64::from(under[part]) * (1.0 - share)).round() as u8
        })
    };
    let black = [16, 128, 128];
    for (frame, share) in [
        (30, 0.0),
        (33, 0.3),
        (39, 0.9),
        (42, 1.0),
        (47, 0.6),
        (49, 0.2),
    ] {
        let expected = mix(share, orange, black);
        assert_colour(
            pictures.at(frame, 0.5, 0.5),
            expected,
            3,
            &format!("{frame}"),
        );
    }
    // An edge has no fringe if each place is the mixture that its alpha says.
    let white = [235, 128, 128];
    for tenth in 0..=10 {
        let x = f64::from(tenth) / 10.0;
        let found = pictures.at(55, x, 0.5);
        assert_colour(found, mix(x, white, orange), 4, &format!("alpha {x}"));
    }
    // Making the picture larger mixes places that can be seen with some that cannot.
    for place in 0..=20 {
        let x = 0.4 + f64::from(place) / 100.0;
        let [y, u, _] = pictures.at(65, x, 0.5);
        let share = (f64::from(u) - 83.0) / 45.0;
        assert!((-0.06..0.56).contains(&share), "{share} at {x}");
        let expected = mix(share.clamp(0.0, 1.0), white, orange)[0];
        assert!(y.abs_diff(expected) <= 6, "{y}, not {expected} at {x}");
    }
}

/// Cameras film brighter and more colourful than the usual range has room for. Whatever happens to
/// a clip in one stretch, the next one goes on with the same colours.
#[tokio::test]
async fn colours_beyond_the_usual_range_are_the_same_on_both_sides_of_a_joint() {
    let mut film = Film::new();
    let colours = [
        [250, 90, 170],
        [252, 170, 100],
        [150, 246, 128],
        [6, 128, 248],
    ];
    let bright = film.file("bright.mp4", MediaKind::Video, |to| {
        let part = |i: usize| {
            let [a, b, c, d] = colours.map(|colour| colour[i]);
            format!("if(lt(X\\,W/4)\\,{a}\\,if(lt(X\\,W/2)\\,{b}\\,if(lt(X\\,W*3/4)\\,{c}\\,{d})))")
        };
        let look = format!(
            "-f lavfi -i nullsrc=s=320x180:r=30:d=3,format=yuv420p,geq=lum={}:cb={}:cr={},\
             setparams=range=tv:colorspace=bt709:color_trc=bt709:color_primaries=bt709 {X264}",
            part(0),
            part(1),
            part(2)
        );
        ffmpeg(&[], &look, to);
    });
    let behind = film.numbered("behind.mp4", 180, RATE, X264);
    // Its left half cannot be seen.
    let logo = film.file("logo.png", MediaKind::Image, |to| {
        let look = "-f lavfi -i nullsrc=s=320x180,format=rgba,\
                    geq=r=255:g=255:b=255:a=255*gte(X\\,160) -frames:v 1";
        ffmpeg(&[], look, to);
    });
    let matte = film.drawn(json!({ "kind": "wipe", "length": 8 }), 8);
    // So many quick cuts, which nobody sees, that there is a joint every second or so.
    let cuts = (0..45).map(|n| Clip {
        trim_start: n * 4,
        ..clip(behind, n * 4, 4)
    });
    film.track(TrackKind::Footage, cuts.collect());
    let faded = Clip {
        fade_in: 6,
        fade_out: 6,
        ..clip(bright, 0, 60)
    };
    let revealed = clip(bright, 60, 60).revealed_by(matte, 8);
    film.track(
        TrackKind::Footage,
        vec![faded, revealed, clip(bright, 120, 60)],
    );
    film.track(TrackKind::Footage, vec![clip(logo, 130, 25)]);
    let helper = helper(&[]).await;
    let made = film.export_with(&helper).await.unwrap();

    let flags = lines_of(&made, "v:0", "packet=flags");
    let begins = flags.iter().filter(|line| line.contains('K')).count();
    assert!(begins > 5, "{begins} stretches");
    let pictures = Pictures::of(&made);
    for frame in 0..180 {
        let changes = [0..6, 54..68].iter().any(|range| range.contains(&frame));
        let covered = (130..155).contains(&frame);
        for (n, colour) in colours.into_iter().enumerate() {
            if changes || covered && n >= 2 {
                continue;
            }
            let found = pictures.at(frame, (n as f64 + 0.5) / 4.0, 0.5);
            assert_colour(found, colour, 2, &format!("{n} at {frame}"));
        }
    }
}

/// Clicks at each of these samples. They last 50 milliseconds, because a change of speed that keeps
/// the pitch can leave out shorter ones.
fn clicks(at: &[usize], samples: usize) -> Vec<i16> {
    let mut sound = vec![0; samples];
    for start in at {
        for (index, sample) in sound[*start..*start + 2400].iter_mut().enumerate() {
            *sample = if index / 12 % 2 == 0 { 24_000 } else { -24_000 };
        }
    }
    sound
}

/// Where clicks begin. Coding a sound puts a faint trace of a click before it, which does not count.
fn found(sound: &[i16]) -> Vec<usize> {
    let mut found: Vec<usize> = Vec::new();
    for (at, sample) in sound.iter().enumerate() {
        if sample.unsigned_abs() > 16_000 && found.last().is_none_or(|last| at - last > 7000) {
            found.push(at);
        }
    }
    found
}

#[tokio::test]
async fn every_click_is_heard_at_its_time() {
    for rate in [RATE, NTSC] {
        let mut film = Film::new();
        film.document.project.frame_rate = rate;
        let starts = Vec::from_iter((0..10).map(|n| n * 24_000 + 5000));
        let mut sound = |name: &str| {
            let source = film.file(name, MediaKind::Audio, |to| {
                write_wav(to, &clicks(&starts, 240_000));
            });
            film.document.project.media.last_mut().unwrap().has_audio = true;
            source
        };
        let (source, other) = (sound("clicks.wav"), sound("more clicks.wav"));
        // They start and end at frames that are no multiple of a block of AAC, which has 1024
        // samples.
        let clips = [
            Clip {
                trim_start: 7,
                ..clip(source, 3, 50)
            },
            Clip {
                trim_start: 20,
                speed_percent: 200,
                volume_percent: 150,
                ..clip(source, 61, 47)
            },
            Clip {
                trim_start: 11,
                ..clip(other, 109, 28)
            },
        ];
        film.track(TrackKind::Sound, clips.to_vec());
        let helper = helper(&[]).await;
        let made = film.export_with(&helper).await.unwrap();

        let a_frame = 48_000.0 * f64::from(rate.den) / f64::from(rate.num);
        let mut expected = Vec::new();
        for clip in &clips {
            // Where they are at this speed, which moves some of them a bit, but the same way in
            // the preview.
            let mut sound = film.sound_at(clip.source, clip.speed_percent).await;
            for sample in &mut sound {
                *sample = (i32::from(*sample) * clip.volume_percent as i32 / 100) as i16;
            }
            let starts = found(&sound);
            assert_eq!(starts.len(), 10);
            let speed = f64::from(clip.speed_percent) / 100.0;
            let begins = f64::from(clip.trim_start) / speed;
            for start in starts {
                let frame = start as f64 / a_frame - begins;
                if (0.0..f64::from(clip.length)).contains(&frame) {
                    // Coding the sound takes off the sharpest edge, but moves nothing. After a
                    // change of speed the edges are soft, so where they are is not as clear.
                    let most = if clip.speed_percent == 100 {
                        6.0
                    } else {
                        150.0
                    };
                    expected.push(((f64::from(clip.start) + frame) * a_frame, most));
                }
            }
        }
        let heard = heard(&made);
        let found = found(&heard);
        assert_eq!(found.len(), expected.len(), "{found:?}, not {expected:?}");
        for (found, (expected, most)) in found.iter().zip(&expected) {
            let off = (*found as f64 - expected).abs();
            assert!(off <= *most, "{found} is not {expected}");
        }
        // Nothing is heard where nothing is.
        let gap = |from: f64, to: f64| &heard[(from * a_frame) as usize..(to * a_frame) as usize];
        for gap in [gap(0.0, 3.0), gap(53.5, 60.5)] {
            assert!(gap.iter().all(|sample| sample.unsigned_abs() < 200));
        }
        let length = 137.0 * a_frame;
        let duration: f64 = asked(&made, "a:0", "stream=duration")["duration"]
            .parse()
            .unwrap();
        assert!((duration * 48_000.0 - length).abs() < 2.0, "{duration}");
    }
}

/// A tone that goes on over the cuts of its clip is heard as one, and all of it.
#[tokio::test]
async fn a_tone_is_whole_across_cuts() {
    // A wave takes so many samples, so about a millisecond. With 48, the file has the pattern of a
    // recording from a disc, and FFmpeg 9 takes it for one.
    const WAVE: usize = 50;
    let helper = helper(&[]).await;
    for rate in [
        NTSC,
        FrameRate {
            num: 24_000,
            den: 1001,
        },
        FrameRate {
            num: 60_000,
            den: 1001,
        },
        RATE,
    ] {
        let mut film = Film::new();
        film.document.project.frame_rate = rate;
        let tone = film.file("tone.wav", MediaKind::Audio, |to| {
            let wave = |n: usize| (n as f64 / WAVE as f64 * std::f64::consts::TAU).sin();
            let tone = (0..240_000).map(|n| (wave(n) * 12_000.0) as i16);
            write_wav(to, &tone.collect::<Vec<_>>());
        });
        film.document.project.media[0].has_audio = true;
        let mut start = 5;
        let mut clips = Vec::new();
        for length in [20, 7, 1, 13, 22] {
            clips.push(Clip {
                trim_start: start + 3,
                ..clip(tone, start, length)
            });
            start += length;
        }
        // Then a gap, and one more.
        clips.push(clip(tone, start + 5, 9));
        film.track(TrackKind::Sound, clips);
        let made = film.export_with(&helper).await.unwrap();
        let heard = heard(&made);

        let at = |frame: Frames| {
            (f64::from(frame) * 48_000.0 * f64::from(rate.den) / f64::from(rate.num)) as usize
        };
        // How loud each wave is, beside what it is in the file.
        let loudness = |part: &[i16]| {
            let sum: f64 = part.iter().map(|sample| f64::from(*sample).powi(2)).sum();
            (sum / part.len() as f64).sqrt() / (12_000.0 / 2.0_f64.sqrt())
        };
        for (from, to) in [(5, start), (start + 5, start + 14)] {
            let whole = &heard[at(from)..at(to)];
            for (n, part) in whole.as_chunks::<WAVE>().0.iter().enumerate() {
                let found = loudness(part);
                // At its ends the sound begins and stops at once, which coding makes softer.
                let is_end = n < 2 || n + 3 > whole.len() / WAVE;
                let least = if is_end { 0.6 } else { 0.9 };
                assert!((least..1.1).contains(&found), "{found} in {n} at {from}");
            }
        }
        for (from, to) in [(0, 5), (start, start + 5)] {
            let silence = &heard[at(from) + 2 * WAVE..at(to) - 2 * WAVE];
            assert!(loudness(silence) < 0.02, "it should be still from {from}");
        }
    }
}

#[tokio::test]
async fn sounds_are_as_loud_as_the_plan_says() {
    let mut film = Film::new();
    let steady = film.file("steady.wav", MediaKind::Audio, |to| {
        // A tone that is a whole number of samples long, so that its loudness is easy to measure.
        let tone = (0..240_000).map(|n| if n / 40 % 2 == 0 { 12_000 } else { -12_000 });
        write_wav(to, &tone.collect::<Vec<i16>>());
    });
    film.document.project.media[0].has_audio = true;
    let faded = Clip {
        volume_percent: 50,
        fade_in: 30,
        fade_out: 15,
        ..clip(steady, 0, 60)
    };
    film.track(TrackKind::Sound, vec![faded]);
    film.track(
        TrackKind::Sound,
        vec![clip(steady, 70, 30), clip(steady, 90, 30)],
    );
    film.track(
        TrackKind::Sound,
        vec![Clip {
            volume_percent: 200,
            ..clip(steady, 130, 10)
        }],
    );
    let plan = plan(&film.document, 1);
    let helper = helper(&[]).await;
    let made = film.export_with(&helper).await.unwrap();
    let heard = heard(&made);
    let loudness = |frame: f64| {
        let middle = (frame * 1600.0) as usize;
        let part = &heard[middle - 400..middle + 400];
        let sum: f64 = part.iter().map(|sample| f64::from(sample.abs())).sum();
        sum / part.len() as f64 / 12_000.0
    };
    for frame in [2, 15, 29, 40, 50, 58, 65, 75, 92, 100, 105, 115, 125, 135] {
        let time = f64::from(frame) + 0.5;
        let is_on = |piece: &&mw_export::SoundPiece| {
            let clip = &piece.clip;
            (clip.start..clip.start + clip.length).contains(&frame)
        };
        let pieces = plan.sounds.iter().filter(is_on);
        // Two that overlap carry the same tone, but not in step, so they are only told apart
        // from silence.
        let expected: f64 = pieces.clone().map(|piece| piece.gain(time)).sum();
        let found = loudness(time);
        if pieces.count() < 2 {
            assert!(
                (found - expected).abs() < 0.08,
                "{found}, not {expected} at {frame}"
            );
        } else {
            assert!(found > 0.3 && found < 1.1, "{found} at {frame}");
        }
    }
}

#[tokio::test]
async fn tall_square_and_twice_the_size() {
    for (width, height, scale) in [(180, 320, 1), (180, 180, 1), (320, 180, 2)] {
        let mut film = Film::new();
        let size = &mut film.document.project.sizes[0];
        (size.width, size.height) = (width, height);
        // Four times as wide as high: red, green, blue and white.
        let wide = film.file("wide.mp4", MediaKind::Video, |to| {
            let look = "-f lavfi -i color=red:s=320x80:r=30:d=1,\
                        drawbox=x=80:w=80:c=lime:t=fill,drawbox=x=160:w=80:c=blue:t=fill,\
                        drawbox=x=240:w=80:c=white:t=fill,scale=out_color_matrix=bt709 \
                        -pix_fmt yuv420p -colorspace bt709";
            ffmpeg(&[], &format!("{look} {X264}"), to);
        });
        let title = film.drawn(number(4), 10);
        let whole = Clip {
            fit: Fit::Contain,
            ..clip(wide, 10, 10)
        };
        film.track(TrackKind::Footage, vec![clip(wide, 0, 10), whole]);
        film.track(TrackKind::Graphics, vec![clip(title, 0, 20)]);
        let helper = helper(&[]).await;
        let no_cancel = CancellationToken::new();
        let made = film.export_as(scale, &helper, no_cancel, |_| {}).await;
        let pictures = Pictures::of(&made.unwrap());
        assert_eq!(pictures.width, (width * scale) as usize);
        assert_eq!(pictures.height, (height * scale) as usize);
        assert_eq!(pictures.number(7, 4), 7);

        let named = [
            [63, 102, 240],
            [173, 42, 26],
            [32, 240, 118],
            [235, 128, 128],
        ];
        let shape = f64::from(width) / f64::from(height);
        // The part of the file that is seen, and what it shows there.
        let seen = |place: f64| named[((0.5 + (place - 0.5) * shape / 4.0) * 4.0) as usize];
        for place in [0.03, 0.4, 0.6, 0.97] {
            let about = format!("{width}×{height} at {place}");
            assert_colour(pictures.at(5, place, 0.5), seen(place), 4, &about);
            assert_colour(pictures.at(5, place, 0.03), seen(place), 4, &about);
        }
        // The whole file, with nothing above it.
        let bar = shape / 4.0;
        for (index, colour) in named.into_iter().enumerate() {
            let place = (index as f64 + 0.5) / 4.0;
            assert_colour(pictures.at(15, place, 0.5), colour, 4, "all of it");
            let above = 0.5 - bar / 2.0 - 0.02;
            assert_colour(pictures.at(15, place, above), [16, 128, 128], 2, "above");
            let inside = 0.5 - bar / 2.0 + 0.02;
            assert_colour(pictures.at(15, place, inside), colour, 6, "just inside");
        }
    }
}

#[tokio::test]
async fn a_broken_rate_does_not_drift() {
    let mut film = Film::new();
    film.document.project.frame_rate = NTSC;
    let same = film.numbered("same.mov", 100, NTSC, X264);
    let film_rate = FrameRate {
        num: 24_000,
        den: 1001,
    };
    let cinema = film.numbered("cinema.mp4", 80, film_rate, X264);
    let title = film.drawn(number(2), 100);
    let late = Clip {
        trim_start: 33,
        ..clip(same, 0, 66)
    };
    film.track(TrackKind::Footage, vec![late, clip(cinema, 66, 90)]);
    film.track(TrackKind::Graphics, vec![clip(title, 1, 100)]);
    let helper = helper(&[]).await;
    let made = film.export_with(&helper).await.unwrap();
    let pictures = Pictures::of(&made);
    assert_eq!(pictures.count(), 156);
    for frame in 0..156 {
        let expected = if frame < 66 {
            frame + 33
        } else {
            (frame - 66) * 24 / 30
        };
        assert_eq!(pictures.number(frame, VIDEO_BAND), expected, "{frame}");
        if (1..101).contains(&frame) {
            assert_eq!(pictures.number(frame, 2), frame - 1);
        }
    }
    let times = lines_of(&made, "v:0", "stream=time_base:frame=pts");
    assert!(times.contains(&"time_base=1/30000".to_owned()));
    let times = times.iter().filter_map(|line| line.strip_prefix("pts="));
    let expected = (0..156).map(|frame| (frame * 1001).to_string());
    assert!(times.map(str::to_owned).eq(expected));
}

/// Cameras write such files, in which nothing begins at 0 and not everything at once.
#[tokio::test]
async fn a_stream_whose_picture_begins_later_keeps_its_time() {
    let mut film = Film::new();
    film.numbered("picture.mp4", 120, RATE, &format!("{X264} -bf 2"));
    let folder = film.folder().join("media");
    let sound = folder.join("sound.wav");
    write_wav(&sound, &clicks(&[24_000, 96_000], 240_000));
    let file = film.file("late picture.ts", MediaKind::Video, |to| {
        // The picture begins half a second after the sound.
        let inputs = [sound.as_path(), &folder.join("picture.mp4")];
        ffmpeg(
            &inputs,
            "-filter_complex [1:v]setpts=PTS+0.5/TB[v] -map [v] -map 0:a -fps_mode passthrough \
             -c:v libx264 -preset ultrafast -crf 10 -g 40 -bf 2 -c:a mp2 -b:a 320k",
            to,
        );
    });
    film.document.project.media.last_mut().unwrap().has_audio = true;
    film.track(
        TrackKind::Footage,
        vec![
            clip(file, 0, 60),
            Clip {
                trim_start: 90,
                ..clip(file, 60, 30)
            },
        ],
    );
    let helper = helper(&[]).await;
    let made = film.export_with(&helper).await.unwrap();
    let pictures = Pictures::of(&made);
    // When each picture is to be seen, by what the file says, from the beginning of the file.
    let path = folder.join("late picture.ts");
    let numbers = |stream: &str, entries: &str| -> Vec<f64> {
        let lines = lines_of(&path, stream, entries);
        let values = lines.iter().filter_map(|line| line.split_once('='));
        values.map(|(_, value)| value.parse().unwrap()).collect()
    };
    let start = numbers("a", "format=start_time")[0];
    let times = numbers("v:0", "frame=pts_time");
    assert!((0.4..0.6).contains(&(times[0] - start)), "{}", times[0]);
    for frame in 0..90 {
        let source = if frame < 60 { frame } else { frame + 30 };
        let now = f64::from(source) / 30.0 + 0.001;
        // Before the first picture, that one is shown.
        let begun = times.iter().filter(|time| *time - start <= now).count();
        let shown = pictures.number(frame as usize, VIDEO_BAND);
        assert_eq!(shown, begun.saturating_sub(1), "{frame}");
    }
    let found = found(&heard(&made));
    assert_eq!(found.len(), 1, "{found:?}");
    assert!(found[0].abs_diff(24_000) < 1600, "{found:?}");
}

/// Two recordings in one file, as somebody makes who copies them one behind the other. Its clock
/// jumps ahead at the seam, or back, which FFmpeg takes for a clock that has begun again.
#[tokio::test]
async fn joined_recordings_go_on_where_their_clock_jumps() {
    let helper = helper(&[]).await;
    // How many pictures there are, ten a second, and where the second recording begins.
    const ALL: usize = 700;
    const SEAM: usize = 300;
    let slow = FrameRate { num: 10, den: 1 };
    for (first, second) in [("1.4", "95"), ("1000", "1.4")] {
        let mut film = Film::new();
        let folder = film.folder().join("media");
        film.numbered("all.mp4", ALL, slow, X264);
        film.document.project.media.pop();
        // A click with the picture 55, and with 355, 415 and 605.
        let sound = folder.join("sound.wav");
        let seen = [55, 355, 415, 605];
        write_wav(&sound, &clicks(&seen.map(|n| n * 4800), ALL * 4800));
        let joined = film.file("joined.ts", MediaKind::Video, |to| {
            let mut both = Vec::new();
            for (from, until, start) in [(0, SEAM, first), (SEAM, ALL, second)] {
                let part = folder.join("part.ts");
                let (begin, end) = (from as f64 / 10.0, until as f64 / 10.0);
                let look = format!(
                    "-filter_complex [0:v]trim=start_frame={from}:end_frame={until},\
                     setpts=PTS-STARTPTS[v];[1:a]atrim=start={begin}:end={end},\
                     asetpts=PTS-STARTPTS[a] -map [v] -map [a] {X264} -c:a mp2 -b:a 320k \
                     -output_ts_offset {start}"
                );
                ffmpeg(&[&folder.join("all.mp4"), &sound], &look, &part);
                both.extend(std::fs::read(part).unwrap());
            }
            std::fs::write(to, both).unwrap();
        });
        film.document.project.media.last_mut().unwrap().has_audio = true;
        // From the beginning, across the seam, and in the middle of each recording.
        let begins = [150, 880, 1050, 1230, 1800];
        let clips = (0..).zip(begins).map(|(n, trim_start)| Clip {
            trim_start,
            ..clip(joined, n * 60, 60)
        });
        film.track(TrackKind::Footage, clips.collect());
        let made = film.export_with(&helper).await.unwrap();
        let pictures = Pictures::of(&made);
        let heard = found(&heard(&made));
        let mut clicks = Vec::new();
        for (n, begin) in begins.into_iter().enumerate() {
            for i in 0..60 {
                let frame = n * 60 + i;
                // The sound of a recording lasts a bit longer than its picture, and the next one
                // begins after it.
                let source = begin as usize + i;
                let shown = pictures.number(frame, VIDEO_BAND);
                let expected = (source.saturating_sub(2) / 3)..=(source / 3);
                assert!(expected.contains(&shown), "{second}: {shown} at {source}");
                let is_new = i > 0 && shown != pictures.number(frame - 1, VIDEO_BAND);
                if seen.contains(&shown) && is_new {
                    clicks.push(frame * 1600);
                }
            }
        }
        assert_eq!((clicks.len(), heard.len()), (4, 4), "{clicks:?} {heard:?}");
        for (seen, heard) in clicks.iter().zip(&heard) {
            assert!(seen.abs_diff(*heard) < 3200, "{clicks:?} {heard:?}");
        }
    }
}

/// Phones film upright by saying so in the file, and FFmpeg turns the picture.
#[tokio::test]
async fn an_upright_video_stands_upright() {
    let mut film = Film::new();
    let folder = film.folder().join("media");
    let lying = folder.join("lying.mp4");
    // The upper half is white once it is turned.
    let look = "-f lavfi -i color=white:s=320x180:r=30:d=1,drawbox=w=160:t=fill:c=black";
    ffmpeg(&[], &format!("{look} -pix_fmt yuv420p {X264}"), &lying);
    let phone = film.file("phone.mov", MediaKind::Video, |to| {
        let mut turned = std::process::Command::new(tools().ffmpeg);
        turned.args(["-v", "error", "-display_rotation", "90", "-i"]);
        turned.arg(&lying).args(["-c", "copy"]).arg(to);
        assert!(turned.status().unwrap().success());
    });
    let contained = Clip {
        fit: Fit::Contain,
        ..clip(phone, 0, 30)
    };
    film.track(TrackKind::Footage, vec![contained]);
    let helper = helper(&[]).await;
    let made = film.export_with(&helper).await.unwrap();
    let pictures = Pictures::of(&made);
    let (black, white) = ([16, 128, 128], [235, 128, 128]);
    for (x, y, expected) in [
        (0.5, 0.2, white),
        (0.5, 0.8, black),
        // Beside a narrow picture there is nothing.
        (0.2, 0.2, black),
        (0.8, 0.2, black),
        (0.4, 0.2, white),
        (0.6, 0.2, white),
    ] {
        assert_colour(pictures.at(15, x, y), expected, 3, &format!("{x} {y}"));
    }
}

/// What the preview shows is a copy with less in it. Nothing of that may get into the video. The
/// copies can be as large as the originals, so here they get another colour, which tells them apart.
#[tokio::test]
async fn the_originals_are_exported_and_not_the_copies_of_the_preview() {
    let mut film = Film::new();
    // Neither can be shown as it is: the colours of one are too fine, and the other is too large.
    let video = film.file("green.mp4", MediaKind::Video, |to| {
        let look = "-f lavfi -i color=green:s=320x180:r=30:d=1";
        ffmpeg(&[], &format!("{look} -pix_fmt yuv444p {X264}"), to);
    });
    let picture = film.file("blue.png", MediaKind::Image, |to| {
        let look = "-f lavfi -i color=blue:s=4000x2250";
        ffmpeg(&[], &format!("{look} -frames:v 1"), to);
    });
    for (source, name) in [(video, "-copy"), (picture, "-picture")] {
        let cache = film.prepare_preview(source).await;
        let is_copy = |file: &&std::path::PathBuf| file.to_string_lossy().contains(name);
        let copies: Vec<_> = cache.iter().filter(is_copy).collect();
        assert_eq!(copies.len(), 1, "one copy among {cache:?}");
        let output = if source == video {
            "-pix_fmt yuv420p -t 1"
        } else {
            "-frames:v 1"
        };
        let look = "-f lavfi -i color=red:s=320x180:r=30";
        ffmpeg(&[], &format!("{look} {output}"), copies[0]);
    }
    film.track(
        TrackKind::Footage,
        vec![clip(video, 0, 30), clip(picture, 30, 30)],
    );
    let helper = helper(&[]).await;
    let made = film.export_with(&helper).await.unwrap();
    let pictures = Pictures::of(&made);
    assert_colour(pictures.at(15, 0.5, 0.5), [94, 85, 77], 3, "the video");
    assert_colour(pictures.at(45, 0.5, 0.5), [32, 240, 118], 3, "the picture");
}

/// The picture that is held has to be the last one, also after the drawing has begun anew.
#[tokio::test]
async fn a_graphic_at_any_speed_holds_its_last_frame() {
    let helper = helper(&[]).await;
    // Speeds in percent, and how many frames each graphic has.
    for graphics in [
        [(40, 30), (75, 90), (150, 90), (230, 64)],
        [(1000, 97), (10, 9), (150, 1), (40, 1)],
        [(667, 200), (99, 45), (101, 45), (100, 1)],
    ] {
        let mut film = Film::new();
        let source = film.numbered("a.mp4", 60, RATE, X264);
        // So many cuts that it is drawn in several stretches.
        let clips = (0..25).map(|n| Clip {
            trim_start: n * 17 % 50,
            ..clip(source, n * 10, 10)
        });
        film.track(TrackKind::Footage, clips.collect());
        let mut titles = Vec::new();
        for (band, (speed_percent, length)) in (1..).zip(graphics) {
            let title = film.drawn(number(band), length);
            // One of them does not begin with its first frame.
            let trim_start = if length > 80 { 5 } else { 0 };
            let clip = Clip {
                speed_percent,
                trim_start,
                ..clip(title, 3, 245)
            };
            film.track(TrackKind::Graphics, vec![clip]);
            titles.push((band, speed_percent, title));
        }
        let plan = plan(&film.document, 1);
        let made = film.export_with(&helper).await.unwrap();
        let pictures = Pictures::of(&made);
        for (band, speed, title) in titles {
            for frame in 3..248 {
                let expected = front(&plan, frame, &[title]).unwrap().source_frame as usize;
                let found = pictures.number(frame, band);
                assert_eq!(found, expected, "{speed}% at {frame}");
                // The rest of the row is black, not the footage, so the graphic is there.
                let bits = (0..10).map(|bit| (f64::from(bit) + 0.5) / 10.0);
                let y = (band as f64 + 0.5) / 5.0;
                let is_there = |x| pictures.at(frame, x, y)[0].abs_diff(100) > 60;
                assert!(bits.into_iter().all(is_there), "{speed}% at {frame}");
            }
        }
    }
}

/// None of these is damaged, although something ends before something else.
#[tokio::test]
async fn whole_files_whose_ends_are_uneven_are_exported() {
    let mut film = Film::new();
    let folder = film.folder().join("media");
    let sound = folder.join("short.wav");
    write_wav(&sound, &vec![8000; 24_000]);
    let with_sound = |film: &mut Film, name: &str, rate: FrameRate, length: Frames| {
        let picture = folder.join("picture.mkv");
        film.numbered("picture.mkv", 60, rate, X264);
        film.document.project.media.pop();
        // The sound is much shorter than the picture.
        let source = film.file(name, MediaKind::Video, |to| {
            // Everything in one of them begins late, by the clock of the file.
            let start = if name == "late.mp4" { 5 } else { 0 };
            let look = format!("-c:v copy -c:a aac -output_ts_offset {start}");
            ffmpeg(&[&picture, &sound], &look, to);
        });
        let item = film.document.project.media.last_mut().unwrap();
        (item.length, item.has_audio) = (Some(length), true);
        source
    };
    let cinema = FrameRate {
        num: 24_000,
        den: 1001,
    };
    let fifty = FrameRate { num: 50, den: 1 };
    // Their lengths in frames of the film, rounded up and down.
    let even = with_sound(&mut film, "even.mp4", RATE, 60);
    let slow = with_sound(&mut film, "slow.mp4", cinema, 75);
    let slow_too = with_sound(&mut film, "slow.mkv", cinema, 76);
    let fast = with_sound(&mut film, "fast.mov", fifty, 36);
    let late = with_sound(&mut film, "late.mp4", RATE, 60);
    // Between its last two pictures lie two seconds, as in a recording of a screen.
    film.numbered("few.mkv", 4, RATE, X264);
    film.document.project.media.pop();
    let rare = film.file("rare.mkv", MediaKind::Video, |to| {
        let times = "-vf setpts=(N+58*gte(N\\,3))/30/TB,settb=1/1000 -fps_mode passthrough";
        ffmpeg(&[&folder.join("few.mkv")], &format!("{times} {X264}"), to);
    });
    film.document.project.media.last_mut().unwrap().length = Some(62);
    let mut clips = Vec::new();
    let mut at = 0;
    let mut expected = Vec::new();
    for (source, length, last) in [
        (even, 60, 59),
        (slow, 75, 59),
        (slow_too, 76, 59),
        (fast, 36, 58),
        // Its sound begins 24 ms before the picture, so each picture comes a frame later.
        (late, 60, 58),
        (rare, 62, 3),
    ] {
        // One to its last frame, and one that shows only that.
        for count in [15, 1] {
            clips.push(Clip {
                trim_start: length - count,
                ..clip(source, at, count)
            });
            at += count;
            expected.push((at - 1, last));
        }
    }
    clips.push(clip(even, at, 60));
    film.track(TrackKind::Footage, clips);
    let helper = helper(&[]).await;
    let made = film.export_with(&helper).await.unwrap();
    let pictures = Pictures::of(&made);
    for (frame, last) in expected {
        // One picture off is what the rounding can take.
        let found = pictures.number(frame as usize, VIDEO_BAND);
        assert!((last..=last + 1).contains(&found), "{found} at {frame}");
    }
}

/// So many files are not read at once, so the picture is drawn in stretches that are joined.
#[tokio::test]
async fn many_clips_are_joined_without_a_seam() {
    let mut film = Film::new();
    film.document.project.frame_rate = NTSC;
    let source = film.numbered("many.mp4", 300, NTSC, &format!("{X264} -bf 3"));
    let title = film.drawn(number(2), 60);
    // Each clip shows other frames than the one before it.
    let clips = (0..45).map(|n| Clip {
        trim_start: n * 97 % 290,
        ..clip(source, n * 7, 7)
    });
    film.track(TrackKind::Footage, clips.collect());
    film.track(TrackKind::Graphics, vec![clip(title, 40, 250)]);
    let plan = plan(&film.document, 1);
    let helper = helper(&[]).await;
    let made = film.export_with(&helper).await.unwrap();
    let pictures = Pictures::of(&made);
    assert_eq!(pictures.count(), 315);
    for frame in 0..315 {
        let shown = front(&plan, frame, &[source]).unwrap().source_frame;
        assert_eq!(
            pictures.number(frame, VIDEO_BAND),
            shown as usize,
            "{frame}"
        );
        if let Some(shown) = front(&plan, frame, &[title]) {
            assert_eq!(pictures.number(frame, 2), shown.source_frame as usize);
        }
    }
    let times = lines_of(&made, "v:0", "frame=pts");
    let times = times.iter().filter_map(|line| line.strip_prefix("pts="));
    assert!(
        times
            .map(str::to_owned)
            .eq((0..315).map(|n| (n * 1001).to_string()))
    );
}

#[tokio::test]
async fn no_name_is_read_as_anything_but_a_name() {
    let mut film = Film::new();
    let mut names = vec![
        "-i 100%d [a];'b',(c)=~ #1.mp4",
        "Größe 日本 🎬 it's, 50% {off}.mp4",
        "concat;a&b^c$(x)`y`!.mkv",
    ];
    if cfg!(unix) {
        names.push("http:\\\\|x:y?*\"<>.mp4");
    }
    let mut clips = Vec::new();
    for (index, name) in names.iter().enumerate() {
        let source = film.numbered(name, 20 + index, RATE, X264);
        clips.push(Clip {
            trim_start: 9,
            ..clip(source, index as Frames * 10, 10)
        });
    }
    let logo = film.file("%03d.png", MediaKind::Image, |to| {
        // FFmpeg would write a numbered series to this name.
        let plain = to.with_file_name("plain.png");
        let look = "-f lavfi -i color=white:s=320x180 -frames:v 1";
        ffmpeg(&[], look, &plain);
        std::fs::rename(plain, to).unwrap();
    });
    let length = clips.len() as Frames * 10;
    clips.push(clip(logo, length, 5));
    film.track(TrackKind::Footage, clips);
    film.document.project.name = "a';[0:v]null[x]".into();
    let helper = helper(&[]).await;
    let mut places = film.places();
    // The project's folder and the MP4 have such names too.
    let odd = tempfile::tempdir().unwrap();
    let folder = odd.path().join("it's 100% [mine], - ünï 🎬");
    copy(&places.project, &folder);
    places.project = folder;
    places.to = odd.path().join("-y %d 'final', cut[1] 🎬.mp4");
    let to = places.to.clone();
    let tools = tools();
    let work = mw_export::export(
        plan(&film.document, 1),
        places,
        &tools,
        &helper,
        CancellationToken::new(),
        |_| {},
    );
    assert_eq!(work.await.unwrap(), to);
    let pictures = Pictures::of(&to);
    for frame in 0..length as usize {
        assert_eq!(pictures.number(frame, VIDEO_BAND), 9 + frame % 10);
    }
    let last = pictures.at(length as usize + 2, 0.5, 0.5);
    assert_colour(last, [235, 128, 128], 2, "the picture");
}

fn copy(from: &std::path::Path, to: &std::path::Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let to = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy(&entry.path(), &to);
        } else {
            std::fs::copy(entry.path(), to).unwrap();
        }
    }
}
