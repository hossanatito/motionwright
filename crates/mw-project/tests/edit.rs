use mw_project::*;
use serde_json::{Value, json};
use uuid::Uuid;

fn id(n: u128) -> Uuid {
    Uuid::from_u128(n)
}

fn clip() -> Clip {
    Clip {
        id: ClipId(id(1)),
        source: ClipSource::Media {
            media_id: MediaId(id(2)),
        },
        start: 0,
        length: 30,
        trim_start: 0,
        speed_percent: 100,
        volume_percent: 100,
        fade_in: 0,
        fade_out: 0,
        fit: Fit::Cover,
        transition_in: None,
    }
}

/// No wildcard arm: a new edit does not compile until it is listed here.
fn tag(edit: &Edit) -> &'static str {
    match edit {
        Edit::RenameProject { .. } => "renameProject",
        Edit::SetSizes { .. } => "setSizes",
        Edit::AddTrack { .. } => "addTrack",
        Edit::RemoveTrack { .. } => "removeTrack",
        Edit::MoveTrack { .. } => "moveTrack",
        Edit::UpdateTrack { .. } => "updateTrack",
        Edit::AddMedia { .. } => "addMedia",
        Edit::RemoveMedia { .. } => "removeMedia",
        Edit::AddClip { .. } => "addClip",
        Edit::RemoveClip { .. } => "removeClip",
        Edit::MoveClip { .. } => "moveClip",
        Edit::TrimClip { .. } => "trimClip",
        Edit::SplitClip { .. } => "splitClip",
        Edit::UpdateClip { .. } => "updateClip",
        Edit::SetTransition { .. } => "setTransition",
        Edit::SetClipGraphic { .. } => "setClipGraphic",
        Edit::SetGraphicValue { .. } => "setGraphicValue",
        Edit::ResetGraphicValue { .. } => "resetGraphicValue",
    }
}

fn every_edit() -> Vec<Edit> {
    let track_id = TrackId(id(3));
    let clip_id = ClipId(id(1));
    let graphic_id = GraphicId(id(4));
    vec![
        Edit::RenameProject { name: "New".into() },
        Edit::SetSizes {
            sizes: vec![OutputSize {
                id: "16x9".into(),
                width: 1920,
                height: 1080,
            }],
        },
        Edit::AddTrack {
            index: 0,
            track: Track {
                id: track_id,
                kind: TrackKind::Footage,
                name: "Footage".into(),
                muted: false,
                hidden: false,
                clips: vec![clip()],
            },
        },
        Edit::RemoveTrack { track_id },
        Edit::MoveTrack { track_id, index: 2 },
        Edit::UpdateTrack {
            track_id,
            name: Some("B-roll".into()),
            muted: None,
            hidden: Some(true),
        },
        Edit::AddMedia {
            item: MediaItem {
                id: MediaId(id(2)),
                file: "media/a.mp4".into(),
                kind: MediaKind::Video,
                length: Some(100),
                width: None,
                height: None,
                has_audio: true,
            },
        },
        Edit::RemoveMedia {
            media_id: MediaId(id(2)),
        },
        Edit::AddClip {
            track_id,
            clip: clip(),
        },
        Edit::RemoveClip { clip_id },
        Edit::MoveClip {
            clip_id,
            track_id,
            start: 30,
        },
        Edit::TrimClip {
            clip_id,
            start: 5,
            length: 20,
            trim_start: 5,
        },
        Edit::SplitClip {
            clip_id,
            at: 10,
            new_clip_id: ClipId(id(5)),
        },
        Edit::UpdateClip {
            clip_id,
            speed_percent: Some(200),
            volume_percent: None,
            fade_in: Some(3),
            fade_out: None,
            fit: Some(Fit::Contain),
        },
        Edit::SetTransition {
            clip_id,
            transition: Some(Transition {
                matte: graphic_id,
                length: 10,
            }),
        },
        Edit::SetTransition {
            clip_id,
            transition: None,
        },
        Edit::SetClipGraphic {
            clip_id,
            graphic_id,
        },
        Edit::SetGraphicValue {
            graphic_id,
            setting_id: "headline".into(),
            value: SettingValue::Text("Hi".into()),
        },
        Edit::ResetGraphicValue {
            graphic_id,
            setting_id: "headline".into(),
        },
    ]
}

#[test]
fn every_edit_round_trips_under_its_tag() {
    for edit in every_edit() {
        let value = serde_json::to_value(&edit).unwrap();
        assert_eq!(value["type"], tag(&edit), "{value}");
        assert_eq!(serde_json::from_value::<Edit>(value).unwrap(), edit);
    }
}

#[test]
fn edit_fields_are_camel_case() {
    let edit = Edit::MoveClip {
        clip_id: ClipId(id(1)),
        track_id: TrackId(id(3)),
        start: 30,
    };
    assert_eq!(
        serde_json::to_value(&edit).unwrap(),
        json!({
            "type": "moveClip",
            "clipId": "00000000-0000-0000-0000-000000000001",
            "trackId": "00000000-0000-0000-0000-000000000003",
            "start": 30
        })
    );
}

#[test]
fn a_whole_number_value_is_written_without_a_decimal_point() {
    let text = serde_json::to_string(&SettingValue::Number(80.0)).unwrap();
    assert_eq!(text, "80");
    let text = serde_json::to_string(&SettingValue::Number(0.5)).unwrap();
    assert_eq!(text, "0.5");
}

#[test]
fn leaving_out_the_transition_is_not_the_same_as_removing_it() {
    let text = r#"{"type":"setTransition","clipId":"00000000-0000-0000-0000-000000000001"}"#;
    assert!(serde_json::from_str::<Edit>(text).is_err());
}

#[test]
fn an_edit_request_round_trips() {
    let request = EditRequest {
        label: "Move clip".into(),
        edits: every_edit(),
    };
    let value: Value = serde_json::to_value(&request).unwrap();
    assert_eq!(value["label"], "Move clip");
    assert_eq!(
        serde_json::from_value::<EditRequest>(value).unwrap(),
        request
    );
}
