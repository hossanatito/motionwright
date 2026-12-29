//! The changes to the timeline and the hand edits to graphics. Applying them
//! comes later.

use serde::{Deserialize, Serialize};

use crate::{
    Clip, ClipId, Fit, Frames, GraphicId, MediaId, MediaItem, OutputSize, SettingValue, Track,
    TrackId, Transition,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Edit {
    RenameProject {
        name: String,
    },
    SetSizes {
        sizes: Vec<OutputSize>,
    },
    AddTrack {
        index: u32,
        track: Track,
    },
    RemoveTrack {
        track_id: TrackId,
    },
    MoveTrack {
        track_id: TrackId,
        index: u32,
    },
    UpdateTrack {
        track_id: TrackId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        muted: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hidden: Option<bool>,
    },
    AddMedia {
        item: MediaItem,
    },
    /// Refused while a clip, or a graphic's value or default, uses the file.
    /// The file stays on disk.
    RemoveMedia {
        media_id: MediaId,
    },
    AddClip {
        track_id: TrackId,
        clip: Clip,
    },
    RemoveClip {
        clip_id: ClipId,
    },
    MoveClip {
        clip_id: ClipId,
        track_id: TrackId,
        start: Frames,
    },
    TrimClip {
        clip_id: ClipId,
        start: Frames,
        length: Frames,
        trim_start: Frames,
    },
    SplitClip {
        clip_id: ClipId,
        /// A timeline frame inside the clip.
        at: Frames,
        new_clip_id: ClipId,
    },
    UpdateClip {
        clip_id: ClipId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        speed_percent: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        volume_percent: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fade_in: Option<Frames>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fade_out: Option<Frames>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fit: Option<Fit>,
    },
    SetTransition {
        clip_id: ClipId,
        /// `null` removes the transition. The field may not be left out.
        #[serde(deserialize_with = "Option::deserialize")]
        #[cfg_attr(feature = "specta", specta(type = Option<Transition>))]
        transition: Option<Transition>,
    },
    /// Points a graphic clip at another graphic, such as a copy made for it
    /// alone.
    SetClipGraphic {
        clip_id: ClipId,
        graphic_id: GraphicId,
    },
    SetGraphicValue {
        graphic_id: GraphicId,
        setting_id: String,
        value: SettingValue,
    },
    ResetGraphicValue {
        graphic_id: GraphicId,
        setting_id: String,
    },
}

/// Edits that are undone and redone together.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct EditRequest {
    /// What the undo button says.
    pub label: String,
    pub edits: Vec<Edit>,
}
