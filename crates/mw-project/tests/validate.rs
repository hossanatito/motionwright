use std::path::Path;

use mw_project::*;
use uuid::Uuid;

fn read(path: &str) -> String {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/launch-video");
    std::fs::read_to_string(root.join(path)).unwrap()
}

/// Tracks: 0 footage (a video, then an image over it with a transition),
/// 1 graphics, 2 sound. Media: 0 video, 1 audio, 2 image.
fn project() -> Project {
    parse_project(&read("motionwright.json")).unwrap()
}

fn graphic() -> Graphic {
    parse_graphic(&read("graphics/title-a1b2/graphic.json")).unwrap()
}

#[track_caller]
fn assert_paths(problems: Vec<Problem>, expected: &[&str]) {
    let paths: Vec<&str> = problems.iter().map(|p| p.path.as_str()).collect();
    assert_eq!(paths, expected, "{problems:#?}");
    for problem in &problems {
        assert!(!problem.message.is_empty());
    }
}

#[track_caller]
fn project_problems(change: impl FnOnce(&mut Project), expected: &[&str]) {
    let mut project = project();
    change(&mut project);
    assert_paths(validate_project(&project), expected);
}

#[track_caller]
fn graphic_problems(change: impl FnOnce(&mut Graphic), expected: &[&str]) {
    let mut graphic = graphic();
    change(&mut graphic);
    assert_paths(validate_graphic(&graphic), expected);
}

fn new_id() -> Uuid {
    Uuid::new_v4()
}

fn another(clip: &Clip, start: Frames, length: Frames) -> Clip {
    Clip {
        id: ClipId(new_id()),
        start,
        length,
        fade_in: 0,
        fade_out: 0,
        transition_in: None,
        ..clip.clone()
    }
}

#[test]
fn a_valid_project_and_graphic_have_no_problems() {
    project_problems(|_| {}, &[]);
    graphic_problems(|_| {}, &[]);
    project_problems(
        |p| {
            p.tracks.clear();
            p.media.clear();
        },
        &[],
    );
}

#[test]
fn a_well_formed_file_that_breaks_a_rule_is_invalid() {
    let text = read("motionwright.json").replace("media/clip.mp4", "../../secrets.txt");
    let Err(LoadError::Invalid { problems }) = parse_project(&text) else {
        panic!("expected Invalid");
    };
    assert_paths(problems, &["media[0].file"]);
    let text = read("graphics/title-a1b2/graphic.json").replace("#FF6600", "orange");
    let Err(LoadError::Invalid { problems }) = parse_graphic(&text) else {
        panic!("expected Invalid");
    };
    assert_paths(problems, &["settings[3].default"]);
}

#[test]
fn format_version_must_be_the_current_one() {
    project_problems(|p| p.format_version = 2, &["formatVersion"]);
    graphic_problems(|g| g.format_version = 0, &["formatVersion"]);
}

#[test]
fn frame_rate_cannot_contain_zero() {
    project_problems(|p| p.frame_rate.num = 0, &["frameRate.num"]);
    project_problems(|p| p.frame_rate.den = 0, &["frameRate.den"]);
}

#[test]
fn output_sizes() {
    project_problems(|p| p.sizes.clear(), &["sizes"]);
    project_problems(|p| p.sizes[2].id = "16x9".into(), &["sizes[2].id"]);
    for pixels in [0, 14, 1081, 8194, u32::MAX] {
        project_problems(|p| p.sizes[1].width = pixels, &["sizes[1].width"]);
        project_problems(|p| p.sizes[1].height = pixels, &["sizes[1].height"]);
    }
    for pixels in [16, 8192] {
        project_problems(
            |p| (p.sizes[1].width, p.sizes[1].height) = (pixels, pixels),
            &[],
        );
    }
}

/// Names that may become part of a file name or a message.
const BAD_NAMES: [&str; 8] = ["", ".", ".hidden", "..", "a/b", "a b", "é", "a:b"];

fn good_names() -> [String; 3] {
    ["A-z_0.9".into(), "x".into(), "a".repeat(64)]
}

#[test]
fn size_ids_engine_ids_and_setting_ids_are_plain_names() {
    let too_long = "a".repeat(65);
    for bad in BAD_NAMES.into_iter().chain([too_long.as_str()]) {
        project_problems(|p| p.sizes[0].id = bad.into(), &["sizes[0].id"]);
        graphic_problems(|g| g.engine.id = bad.into(), &["engine.id"]);
        graphic_problems(|g| g.settings[2].id = bad.into(), &["settings[2].id"]);
    }
    for good in good_names() {
        project_problems(|p| p.sizes[0].id = good.clone(), &[]);
        graphic_problems(|g| g.engine.id = good.clone(), &[]);
        graphic_problems(|g| g.settings[2].id = good.clone(), &[]);
    }
}

#[test]
fn frame_rate_is_from_1_to_240() {
    for (num, den) in [(1, 1), (240, 1), (30000, 1001), (u32::MAX, u32::MAX)] {
        project_problems(|p| p.frame_rate = FrameRate { num, den }, &[]);
    }
    for (num, den) in [
        (241, 1),
        (1, 2),
        (240_001, 1000),
        (u32::MAX, 1),
        (1, u32::MAX),
    ] {
        project_problems(|p| p.frame_rate = FrameRate { num, den }, &["frameRate"]);
    }
}

#[test]
fn media_dimensions_are_at_least_one() {
    project_problems(|p| p.media[0].width = Some(0), &["media[0].width"]);
    project_problems(|p| p.media[2].height = Some(0), &["media[2].height"]);
    project_problems(|p| p.media[0].width = Some(1), &[]);
    project_problems(|p| p.media[0].width = None, &[]);
}

#[test]
fn ids_cannot_repeat() {
    project_problems(|p| p.tracks[1].id = p.tracks[0].id, &["tracks[1].id"]);
    project_problems(
        |p| p.tracks[2].clips[0].id = p.tracks[0].clips[0].id,
        &["tracks[2].clips[0].id"],
    );
    project_problems(
        |p| {
            let mut copy = p.media[1].clone();
            copy.file = "media/other.m4a".into();
            p.media.push(copy);
        },
        &["media[3].id"],
    );
}

#[test]
fn a_clip_must_have_a_length() {
    project_problems(
        |p| {
            let clip = &mut p.tracks[1].clips[0];
            clip.length = 0;
            clip.fade_out = 0;
        },
        &["tracks[1].clips[0].length"],
    );
}

#[test]
fn a_clip_must_end_within_the_largest_frame_number() {
    project_problems(
        |p| p.tracks[1].clips[0].start = u32::MAX - 89,
        &["tracks[1].clips[0].length"],
    );
    project_problems(|p| p.tracks[1].clips[0].start = u32::MAX - 90, &[]);
}

#[test]
fn speed_and_volume_have_limits() {
    for (speed, ok) in [(9, false), (10, true), (1000, true), (1001, false)] {
        let expected: &[&str] = if ok {
            &[]
        } else {
            &["tracks[1].clips[0].speedPercent"]
        };
        project_problems(|p| p.tracks[1].clips[0].speed_percent = speed, expected);
    }
    project_problems(|p| p.tracks[1].clips[0].volume_percent = 200, &[]);
    project_problems(
        |p| p.tracks[1].clips[0].volume_percent = 201,
        &["tracks[1].clips[0].volumePercent"],
    );
}

#[test]
fn fades_must_fit_inside_the_clip() {
    project_problems(
        |p| p.tracks[1].clips[0].fade_in = 91,
        &["tracks[1].clips[0].fadeIn"],
    );
    project_problems(
        |p| p.tracks[1].clips[0].fade_in = 79,
        &["tracks[1].clips[0].fadeOut"],
    );
    project_problems(|p| p.tracks[1].clips[0].fade_in = 78, &[]);
    project_problems(
        |p| {
            let clip = &mut p.tracks[1].clips[0];
            (clip.fade_in, clip.fade_out) = (u32::MAX, u32::MAX);
        },
        &["tracks[1].clips[0].fadeIn"],
    );
}

#[test]
fn clips_on_a_track_cannot_overlap() {
    let second = |start| {
        move |p: &mut Project| {
            let clip = another(&p.tracks[1].clips[0], start, 30);
            p.tracks[1].clips.push(clip);
        }
    };
    project_problems(second(90), &[]);
    project_problems(second(89), &["tracks[1].clips[1].start"]);
    project_problems(second(0), &["tracks[1].clips[1].start"]);
    // The order clips are listed in does not matter.
    project_problems(
        |p| {
            let clip = another(&p.tracks[1].clips[0], 100, 30);
            p.tracks[1].clips.insert(0, clip);
            p.tracks[1].clips[1].start = 75;
        },
        &["tracks[1].clips[0].start"],
    );
    // A short clip inside a long one does not hide a later overlap with it.
    project_problems(
        |p| {
            let inside = another(&p.tracks[1].clips[0], 10, 10);
            let later = another(&p.tracks[1].clips[0], 50, 10);
            p.tracks[1].clips.extend([inside, later]);
        },
        &["tracks[1].clips[1].start", "tracks[1].clips[2].start"],
    );
}

#[test]
fn a_transition_allows_an_overlap_of_exactly_its_length() {
    for start in [74, 76] {
        project_problems(
            |p| p.tracks[0].clips[1].start = start,
            &["tracks[0].clips[1].start"],
        );
    }
    // Clips that only touch may have a transition too.
    project_problems(|p| p.tracks[0].clips[1].start = 90, &[]);
}

#[test]
fn a_transition_needs_a_clip_touching_before_it() {
    project_problems(
        |p| p.tracks[0].clips[1].start = 91,
        &["tracks[0].clips[1].transitionIn"],
    );
    project_problems(
        |p| {
            p.tracks[0].clips.remove(0);
        },
        &["tracks[0].clips[0].transitionIn"],
    );
}

#[test]
fn a_transition_cannot_sit_inside_the_earlier_clip() {
    project_problems(
        |p| {
            let clip = &mut p.tracks[0].clips[1];
            (clip.start, clip.length, clip.fade_out) = (30, 15, 0);
        },
        &["tracks[0].clips[1].start"],
    );
}

#[test]
fn only_two_clips_may_overlap_at_once() {
    project_problems(
        |p| {
            let mut third = another(&p.tracks[0].clips[1], 80, 100);
            third.transition_in = p.tracks[0].clips[1]
                .transition_in
                .map(|t| Transition { length: 70, ..t });
            p.tracks[0].clips.push(third);
        },
        &["tracks[0].clips[2].start"],
    );
}

#[test]
fn a_transition_length() {
    for length in [0, 76] {
        project_problems(
            |p| {
                p.tracks[0].clips[1].start = 90;
                p.tracks[0].clips[1].transition_in.as_mut().unwrap().length = length;
            },
            &["tracks[0].clips[1].transitionIn.length"],
        );
    }
}

#[test]
fn sound_has_no_transitions() {
    project_problems(
        |p| {
            let mut second = another(&p.tracks[2].clips[0], 150, 30);
            second.transition_in = p.tracks[0].clips[1].transition_in;
            p.tracks[2].clips.push(second);
        },
        &["tracks[2].clips[1].transitionIn"],
    );
}

#[test]
fn a_media_clip_needs_its_media() {
    project_problems(
        |p| {
            p.media.remove(1);
        },
        &["tracks[2].clips[0].source.mediaId"],
    );
}

#[test]
fn graphics_and_footage_tracks_hold_the_same_things() {
    // The fixture's graphic clip and logo image, each on the other's track.
    project_problems(
        |p| {
            let graphic = p.tracks[1].clips[0].source;
            let logo = p.tracks[0].clips[1].source;
            // A footage clip wiping to a graphic clip on one track.
            p.tracks[0].clips[1].source = graphic;
            p.tracks[1].clips[0].source = logo;
        },
        &[],
    );
    project_problems(
        |p| p.tracks[1].clips[0].source = p.tracks[0].clips[0].source,
        &[],
    );
    for track in [0, 1] {
        let path = format!("tracks[{track}].clips[0].source");
        project_problems(
            |p| p.tracks[track].clips[0].source = p.tracks[2].clips[0].source,
            &[&path],
        );
    }
}

#[test]
fn a_sound_track_holds_only_sound() {
    const SOURCE: &str = "tracks[2].clips[0].source";
    project_problems(
        |p| p.tracks[2].clips[0].source = p.tracks[1].clips[0].source,
        &[SOURCE],
    );
    project_problems(
        |p| p.tracks[2].clips[0].source = p.tracks[0].clips[1].source,
        &[SOURCE],
    );
    // A video's own sound may go on a sound track, unless it has none.
    let video_on_sound = |p: &mut Project| {
        p.tracks[2].clips[0].source = p.tracks[0].clips[0].source;
        p.tracks[2].clips[0].length = 100;
    };
    project_problems(video_on_sound, &[]);
    project_problems(
        |p| {
            video_on_sound(p);
            p.media[0].has_audio = false;
        },
        &[SOURCE],
    );
}

#[test]
fn a_media_clip_cannot_run_past_its_media() {
    // The video is 120 frames long.
    let clip = |trim_start, length, speed_percent| {
        move |p: &mut Project| {
            let clip = &mut p.tracks[0].clips[0];
            (clip.trim_start, clip.speed_percent) = (trim_start, speed_percent);
            clip.length = length;
            p.tracks[0].clips[1].start = length - 15;
        }
    };
    const LENGTH: &[&str] = &["tracks[0].clips[0].length"];
    project_problems(clip(30, 90, 100), &[]);
    project_problems(clip(31, 90, 100), LENGTH);
    project_problems(clip(0, 60, 200), &[]);
    project_problems(clip(0, 61, 200), LENGTH);
    project_problems(clip(0, 240, 50), &[]);
    project_problems(clip(0, 241, 50), LENGTH);
    project_problems(clip(u32::MAX, 90, 1000), LENGTH);
    // An image lasts as long as it is asked to.
    project_problems(
        |p| {
            let clip = &mut p.tracks[0].clips[1];
            (clip.trim_start, clip.length) = (u32::MAX, 10_000);
        },
        &[],
    );
}

#[test]
fn a_video_or_sound_cannot_have_no_length() {
    project_problems(
        |p| p.media[1].length = Some(0),
        &["media[1].length", "tracks[2].clips[0].length"],
    );
}

#[test]
fn media_files_stay_under_the_media_folder() {
    for good in [
        "media/clip.mp4",
        "media/shots/take 1.mp4",
        "media/Zoë's café.mp4",
        "media/console.mp4",
        "media/.hidden",
    ] {
        project_problems(|p| p.media[0].file = good.into(), &[]);
    }
    for bad in [
        "",
        "media",
        "media/",
        "clip.mp4",
        "Media/clip.mp4",
        "/etc/passwd",
        "/media/clip.mp4",
        "../../secrets.txt",
        "media/../../secrets.txt",
        "media/..",
        "media/./clip.mp4",
        "media//clip.mp4",
        "media\\clip.mp4",
        "media/..\\..\\secrets.txt",
        "C:\\secrets.txt",
        "C:/secrets.txt",
        "media/C:/secrets.txt",
        "\\\\server\\share\\a.mp4",
        "media/clip.mp4:stream",
        // Windows drops trailing dots and spaces, which would turn these into "..".
        "media/.. /x",
        "media/.../x",
        "media/clip.mp4.",
        // Windows opens a device for these.
        "media/CON",
        "media/nul.txt",
        "media/shots/Com1.mp4",
        "media/LPT9 .wav",
        "media/a\0b",
        "media/a\nb",
        "media/a?b",
        "media/a*b",
        "media/a|b",
        "media/a<b>",
        "media/a\"b",
    ] {
        project_problems(|p| p.media[0].file = bad.into(), &["media[0].file"]);
    }
}

#[test]
fn a_graphic_needs_a_length_and_an_engine() {
    graphic_problems(|g| g.length = 0, &["length"]);
    graphic_problems(|g| g.engine.version.clear(), &["engine.version"]);
}

#[test]
fn setting_ids_are_unique() {
    graphic_problems(|g| g.settings[2].id = "size".into(), &["settings[2].id"]);
}

#[test]
fn a_value_must_fit_its_setting() {
    let text = |s: &str| SettingValue::Text(s.into());
    let cases = [
        ("headline", SettingValue::Number(1.0)),
        ("headline", text(&"é".repeat(81))),
        ("size", text("120")),
        ("size", SettingValue::Number(23.0)),
        ("size", SettingValue::Number(201.0)),
        ("spacing", SettingValue::Number(f64::NAN)),
        ("spacing", SettingValue::Number(f64::INFINITY)),
        ("accent", text("red")),
        ("accent", text("#12345")),
        ("accent", text("#1234567")),
        ("accent", text("#GG0000")),
        ("accent", text("123456")),
        ("shadow", text("true")),
        ("align", text("right")),
        ("align", SettingValue::Toggle(true)),
        ("font", SettingValue::Number(1.0)),
        ("logo", SettingValue::Toggle(false)),
        ("logo", text("../../secrets.txt")),
        ("logo", text("C:\\secrets.png")),
        ("logo", text("https://example.com/a.png")),
        ("missing", text("x")),
    ];
    for (setting, value) in cases {
        let path = format!("values.{setting}");
        graphic_problems(|g| drop(g.values.insert(setting.into(), value)), &[&path]);
    }
    for (setting, value) in [
        ("headline", text(&"é".repeat(80))),
        ("size", SettingValue::Number(24.0)),
        ("accent", text("#aabbccdd")),
        ("align", text("left")),
        ("logo", text("")),
        ("logo", text("assets/mark.svg")),
    ] {
        graphic_problems(|g| drop(g.values.insert(setting.into(), value)), &[]);
    }
}

#[test]
fn hand_edits_name_settings_with_a_stored_value() {
    graphic_problems(
        |g| assert!(g.edited_by_hand.insert("missing".into())),
        &["editedByHand.missing"],
    );
    graphic_problems(
        |g| assert!(g.edited_by_hand.insert("accent".into())),
        &["editedByHand.accent"],
    );
}

#[test]
fn setting_definitions_must_make_sense() {
    fn number(
        g: &mut Graphic,
        default: f64,
        min: Option<f64>,
        max: Option<f64>,
        step: Option<f64>,
    ) {
        g.settings[2].kind = SettingKind::Number {
            default,
            min,
            max,
            step,
        };
    }
    const DEFAULT: &[&str] = &["settings[2].default"];
    graphic_problems(|g| number(g, f64::NAN, None, None, None), DEFAULT);
    graphic_problems(
        |g| number(g, 0.0, Some(f64::NEG_INFINITY), None, None),
        &["settings[2].min"],
    );
    graphic_problems(
        |g| number(g, 0.0, None, Some(f64::NAN), None),
        &["settings[2].max"],
    );
    graphic_problems(
        |g| number(g, 0.0, None, None, Some(0.0)),
        &["settings[2].step"],
    );
    graphic_problems(
        |g| number(g, 0.0, Some(2.0), Some(1.0), None),
        &["settings[2].max"],
    );
    graphic_problems(|g| number(g, 0.0, Some(1.0), None, None), DEFAULT);
    graphic_problems(|g| number(g, 2.0, None, Some(1.0), None), DEFAULT);

    graphic_problems(
        |g| {
            g.values.remove("headline");
            g.edited_by_hand.remove("headline");
            g.settings[0].kind = SettingKind::Text {
                default: "Too long".into(),
                max_length: Some(3),
            };
        },
        &["settings[0].default"],
    );
    graphic_problems(
        |g| {
            g.settings[3].kind = SettingKind::Colour {
                default: "#FFF".into(),
            }
        },
        &["settings[3].default"],
    );
    let choice = |default: &str, values: &[&str]| SettingKind::Choice {
        default: default.into(),
        options: values
            .iter()
            .map(|&value| ChoiceOption {
                value: value.into(),
                label: value.into(),
            })
            .collect(),
    };
    graphic_problems(
        |g| g.settings[5].kind = choice("a", &[]),
        &["settings[5].options"],
    );
    graphic_problems(
        |g| g.settings[5].kind = choice("a", &["a", "a"]),
        &["settings[5].options[1].value"],
    );
    graphic_problems(
        |g| g.settings[5].kind = choice("b", &["a"]),
        &["settings[5].default"],
    );
    graphic_problems(
        |g| {
            g.settings[7].kind = SettingKind::Image {
                default: Some("/etc/passwd".into()),
            }
        },
        &["settings[7].default"],
    );
}

#[test]
fn many_overlapping_clips_are_checked_quickly() {
    let mut project = project();
    let first = project.tracks[1].clips[0].clone();
    project.tracks[1].clips = (0..50_000).map(|_| another(&first, 0, 90)).collect();
    assert_eq!(validate_project(&project).len(), 49_999);
}

#[test]
fn an_image_setting_must_say_its_default_even_if_it_is_none() {
    let text = read("graphics/title-a1b2/graphic.json");
    let without = text.replace(r#""type": "image", "default": null"#, r#""type": "image""#);
    assert_ne!(text, without);
    assert!(matches!(
        parse_graphic(&without),
        Err(LoadError::Damaged { .. })
    ));
}
