//! What the plan says is seen and heard, held to the cases that the preview is tested against.

mod common;

use common::*;
use mw_export::{ExportPlan, Shown, Source, plan};
use mw_project::*;
use serde::Deserialize;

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

#[track_caller]
fn assert_near(found: f64, expected: f64, about: &str) {
    let off = (found - expected).abs();
    assert!(off < 1e-9, "{about}: {found} is not {expected}");
}

fn seen(plan: &ExportPlan, frame: Frames, clip: ClipId) -> Shown {
    let mut shown = plan.shown(frame).into_iter();
    shown.find(|shown| shown.clip == clip).unwrap()
}

#[test]
fn every_case_is_planned_as_the_preview_plays_it() {
    let text = include_str!("../../../docs/agreements/fixtures/timing.json");
    let cases: Vec<Case> = serde_json::from_str(text).unwrap();
    assert!(cases.len() > 30);
    for case in cases {
        let about = &case.about;
        let mut film = Film::new();
        film.media(case.clip.source, MediaKind::Video);
        film.graphic(case.clip.source, case.source_length.unwrap_or(90));
        let mut clips = vec![case.clip.clone()];
        clips.extend(case.neighbour.clone());
        for clip in &clips {
            film.media(clip.source, MediaKind::Video);
            if let Some(Transition { matte, .. }) = clip.transition_in {
                film.graphic(ClipSource::Graphic { graphic_id: matte }, 30);
            }
        }
        film.track(TrackKind::Footage, clips);
        let plan = plan(&film.document, 1);

        let shown = seen(&plan, case.timeline_frame, case.clip.id);
        let expected = case.shown_frame.unwrap_or(case.source_frame);
        assert_eq!(shown.source_frame, expected, "{about}");
        assert_near(shown.opacity, case.opacity, about);

        let is_graphic = matches!(case.clip.source, ClipSource::Graphic { .. });
        let sound = plan.sounds.iter().find(|s| s.clip.id == case.clip.id);
        if is_graphic || case.clip.volume_percent == 0 {
            assert!(sound.is_none(), "{about}");
        } else {
            let found = sound.unwrap().gain(f64::from(case.timeline_frame));
            assert_near(found, case.mixed_volume.unwrap_or(case.volume), about);
        }
    }
}

#[test]
fn the_first_track_is_at_the_back_and_gaps_are_empty() {
    let mut film = Film::new();
    let (back, front) = (film.video(100), film.video(100));
    film.track(
        TrackKind::Footage,
        vec![clip(back, 10, 20), clip(back, 40, 20)],
    );
    film.track(TrackKind::Graphics, vec![clip(front, 0, 25)]);
    let plan = plan(&film.document, 1);
    let sources = |frame| Vec::from_iter(plan.shown(frame).iter().map(|shown| shown.source));
    let media = |source| match source {
        ClipSource::Media { media_id } => Source::Media(media_id),
        ClipSource::Graphic { graphic_id } => Source::Graphic(graphic_id),
    };
    assert_eq!(sources(9), [media(front)]);
    assert_eq!(sources(10), [media(back), media(front)]);
    assert_eq!(sources(24), [media(back), media(front)]);
    assert_eq!(sources(25), [media(back)]);
    assert_eq!(sources(29), [media(back)]);
    assert_eq!(sources(30), []);
    assert_eq!(sources(40), [media(back)]);
    assert_eq!(plan.length, 60);
}

#[test]
fn hidden_tracks_are_heard_muted_ones_seen_and_both_count_for_the_length() {
    let mut film = Film::new();
    let source = film.video(100);
    film.track(TrackKind::Footage, vec![clip(source, 0, 10)]);
    film.document.project.tracks[0].hidden = true;
    film.track(TrackKind::Footage, vec![clip(source, 0, 20)]);
    film.document.project.tracks[1].muted = true;
    film.track(TrackKind::Sound, vec![clip(source, 0, 30)]);
    film.document.project.tracks[2].muted = true;
    film.track(TrackKind::Sound, vec![clip(source, 0, 5)]);
    let plan = plan(&film.document, 1);
    let ids = |track: usize| film.document.project.tracks[track].clips[0].id;
    let layers = Vec::from_iter(plan.layers.iter().map(|layer| layer.clip.id));
    assert_eq!(layers, [ids(1)]);
    let sounds = Vec::from_iter(plan.sounds.iter().map(|sound| sound.clip.id));
    assert_eq!(sounds, [ids(0), ids(3)]);
    assert_eq!(plan.length, 30);
}

#[test]
fn only_what_is_seen_or_heard_is_asked_for_and_each_thing_once() {
    let mut film = Film::new();
    let (used, hidden, silent) = (film.video(100), film.video(100), film.video(100));
    for item in &mut film.document.project.media {
        item.has_audio = false;
    }
    let (title, other) = (film.new_graphic(90), film.new_graphic(90));
    film.track(
        TrackKind::Footage,
        vec![clip(used, 0, 10), clip(used, 10, 10)],
    );
    film.track(
        TrackKind::Graphics,
        vec![clip(title, 0, 10), clip(title, 10, 10)],
    );
    film.track(
        TrackKind::Graphics,
        vec![clip(other, 0, 10), clip(hidden, 10, 10)],
    );
    film.document.project.tracks[2].hidden = true;
    let plan = plan(&film.document, 1);
    assert_eq!(plan.media.len(), 1);
    assert_eq!(plan.graphics.len(), 1);
    assert_eq!(plan.sounds, []);
    let _ = silent;
}

#[test]
fn overlapping_clips_are_both_seen_through_the_matte() {
    let mut film = Film::new();
    let source = film.video(300);
    let matte = film.new_graphic(30);
    let old = clip(source, 0, 90);
    let new = clip(source, 75, 75).revealed_by(matte, 15);
    // They can be stored in any order.
    film.track(TrackKind::Footage, vec![new.clone(), old.clone()]);
    let plan = plan(&film.document, 1);
    let at = |frame| {
        let shown = plan.shown(frame).into_iter();
        Vec::from_iter(shown.map(|s| (s.clip, s.source_frame, s.matte.map(|(_, frame)| frame))))
    };
    assert_eq!(at(74), [(old.id, 74, None)]);
    assert_eq!(at(75), [(old.id, 75, None), (new.id, 0, Some(0))]);
    assert_eq!(at(82), [(old.id, 82, None), (new.id, 7, Some(14))]);
    assert_eq!(at(89), [(old.id, 89, None), (new.id, 14, Some(28))]);
    assert_eq!(at(90), [(new.id, 15, None)]);
}

#[test]
fn a_clip_that_is_only_touched_holds_its_last_frame_under_the_matte() {
    let mut film = Film::new();
    let source = film.video(300);
    let matte = film.new_graphic(10);
    let mut old = clip(source, 0, 60);
    (old.speed_percent, old.fade_out) = (200, 4);
    let new = clip(source, 60, 40).revealed_by(matte, 20);
    film.track(TrackKind::Footage, vec![old.clone(), new.clone()]);
    let plan = plan(&film.document, 1);
    for frame in [59, 60, 79] {
        let shown = seen(&plan, frame, old.id);
        assert_eq!(shown.source_frame, 118, "{frame}");
        assert_near(shown.opacity, 0.25, "as it was seen last");
    }
    assert_eq!(plan.shown(80).len(), 1);
    assert_eq!(seen(&plan, 73, new.id).matte.unwrap().1, 6);
    // The old clip is no longer heard, and the new one starts at once.
    let new = plan.sounds.iter().find(|s| s.clip.id == new.id).unwrap();
    assert_near(new.gain(60.0), 1.0, "at once");
}

#[test]
fn a_graphic_that_is_not_there_is_told() {
    let mut film = Film::new();
    let gone = ClipSource::Graphic {
        graphic_id: GraphicId(uuid::Uuid::new_v4()),
    };
    let shows = clip(gone, 0, 10);
    film.track(TrackKind::Graphics, vec![shows.clone()]);
    let plan = plan(&film.document, 1);
    assert_eq!(
        Vec::from_iter(plan.missing.iter().map(|m| m.clip)),
        [shows.id]
    );
}

#[test]
fn an_empty_project_has_no_length() {
    let plan = plan(&Film::new().document, 2);
    assert_eq!((plan.length, plan.scale), (0, 2));
    assert_eq!((plan.size.width, plan.size.height), (320, 180));
}
