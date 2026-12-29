//! Making and copying graphics. Changing their settings is an edit.

#![expect(unused_variables, reason = "these commands are stand-ins")]

use mw_project::{Frames, GraphicId, TrackId};
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::Wry;

use super::not_built;
use super::project::ProjectState;

/// Something to start a graphic from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GraphicTemplate {
    /// The id of the engine it belongs to.
    pub engine: String,
    /// What `add_graphic` takes.
    pub id: String,
    /// The name people see.
    pub name: String,
    /// How long a graphic made from it is.
    // Exported as `i32` is, as `number`: see `SettingKind` in `mw-project`.
    #[specta(type = i32)]
    pub seconds: f64,
}

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
}

#[tauri::command]
pub async fn graphic_templates() -> Result<Vec<GraphicTemplate>, String> {
    not_built()
}

/// Makes a graphic from a template and puts a clip with it on a track. That is one undo step.
#[tauri::command]
pub async fn add_graphic(
    template: String,
    track_id: TrackId,
    start: Frames,
) -> Result<ProjectState, String> {
    not_built()
}

/// Makes a copy of a graphic, which no clip uses yet, and answers with the copy's id. It is not
/// an undo step. `setClipGraphic` then points a clip at the copy.
#[tauri::command]
pub async fn copy_graphic(graphic_id: GraphicId) -> Result<GraphicId, String> {
    not_built()
}
