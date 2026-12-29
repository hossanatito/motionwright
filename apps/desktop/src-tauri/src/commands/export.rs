//! Making the MP4.

#![expect(unused_variables, reason = "these commands are stand-ins")]

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::Wry;
use tauri_specta::Event;

use super::not_built;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    /// 1 for the project's own size, or 2 for twice it. Nothing else is accepted.
    pub scale: u32,
}

/// How the export is going.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExportState {
    /// The graphics are being rendered. `share` goes from 0 to 1.
    Rendering {
        #[specta(type = i32)]
        share: f64,
    },
    /// Everything is being put together in the MP4. `share` starts from 0 again.
    Combining {
        #[specta(type = i32)]
        share: f64,
    },
    /// `file` is the full path of the MP4.
    Done { file: String },
    /// `reason` is written for the user.
    Failed { reason: String },
    /// Everything has stopped, and no file is left.
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type, Event)]
pub struct ExportChanged(pub ExportState);

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
}

/// Asks the user where to save, then starts. It answers once that is settled; the rest is told
/// by `ExportChanged`. If the user picks no place, that is `Cancelled`.
#[tauri::command]
pub async fn start_export(request: ExportRequest) -> Result<(), String> {
    not_built()
}

/// Shows the last finished export in its folder.
#[tauri::command]
pub async fn show_export() -> Result<(), String> {
    not_built()
}

/// Asks the export to stop. `Cancelled` tells when it has.
#[tauri::command]
pub async fn cancel_export() -> Result<(), String> {
    not_built()
}
