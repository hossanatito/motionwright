//! Importing footage, sounds and pictures, and showing them.

#![expect(unused_variables, reason = "these commands are stand-ins")]

use mw_project::{Frames, MediaId};
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::Wry;
use tauri_specta::Event;

use super::not_built;

/// How the import of one file is going.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ImportState {
    /// `share` goes from 0 to 1.
    Copying {
        #[specta(type = i32)]
        share: f64,
    },
    /// The file has been copied, and its editing copy and pictures are being made.
    Preparing {
        #[specta(type = i32)]
        share: f64,
    },
    /// The item is in the project, and `media_view` has what the window needs.
    Done { media_id: MediaId },
    /// `reason` is written for the user.
    Failed { reason: String },
    /// The project was closed first. Nothing of the file is left in it.
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct ImportChanged {
    /// Tells the imports apart, also when one file is imported twice.
    pub import_id: String,
    /// The full path of the file being imported.
    pub file: String,
    #[serde(flatten)]
    pub state: ImportState,
}

/// Where the window finds what it shows and plays of a media item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MediaView {
    /// Something is still being made. A field that is empty may then be filled later, and
    /// `MediaViewChanged` tells when to ask again. Otherwise the item has nothing for it.
    pub preparing: bool,
    /// A video to play in the preview: the file itself, or its editing copy.
    pub video_url: Option<String>,
    /// The picture of an image.
    pub picture_url: Option<String>,
    /// Small pictures of a video, for its clips on the timeline.
    pub strip: Option<Strip>,
    /// How loud a sound or a video is, for its clips on the timeline. The file holds one byte
    /// for each hundredth of a second: the loudest moment in it, from 0 to 255.
    pub peaks_url: Option<String>,
}

/// There is more to show of a media item than `media_view` said, or nothing more is coming.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct MediaViewChanged {
    pub media_id: MediaId,
}

/// One image that holds many small pictures of a video, from left to right and then from top to
/// bottom. As many stand in a row as fit in the image's width.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Strip {
    pub url: String,
    /// Picture `n` shows source frame `n` times this.
    pub every_frames: Frames,
    /// The size of one picture, in pixels.
    pub width: u32,
    pub height: u32,
}

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
}

/// Lets the user pick files, and imports them. It answers once they are picked; the rest is told
/// by `ImportChanged`.
#[tauri::command]
pub async fn choose_media() -> Result<(), String> {
    not_built()
}

/// Imports the files at these full paths, such as those dropped on the window. It answers at
/// once; the rest is told by `ImportChanged`.
#[tauri::command]
pub async fn import_media(files: Vec<String>) -> Result<(), String> {
    not_built()
}

/// Answers at once with what there is, and starts to make what is missing, such as after the cache
/// was deleted.
#[tauri::command]
pub async fn media_view(media_id: MediaId) -> Result<MediaView, String> {
    not_built()
}

/// The address of an item's whole sound at a speed, with its pitch kept: a WAV file, 48 kHz
/// stereo. It is made first if need be, so the answer can take a while.
#[tauri::command]
pub async fn sound_url(media_id: MediaId, speed_percent: u32) -> Result<String, String> {
    not_built()
}
