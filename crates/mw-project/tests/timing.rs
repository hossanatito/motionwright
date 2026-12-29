//! Checks the cases in `docs/agreements/fixtures/timing.json`, which the preview and the export
//! are tested against. They were worked out by hand; here the sums of "How a clip plays" in
//! `docs/agreements/project-format.md` are done again, and every clip is held to the file rules.

use mw_project::*;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Case {
    about: String,
    clip: Clip,
    timeline_frame: Frames,
    source_frame: Frames,
    opacity: f64,
    volume: f64,
    source_length: Option<Frames>,
    shown_frame: Option<Frames>,
    neighbour: Option<Clip>,
    mixed_volume: Option<f64>,
}

fn cases() -> Vec<Case> {
    let text = include_str!("../../../docs/agreements/fixtures/timing.json");
    serde_json::from_str(text).unwrap()
}

#[track_caller]
fn assert_near(found: f64, expected: f64, about: &str) {
    assert!(
        (found - expected).abs() < 1e-9,
        "{about}: {found} is not {expected}"
    );
}

/// The share of a clip's sound that a transition leaves it at a timeline frame.
fn crossfade(clip: &Clip, neighbour: &Clip, frame: Frames) -> f64 {
    let (earlier, later) = if clip.start < neighbour.start {
        (clip, neighbour)
    } else {
        (neighbour, clip)
    };
    let overlap = earlier.start + earlier.length - later.start;
    if frame < later.start || frame >= later.start + overlap {
        return 1.0;
    }
    let share = f64::from(frame - later.start) / f64::from(overlap);
    if clip == later { share } else { 1.0 - share }
}

#[test]
fn the_cases_follow_how_a_clip_plays() {
    for case in cases() {
        let (clip, about) = (&case.clip, &case.about);
        assert!(clip.start <= case.timeline_frame, "{about}");
        let i = case.timeline_frame - clip.start;
        assert!(i < clip.length, "{about}");

        let played = u64::from(i) * u64::from(clip.speed_percent) / 100;
        let source = u64::from(clip.trim_start) + played;
        assert_eq!(source, u64::from(case.source_frame), "{about}");

        let left = clip.length - i;
        let mut fade = 1.0;
        if i < clip.fade_in {
            fade *= f64::from(i) / f64::from(clip.fade_in);
        }
        if left < clip.fade_out {
            fade *= f64::from(left) / f64::from(clip.fade_out);
        }
        assert_near(fade, case.opacity, about);
        let volume = fade * f64::from(clip.volume_percent) / 100.0;
        assert_near(volume, case.volume, about);

        let shown = case.source_length.map(|l| case.source_frame.min(l - 1));
        assert_eq!(shown, case.shown_frame, "{about}");

        let mixed = case.neighbour.as_ref();
        let mixed = mixed.map(|other| volume * crossfade(clip, other, case.timeline_frame));
        assert_eq!(mixed.is_some(), case.mixed_volume.is_some(), "{about}");
        if let (Some(found), Some(expected)) = (mixed, case.mixed_volume) {
            assert_near(found, expected, about);
        }
    }
}

#[test]
fn the_cases_are_clips_a_project_may_hold() {
    let fixture = include_str!("fixtures/launch-video/motionwright.json");
    for case in cases() {
        let mut project = parse_project(fixture).unwrap();
        for item in &mut project.media {
            item.length = None;
        }
        let track = Track {
            clips: [Some(case.clip), case.neighbour]
                .into_iter()
                .flatten()
                .collect(),
            ..project.tracks[0].clone()
        };
        project.tracks = vec![track];
        assert_eq!(validate_project(&project), [], "{}", case.about);
    }
}

/// So that a reader which has no defaults, such as the one in TypeScript, can use them too.
#[test]
fn the_cases_write_every_field_of_a_clip() {
    let text = include_str!("../../../docs/agreements/fixtures/timing.json");
    let written: Vec<Value> = serde_json::from_str(text).unwrap();
    for (case, written) in cases().iter().zip(&written) {
        let clip = serde_json::to_value(&case.clip).unwrap();
        assert_eq!(clip, written["clip"], "{}", case.about);
        let neighbour = serde_json::to_value(&case.neighbour).unwrap();
        assert_eq!(neighbour, written["neighbour"], "{}", case.about);
    }
}
