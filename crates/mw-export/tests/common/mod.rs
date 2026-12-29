//! What the tests share: a project to put clips in.
#![allow(dead_code, reason = "not every test file uses all of it")]

use std::collections::{BTreeMap, BTreeSet};

use mw_project::*;
use uuid::Uuid;

/// A project of 320×180 that is only in memory.
pub struct Film {
    pub document: Document,
}

impl Film {
    pub fn new() -> Film {
        Film {
            document: Document {
                project: Project {
                    format_version: FORMAT_VERSION,
                    id: ProjectId(Uuid::new_v4()),
                    name: "My film".into(),
                    frame_rate: FrameRate::default(),
                    sizes: vec![OutputSize {
                        id: "16x9".into(),
                        width: 320,
                        height: 180,
                    }],
                    tracks: Vec::new(),
                    media: Vec::new(),
                },
                graphics: BTreeMap::new(),
            },
        }
    }

    pub fn track(&mut self, kind: TrackKind, clips: Vec<Clip>) {
        self.document.project.tracks.push(Track {
            id: TrackId(Uuid::new_v4()),
            kind,
            name: "Track".into(),
            muted: false,
            hidden: false,
            clips,
        });
    }

    /// Adds the file that a source names, unless it is there or names a graphic.
    pub fn media(&mut self, source: ClipSource, kind: MediaKind) {
        let ClipSource::Media { media_id: id } = source else {
            return;
        };
        let media = &mut self.document.project.media;
        if media.iter().any(|item| item.id == id) {
            return;
        }
        media.push(MediaItem {
            id,
            file: format!("media/{}.mp4", media.len()),
            kind,
            length: None,
            width: Some(320),
            height: Some(180),
            has_audio: kind != MediaKind::Image,
        });
    }

    pub fn video(&mut self, length: Frames) -> ClipSource {
        let source = ClipSource::Media {
            media_id: MediaId(Uuid::new_v4()),
        };
        self.media(source, MediaKind::Video);
        self.document.project.media.last_mut().unwrap().length = Some(length);
        source
    }

    /// Adds the graphic that a source names, unless it is there or names a file.
    pub fn graphic(&mut self, source: ClipSource, length: Frames) {
        let ClipSource::Graphic { graphic_id: id } = source else {
            return;
        };
        self.document.graphics.entry(id).or_insert(Graphic {
            format_version: FORMAT_VERSION,
            id,
            name: "Title".into(),
            engine: EngineRef {
                id: "fake".into(),
                version: "1.0.0".into(),
            },
            length,
            settings: Vec::new(),
            values: BTreeMap::new(),
            edited_by_hand: BTreeSet::new(),
        });
    }

    pub fn new_graphic(&mut self, length: Frames) -> ClipSource {
        let source = ClipSource::Graphic {
            graphic_id: GraphicId(Uuid::new_v4()),
        };
        self.graphic(source, length);
        source
    }
}

pub fn clip(source: ClipSource, start: Frames, length: Frames) -> Clip {
    Clip {
        id: ClipId(Uuid::new_v4()),
        source,
        start,
        length,
        trim_start: 0,
        speed_percent: 100,
        volume_percent: 100,
        fade_in: 0,
        fade_out: 0,
        fit: Fit::Cover,
        transition_in: None,
    }
}

pub trait Revealed {
    fn revealed_by(self, matte: ClipSource, length: Frames) -> Self;
}

impl Revealed for Clip {
    fn revealed_by(mut self, matte: ClipSource, length: Frames) -> Clip {
        let ClipSource::Graphic { graphic_id: matte } = matte else {
            panic!("a matte is a graphic");
        };
        self.transition_in = Some(Transition { matte, length });
        self
    }
}
