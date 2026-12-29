//! What is seen and heard at every frame of the timeline. Nothing here looks at a file.

use mw_project::{
    Clip, ClipId, ClipSource, Document, Fit, FrameRate, Frames, Graphic, GraphicId, MediaId,
    MediaItem, MediaKind, Track, TrackKind,
};

use crate::timing::{fade, source_frame};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Size {
    pub width: u32,
    pub height: u32,
}

/// Everything an export needs to know of a project. Later edits do not change it.
#[derive(Debug, Clone, PartialEq)]
pub struct ExportPlan {
    /// 1 for the project's own size, or 2 for twice it. `export` refuses any other.
    pub scale: u32,
    /// The project's own size. The MP4 has `scale` times as many pixels each way.
    pub size: Size,
    pub frame_rate: FrameRate,
    /// Where the last clip ends, on any track.
    pub length: Frames,
    /// The pictures, from the back to the front.
    pub layers: Vec<Layer>,
    pub sounds: Vec<SoundPiece>,
    /// The graphics that are seen, each once.
    pub graphics: Vec<Graphic>,
    /// The files that are seen or heard, each once.
    pub media: Vec<MediaItem>,
    /// Clips whose source is not in the project.
    pub missing: Vec<Missing>,
}

/// A clip that cannot be shown, because the graphic or the matte it names is not there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Missing {
    pub clip: ClipId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Source {
    Media(MediaId),
    Graphic(GraphicId),
}

/// The picture of one clip.
#[derive(Debug, Clone, PartialEq)]
pub struct Layer {
    pub clip: Clip,
    pub source: Source,
    /// The graphic's own length. Media have none here: a clip does not run past its file.
    pub source_length: Option<Frames>,
    /// How many frames the last one is held for after the clip's end, under the transition of a
    /// clip that only touches this one.
    pub hold: Frames,
    pub matte: Option<Matte>,
}

/// What reveals a clip over the one before it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Matte {
    pub graphic: GraphicId,
    /// The matte graphic's own length.
    pub graphic_length: Frames,
    /// How many frames the transition lasts.
    pub length: Frames,
}

/// What a layer shows at one frame of the timeline.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Shown {
    pub clip: ClipId,
    pub source: Source,
    pub source_frame: Frames,
    /// What the fades leave of the picture, 0 to 1.
    pub opacity: f64,
    /// The matte, and which frame of it.
    pub matte: Option<(GraphicId, Frames)>,
}

/// The sound of one clip.
#[derive(Debug, Clone, PartialEq)]
pub struct SoundPiece {
    pub clip: Clip,
    pub media: MediaId,
    /// How many frames of its beginning overlap the clip before it.
    pub overlap_in: Frames,
    /// How many frames of its end overlap the clip after it.
    pub overlap_out: Frames,
}

/// Works out what an export has to do. It looks at nothing but the document.
pub fn plan(document: &Document, scale: u32) -> ExportPlan {
    let project = &document.project;
    // The app makes projects with one size, and the file rules ask for at least one.
    let size = project.sizes.first();
    let mut plan = ExportPlan {
        scale,
        size: size.map_or(
            Size {
                width: 0,
                height: 0,
            },
            |size| Size {
                width: size.width,
                height: size.height,
            },
        ),
        frame_rate: project.frame_rate,
        length: 0,
        layers: Vec::new(),
        sounds: Vec::new(),
        graphics: Vec::new(),
        media: Vec::new(),
        missing: Vec::new(),
    };
    for track in &project.tracks {
        plan.add_track(document, track);
    }
    plan
}

impl ExportPlan {
    /// What is seen at a frame of the timeline, from the back to the front.
    pub fn shown(&self, frame: Frames) -> Vec<Shown> {
        let layers = self.layers.iter();
        layers.filter_map(|layer| layer.shown(frame)).collect()
    }

    /// The size of the MP4's picture.
    pub fn pixels(&self) -> Size {
        Size {
            width: self.size.width * self.scale,
            height: self.size.height * self.scale,
        }
    }

    fn add_track(&mut self, document: &Document, track: &Track) {
        let mut clips = Vec::from_iter(&track.clips);
        // A clip is seen over the one before it, which it may overlap.
        clips.sort_by_key(|clip| clip.start);
        for (index, clip) in clips.iter().enumerate() {
            self.length = self.length.max(end(clip));
            let before = index.checked_sub(1).map(|index| clips[index]);
            let after = clips.get(index + 1).copied();
            if track.kind != TrackKind::Sound && !track.hidden {
                self.add_layer(document, clip, after);
            }
            if !track.muted {
                self.add_sound(document, clip, before, after);
            }
        }
    }

    fn add_layer(&mut self, document: &Document, clip: &Clip, after: Option<&Clip>) {
        let (source, source_length) = match clip.source {
            ClipSource::Media { media_id } => {
                let Some(item) = media_of(document, media_id) else {
                    return self.missing.push(Missing { clip: clip.id });
                };
                if item.kind == MediaKind::Audio {
                    return;
                }
                self.need_media(item);
                (Source::Media(media_id), None)
            }
            ClipSource::Graphic { graphic_id } => {
                let Some(length) = self.need_graphic(document, graphic_id) else {
                    return self.missing.push(Missing { clip: clip.id });
                };
                (Source::Graphic(graphic_id), Some(length))
            }
        };
        let matte = match clip.transition_in {
            None => None,
            Some(transition) => {
                let Some(graphic_length) = self.need_graphic(document, transition.matte) else {
                    return self.missing.push(Missing { clip: clip.id });
                };
                Some(Matte {
                    graphic: transition.matte,
                    graphic_length,
                    length: transition.length,
                })
            }
        };
        let touched_by = after.filter(|after| after.start == end(clip));
        let hold = touched_by.and_then(|after| after.transition_in);
        self.layers.push(Layer {
            clip: clip.clone(),
            source,
            source_length,
            hold: hold.map_or(0, |transition| transition.length),
            matte,
        });
    }

    fn add_sound(
        &mut self,
        document: &Document,
        clip: &Clip,
        before: Option<&Clip>,
        after: Option<&Clip>,
    ) {
        let ClipSource::Media { media_id } = clip.source else {
            return;
        };
        let item = media_of(document, media_id).filter(|item| item.has_audio);
        let (Some(item), true) = (item, clip.volume_percent > 0) else {
            return;
        };
        self.need_media(item);
        self.sounds.push(SoundPiece {
            clip: clip.clone(),
            media: media_id,
            overlap_in: before.map_or(0, |before| end(before).saturating_sub(clip.start)),
            overlap_out: after.map_or(0, |after| end(clip).saturating_sub(after.start)),
        });
    }

    fn need_media(&mut self, item: &MediaItem) {
        if self.media.iter().all(|known| known.id != item.id) {
            self.media.push(item.clone());
        }
    }

    /// The answer is the graphic's length, or nothing if it is not there.
    fn need_graphic(&mut self, document: &Document, id: GraphicId) -> Option<Frames> {
        let graphic = document.graphics.get(&id)?;
        if self.graphics.iter().all(|known| known.id != id) {
            self.graphics.push(graphic.clone());
        }
        Some(graphic.length)
    }
}

fn media_of(document: &Document, id: MediaId) -> Option<&MediaItem> {
    document.project.media.iter().find(|item| item.id == id)
}

/// The first frame after a clip.
fn end(clip: &Clip) -> Frames {
    clip.start.saturating_add(clip.length)
}

impl Layer {
    /// The first frame of the timeline that does not show it any more.
    pub fn end(&self) -> Frames {
        end(&self.clip).saturating_add(self.hold)
    }

    /// What it shows at a frame of the timeline, if it is seen then.
    pub fn shown(&self, frame: Frames) -> Option<Shown> {
        if !(self.clip.start..self.end()).contains(&frame) {
            return None;
        }
        // While it is held, it looks as it did on its own last frame.
        let i = (frame - self.clip.start).min(self.clip.length - 1);
        let last = self.source_length.map_or(u64::from(Frames::MAX), |length| {
            u64::from(length.saturating_sub(1))
        });
        let matte = self.matte.filter(|matte| i < matte.length);
        Some(Shown {
            clip: self.clip.id,
            source: self.source,
            source_frame: source_frame(&self.clip, i).min(last) as Frames,
            opacity: fade(&self.clip, f64::from(i)),
            matte: matte.map(|matte| (matte.graphic, matte.frame(i))),
        })
    }
}

impl Matte {
    /// Which of its frames is used at frame `i` of the transition.
    fn frame(&self, i: Frames) -> Frames {
        let frame = u64::from(i) * u64::from(self.graphic_length) / u64::from(self.length);
        // It is below the graphic's length, because `i` is below the transition's.
        frame as Frames
    }
}

impl SoundPiece {
    /// How loud the clip is at a time on the timeline, in frames: its volume, its fades and the
    /// crossfade. 1 leaves the sound as it is.
    pub fn gain(&self, time: f64) -> f64 {
        let i = time - f64::from(self.clip.start);
        let mut gain = fade(&self.clip, i) * f64::from(self.clip.volume_percent) / 100.0;
        let (overlap_in, overlap_out) = (f64::from(self.overlap_in), f64::from(self.overlap_out));
        if i < overlap_in {
            gain *= i / overlap_in;
        }
        let left = f64::from(self.clip.length) - i;
        if left < overlap_out {
            gain *= left / overlap_out;
        }
        gain.max(0.0)
    }
}
