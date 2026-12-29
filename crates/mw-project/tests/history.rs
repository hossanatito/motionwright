//! Undo and redo, by hand and with thousands of random requests.

mod common;

use std::collections::BTreeSet;
use std::sync::Arc;

use common::*;
use mw_project::*;
use serde_json::json;
use uuid::Uuid;

fn rename(name: &str) -> EditRequest {
    let mut request = request(json!([{ "type": "renameProject", "name": name }]));
    request.label = format!("Rename to {name}");
    request
}

#[test]
fn undo_and_redo_go_through_the_steps() {
    let mut history = History::new(example());
    assert!(history.apply(&rename("A")).unwrap());
    assert!(history.apply(&rename("B")).unwrap());
    assert_eq!(history.undo_label(), Some("Rename to B"));
    assert_eq!(history.redo_label(), None);

    assert!(history.undo());
    assert_eq!(history.present().project.name, "A");
    assert_eq!(history.undo_label(), Some("Rename to A"));
    assert_eq!(history.redo_label(), Some("Rename to B"));

    assert!(history.undo());
    assert_eq!(**history.present(), example());
    assert!(!history.undo(), "there is nothing left to undo");
    assert_eq!(**history.present(), example());

    assert!(history.redo());
    assert!(history.redo());
    assert_eq!(history.present().project.name, "B");
    assert!(!history.redo(), "there is nothing left to redo");
    assert_eq!(history.present().project.name, "B");
}

#[test]
fn a_new_step_ends_what_could_be_redone() {
    let mut history = History::new(example());
    history.apply(&rename("A")).unwrap();
    history.undo();
    history.apply(&rename("B")).unwrap();
    assert_eq!(history.redo_label(), None);
    assert!(!history.redo());
    assert_eq!(history.present().project.name, "B");
}

#[test]
fn no_edits_and_refused_edits_are_no_step() {
    let mut history = History::new(example());
    history.apply(&rename("A")).unwrap();
    history.undo();
    assert!(!history.apply(&request(json!([]))).unwrap());
    let gone = request(json!([{ "type": "removeClip", "clipId": Uuid::from_u128(1) }]));
    assert!(history.apply(&gone).is_err());
    assert_eq!(history.undo_label(), None);
    assert_eq!(history.redo_label(), Some("Rename to A"));
    assert_eq!(**history.present(), example());
}

#[test]
fn the_last_200_steps_can_be_undone() {
    let mut history = History::new(example());
    for number in 1..=250 {
        history.apply(&rename(&number.to_string())).unwrap();
    }
    let mut undone = 0;
    while history.undo() {
        undone += 1;
    }
    assert_eq!(undone, 200);
    assert_eq!(history.present().project.name, "50");
}

fn new_graphic() -> Graphic {
    let mut graphic = example().graphics.into_values().next().unwrap();
    graphic.id = GraphicId(Uuid::from_u128(7));
    graphic
}

#[test]
fn a_graphic_added_with_its_clip_is_one_step() {
    let mut history = History::new(example());
    let id = new_graphic().id;
    let clip = json!([{
        "type": "addClip", "trackId": GRAPHICS,
        "clip": {
            "id": Uuid::from_u128(8), "source": { "type": "graphic", "graphicId": id },
            "start": 300, "length": 90,
        },
    }]);
    let nowhere =
        json!([{ "type": "addClip", "trackId": Uuid::from_u128(9), "clip": clip[0]["clip"] }]);
    assert!(
        history
            .add_graphic_with(new_graphic(), &request(nowhere))
            .is_err()
    );
    assert_eq!(**history.present(), example());

    history
        .add_graphic_with(new_graphic(), &request(clip))
        .unwrap();
    let added = history.present().clone();
    assert!(added.graphics.contains_key(&id));
    assert_eq!(added.project.tracks[1].clips.len(), 2);
    assert!(history.undo());
    assert_eq!(**history.present(), example());
    assert!(history.redo());
    assert_eq!(*history.present(), added);
}

/// A copy is made before the edit that uses it, so undoing that edit may not take it away, nor
/// may making it end what can be redone.
#[test]
fn a_graphic_added_without_a_step_is_there_before_and_after_every_step() {
    let mut history = History::new(example());
    history.apply(&rename("A")).unwrap();
    history.apply(&rename("B")).unwrap();
    history.undo();
    history.add_graphic(new_graphic());
    let id = new_graphic().id;
    assert_eq!(history.undo_label(), Some("Rename to A"));
    assert_eq!(history.redo_label(), Some("Rename to B"));
    assert_eq!(history.present().project.name, "A");
    assert!(history.present().graphics.contains_key(&id));
    history.redo();
    assert_eq!(history.present().project.name, "B");
    assert!(history.present().graphics.contains_key(&id));
    history.undo();
    history.undo();
    assert_eq!(history.present().project, example().project);
    assert!(history.present().graphics.contains_key(&id));
}

/// Makes requests that are often accepted: they name what is there, and use small numbers.
struct Requests {
    random: fastrand::Rng,
    next_id: u128,
}

impl Requests {
    fn new_id(&mut self) -> Uuid {
        self.next_id += 1;
        Uuid::from_u128(self.next_id)
    }

    fn number(&mut self, below: u32) -> u32 {
        self.random.u32(..below)
    }

    /// A thing or nothing, for the fields that may be left out.
    fn maybe<T>(&mut self, value: T) -> Option<T> {
        self.random.bool().then_some(value)
    }

    fn track(&mut self, document: &Document) -> Option<TrackId> {
        Some(self.random.choice(&document.project.tracks)?.id)
    }

    fn clip<'a>(&mut self, document: &'a Document) -> Option<&'a Clip> {
        let tracks = document.project.tracks.iter();
        self.random
            .choice(tracks.flat_map(|track| &track.clips).collect::<Vec<_>>())
    }

    fn graphic<'a>(&mut self, document: &'a Document) -> &'a Graphic {
        let graphics = self
            .random
            .choice(document.graphics.values().collect::<Vec<_>>());
        graphics.unwrap()
    }

    fn new_clip(&mut self, document: &Document) -> Option<Clip> {
        let source = if self.random.bool() {
            let graphic_id = self.graphic(document).id;
            ClipSource::Graphic { graphic_id }
        } else {
            let media_id = self.random.choice(&document.project.media)?.id;
            ClipSource::Media { media_id }
        };
        let length = 1 + self.number(100);
        Some(Clip {
            id: ClipId(self.new_id()),
            source,
            start: self.number(5000),
            length,
            trim_start: self.number(20),
            speed_percent: 10 + self.number(200),
            volume_percent: self.number(201),
            fade_in: self.number(length / 2 + 1),
            fade_out: self.number(length / 2 + 1),
            fit: self.random.choice([Fit::Cover, Fit::Contain])?,
            transition_in: None,
        })
    }

    fn value(&mut self, setting: &Setting) -> SettingValue {
        let number = self.number(200);
        match &setting.kind {
            SettingKind::Number { .. } => SettingValue::Number(f64::from(number) / 4.0),
            SettingKind::Toggle { .. } => SettingValue::Toggle(self.random.bool()),
            SettingKind::Colour { .. } => SettingValue::Text(format!("#0000{number:02X}")),
            SettingKind::Choice { options, .. } => {
                SettingValue::Text(self.random.choice(options).unwrap().value.clone())
            }
            SettingKind::Image { .. } => SettingValue::Text("media/logo.png".into()),
            SettingKind::Text { .. } | SettingKind::Font { .. } => {
                SettingValue::Text(format!("Text {number} 🎬"))
            }
        }
    }

    /// One edit of any kind, or nothing if there is nothing to use it on.
    fn edit(&mut self, document: &Document) -> Option<Edit> {
        let project = &document.project;
        let places = project.tracks.len() as u32;
        Some(match self.number(18) {
            0 => Edit::RenameProject {
                name: format!("Name {}", self.number(1000)),
            },
            1 => Edit::SetSizes {
                sizes: vec![OutputSize {
                    id: "a".into(),
                    width: 16 + 2 * self.number(1000),
                    height: 1080,
                }],
            },
            2 => {
                let kinds = [TrackKind::Graphics, TrackKind::Footage, TrackKind::Sound];
                let kind = self.random.choice(kinds)?;
                let clip = self.new_clip(document);
                Edit::AddTrack {
                    index: self.number(places + 1),
                    track: Track {
                        id: TrackId(self.new_id()),
                        kind,
                        name: "New".into(),
                        muted: self.random.bool(),
                        hidden: self.random.bool(),
                        clips: self.maybe(clip).flatten().into_iter().collect(),
                    },
                }
            }
            3 => Edit::RemoveTrack {
                track_id: self.track(document)?,
            },
            4 => Edit::MoveTrack {
                track_id: self.track(document)?,
                index: self.number(places),
            },
            5 => Edit::UpdateTrack {
                track_id: self.track(document)?,
                name: self.maybe("Other".into()),
                muted: self.maybe(true),
                hidden: self.maybe(false),
            },
            6 => {
                let kinds = [MediaKind::Video, MediaKind::Audio, MediaKind::Image];
                Edit::AddMedia {
                    item: MediaItem {
                        id: MediaId(self.new_id()),
                        file: format!("media/{}.mp4", self.next_id),
                        kind: self.random.choice(kinds)?,
                        length: Some(300 + self.number(1000)),
                        width: self.maybe(1920),
                        height: self.maybe(1080),
                        has_audio: self.random.bool(),
                    },
                }
            }
            7 => Edit::RemoveMedia {
                media_id: self.random.choice(&project.media)?.id,
            },
            8 | 9 => Edit::AddClip {
                track_id: self.track(document)?,
                clip: self.new_clip(document)?,
            },
            10 => Edit::RemoveClip {
                clip_id: self.clip(document)?.id,
            },
            11 => Edit::MoveClip {
                clip_id: self.clip(document)?.id,
                track_id: self.track(document)?,
                start: self.number(5000),
            },
            12 => {
                let clip = self.clip(document)?;
                Edit::TrimClip {
                    clip_id: clip.id,
                    start: clip.start + self.number(10),
                    length: clip.length.saturating_sub(self.number(10)),
                    trim_start: clip.trim_start + self.number(10),
                }
            }
            13 => {
                let clip = self.clip(document)?;
                Edit::SplitClip {
                    clip_id: clip.id,
                    at: clip.start + self.number(clip.length),
                    new_clip_id: ClipId(self.new_id()),
                }
            }
            14 => {
                let (fade_in, fade_out) = (self.number(20), self.number(20));
                let (speed, volume) = (10 + self.number(200), self.number(201));
                Edit::UpdateClip {
                    clip_id: self.clip(document)?.id,
                    speed_percent: self.maybe(speed),
                    volume_percent: self.maybe(volume),
                    fade_in: self.maybe(fade_in),
                    fade_out: self.maybe(fade_out),
                    fit: self.maybe(Fit::Contain),
                }
            }
            15 => {
                let transition = Transition {
                    matte: self.graphic(document).id,
                    length: 1 + self.number(20),
                };
                Edit::SetTransition {
                    clip_id: self.clip(document)?.id,
                    transition: self.maybe(transition),
                }
            }
            16 => Edit::SetClipGraphic {
                clip_id: self.clip(document)?.id,
                graphic_id: self.graphic(document).id,
            },
            _ => {
                let graphic = self.graphic(document);
                let (graphic_id, setting) = (graphic.id, self.random.choice(&graphic.settings)?);
                let setting_id = setting.id.clone();
                if self.random.bool() {
                    let value = self.value(setting);
                    Edit::SetGraphicValue {
                        graphic_id,
                        setting_id,
                        value,
                    }
                } else {
                    Edit::ResetGraphicValue {
                        graphic_id,
                        setting_id,
                    }
                }
            }
        })
    }

    /// A request of one to three edits that the document accepts. Later edits may use what
    /// earlier ones made.
    fn valid(&mut self, document: &Document) -> (EditRequest, Document) {
        loop {
            let mut request = EditRequest {
                label: format!("Step {}", self.next_id),
                edits: Vec::new(),
            };
            let mut after = document.clone();
            for _ in 0..=self.number(3) {
                let edit = self.edit(&after);
                let mut longer = request.clone();
                longer.edits.extend(edit);
                if let Ok(next) = apply(document, &longer) {
                    (request, after) = (longer, next);
                }
            }
            if !request.edits.is_empty() {
                return (request, after);
            }
        }
    }
}

/// Every random request must be undone and redone exactly. `part` seeds the requests, so a
/// failure comes back each time. The parts run side by side.
fn random_requests(part: u64) {
    const REQUESTS: usize = 2500;
    let mut requests = Requests {
        random: fastrand::Rng::with_seed(part),
        next_id: 0,
    };
    let mut history = History::new(example());
    // Every document so far, the present one last.
    let mut documents = vec![Arc::new(example())];
    let mut kinds = BTreeSet::new();

    for number in 1..=REQUESTS {
        let before = history.present().clone();
        let (request, after) = requests.valid(&before);
        for edit in &request.edits {
            let edit = serde_json::to_value(edit).unwrap();
            kinds.insert(edit["type"].as_str().unwrap().to_owned());
        }
        assert!(history.apply(&request).unwrap());
        assert_eq!(**history.present(), after, "{request:?}");
        assert!(history.undo());
        assert_eq!(*history.present(), before, "undo of {request:?}");
        assert!(history.redo());
        assert_eq!(**history.present(), after, "redo of {request:?}");
        assert!(validate_project(&after.project).is_empty());
        documents.push(Arc::new(after));

        // From time to time, all the way back and forth again.
        if number % 500 == 0 {
            for expected in documents.iter().rev().skip(1).take(200) {
                assert!(history.undo());
                assert_eq!(history.present(), expected);
            }
            assert!(!history.undo());
            for expected in &documents[documents.len() - 200..] {
                assert!(history.redo());
                assert_eq!(history.present(), expected);
            }
            assert!(!history.redo());
        }
    }
    assert_eq!(kinds.len(), 18, "every kind of edit was tried: {kinds:?}");
}

#[test]
fn random_requests_are_undone_exactly_part_1() {
    random_requests(1);
}

#[test]
fn random_requests_are_undone_exactly_part_2() {
    random_requests(2);
}

#[test]
fn random_requests_are_undone_exactly_part_3() {
    random_requests(3);
}

#[test]
fn random_requests_are_undone_exactly_part_4() {
    random_requests(4);
}
