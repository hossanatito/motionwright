//! What each edit does, and what is refused. The example is the project of
//! `docs/agreements/project-format.md`, which is also the fixture `launch-video`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use mw_project::*;
use serde_json::{Value, json};
use uuid::Uuid;

const FOOTAGE: &str = "2c7a1d63-4b1f-4e5c-8a68-1a5a4dab2f01";
const GRAPHICS: &str = "2c7a1d63-4b1f-4e5c-8a68-1a5a4dab2f02";
const MUSIC: &str = "2c7a1d63-4b1f-4e5c-8a68-1a5a4dab2f03";
/// Frames 0 to 90 of the footage track, then `LOGO` from 75 to 150, with a transition of 15.
const FILM: &str = "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a01";
const LOGO: &str = "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a02";
const TITLE_CLIP: &str = "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a03";
const SONG: &str = "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a04";
const FILM_FILE: &str = "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c01";
const SONG_FILE: &str = "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c02";
const LOGO_FILE: &str = "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c03";
const TITLE: &str = "6ab05ba7-8f5d-4290-8eac-5e9e8bef6d01";
const WIPE: &str = "6ab05ba7-8f5d-4290-8eac-5e9e8bef6d02";
/// Ids that the example does not have.
const NEW: &str = "00000000-0000-4000-8000-0000000000a1";
const NEW_2: &str = "00000000-0000-4000-8000-0000000000a2";

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn read_example(folder: &Path) -> Document {
    let read = |path: PathBuf| std::fs::read_to_string(path).unwrap();
    let graphics = ["title-a1b2", "wipe-c3d4"].map(|name| {
        let graphic = parse_graphic(&read(folder.join(format!("graphics/{name}/graphic.json"))));
        let graphic = graphic.unwrap();
        (graphic.id, graphic)
    });
    Document {
        project: parse_project(&read(folder.join("motionwright.json"))).unwrap(),
        graphics: BTreeMap::from(graphics),
    }
}

fn example() -> Document {
    read_example(&root().join("crates/mw-project/tests/fixtures/launch-video"))
}

fn request(edits: Value) -> EditRequest {
    serde_json::from_value(json!({ "label": "Test", "edits": edits })).unwrap()
}

/// The example after the edits.
#[track_caller]
fn after(edits: Value) -> Document {
    apply(&example(), &request(edits)).unwrap()
}

/// What the user reads when the edits are refused.
#[track_caller]
fn refusal(edits: Value) -> String {
    apply(&example(), &request(edits)).unwrap_err().to_string()
}

fn track<'a>(document: &'a Document, id: &str) -> &'a Track {
    let id = TrackId(Uuid::parse_str(id).unwrap());
    let mut tracks = document.project.tracks.iter();
    tracks.find(|track| track.id == id).unwrap()
}

fn clip<'a>(document: &'a Document, id: &str) -> &'a Clip {
    let id = ClipId(Uuid::parse_str(id).unwrap());
    let mut clips = document
        .project
        .tracks
        .iter()
        .flat_map(|track| &track.clips);
    clips.find(|clip| clip.id == id).unwrap()
}

fn title(document: &Document) -> &Graphic {
    &document.graphics[&GraphicId(Uuid::parse_str(TITLE).unwrap())]
}

fn clip_ids(track: &Track) -> Vec<String> {
    let ids = track.clips.iter().map(|clip| clip.id.0.to_string());
    let mut ids: Vec<_> = ids.collect();
    ids.sort();
    ids
}

/// Checks that nothing but `change` differs from the example.
#[track_caller]
fn assert_only(edits: Value, change: impl FnOnce(&mut Document)) {
    let mut expected = example();
    change(&mut expected);
    assert_eq!(after(edits), expected);
}

fn clip_mut<'a>(document: &'a mut Document, id: &str) -> &'a mut Clip {
    let id = ClipId(Uuid::parse_str(id).unwrap());
    let tracks = document.project.tracks.iter_mut();
    let mut clips = tracks.flat_map(|track| &mut track.clips);
    clips.find(|clip| clip.id == id).unwrap()
}

#[test]
fn every_shared_case_gets_its_verdict() {
    let text = std::fs::read_to_string(root().join("docs/agreements/fixtures/edits.json")).unwrap();
    let cases: Value = serde_json::from_str(&text).unwrap();
    let start = read_example(&root().join(cases["start"].as_str().unwrap()));
    let cases = cases["cases"].as_array().unwrap();
    assert!(cases.len() > 100);
    for case in cases {
        let result = serde_json::from_value::<EditRequest>(case["request"].clone())
            .map_err(|error| error.to_string())
            .and_then(|request| apply(&start, &request).map_err(|error| error.to_string()));
        assert_eq!(
            result.is_ok(),
            case["accepted"].as_bool().unwrap(),
            "{}: {:?}",
            case["name"],
            result.err()
        );
    }
}

#[test]
fn no_edits_change_nothing() {
    assert_eq!(after(json!([])), example());
}

#[test]
fn rename_project() {
    assert_only(
        json!([{ "type": "renameProject", "name": "Spring launch" }]),
        |document| document.project.name = "Spring launch".into(),
    );
}

#[test]
fn set_sizes_replaces_the_whole_list() {
    assert_only(
        json!([{ "type": "setSizes", "sizes": [{ "id": "square", "width": 1080, "height": 1080 }] }]),
        |document| {
            document.project.sizes = vec![OutputSize {
                id: "square".into(),
                width: 1080,
                height: 1080,
            }]
        },
    );
}

#[test]
fn add_track_puts_it_at_its_place() {
    let new = json!({ "id": NEW, "kind": "footage", "name": "B-roll", "clips": [] });
    for index in 0..=3 {
        assert_only(
            json!([{ "type": "addTrack", "index": index, "track": new }]),
            |document| {
                let track = serde_json::from_value(new.clone()).unwrap();
                document.project.tracks.insert(index, track);
            },
        );
    }
}

#[test]
fn remove_track_takes_its_clips_with_it() {
    assert_only(
        json!([{ "type": "removeTrack", "trackId": FOOTAGE }]),
        |document| drop(document.project.tracks.remove(0)),
    );
}

#[test]
fn move_track_ends_up_at_the_place_named() {
    let order = |id: &str, index: u32| {
        let moved = after(json!([{ "type": "moveTrack", "trackId": id, "index": index }]));
        let names = moved
            .project
            .tracks
            .iter()
            .map(|track| track.id.0.to_string());
        names.collect::<Vec<_>>()
    };
    assert_eq!(order(FOOTAGE, 0), [FOOTAGE, GRAPHICS, MUSIC]);
    assert_eq!(order(FOOTAGE, 1), [GRAPHICS, FOOTAGE, MUSIC]);
    assert_eq!(order(FOOTAGE, 2), [GRAPHICS, MUSIC, FOOTAGE]);
    assert_eq!(order(MUSIC, 0), [MUSIC, FOOTAGE, GRAPHICS]);
}

#[test]
fn update_track_leaves_the_rest_as_it_is() {
    assert_only(
        json!([{ "type": "updateTrack", "trackId": FOOTAGE, "hidden": true }]),
        |document| document.project.tracks[0].hidden = true,
    );
    assert_only(
        json!([{ "type": "updateTrack", "trackId": MUSIC, "name": "Song", "muted": true }]),
        |document| {
            document.project.tracks[2].name = "Song".into();
            document.project.tracks[2].muted = true;
        },
    );
}

#[test]
fn add_media_and_take_it_off_again() {
    let item = json!({
        "id": NEW, "file": "media/interview.mp4", "kind": "video",
        "length": 900, "width": 1920, "height": 1080, "hasAudio": true,
    });
    let add = json!({ "type": "addMedia", "item": item });
    assert_only(json!([add]), |document| {
        let item = serde_json::from_value(item.clone()).unwrap();
        document.project.media.push(item);
    });
    assert_only(
        json!([add, { "type": "removeMedia", "mediaId": NEW }]),
        |_| {},
    );
}

#[test]
fn media_in_use_stays() {
    let still_used = "This file is still used in the project.";
    let remove = |id| json!({ "type": "removeMedia", "mediaId": id });
    let remove_clip = |id| json!({ "type": "removeClip", "clipId": id });
    assert_eq!(refusal(json!([remove(SONG_FILE)])), still_used);
    // The title's logo setting names the picture, also when no clip shows it.
    assert_eq!(
        refusal(json!([remove_clip(LOGO), remove(LOGO_FILE)])),
        still_used
    );
    // Once no clip shows the title, its settings no longer count.
    let all_gone = after(json!([
        remove_clip(LOGO),
        remove_clip(TITLE_CLIP),
        remove(LOGO_FILE)
    ]));
    assert_eq!(all_gone.project.media.len(), 2);
    // Nor do they once the value is back to a default without a picture.
    after(json!([
        remove_clip(LOGO),
        { "type": "resetGraphicValue", "graphicId": TITLE, "settingId": "logo" },
        remove(LOGO_FILE)
    ]));
}

#[test]
fn a_picture_that_a_default_or_a_matte_names_is_in_use() {
    let remove = json!([
        { "type": "removeClip", "clipId": TITLE_CLIP },
        { "type": "removeMedia", "mediaId": NEW }
    ]);
    let mut document = example();
    let mut item = document.project.media[2].clone();
    item.id = MediaId(Uuid::parse_str(NEW).unwrap());
    item.file = "media/other.png".into();
    document.project.media.push(item);
    apply(&document, &request(remove.clone())).unwrap();

    let wipe = GraphicId(Uuid::parse_str(WIPE).unwrap());
    let wipe = document.graphics.get_mut(&wipe).unwrap();
    wipe.settings.push(Setting {
        id: "picture".into(),
        label: "Picture".into(),
        group: SettingGroup::Other,
        kind: SettingKind::Image {
            default: Some("media/other.png".into()),
        },
    });
    // The transition of `LOGO` uses the wipe.
    let refused = apply(&document, &request(remove)).unwrap_err();
    assert_eq!(
        refused.to_string(),
        "This file is still used in the project."
    );
}

#[test]
fn add_and_remove_a_clip() {
    let new = json!({
        "id": NEW, "source": { "type": "media", "mediaId": FILM_FILE },
        "start": 200, "length": 60,
    });
    let add = json!({ "type": "addClip", "trackId": GRAPHICS, "clip": new });
    assert_only(json!([add]), |document| {
        let clip = serde_json::from_value(new.clone()).unwrap();
        document.project.tracks[1].clips.push(clip);
    });
    // The gap stays: no other clip moves.
    assert_only(
        json!([{ "type": "removeClip", "clipId": LOGO }]),
        |document| drop(document.project.tracks[0].clips.remove(1)),
    );
}

#[test]
fn move_a_clip_along_its_track_and_to_another() {
    assert_only(
        json!([{ "type": "moveClip", "clipId": TITLE_CLIP, "trackId": GRAPHICS, "start": 30 }]),
        |document| clip_mut(document, TITLE_CLIP).start = 30,
    );
    let moved = after(
        json!([{ "type": "moveClip", "clipId": TITLE_CLIP, "trackId": FOOTAGE, "start": 400 }]),
    );
    assert_eq!(clip_ids(track(&moved, FOOTAGE)), [FILM, LOGO, TITLE_CLIP]);
    assert!(track(&moved, GRAPHICS).clips.is_empty());
    let mut expected = clip(&example(), TITLE_CLIP).clone();
    expected.start = 400;
    assert_eq!(clip(&moved, TITLE_CLIP), &expected);
}

#[test]
fn trim_a_clip() {
    assert_only(
        json!([{ "type": "trimClip", "clipId": TITLE_CLIP, "start": 15, "length": 45, "trimStart": 20 }]),
        |document| {
            let clip = clip_mut(document, TITLE_CLIP);
            (clip.start, clip.length, clip.trim_start) = (15, 45, 20);
        },
    );
}

/// The table under `splitClip` in the format document.
#[test]
fn split_a_clip_as_the_table_says() {
    let mut document = example();
    let film = clip_mut(&mut document, FILM);
    (film.length, film.fade_in) = (30, 0);
    let before: Clip = serde_json::from_value(json!({
        "id": LOGO, "source": { "type": "media", "mediaId": LOGO_FILE },
        "start": 30, "length": 90, "trimStart": 10, "speedPercent": 150, "volumePercent": 70,
        "fadeIn": 40, "fadeOut": 12, "fit": "contain",
        "transitionIn": { "matte": WIPE, "length": 15 },
    }))
    .unwrap();
    *clip_mut(&mut document, LOGO) = before.clone();
    assert!(validate_project(&document.project).is_empty());

    let split = json!([{ "type": "splitClip", "clipId": LOGO, "at": 61, "newClipId": NEW }]);
    let split = apply(&document, &request(split)).unwrap();
    let first = Clip {
        length: 31,
        fade_in: 31,
        fade_out: 0,
        ..before.clone()
    };
    let second = Clip {
        id: ClipId(Uuid::parse_str(NEW).unwrap()),
        start: 61,
        length: 59,
        trim_start: 56,
        fade_in: 0,
        fade_out: 12,
        transition_in: None,
        ..before
    };
    assert_eq!(clip(&split, LOGO), &first);
    assert_eq!(clip(&split, NEW), &second);
    assert_eq!(clip_ids(track(&split, FOOTAGE)).len(), 3);
}

#[test]
fn a_split_shortens_a_fade_out_and_a_transition_to_their_parts() {
    let mut document = example();
    clip_mut(&mut document, FILM).length = 75;
    let logo = clip_mut(&mut document, LOGO);
    logo.fade_out = 60;
    let split = |at: u32| {
        let split = json!([{ "type": "splitClip", "clipId": LOGO, "at": at, "newClipId": NEW }]);
        apply(&document, &request(split)).unwrap()
    };
    // The clip lasts from 75 to 150, and its transition is 15 long.
    assert_eq!(clip(&split(120), NEW).fade_out, 30);
    assert_eq!(clip(&split(85), LOGO).transition_in.unwrap().length, 10);
    assert_eq!(clip(&split(90), LOGO).transition_in.unwrap().length, 15);
}

#[test]
fn a_split_far_along_a_fast_clip_does_not_overflow() {
    let mut document = example();
    let title = clip_mut(&mut document, TITLE_CLIP);
    (title.length, title.speed_percent) = (u32::MAX, 1000);
    let split = json!([{ "type": "splitClip", "clipId": TITLE_CLIP, "at": u32::MAX - 1, "newClipId": NEW }]);
    // The second part would begin ten times as far into the source as a frame number can say.
    let refused = apply(&document, &request(split)).unwrap_err();
    assert_eq!(
        refused.to_string(),
        "The clip runs too far into its source."
    );
}

#[test]
fn update_a_clip_leaves_the_rest_as_it_is() {
    assert_only(
        json!([{ "type": "updateClip", "clipId": TITLE_CLIP, "speedPercent": 150, "fadeOut": 20 }]),
        |document| {
            let clip = clip_mut(document, TITLE_CLIP);
            (clip.speed_percent, clip.fade_out) = (150, 20);
        },
    );
    assert_only(
        json!([{
            "type": "updateClip", "clipId": TITLE_CLIP,
            "volumePercent": 5, "fadeIn": 6, "fit": "contain",
        }]),
        |document| {
            let clip = clip_mut(document, TITLE_CLIP);
            (clip.volume_percent, clip.fade_in, clip.fit) = (5, 6, Fit::Contain);
        },
    );
}

#[test]
fn set_change_and_remove_a_transition() {
    let set = |transition: Value| {
        json!([
            { "type": "trimClip", "clipId": FILM, "start": 0, "length": 75, "trimStart": 15 },
            { "type": "setTransition", "clipId": LOGO, "transition": transition },
        ])
    };
    let matte = GraphicId(Uuid::parse_str(TITLE).unwrap());
    let changed = after(set(json!({ "matte": TITLE, "length": 20 })));
    assert_eq!(
        clip(&changed, LOGO).transition_in,
        Some(Transition { matte, length: 20 })
    );
    assert_eq!(clip(&after(set(json!(null))), LOGO).transition_in, None);
}

#[test]
fn point_a_clip_at_another_graphic() {
    let graphic_id = GraphicId(Uuid::parse_str(WIPE).unwrap());
    assert_only(
        json!([{ "type": "setClipGraphic", "clipId": TITLE_CLIP, "graphicId": WIPE }]),
        |document| clip_mut(document, TITLE_CLIP).source = ClipSource::Graphic { graphic_id },
    );
}

#[test]
fn a_value_set_by_hand_is_marked_and_a_reset_clears_the_mark() {
    let set = json!({
        "type": "setGraphicValue", "graphicId": TITLE, "settingId": "accent", "value": "#00FF00",
    });
    let changed = after(json!([set]));
    let accent = SettingValue::Text("#00FF00".into());
    assert_eq!(title(&changed).values["accent"], accent);
    assert!(title(&changed).edited_by_hand.contains("accent"));
    assert_eq!(changed.project, example().project);

    let reset = json!({ "type": "resetGraphicValue", "graphicId": TITLE, "settingId": "accent" });
    assert_only(json!([set, reset]), |_| {});
    let reset =
        json!([{ "type": "resetGraphicValue", "graphicId": TITLE, "settingId": "headline" }]);
    let reset = after(reset);
    assert!(!title(&reset).values.contains_key("headline"));
    assert!(!title(&reset).edited_by_hand.contains("headline"));
    assert!(title(&reset).edited_by_hand.contains("size"));
}

#[test]
fn only_the_end_of_a_request_has_to_keep_the_rules() {
    // The film slides onto the logo's place while the logo is still there.
    let film_first = json!([
        { "type": "setTransition", "clipId": LOGO, "transition": null },
        { "type": "moveClip", "clipId": FILM, "trackId": FOOTAGE, "start": 75 },
        { "type": "moveClip", "clipId": LOGO, "trackId": FOOTAGE, "start": 0 },
    ]);
    let swapped = after(film_first.clone());
    assert_eq!(clip(&swapped, FILM).start, 75);
    assert_eq!(clip(&swapped, LOGO).start, 0);
    // The same edits without the last one are refused.
    let mut without_the_last = film_first;
    without_the_last.as_array_mut().unwrap().pop();
    assert_eq!(refusal(without_the_last), "This clip overlaps another.");

    // A value that does not fit, replaced by one that does.
    let set = |value: &str| {
        json!({
            "type": "setGraphicValue", "graphicId": TITLE, "settingId": "headline", "value": value,
        })
    };
    let too_long = "x".repeat(81);
    after(json!([set(&too_long), set("Short")]));
    assert_eq!(refusal(json!([set(&too_long)])), "This text is too long.");
}

#[test]
fn one_bad_edit_refuses_the_whole_request() {
    let document = example();
    let edits = json!([
        { "type": "renameProject", "name": "Changed" },
        { "type": "removeClip", "clipId": NEW },
    ]);
    assert!(apply(&document, &request(edits)).is_err());
    assert_eq!(document, example());
}

/// Each refusal that the format document names, with what the user reads.
#[test]
fn every_refusal_says_why() {
    let gone = "What you tried to change is no longer there.";
    let no_place = "There is no such place for a track.";
    let twice = "This id is used more than once.";
    let transition_length = "A transition must be at least one frame and no longer than its clip.";
    let transition = |id, length| {
        json!({
            "type": "setTransition", "clipId": id,
            "transition": { "matte": WIPE, "length": length },
        })
    };
    let update = |id, field: &str, value: u32| {
        let mut edit = json!({ "type": "updateClip", "clipId": id });
        edit[field] = json!(value);
        edit
    };
    let move_to = |id, track, start: u32| json!({ "type": "moveClip", "clipId": id, "trackId": track, "start": start });
    let trim = |id, start: u32, length: u32, trim_start: u32| {
        json!({
            "type": "trimClip", "clipId": id,
            "start": start, "length": length, "trimStart": trim_start,
        })
    };
    let split =
        |id, at: u32, new| json!({ "type": "splitClip", "clipId": id, "at": at, "newClipId": new });
    let new_track = |id| json!({ "id": id, "kind": "sound", "name": "", "clips": [] });
    let item = |id, file: &str, length: u32| {
        json!({
            "type": "addMedia",
            "item": { "id": id, "file": file, "kind": "video", "length": length, "hasAudio": true },
        })
    };
    let new_clip = |id, track, media| {
        json!({
            "type": "addClip", "trackId": track,
            "clip": {
                "id": id, "source": { "type": "media", "mediaId": media },
                "start": 500, "length": 10,
            },
        })
    };
    let value = |graphic, setting: &str, value: Value| {
        json!({
            "type": "setGraphicValue",
            "graphicId": graphic, "settingId": setting, "value": value,
        })
    };

    let cases = [
        (
            json!({ "type": "setSizes", "sizes": [] }),
            "A project needs at least one size.",
        ),
        (
            json!({ "type": "setSizes", "sizes": [{ "id": "a", "width": 17, "height": 16 }] }),
            "Width and height must be even numbers from 16 to 8192.",
        ),
        (
            json!({ "type": "addTrack", "index": 4, "track": new_track(NEW) }),
            no_place,
        ),
        (
            json!({ "type": "addTrack", "index": 0, "track": new_track(MUSIC) }),
            twice,
        ),
        (json!({ "type": "removeTrack", "trackId": NEW }), gone),
        (
            json!({ "type": "moveTrack", "trackId": NEW, "index": 0 }),
            gone,
        ),
        (
            json!({ "type": "moveTrack", "trackId": FOOTAGE, "index": 3 }),
            no_place,
        ),
        (
            json!({ "type": "updateTrack", "trackId": NEW, "muted": true }),
            gone,
        ),
        (item(FILM_FILE, "media/a.mp4", 5), twice),
        (
            item(NEW, "a.mp4", 5),
            "The file must be inside the project's media folder.",
        ),
        (
            item(NEW, "media/../a.mp4", 5),
            "The file must be inside the project's media folder.",
        ),
        (item(NEW, "media/a.mp4", 0), "This file has no length."),
        (json!({ "type": "removeMedia", "mediaId": NEW }), gone),
        (
            json!({ "type": "removeMedia", "mediaId": SONG_FILE }),
            "This file is still used in the project.",
        ),
        (new_clip(NEW, NEW_2, FILM_FILE), gone),
        (new_clip(SONG, MUSIC, FILM_FILE), twice),
        (
            new_clip(NEW, FOOTAGE, NEW_2),
            "The file this clip uses is not in the project.",
        ),
        (
            new_clip(NEW, FOOTAGE, SONG_FILE),
            "Sounds go on a sound track.",
        ),
        (new_clip(NEW, MUSIC, LOGO_FILE), "This file has no sound."),
        (json!({ "type": "removeClip", "clipId": NEW }), gone),
        (
            json!({ "type": "removeClip", "clipId": FILM }),
            "A transition needs a clip just before it.",
        ),
        (move_to(NEW, FOOTAGE, 0), gone),
        (move_to(FILM, NEW, 0), gone),
        (
            move_to(TITLE_CLIP, MUSIC, 500),
            "A graphic cannot go on a sound track.",
        ),
        (
            move_to(TITLE_CLIP, FOOTAGE, 30),
            "This clip overlaps another.",
        ),
        (
            move_to(LOGO, FOOTAGE, 80),
            "Clips may only overlap by the length of the transition.",
        ),
        (
            move_to(TITLE_CLIP, GRAPHICS, u32::MAX - 5),
            "The clip ends too far along the timeline.",
        ),
        (trim(NEW, 0, 5, 0), gone),
        (trim(TITLE_CLIP, 0, 0, 0), "A clip cannot be empty."),
        (
            trim(SONG, 0, 150, 151),
            "The clip runs past the end of its file.",
        ),
        (trim(SONG, 0, 40, 0), "The fades are longer than the clip."),
        (split(NEW, 5, NEW_2), gone),
        (split(SONG, 0, NEW), "A clip can only be split inside it."),
        (split(SONG, 150, NEW), "A clip can only be split inside it."),
        (split(SONG, 50, FILM), twice),
        (split(SONG, 50, SONG), twice),
        // Inside the overlap, the film would lie over both parts.
        (
            split(LOGO, 80, NEW),
            "Clips may only overlap by the length of the transition.",
        ),
        (update(NEW, "fadeIn", 1), gone),
        (
            update(SONG, "speedPercent", 9),
            "Speed must be from 10% to 1000%.",
        ),
        (
            update(SONG, "speedPercent", 201),
            "The clip runs past the end of its file.",
        ),
        (
            update(SONG, "volumePercent", 201),
            "Volume can be 200% at most.",
        ),
        (
            update(SONG, "fadeIn", 151),
            "The fade is longer than the clip.",
        ),
        (transition(NEW, 5), gone),
        (
            transition(FILM, 5),
            "A transition needs a clip just before it.",
        ),
        (transition(LOGO, 0), transition_length),
        (transition(LOGO, 76), transition_length),
        (
            transition(LOGO, 14),
            "Clips may only overlap by the length of the transition.",
        ),
        (
            transition(SONG, 5),
            "Sound cannot have a transition. Use a fade.",
        ),
        (
            json!({ "type": "setTransition", "clipId": LOGO, "transition": null }),
            "This clip overlaps another.",
        ),
        (
            json!({ "type": "setClipGraphic", "clipId": NEW, "graphicId": WIPE }),
            gone,
        ),
        (
            json!({ "type": "setClipGraphic", "clipId": FILM, "graphicId": WIPE }),
            "This clip does not show a graphic.",
        ),
        (value(NEW, "headline", json!("Hi")), gone),
        (value(TITLE, "subline", json!("Hi")), gone),
        (
            value(TITLE, "headline", json!(5)),
            "This is the wrong kind of value for this setting.",
        ),
        (
            value(TITLE, "size", json!(201)),
            "This number is outside what is allowed.",
        ),
        (
            value(TITLE, "accent", json!("red")),
            "A colour is written as #RRGGBB or #RRGGBBAA.",
        ),
        (
            value(TITLE, "align", json!("right")),
            "This is not one of the choices.",
        ),
        (
            value(TITLE, "logo", json!("../logo.png")),
            "The picture must be a file inside the project.",
        ),
        (
            json!({ "type": "resetGraphicValue", "graphicId": NEW, "settingId": "size" }),
            gone,
        ),
        (
            json!({ "type": "resetGraphicValue", "graphicId": TITLE, "settingId": "subline" }),
            gone,
        ),
    ];
    for (edit, sentence) in cases {
        assert_eq!(refusal(json!([edit])), sentence, "{edit}");
    }
}
