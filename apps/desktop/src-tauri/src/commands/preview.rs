//! Showing graphics in the preview: live at first, then as they will be exported.

#![expect(unused_variables, reason = "these commands are stand-ins")]

use mw_project::GraphicId;
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::Wry;
use tauri_specta::Event;

use super::not_built;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GraphicPreview {
    /// Names what the graphic looks like now. It changes with every change to the graphic, and
    /// is the same again when a change is undone.
    pub key: String,
    /// The page to show in a sandboxed frame. It speaks the messages of
    /// `docs/agreements/engine-interface.md`.
    pub live_url: String,
}

/// A graphic has been rendered.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct GraphicRendered {
    pub graphic_id: GraphicId,
    /// The `key` of the `GraphicPreview` that this is a render of. If the graphic has a newer key
    /// by now, this render is out of date.
    pub key: String,
    /// A transparent video of the whole graphic, at the project's frame rate.
    pub url: String,
}

/// A graphic could not be rendered.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct GraphicFailed {
    pub graphic_id: GraphicId,
    /// As in `GraphicRendered`.
    pub key: String,
    /// Written for the user.
    pub reason: String,
}

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
}

/// Makes a graphic's live preview, and starts to render it. `GraphicRendered` or `GraphicFailed`
/// tells how that ends.
#[tauri::command]
pub async fn prepare_graphic(graphic_id: GraphicId) -> Result<GraphicPreview, String> {
    not_built()
}
