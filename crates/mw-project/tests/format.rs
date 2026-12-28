use std::path::{Path, PathBuf};

use mw_project::*;
use serde_json::{Value, json};

fn fixture(path: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/launch-video")
        .join(path)
}

fn read(path: &str) -> String {
    std::fs::read_to_string(fixture(path)).unwrap()
}

const PROJECT: &str = "motionwright.json";
const GRAPHICS: [&str; 2] = [
    "graphics/title-a1b2/graphic.json",
    "graphics/wipe-c3d4/graphic.json",
];

#[test]
fn fixture_project_round_trips() {
    let text = read(PROJECT);
    let project = parse_project(&text).unwrap();
    assert_eq!(
        serde_json::to_value(&project).unwrap(),
        serde_json::from_str::<Value>(&text).unwrap()
    );
    for item in &project.media {
        assert!(fixture(&item.file).is_file(), "missing {}", item.file);
    }
}

#[test]
fn fixture_graphics_round_trip() {
    for path in GRAPHICS {
        let text = read(path);
        let graphic = parse_graphic(&text).unwrap();
        assert_eq!(
            serde_json::to_value(&graphic).unwrap(),
            serde_json::from_str::<Value>(&text).unwrap(),
            "{path}"
        );
    }
}

#[test]
fn windows_line_endings_and_a_byte_order_mark_are_accepted() {
    let text = format!("\u{feff}{}", read(PROJECT).replace('\n', "\r\n"));
    parse_project(&text).unwrap();
}

#[test]
fn missing_optional_fields_take_their_defaults() {
    let mut value: Value = serde_json::from_str(&read(PROJECT)).unwrap();
    let track = &mut value["tracks"][1];
    let track_object = track.as_object_mut().unwrap();
    track_object.remove("muted");
    track_object.remove("hidden");
    let clip = track["clips"][0].as_object_mut().unwrap();
    for key in [
        "trimStart",
        "speedPercent",
        "volumePercent",
        "fadeIn",
        "fadeOut",
        "fit",
        "transitionIn",
    ] {
        clip.remove(key);
    }
    let project = parse_project(&value.to_string()).unwrap();
    let track = &project.tracks[1];
    assert!(!track.muted && !track.hidden);
    let clip = &track.clips[0];
    assert_eq!(
        (clip.trim_start, clip.speed_percent, clip.volume_percent),
        (0, 100, 100)
    );
    assert_eq!((clip.fade_in, clip.fade_out), (0, 0));
    assert_eq!(clip.fit, Fit::Cover);
    assert_eq!(clip.transition_in, None);
}

#[test]
fn unknown_fields_in_a_current_file_are_ignored() {
    let mut value: Value = serde_json::from_str(&read(PROJECT)).unwrap();
    value["somethingElse"] = json!(1);
    value["tracks"][0]["clips"][0]["colourTag"] = json!("red");
    parse_project(&value.to_string()).unwrap();

    let mut value: Value = serde_json::from_str(&read(GRAPHICS[0])).unwrap();
    value["settings"][0]["hint"] = json!("x");
    parse_graphic(&value.to_string()).unwrap();
}

#[test]
fn a_newer_format_is_refused_before_anything_else_is_read() {
    let text = r#"{ "formatVersion": 2, "tracks": "something new", "extra": [] }"#;
    let expected = LoadError::TooNew {
        found: 2,
        supported: 1,
    };
    assert_eq!(parse_project(text), Err(expected.clone()));
    assert_eq!(parse_graphic(text), Err(expected));
    assert_eq!(
        parse_project(r#"{ "formatVersion": 99999999999 }"#),
        Err(LoadError::TooNew {
            found: u32::MAX,
            supported: 1
        })
    );
}

#[test]
fn broken_files_are_damaged() {
    let text = read(PROJECT);
    let cut_off = &text[..text.len() / 2];
    let deep = "[".repeat(100_000);
    let huge_number = read(GRAPHICS[0]).replace("\"default\": 96", "\"default\": 1e999");
    for bad in [
        cut_off,
        "",
        "null",
        "[1]",
        "{}",
        r#"{"formatVersion": "1"}"#,
        r#"{"formatVersion": 1.5}"#,
        r#"{"formatVersion": 0}"#,
        r#"{"formatVersion": -1}"#,
        r#"{"formatVersion": 1}"#,
        deep.as_str(),
    ] {
        assert!(
            matches!(parse_project(bad), Err(LoadError::Damaged { .. })),
            "{}",
            &bad[..bad.len().min(40)]
        );
    }
    assert!(matches!(
        parse_graphic(&huge_number),
        Err(LoadError::Damaged { .. })
    ));
}

#[test]
fn a_graphic_value_is_the_stored_one_or_the_default() {
    let graphic = parse_graphic(&read(GRAPHICS[0])).unwrap();
    assert_eq!(
        graphic.value("headline"),
        Some(SettingValue::Text("Meet MotionWright".into()))
    );
    assert_eq!(graphic.value("size"), Some(SettingValue::Number(120.0)));
    assert_eq!(graphic.value("shadow"), Some(SettingValue::Toggle(false)));
    assert_eq!(graphic.value("spacing"), Some(SettingValue::Number(0.5)));
    assert_eq!(
        graphic.value("accent"),
        Some(SettingValue::Text("#FF6600".into()))
    );
    assert_eq!(
        graphic.value("align"),
        Some(SettingValue::Text("centre".into()))
    );
    assert_eq!(graphic.value("nothing"), None);
    let mut without_logo = graphic.clone();
    without_logo.values.remove("logo");
    assert_eq!(without_logo.value("logo"), None);
}

#[test]
fn the_default_frame_rate_is_30() {
    assert_eq!(FrameRate::default(), FrameRate { num: 30, den: 1 });
}
