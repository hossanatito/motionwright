//! The types of `motionwright.json`.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// The format number this build reads and writes.
pub const FORMAT_VERSION: u32 = 1;

/// A time or a length, in whole frames at the project's frame rate.
pub type Frames = u32;

macro_rules! id {
    ($($(#[$doc:meta])* $name:ident),+ $(,)?) => {$(
        $(#[$doc])*
        #[derive(
            Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize,
        )]
        #[cfg_attr(feature = "specta", derive(specta::Type))]
        pub struct $name(pub Uuid);
    )+};
}

id!(ProjectId, TrackId, ClipId, MediaId, GraphicId);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub format_version: u32,
    pub id: ProjectId,
    pub name: String,
    pub frame_rate: FrameRate,
    /// The sizes the project exports.
    pub sizes: Vec<OutputSize>,
    /// The first track is at the back.
    pub tracks: Vec<Track>,
    pub media: Vec<MediaItem>,
}

/// Frames per second, as the fraction `num / den`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct FrameRate {
    pub num: u32,
    pub den: u32,
}

impl Default for FrameRate {
    fn default() -> Self {
        Self { num: 30, den: 1 }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct OutputSize {
    /// Such as `16x9`.
    pub id: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: TrackId,
    pub kind: TrackKind,
    pub name: String,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub hidden: bool,
    pub clips: Vec<Clip>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum TrackKind {
    Graphics,
    Footage,
    Sound,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub id: ClipId,
    pub source: ClipSource,
    /// Where the clip begins on the timeline.
    pub start: Frames,
    /// How long the clip lasts on the timeline.
    pub length: Frames,
    /// How far into the source the clip begins.
    #[serde(default)]
    pub trim_start: Frames,
    #[serde(default = "hundred")]
    pub speed_percent: u32,
    #[serde(default = "hundred")]
    pub volume_percent: u32,
    #[serde(default)]
    pub fade_in: Frames,
    #[serde(default)]
    pub fade_out: Frames,
    #[serde(default)]
    pub fit: Fit,
    #[serde(default)]
    pub transition_in: Option<Transition>,
}

fn hundred() -> u32 {
    100
}

/// What a clip shows or plays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ClipSource {
    Graphic { graphic_id: GraphicId },
    Media { media_id: MediaId },
}

/// How a picture whose shape differs from the output fills it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum Fit {
    #[default]
    Cover,
    Contain,
}

/// Reveals a clip over the one before it, through a black-and-white graphic.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub matte: GraphicId,
    pub length: Frames,
}

/// An imported file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct MediaItem {
    pub id: MediaId,
    /// Relative to the project folder, under `media/`, with `/` separators.
    pub file: String,
    pub kind: MediaKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub length: Option<Frames>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub has_audio: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum MediaKind {
    Video,
    Audio,
    Image,
}
